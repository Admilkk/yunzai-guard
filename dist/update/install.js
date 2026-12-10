import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { M } from "../shared/messages.js";
import { requestHeaders } from "./release.js";
const maxArchiveBytes = 256 * 1024 * 1024;
const maxChecksumBytes = 64 * 1024;
const downloadTimeoutMs = 10 * 60 * 1000;
const extractTimeoutMs = 2 * 60 * 1000;
const packageName = "yunzai-guard";
const managedItems = [
    "index.js",
    "dist",
    "native",
    "examples",
    "package.json",
    "README.md",
    "CHANGELOG.md",
    "LICENSE",
    "SECURITY.md",
    "settings.example.json",
    "settings.plugin-sandbox.example.json",
];
/** 返回当前平台的发布包名；不支持的平台返回 undefined。 */
export function assetName(version, platform = process.platform, arch = process.arch) {
    if (platform === "darwin")
        return `yunzai-guard-v${version}-macos.tar.gz`;
    if (platform === "linux" && (arch === "x64" || arch === "arm64"))
        return `yunzai-guard-v${version}-linux-${arch}.tar.gz`;
    // Windows 的身份核验仍仅批准 x64；不向 ARM 安装 x64 运行时。
    if (platform === "win32" && (arch === "x64" || arch === "arm64"))
        return `yunzai-guard-v${version}-win-${arch}.zip`;
    return undefined;
}
/** 解析 SHA256SUMS.txt 中指定文件的摘要。 */
export function checksumFor(text, name) {
    for (const line of text.split(/\r?\n/)) {
        const match = /^([0-9a-f]{64}) [ *](.+)$/i.exec(line.trim());
        if (match && match[2] === name)
            return match[1].toLowerCase();
    }
    return undefined;
}
/** 取得更新工作目录，并保证其位于插件目录内以便原子重命名。 */
export function workPaths(pluginDir) {
    const base = path.join(pluginDir, ".update");
    return {
        base,
        download: path.join(base, "download"),
        staged: path.join(base, "staged"),
        previous: path.join(base, "previous"),
        hot: path.join(base, "hot"),
    };
}
/** 下载文件并边写边计算 SHA-256，超过上限立即中止。 */
async function download(url, file, version, limit) {
    let response;
    try {
        response = await fetch(url, {
            headers: requestHeaders(version),
            signal: AbortSignal.timeout(downloadTimeoutMs),
        });
    }
    catch (error) {
        throw new Error(M.update.downloadFailed(error.message));
    }
    if (!response.ok || !response.body)
        throw new Error(M.update.downloadFailed(`HTTP ${response.status}`));
    const hash = createHash("sha256");
    let received = 0;
    const meter = new Transform({
        transform(chunk, _encoding, callback) {
            received += chunk.length;
            if (received > limit)
                return callback(new Error(M.update.tooLarge));
            hash.update(chunk);
            callback(null, chunk);
        },
    });
    try {
        await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(file, { mode: 0o600 }));
    }
    catch (error) {
        fs.rmSync(file, { force: true });
        throw new Error(M.update.downloadFailed(error.message));
    }
    return hash.digest("hex");
}
/** 调用系统 tar 解压；Windows 使用系统目录下的 bsdtar，避免依赖 PATH。 */
export function extract(archive, destination) {
    const executable = process.platform === "win32"
        ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
        : "tar";
    const flags = archive.endsWith(".zip") || archive.endsWith(".tar") ? "-xf" : "-xzf";
    return new Promise((resolve, reject) => {
        const child = spawn(executable, [flags, archive, "-C", destination], {
            stdio: ["ignore", "ignore", "pipe"],
            windowsHide: true,
            timeout: extractTimeoutMs,
        });
        let stderr = "";
        child.stderr.on("data", chunk => {
            if (stderr.length < 2000)
                stderr += chunk;
        });
        child.once("error", error => reject(new Error(M.update.extractFailed(error.message))));
        child.once("close", code => code === 0
            ? resolve()
            : reject(new Error(M.update.extractFailed(stderr.trim() || `退出码 ${code}`))));
    });
}
/** 确认解压结果中没有指向目录外的链接。 */
function assertContained(directory) {
    const base = fs.realpathSync(directory);
    const walk = (current) => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const file = path.join(current, entry.name);
            if (entry.isSymbolicLink()) {
                const target = fs.realpathSync(file);
                if (target !== base && !target.startsWith(base + path.sep))
                    throw new Error(M.update.packageInvalid(entry.name));
            }
            else if (entry.isDirectory())
                walk(file);
        }
    };
    walk(base);
}
/** 校验包目录就是请求的版本，并带有运行入口。 */
function assertPackage(directory, version) {
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
    }
    catch {
        throw new Error(M.update.packageInvalid("package.json"));
    }
    if (manifest.name !== packageName || manifest.version !== version)
        throw new Error(M.update.packageInvalid("package.json"));
    for (const required of ["index.js", "dist/launcher.js", "dist/entry/plugin.js", "dist/cli.js"])
        if (!fs.existsSync(path.join(directory, required)))
            throw new Error(M.update.packageInvalid(required));
}
/** 把 Git 提交导出到暂存目录，用于比较组件与热替换；不改动工作区。 */
export async function stageCommit(pluginDir, commit, version, exportCommit) {
    const paths = workPaths(pluginDir);
    clearWork(pluginDir);
    fs.mkdirSync(paths.download, { recursive: true });
    const directory = path.join(paths.staged, packageName);
    fs.mkdirSync(directory, { recursive: true });
    const archive = path.join(paths.download, "commit.tar");
    await exportCommit(commit, archive);
    await extract(archive, directory);
    assertContained(paths.staged);
    assertPackage(directory, version);
    return { version, directory, commit };
}
/** 下载、校验并解压发布包到暂存目录；不触碰正在运行的文件。 */
export async function stageRelease(release, pluginDir, currentVersion) {
    const name = assetName(release.version);
    if (!name)
        throw new Error(M.update.unsupportedPlatform);
    const archive = release.assets.find(item => item.name === name);
    const sums = release.assets.find(item => item.name === "SHA256SUMS.txt");
    if (!archive)
        throw new Error(M.update.noAsset(name));
    if (!sums)
        throw new Error(M.update.noAsset("SHA256SUMS.txt"));
    const paths = workPaths(pluginDir);
    clearWork(pluginDir);
    fs.mkdirSync(paths.download, { recursive: true });
    fs.mkdirSync(paths.staged, { recursive: true });
    const sumsFile = path.join(paths.download, "SHA256SUMS.txt");
    await download(sums.url, sumsFile, currentVersion, maxChecksumBytes);
    const expected = checksumFor(fs.readFileSync(sumsFile, "utf8"), name);
    if (!expected)
        throw new Error(M.update.noChecksum(name));
    const file = path.join(paths.download, name);
    const actual = await download(archive.url, file, currentVersion, maxArchiveBytes);
    if (actual !== expected)
        throw new Error(M.update.checksumMismatch);
    await extract(file, paths.staged);
    const directory = path.join(paths.staged, packageName);
    assertContained(paths.staged);
    assertPackage(directory, release.version);
    return { version: release.version, directory };
}
/** 重命名，必要时创建目标的父目录。 */
function move(from, to) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
}
/** 用暂存包替换插件文件；任何一步失败都还原已完成的步骤。 */
export function swapPackage(staged, pluginDir) {
    const paths = workPaths(pluginDir);
    fs.rmSync(paths.previous, { recursive: true, force: true });
    const undo = [];
    const rollback = () => {
        for (const step of undo.reverse()) {
            try {
                step();
            }
            catch {
                // 单项还原失败不阻止其余项还原。
            }
        }
        undo.length = 0;
    };
    try {
        for (const name of managedItems) {
            const next = path.join(staged.directory, name);
            if (!fs.existsSync(next))
                continue;
            const current = path.join(pluginDir, name);
            const saved = path.join(paths.previous, name);
            const existed = fs.existsSync(current);
            if (existed) {
                move(current, saved);
                undo.push(() => {
                    fs.rmSync(current, { recursive: true, force: true });
                    fs.renameSync(saved, current);
                });
            }
            move(next, current);
            if (!existed)
                undo.push(() => fs.rmSync(current, { recursive: true, force: true }));
        }
        const bundled = path.join(staged.directory, "runtime");
        if (fs.existsSync(bundled))
            for (const entry of fs.readdirSync(bundled)) {
                const target = path.join(pluginDir, "runtime", entry);
                if (fs.existsSync(target))
                    continue;
                move(path.join(bundled, entry), target);
                undo.push(() => fs.rmSync(target, { recursive: true, force: true }));
            }
    }
    catch (error) {
        rollback();
        throw new Error(M.update.swapFailed(error.message));
    }
    return {
        rollback,
        /** 暂存与下载文件不再需要，上一版本保留供手动回退。 */
        commit() {
            fs.rmSync(paths.staged, { recursive: true, force: true });
            fs.rmSync(paths.download, { recursive: true, force: true });
        },
    };
}
/**
 * 热更新前把当前发布文件完整复制到 previous 目录，供之后整体还原。
 * 热更新只改动变化的文件，不能像整体替换那样把旧目录直接移过去。
 */
export function snapshotPrevious(pluginDir) {
    const paths = workPaths(pluginDir);
    fs.rmSync(paths.previous, { recursive: true, force: true });
    fs.mkdirSync(paths.previous, { recursive: true });
    for (const name of managedItems) {
        const current = path.join(pluginDir, name);
        if (fs.existsSync(current))
            fs.cpSync(current, path.join(paths.previous, name), {
                recursive: true,
                verbatimSymlinks: true,
            });
    }
}
/** 清理更新工作目录。 */
export function clearWork(pluginDir) {
    const paths = workPaths(pluginDir);
    fs.rmSync(paths.staged, { recursive: true, force: true });
    fs.rmSync(paths.download, { recursive: true, force: true });
    fs.rmSync(paths.hot, { recursive: true, force: true });
}
//# sourceMappingURL=install.js.map
// Guard 自有导出登记。
import { registerModule as __guardRegisterExports } from "../protect/objects.js"
__guardRegisterExports("update/install.ts", { assetName, checksumFor, workPaths, extract, stageCommit, stageRelease, swapPackage, snapshotPrevious, clearWork })
