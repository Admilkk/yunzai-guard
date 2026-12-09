import { describeFetch, type Description } from "./descriptions.js"
import {
  isReference,
  newWeakMap,
  promiseThen,
  weakMapGet,
  weakMapSet,
} from "../protect/intrinsics.js"

interface DispatchOptions {
  origin: string
  path: string
  method: string
}

interface Dispatcher {
  readonly isMockActive?: boolean
  dispatch(options: DispatchOptions, handler: unknown): boolean
}

type Replace = (object: object, key: string, name: string, value: unknown) => void
type RequestOptions = RequestInit & { dispatcher?: Dispatcher }
const get = Reflect.get
const apply = Reflect.apply
const construct = Reflect.construct
const create = Object.create
const ProxyClass = Proxy
const dispatcherV1 = Symbol.for("undici.globalDispatcher.1")
const dispatcherV2 = Symbol.for("undici.globalDispatcher.2")

/** 保留 Web IDL 对各字段的读取顺序及原始 getter 的接收对象。 */
function dispatchInit(init: RequestOptions | undefined, map: (value: unknown) => unknown) {
  if (init != null && !isReference(init)) return init
  return new ProxyClass(create(null), {
    get(_target, key: keyof RequestOptions) {
      const value: unknown = init == null ? undefined : get(init, key)
      return key === "dispatcher" ? map(value) : value
    },
  })
}

/** Node 每次实际派发 HTTP 请求前会调用 dispatcher，含重定向及连接复用。 */
export function installFetch(
  replace: Replace,
  active: () => boolean,
  inspect: (description: Description, plugin: string) => void,
  attribution: () => string,
): void {
  const original = globalThis.fetch
  const RequestClass = globalThis.Request
  if (typeof original !== "function" || typeof RequestClass !== "function") return
  const dispatchers = newWeakMap<object, Dispatcher>()
  const clone = RequestClass.prototype.clone
  const remembered = (input: unknown) =>
    isReference(input) ? weakMapGet(dispatchers, input) : undefined

  // Node 的 Request 会继承自定义 dispatcher，但不公开读取接口。
  // 记录经预加载后构造或克隆的 Request，以保留其指定的连接池和代理。
  const requestConstructor = new ProxyClass(RequestClass, {
    construct(target, args: ConstructorParameters<typeof Request>, newTarget) {
      if (!args.length) return construct(target, args, newTarget)
      let dispatcher = remembered(args[0])
      const init = dispatchInit(args[1], value => {
        dispatcher = (value || dispatcher) as Dispatcher | undefined
        return value
      })
      const request = construct(target, [args[0], init], newTarget)
      if (dispatcher) weakMapSet(dispatchers, request, dispatcher)
      return request
    },
  })
  replace(globalThis, "Request", "globalThis.Request", requestConstructor)
  replace(
    RequestClass.prototype,
    "constructor",
    "Request.prototype.constructor",
    requestConstructor,
  )
  replace(RequestClass.prototype, "clone", "Request.prototype.clone", function (this: Request) {
    const result = apply(clone, this, [])
    const dispatcher = remembered(this)
    if (dispatcher) weakMapSet(dispatchers, result, dispatcher)
    return result
  })

  replace(
    globalThis,
    "fetch",
    "globalThis.fetch",
    function fetch(this: unknown, ...args: Parameters<typeof globalThis.fetch>) {
      if (!active() || !args.length) return apply(original, this, args)
      const [input, init] = args
      const plugin = attribution()
      let denied: unknown
      const configured = dispatchInit(init, value => {
        const global = globalThis as unknown as Record<symbol, Dispatcher | undefined>
        const dispatcher = (value ||
          remembered(input) ||
          global[dispatcherV1] ||
          global[dispatcherV2]) as Dispatcher | undefined
        if (!dispatcher) return dispatcher
        const guarded: Dispatcher = {
          get isMockActive() {
            return dispatcher.isMockActive
          },
          dispatch(options, handler) {
            if (active()) {
              try {
                inspect(describeFetch(options.origin, options.path, options.method), plugin)
              } catch (error) {
                denied = error
                throw error
              }
            }
            return dispatcher.dispatch(options, handler)
          },
        }
        return guarded
      })
      return promiseThen(
        apply(original, this, [input, configured]),
        response => response,
        (error: unknown) => {
          throw denied ?? error
        },
      )
    },
  )
}
