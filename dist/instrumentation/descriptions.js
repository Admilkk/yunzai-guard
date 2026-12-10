import net from "node:net";
import { fileURLToPath, urlToHttpOptions } from "node:url";
import dgram from "node:dgram";
import { stripGuardExecArgv } from "../runtime/launch.js";
const rawURL = URL;
const assign = Object.assign;
const create = Object.create;
const string = String;
const number = Number;
const own = Object.hasOwn;
const isInteger = Number.isInteger;
const datagramPeer = dgram.Socket.prototype.remoteAddress;
const apply = Reflect.apply;
const socketArgs = net._normalizeArgs;
const [normalizedSocketArgs] = Object.getOwnPropertySymbols(socketArgs([]));
const get = Reflect.get;
const absoluteRequestPath = /^https?:\/\//i;
/** 普通 fork 子进程不是宿主 worker，不能继承其握手预加载器。 */
export function prepareFork(args) {
    const optionsAt = Array.isArray(args[1]) || (args[1] == null && args.length >= 3) ? 2 : 1;
    const options = args[optionsAt];
    if (options !== undefined &&
        options !== null &&
        (typeof options !== "object" || Array.isArray(options)))
        return args; // 无效参数交给 Node 原生校验器处理。
    const existing = options;
    const inherited = existing?.execArgv === undefined ? process.execArgv : existing.execArgv;
    if (!Array.isArray(inherited) || !inherited.every(item => typeof item === "string"))
        return args;
    const filtered = stripGuardExecArgv(inherited);
    if (filtered.length === inherited.length)
        return args;
    const prepared = [...args];
    prepared[optionsAt] = { ...existing, execArgv: filtered };
    return prepared;
}
/** 返回非空字符串，否则返回默认值。 */
function text(value, fallback = "unknown") {
    return typeof value === "string" && value.length ? value : fallback;
}
/** 去掉控制字符并截断到 512 字符。 */
export function cleanTarget(value) {
    return value.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 512);
}
/** 清洗主机名，含非法字符时返回 invalid-host。 */
function networkHost(value) {
    return /[\s/@?#\x00-\x1f]/.test(value) ? "invalid-host" : cleanTarget(value);
}
/** 规范化端口，无效时返回 default。 */
function networkPort(value) {
    if (typeof value !== "number" && (typeof value !== "string" || !value.trim()))
        return "default";
    const port = number(value);
    return isInteger(port) && port >= 0 && port <= 65535 ? string(port) : "default";
}
/** 匹配与审计均省略 URL 凭据、查询参数及片段。 */
function urlTarget(input, protocol) {
    try {
        const url = new rawURL(input.toString(), `${protocol}//localhost`);
        return cleanTarget(`${url.protocol}//${url.host}${url.pathname}`);
    }
    catch {
        return `${protocol}//unresolved`;
    }
}
/** 使用 Node 的 URL 转换，再合并调用方选项，供检查和实际请求共用。 */
export function snapshotRequest(args, defaultAgent, https = false) {
    const first = args[0];
    const input = typeof first === "string" ? new rawURL(first) : first;
    const url = input;
    let options;
    let callback = args[1];
    if (typeof first === "string" ||
        (url?.href && url.protocol && url.auth === undefined && url.path === undefined)) {
        const second = args[1];
        options = assign(create(null), urlToHttpOptions(url), typeof second === "function" ? undefined : second);
        callback = typeof second === "function" ? second : args[2];
    }
    else {
        options = assign(create(null), input);
    }
    if (options.path)
        options.path = string(options.path);
    const fallback = ((https ? defaultAgent : options._defaultAgent) || defaultAgent);
    const agent = options.agent;
    const effectiveAgent = agent === false || (agent == null && typeof options.createConnection !== "function")
        ? fallback
        : agent;
    options.defaultPort ||= (effectiveAgent && effectiveAgent.defaultPort) || 80;
    options.protocol ||= fallback.protocol;
    return [options, callback];
}
/** 固定 Socket.connect 实际使用的目标字段，保留其余选项的读取语义。 */
export function snapshotSocket(args) {
    const first = args[0];
    const [options, callback] = normalizedSocketArgs && Array.isArray(first) && first[normalizedSocketArgs]
        ? first
        : socketArgs(args);
    const destination = {
        __proto__: null,
        path: options.path,
        port: options.port,
        host: options.host,
    };
    const snapshot = new Proxy(destination, {
        get(target, key) {
            return own(target, key) ? get(target, key) : get(options, key);
        },
    });
    return [snapshot, callback ?? undefined];
}
/** TLS 的附加选项覆盖位置参数，使用合并结果执行同一次连接。 */
export function snapshotTls(args) {
    const [options, callback] = socketArgs(args);
    const extra = args[1] !== null && typeof args[1] === "object" ? args[1] : args[2];
    const snapshot = assign(create(null), options, extra);
    return callback ? [snapshot, callback] : [snapshot];
}
/** 描述已归一化的 http/https 请求的目标与方法。 */
export function describeRequest(operation, args, protocol) {
    const options = args[0];
    if (options.socketPath)
        return { kind: "network", operation, target: "unix:socket", details: { transport: "unix" } };
    const scheme = text(options.protocol, protocol);
    let host = networkHost(text(options.hostname, text(options.host, "localhost")));
    if (host.includes(":") && !host.startsWith("[") && net.isIP(host) === 6)
        host = `[${host}]`;
    const port = networkPort(options.port || options.defaultPort);
    const path = text(options.path, "/");
    let pathname = path.startsWith("/") ? path : `/${path}`;
    if (absoluteRequestPath.test(path)) {
        try {
            pathname = new rawURL(path).pathname;
        }
        catch {
            pathname = "/";
        }
    }
    const authority = urlTarget(`${scheme}//${host}${port === "default" ? "" : `:${port}`}`, protocol);
    const target = cleanTarget(authority.slice(0, -1) + pathname.split(/[?#]/, 1)[0]);
    return {
        kind: "network",
        operation,
        target,
        details: { method: cleanTarget(text(options.method, "GET").toUpperCase()).slice(0, 32) },
    };
}
/** 描述套接字连接目标。 */
export function describeSocket(operation, args, protocol) {
    const normalized = Array.isArray(args[0]) ? args[0] : args;
    const first = normalized[0];
    let host = "localhost";
    let port;
    if (first && typeof first === "object") {
        const options = first;
        if (options.socket && operation === "tls.connect")
            return { kind: "network", operation, target: `${protocol}existing-socket` };
        if (options.path)
            return { kind: "network", operation, target: "unix:socket" };
        host = text(options.host, "localhost");
        port = options.port;
    }
    else if (typeof first === "string" && !(number(first) >= 0))
        return { kind: "network", operation, target: "unix:socket" };
    else {
        port = first;
        host = text(normalized[1], "localhost");
    }
    if (net.isIP(host) === 6)
        host = `[${host}]`;
    return {
        kind: "network",
        operation,
        target: `${protocol}${networkHost(host)}:${networkPort(port)}`,
    };
}
/** 描述 UDP 发送目标。 */
export function describeDatagram(socket, args) {
    let destination;
    try {
        destination = apply(datagramPeer, socket, []);
    }
    catch {
        // 未连接的 socket 在每次 send 调用中指定目标。
    }
    if (!destination) {
        const offsetStyle = args[4] || (args[3] && typeof args[3] !== "function");
        const at = offsetStyle ? 3 : 1;
        destination = {
            port: args[at],
            address: text(args[at + 1], "localhost"),
        };
    }
    const host = destination.address ?? "localhost";
    return {
        kind: "network",
        operation: "udp.send",
        target: `udp://${networkHost(net.isIP(host) === 6 ? `[${host}]` : host)}:${networkPort(destination.port)}`,
    };
}
/** 描述命令执行；shell 命令只保留首个程序名。 */
export function describeCommand(operation, args) {
    const executable = text(args[0]);
    const shellCommand = operation === "exec" || operation === "execSync";
    // 完整 shell 命令仅供内存匹配器使用，不输出或持久化。
    const head = shellCommand
        ? executable.match(/^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;&|`$<>]+))/)
        : undefined;
    const candidate = head?.[1] ?? head?.[2] ?? head?.[3];
    const auditTarget = shellCommand
        ? candidate && !candidate.includes("=")
            ? candidate
            : "shell-command"
        : executable;
    const options = args.find((item, i) => i > 0 && item !== null && typeof item === "object" && !Array.isArray(item));
    return {
        kind: "process",
        operation,
        target: executable,
        auditTarget: cleanTarget(auditTarget),
        details: {
            argumentCount: Array.isArray(args[1]) ? args[1].length : undefined,
            shell: shellCommand || Boolean(options?.shell),
            argumentsRedacted: true,
            ...(operation === "fork"
                ? {
                    childMonitoring: "creation-only",
                    inheritedGuardPreloadRemoved: prepareFork(args) !== args,
                }
                : {}),
        },
    };
}
/** 描述 Node 已构造并即将派发的 fetch 请求。 */
export function describeFetch(origin, path, method) {
    return {
        kind: "network",
        operation: "fetch",
        target: urlTarget(origin + path, "https:"),
        details: { method: cleanTarget(method).slice(0, 32) },
    };
}
/** 监听端口同样是网络暴露面；只记录地址与端口，不记录回调。 */
export function describeListen(operation, args, protocol) {
    const listen = (description) => ({ ...description, kind: "listen" });
    const first = args[0];
    if (first && typeof first === "object") {
        const options = first;
        if (options.path)
            return { kind: "listen", operation, target: "unix:socket" };
        if ("fd" in options || "_handle" in options)
            return { kind: "listen", operation, target: `${protocol}existing-handle` };
        return listen(describeSocket(operation, [{ host: options.host ?? "0.0.0.0", port: options.port }], protocol));
    }
    if (typeof first === "string" && !/^\d+$/.test(first))
        return { kind: "listen", operation, target: "unix:socket" };
    const host = typeof args[1] === "string" ? args[1] : "0.0.0.0";
    return listen(describeSocket(operation, [first, host], protocol));
}
/** 直接 DNS 查询；net/http 内部解析经 dns.lookup，不在此重复记录。 */
export function describeDns(operation, args) {
    const host = text(args[0], "invalid-host");
    return {
        kind: "network",
        operation,
        target: `dns://${networkHost(host)}`,
        details: typeof args[1] === "string" ? { record: cleanTarget(args[1]).slice(0, 16) } : {},
    };
}
/** 描述以 URL 为首参的网络连接。 */
export function describeUrl(operation, args, protocol) {
    const input = args[0];
    const value = typeof input === "string" || input instanceof rawURL ? input : "unknown";
    return { kind: "network", operation, target: urlTarget(value, protocol) };
}
/** 文件目标只保留路径文本；句柄、fd 等非路径输入返回 undefined。 */
export function filePath(value, display = true) {
    const format = (name) => (display ? cleanTarget(plainPath(name)) : plainPath(name));
    try {
        if (typeof value === "string")
            return format(value);
        if (Buffer.isBuffer(value))
            return format(value.toString("utf8"));
        if (value instanceof rawURL && value.protocol === "file:")
            return format(fileURLToPath(value));
    }
    catch {
        // 无效路径交给 fs 自身报错。
    }
    return undefined;
}
/** 去掉 Windows 命名空间前缀（`\\?\`、`\\?\UNC\`），便于阅读和按普通路径写规则。 */
function plainPath(value) {
    if (value.startsWith("\\\\?\\UNC\\"))
        return `\\\\${value.slice(8)}`;
    if (value.startsWith("\\\\?\\"))
        return value.slice(4);
    return value;
}
/** 描述一次文件访问。 */
export function describeFile(operation, target, write, source) {
    return {
        kind: "filesystem",
        operation,
        target,
        details: { access: write ? "write" : "read", ...(source ? { source } : {}) },
    };
}
/** 描述原生扩展加载。 */
export function describeNative(args) {
    return {
        kind: "native",
        operation: "native.load",
        target: filePath(args[1]) ?? "unknown",
    };
}
//# sourceMappingURL=descriptions.js.map
// Guard 自有导出登记。
import { registerModule as __guardRegisterExports } from "../protect/objects.js"
__guardRegisterExports("instrumentation/descriptions.ts", { prepareFork, cleanTarget, snapshotRequest, snapshotSocket, snapshotTls, describeRequest, describeSocket, describeDatagram, describeCommand, describeFetch, describeListen, describeDns, describeUrl, filePath, describeFile, describeNative })
