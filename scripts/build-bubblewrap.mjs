import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../native/bubblewrap/", import.meta.url))
const hash = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex")
const pinned = {
  "bubblewrap-0.12.0.tar.xz": "9760d007363e3abba7c747489910f9f82d9fca53ba3bd3282e396fa3c97a3314",
  "libcap-2.78.tar.xz": "0d621e562fd932ccf67b9660fb018e468a683d7b827541df27813228c996bb11",
  "libcap-static-2.78-r0.apk": "6f783bc8fe44b635a58d97d58cd736e0fb840c121d156c9cf7ec3decbdf62297",
  "libcap-static-2.78-r0-aarch64.apk":
    "3fb44a4eba76372376b184ec153cc00e528e82e7d0ce69d01e0f95e8b77d00ca",
  "alpine-devel@lists.alpinelinux.org-616ae350.rsa.pub":
    "d11f6b21c61b4274e182eb888883a8ba8acdbf820dcc7a6d82a7d9fc2fd2836d",
  "libcap-dev-2.78-r0.apk": "b9dd5ca2a572aa94fed4d3678101ea78a1d915fa9de045d7cc74dffb7bdcb6e5",
}
for (const [file, expected] of Object.entries(pinned))
  if (hash(path.join(root, "sources", file)) !== expected)
    throw new Error("Dependency source mismatch: " + file)
const args = process.argv.slice(2)
let architecture
const archAt = args.indexOf("--arch")
if (archAt !== -1) {
  architecture = args[archAt + 1]
  args.splice(archAt, 2)
  if (!["x64", "arm64"].includes(architecture))
    throw new Error("Unsupported bubblewrap architecture")
}
if (args.length && (args.length !== 3 || args[0] !== "--build"))
  throw new Error(
    "Usage: node scripts/build-bubblewrap.mjs [--build <fresh-directory> <zig>] [--arch x64|arm64]",
  )
const targets = args.length
  ? [architecture ?? "x64"]
  : architecture
    ? [architecture]
    : ["x64", "arm64"]
for (const arch of targets) {
  const manifestName = arch === "x64" ? "manifest.json" : "manifest-arm64.json"
  const manifestPath = path.join(root, manifestName)
  const manifest = JSON.parse(
    fs.readFileSync(
      fs.existsSync(manifestPath) ? manifestPath : path.join(root, "manifest.json"),
      "utf8",
    ),
  )
  const artifactFile = `bin/linux-${arch}/bwrap`
  const target = path.join(root, artifactFile)
  const triple = arch === "arm64" ? "aarch64-linux-musl" : "x86_64-linux-musl"
  const staticName =
    arch === "arm64" ? "libcap-static-2.78-r0-aarch64.apk" : "libcap-static-2.78-r0.apk"
  if (args.length) {
    const build = path.resolve(args[1])
    const allowed = fileURLToPath(new URL("../tests/runs/", import.meta.url))
    if (!build.startsWith(allowed) || fs.existsSync(build))
      throw new Error("Build directory must be a fresh directory in tests/runs")
    const zig = path.resolve(args[2])
    const version = spawnSync(zig, ["version"], { encoding: "utf8", timeout: 5000 })
    if (version.status !== 0 || version.stdout.trim() !== "0.16.0")
      throw new Error("Zig 0.16.0 required")
    fs.mkdirSync(build, { recursive: true })
    if (!fs.realpathSync(build).startsWith(fs.realpathSync(allowed) + path.sep))
      throw new Error("Build directory escapes tests/runs")
    const run = (command, args) => {
      const result = spawnSync(command, args, {
        cwd: build,
        encoding: "utf8",
        windowsHide: true,
        timeout: 120000,
      })
      if (result.error || result.status !== 0)
        throw new Error(`${command}: ${result.error ?? ""}${result.stdout}${result.stderr}`)
    }
    const cNames = [
      "bubblewrap.c",
      "bind-mount.c",
      "network.c",
      "utils.c",
      "chroot_realpath.c",
      "safe_openat.c",
    ]
    const headers = ["bind-mount.h", "network.h", "utils.h"]
    run("tar", [
      "-xf",
      path.join(root, "sources/bubblewrap-0.12.0.tar.xz"),
      ...[...cNames, ...headers].map(name => "bubblewrap-0.12.0/" + name),
    ])
    run("tar", ["-xf", path.join(root, "sources", staticName), "usr/lib/libcap.a"])
    run("tar", [
      "-xf",
      path.join(root, "sources/libcap-dev-2.78-r0.apk"),
      "usr/include/sys/capability.h",
    ])
    const source = path.join(build, "bubblewrap-0.12.0")
    fs.writeFileSync(path.join(source, "config.h"), '#define PACKAGE_STRING "bubblewrap 0.12.0"\n')
    const output = path.join(build, "bwrap")
    run(zig, [
      "cc",
      "-target",
      triple,
      "-mcpu=generic",
      "-O2",
      "-static",
      "-D_GNU_SOURCE",
      "-include",
      "linux/limits.h",
      "-I",
      source,
      "-I",
      path.join(build, "usr/include"),
      ...cNames.map(name => path.join(source, name)),
      path.join(build, "usr/lib/libcap.a"),
      "-o",
      output,
    ])
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(output, target)
    manifest.architecture = arch
    manifest.file = artifactFile
    manifest.compiler.target = triple
    manifest.libcap.staticSha256 = pinned[staticName]
    manifest.libcap.distribution = `Alpine Linux v3.24 ${arch === "arm64" ? "aarch64" : "x86_64"}`
    if (arch === "arm64") {
      manifest.libcap.staticFile = `sources/${staticName}`
      manifest.libcap.staticUrl =
        "https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/libcap-static-2.78-r0.apk"
      manifest.libcap.signingKey = "sources/alpine-devel@lists.alpinelinux.org-616ae350.rsa.pub"
      manifest.libcap.signingKeySha256 =
        pinned["alpine-devel@lists.alpinelinux.org-616ae350.rsa.pub"]
    }
    manifest.sha256 = hash(target)
    manifest.bytes = fs.statSync(target).size
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n")
  }
  const bytes = fs.readFileSync(target)
  if (
    bytes.length < 64 ||
    bytes.toString("hex", 0, 4) !== "7f454c46" ||
    bytes[4] !== 2 ||
    bytes[5] !== 1
  )
    throw new Error("Bundled bubblewrap must be a little-endian ELF64 executable")
  const offset = Number(bytes.readBigUInt64LE(32)),
    size = bytes.readUInt16LE(54),
    count = bytes.readUInt16LE(56)
  if (
    !Number.isSafeInteger(offset) ||
    offset < 64 ||
    size < 56 ||
    !count ||
    offset + size * count > bytes.length ||
    bytes.readUInt16LE(18) !== (arch === "arm64" ? 183 : 62) ||
    Array.from({ length: count }, (_, index) => bytes.readUInt32LE(offset + size * index)).includes(
      3,
    )
  )
    throw new Error(`Bundled bubblewrap must be a static ${arch} ELF executable`)
  if (
    manifest.schemaVersion !== 1 ||
    manifest.platform !== "linux" ||
    manifest.architecture !== arch ||
    manifest.file !== artifactFile ||
    manifest.format !== "elf-static" ||
    manifest.compiler.target !== triple ||
    manifest.libcap.staticSha256 !== pinned[staticName] ||
    manifest.sha256 !== hash(target) ||
    manifest.bytes !== bytes.length ||
    manifest.noticeSha256 !== hash(path.join(root, "NOTICE.txt"))
  )
    throw new Error("Bundled bubblewrap manifest or hash mismatch")
  console.log(
    JSON.stringify({
      mode: args.length ? "build" : "verify-prebuilt",
      architecture: arch,
      sha256: manifest.sha256,
      bytes: bytes.length,
    }),
  )
}
