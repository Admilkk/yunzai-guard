import { describeFetch } from "./descriptions.js";
import { isReference, newWeakMap, promiseThen, weakMapGet, weakMapSet, } from "../protect/intrinsics.js";
const get = Reflect.get;
const apply = Reflect.apply;
const construct = Reflect.construct;
const create = Object.create;
const ProxyClass = Proxy;
const dispatcherV1 = Symbol.for("undici.globalDispatcher.1");
const dispatcherV2 = Symbol.for("undici.globalDispatcher.2");
/** 保留 Web IDL 对各字段的读取顺序及原始 getter 的接收对象。 */
function dispatchInit(init, map) {
    if (init != null && !isReference(init))
        return init;
    return new ProxyClass(create(null), {
        get(_target, key) {
            const value = init == null ? undefined : get(init, key);
            return key === "dispatcher" ? map(value) : value;
        },
    });
}
/** Node 每次实际派发 HTTP 请求前会调用 dispatcher，含重定向及连接复用。 */
export function installFetch(replace, active, inspect, attribution) {
    const original = globalThis.fetch;
    const RequestClass = globalThis.Request;
    if (typeof original !== "function" || typeof RequestClass !== "function")
        return;
    const dispatchers = newWeakMap();
    const clone = RequestClass.prototype.clone;
    const remembered = (input) => isReference(input) ? weakMapGet(dispatchers, input) : undefined;
    // Node 的 Request 会继承自定义 dispatcher，但不公开读取接口。
    // 记录经预加载后构造或克隆的 Request，以保留其指定的连接池和代理。
    const requestConstructor = new ProxyClass(RequestClass, {
        construct(target, args, newTarget) {
            if (!args.length)
                return construct(target, args, newTarget);
            let dispatcher = remembered(args[0]);
            const init = dispatchInit(args[1], value => {
                dispatcher = (value || dispatcher);
                return value;
            });
            const request = construct(target, [args[0], init], newTarget);
            if (dispatcher)
                weakMapSet(dispatchers, request, dispatcher);
            return request;
        },
    });
    replace(globalThis, "Request", "globalThis.Request", requestConstructor);
    replace(RequestClass.prototype, "constructor", "Request.prototype.constructor", requestConstructor);
    replace(RequestClass.prototype, "clone", "Request.prototype.clone", function () {
        const result = apply(clone, this, []);
        const dispatcher = remembered(this);
        if (dispatcher)
            weakMapSet(dispatchers, result, dispatcher);
        return result;
    });
    replace(globalThis, "fetch", "globalThis.fetch", function fetch(...args) {
        if (!active() || !args.length)
            return apply(original, this, args);
        const [input, init] = args;
        const plugin = attribution();
        let denied;
        const configured = dispatchInit(init, value => {
            const global = globalThis;
            const dispatcher = (value ||
                remembered(input) ||
                global[dispatcherV1] ||
                global[dispatcherV2]);
            if (!dispatcher)
                return dispatcher;
            const guarded = {
                get isMockActive() {
                    return dispatcher.isMockActive;
                },
                dispatch(options, handler) {
                    if (active()) {
                        try {
                            inspect(describeFetch(options.origin, options.path, options.method), plugin);
                        }
                        catch (error) {
                            denied = error;
                            throw error;
                        }
                    }
                    return dispatcher.dispatch(options, handler);
                },
            };
            return guarded;
        });
        return promiseThen(apply(original, this, [input, configured]), response => response, (error) => {
            throw denied ?? error;
        });
    });
}
//# sourceMappingURL=fetch.js.map
// Guard 自有导出登记。
import { registerModule as __guardRegisterExports } from "../protect/objects.js"
__guardRegisterExports("instrumentation/fetch.ts", { installFetch })
