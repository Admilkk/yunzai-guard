import { execFile } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
const execute = promisify(execFile);
const states = new Map([
    ["BOUND", "Bound"],
    ["ESTABLISHED", "Established"],
    ["SYN_SENT", "SynSent"],
]);
const outputLimit = 4 * 1024 * 1024;
/** 解析 netstat -n 的数字地址，不依赖表头语言，也不猜测格式不完整的地址。 */
function addressAndPort(endpoint) {
    const match = /^(?:\[([^\[\]]+)\]|([^:\[\]]+)):(\d{1,5})$/.exec(endpoint);
    if (!match)
        return undefined;
    const address = match[1] ?? match[2], port = Number(match[3]);
    if (net.isIP(address) !== (match[1] ? 6 : 4) || port > 65535)
        return undefined;
    return { address, port };
}
/** 保留未知状态供启动检查拒绝；不能因漏掉畸形 TCP 行而误认端口归属。 */
export function parseWindowsTcpTable(stdout) {
    if (Buffer.byteLength(stdout) > outputLimit)
        throw new Error("Windows TCP table too large");
    const result = [];
    for (const line of stdout.split(/\r?\n/)) {
        if (!/^\s*TCP(?:v6)?(?:\s|$)/i.test(line))
            continue;
        const match = /^\s*TCP(?:v6)?\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d{1,10})\s*$/i.exec(line);
        const local = match && addressAndPort(match[1]);
        const remote = match && addressAndPort(match[2]);
        const owner = match && Number(match[4]);
        if (!match || !local || !remote || owner === null || owner > 0xffffffff)
            throw new Error("Invalid Windows TCP table row");
        result.push({
            localPort: local.port,
            remote: remote.address,
            remotePort: remote.port,
            owner,
            state: states.get(match[3]) ?? "Other",
        });
    }
    return result;
}
/** Windows 自带的只读 TCP 快照；-q 包含非监听的 BOUND 项，不调用 NetTCPIP/CIM。 */
export async function readWindowsTcpTable() {
    const executable = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "netstat.exe");
    const { stdout } = await execute(executable, ["-anoq"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 8000,
        maxBuffer: outputLimit,
    });
    return parseWindowsTcpTable(stdout);
}
//# sourceMappingURL=windows-tcp.js.map
// Guard 自有导出登记。
import { registerModule as __guardRegisterExports } from "../protect/objects.js"
__guardRegisterExports("host/windows-tcp.ts", { parseWindowsTcpTable, readWindowsTcpTable })
