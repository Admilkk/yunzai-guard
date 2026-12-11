import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hashFile } from "../shared/hash.js";
import { fail, object, keys, integer, parseNativeIdentityJson } from "./validation.js";
export { hashFile } from "../shared/hash.js";
/** 定位并校验当前平台的原生身份辅助程序。 */
export function resolveBundle(options) {
    const target = `${process.platform}-${process.arch}`;
    if (!["win32-x64", "win32-arm64", "linux-x64", "linux-arm64"].includes(target))
        fail("UNSUPPORTED_PLATFORM_OR_ARCH", "refused-before-action");
    const root = fs.realpathSync.native(options.bundleRoot ?? fileURLToPath(new URL("../../native/process-identity", import.meta.url)));
    const regular = (relative) => {
        if (!relative ||
            path.isAbsolute(relative) ||
            relative.split(/[\\/]/).some(part => !part || part === ".." || part === "."))
            fail("STATE_OR_REQUEST_INVALID");
        let cursor = root;
        for (const part of relative.split(/[\\/]/)) {
            cursor = path.join(cursor, part);
            if (fs.lstatSync(cursor).isSymbolicLink())
                fail("ACCESS_DENIED");
        }
        if (!fs.lstatSync(cursor).isFile() ||
            !fs.realpathSync.native(cursor).startsWith(root + path.sep))
            fail("ACCESS_DENIED");
        return cursor;
    };
    const manifestFile = regular("manifest.json");
    if (fs.statSync(manifestFile).size > 1024 * 1024)
        fail("FRAME_OR_SCOPE_LIMIT");
    // 构建元数据仅作数据，不执行清单中的源码或编译器。
    const manifest = object(parseNativeIdentityJson(fs.readFileSync(manifestFile, "utf8")));
    keys(manifest, ["schemaVersion", "protocol", "profileSet", "sources", "artifacts", "builds"]);
    if (manifest.schemaVersion !== 1 ||
        manifest.protocol !== 1 ||
        manifest.profileSet !== "node24.22.1-v1" ||
        !Array.isArray(manifest.artifacts) ||
        manifest.artifacts.length > 8 ||
        !Array.isArray(manifest.builds))
        fail("UNSUPPORTED_NODE_PROFILE");
    const sources = object(manifest.sources);
    if (!Object.keys(sources).length || Object.keys(sources).length > 32)
        fail();
    for (const [name, expected] of Object.entries(sources))
        if (typeof expected !== "string" ||
            !/^[a-f0-9]{64}$/.test(expected) ||
            hashFile(regular(name)) !== expected)
            fail("UNSUPPORTED_NODE_PROFILE");
    const found = manifest.artifacts.filter(value => {
        const item = object(value);
        return item.platform === process.platform && item.architecture === process.arch;
    });
    if (found.length !== 1)
        fail("UNSUPPORTED_PLATFORM_OR_ARCH");
    const item = object(found[0]);
    keys(item, ["platform", "architecture", "file", "sha256", "bytes", "format"]);
    if (item.file !== `bin/${target}/process-identity${process.platform === "win32" ? ".exe" : ""}` ||
        typeof item.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(item.sha256) ||
        item.format !== (process.platform === "win32" ? "pe-framework" : "elf-static"))
        fail();
    const executable = regular(item.file);
    if (fs.statSync(executable).size !== integer(item.bytes) || hashFile(executable) !== item.sha256)
        fail("UNSUPPORTED_NODE_PROFILE");
    if (target === "win32-arm64") {
        // This helper has an ARM64 PE image, not an emulated x64 or AnyCPU substitute.
        const file = fs.openSync(executable, "r");
        try {
            const dos = Buffer.alloc(64), pe = Buffer.alloc(6);
            if (fs.readSync(file, dos, 0, dos.length, 0) !== dos.length ||
                dos.readUInt16LE(0) !== 0x5a4d ||
                fs.readSync(file, pe, 0, pe.length, dos.readUInt32LE(0x3c)) !== pe.length ||
                pe.readUInt32LE(0) !== 0x4550 ||
                pe.readUInt16LE(4) !== 0xaa64)
                fail("UNSUPPORTED_NODE_PROFILE");
        }
        finally {
            fs.closeSync(file);
        }
    }
    if (process.platform === "linux") {
        const header = Buffer.alloc(20);
        const fd = fs.openSync(executable, "r");
        try {
            if (fs.readSync(fd, header, 0, header.length, 0) !== header.length ||
                header.toString("hex", 0, 6) !== "7f454c460201" ||
                header.readUInt16LE(18) !== (process.arch === "arm64" ? 183 : 62))
                fail("UNSUPPORTED_PLATFORM_OR_ARCH");
        }
        finally {
            fs.closeSync(fd);
        }
        fs.accessSync(executable, fs.constants.X_OK);
    }
    return { root, executable };
}
//# sourceMappingURL=bundle.js.map
// Guard 自有导出登记。
import { registerModule as __guardRegisterExports } from "../protect/objects.js"
__guardRegisterExports("native-process/bundle.ts", { resolveBundle })
