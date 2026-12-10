import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { createDirectory, verifyFile } from "./files.js";
import { M } from "../shared/messages.js";
import { isWindowsNodeArch, windowsNodeProfiles, } from "../shared/windows-node-profile.js";
export const windowsNode = windowsNodeProfiles.x64;
export { windowsNodeProfiles };
const preparing = new Map();
/** 返回 Guard 缓存目录中的固定 Node 路径。 */
const cacheFile = (root, arch) => path.join(root, ".cache/dependencies", `node-${windowsNodeProfiles[arch].version}-win-${arch}`, "node.exe");
/** 发布包随附的固定运行时，位于插件根目录 runtime/ 下。 */
export const bundledNode = (root, arch = "x64") => path.join(root, "runtime", `node-v${windowsNodeProfiles[arch].version}-win-${arch}`, "node.exe");
/** 只接受固定摘要，不执行下载内容来判断版本。 */
export function nodeReady(file, arch) {
    if (!isWindowsNodeArch(arch))
        return false;
    try {
        verifyFile(fs.realpathSync(file), windowsNodeProfiles[arch].sha256);
        return true;
    }
    catch {
        return false;
    }
}
/** 下载并按固定摘要核验；也供发布打包脚本写入随附运行时。 */
export async function downloadNode(target, arch = "x64") {
    const profile = windowsNodeProfiles[arch];
    const temporary = path.join(path.dirname(target), `download-${randomUUID()}.exe`);
    try {
        await new Promise((resolve, reject) => {
            const request = https.get(profile.url, { timeout: 120000 }, response => {
                if (response.statusCode !== 200) {
                    response.resume();
                    reject(new Error(M.dependencies.nodeHttp(response.statusCode)));
                    return;
                }
                let received = 0;
                const limit = new Transform({
                    /** 累计下载字节数，超过上限时中止。 */
                    transform(chunk, _encoding, done) {
                        received += chunk.length;
                        done(received > 128 * 1024 * 1024 ? new Error(M.dependencies.nodeTooLarge) : null, chunk);
                    },
                });
                void pipeline(response, limit, fs.createWriteStream(temporary, { flags: "wx", mode: 0o600 })).then(resolve, reject);
            });
            const deadline = setTimeout(() => request.destroy(new Error(M.dependencies.nodeTimeout)), 120000);
            deadline.unref();
            request.once("close", () => clearTimeout(deadline));
            request.on("timeout", () => request.destroy(new Error(M.dependencies.nodeTimeout)));
            request.on("error", reject);
        });
        verifyFile(temporary, profile.sha256);
        fs.renameSync(temporary, target);
        verifyFile(target, profile.sha256);
    }
    finally {
        fs.rmSync(temporary, { force: true });
    }
}
/** 仅准备 Guard 自己的宿主运行时，不更换系统 Node、PATH 或 PM2 daemon。 */
export async function prepareNode(root) {
    if (process.platform !== "win32")
        return process.execPath;
    const arch = process.arch;
    if (!isWindowsNodeArch(arch))
        throw new Error(M.dependencies.nodeWindowsOnly);
    const profile = windowsNodeProfiles[arch];
    if (nodeReady(process.execPath, arch))
        return process.execPath;
    const repository = fs.realpathSync(root);
    const bundled = bundledNode(repository, arch);
    if (fs.existsSync(bundled))
        return verifyFile(bundled, profile.sha256);
    const target = cacheFile(repository, arch);
    if (fs.existsSync(target))
        return verifyFile(target, profile.sha256);
    let pending = preparing.get(target);
    if (!pending) {
        pending = (async () => {
            createDirectory(path.dirname(target));
            await downloadNode(target, arch);
            return target;
        })();
        preparing.set(target, pending);
        void pending.finally(() => preparing.delete(target)).catch(() => { });
    }
    return pending;
}
//# sourceMappingURL=node.js.map
// Guard 自有导出登记。
import { registerModule as __guardRegisterExports } from "../protect/objects.js"
__guardRegisterExports("dependencies/node.ts", { windowsNode, windowsNodeProfiles, bundledNode, nodeReady, downloadNode, prepareNode })
