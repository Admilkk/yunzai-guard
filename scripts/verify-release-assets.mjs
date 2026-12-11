import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { list } from "tar"
import { windowsNodeProfiles } from "../dist/dependencies/node.js"

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
export const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const tar =
  process.platform === "win32"
    ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
    : "tar"
const checksumFile = "SHA256SUMS.txt"
const json = file => JSON.parse(fs.readFileSync(file, "utf8"))
const sha = data => createHash("sha256").update(data).digest("hex")

export function releaseVersion() {
  const { version } = json(path.join(repo, "package.json"))
  assert.match(version, versionPattern, "a stable tag requires an exact semantic version")
  assert.equal(json(path.join(repo, ".release-please-manifest.json"))["."], version)
  return version
}

export async function hashFile(file) {
  const result = createHash("sha256")
  for await (const chunk of fs.createReadStream(file)) result.update(chunk)
  return result.digest("hex")
}

export function releaseAssetNames(version) {
  assert.match(version, versionPattern)
  const prefix = "yunzai-guard-v" + version
  return [
    ...[
      "linux-x64.tar.gz",
      "linux-arm64.tar.gz",
      "macos.tar.gz",
      "win-x64.zip",
      "win-arm64.zip",
    ].map(suffix => prefix + "-" + suffix),
    ...Object.entries(windowsNodeProfiles).map(
      ([arch, profile]) => "node-v" + profile.version + "-win-" + arch + ".exe",
    ),
  ].sort()
}

export async function verifyReceipt(directory, version) {
  const names = releaseAssetNames(version)
  assert.deepEqual(fs.readdirSync(directory).sort(), [...names, checksumFile].sort())
  const metadata = new Map()
  for (const name of [...names, checksumFile]) {
    const stat = fs.lstatSync(path.join(directory, name))
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0)
    metadata.set(name, stat)
  }
  const sums = fs.readFileSync(path.join(directory, checksumFile), "utf8")
  const lines = sums.trimEnd().split(/\r?\n/)
  assert.equal(lines.length, names.length)
  const declared = new Map()
  for (const line of lines) {
    const item = /^([a-f0-9]{64})  ([A-Za-z0-9_.-]+)$/.exec(line)
    assert.ok(item && names.includes(item[2]) && !declared.has(item[2]), "invalid checksum entry")
    declared.set(item[2], item[1])
  }
  const receipt = {}
  for (const name of [...names, checksumFile]) {
    const file = path.join(directory, name)
    const stat = metadata.get(name)
    const hash = await hashFile(file)
    if (name !== checksumFile) assert.equal(hash, declared.get(name), "checksum mismatch: " + name)
    receipt[name] = { sha256: hash, bytes: stat.size }
  }
  return receipt
}

function tarExec(args, maxBuffer) {
  return execFileSync(tar, args, { windowsHide: true, maxBuffer, timeout: 45000 })
}
function entries(archive) {
  const result = new Set()
  for (const entry of tarExec(["-tf", archive], 4 * 1024 * 1024)
    .toString("utf8")
    .trimEnd()
    .split(/\r?\n/)) {
    const parts = entry.replace(/\/$/, "").split("/")
    assert.equal(parts[0], "yunzai-guard", "asset entry outside the package directory")
    assert.ok(parts.every(part => part && part !== "." && part !== ".." && !/[\\:]/.test(part)))
    assert.ok(!result.has(parts.join("/")), "duplicate archive entry")
    result.add(parts.join("/"))
  }
  return result
}
function member(archive, name) {
  return tarExec(["-xOf", archive, "yunzai-guard/" + name], 128 * 1024 * 1024)
}
function pe(data, machine) {
  assert.equal(data.readUInt16LE(0), 0x5a4d)
  const offset = data.readUInt32LE(0x3c)
  assert.equal(data.readUInt32LE(offset), 0x4550)
  assert.equal(data.readUInt16LE(offset + 4), machine)
  return offset
}
function managedBroker(data) {
  // The pinned broker is PE32 IL-only (AnyCPU) despite its historical x64 directory.
  const peOffset = pe(data, 0x14c)
  const optional = peOffset + 24
  assert.equal(data.readUInt16LE(optional), 0x10b)
  const headerSize = data.readUInt16LE(peOffset + 20)
  assert.ok(headerSize >= 96 + 15 * 8 && data.readUInt32LE(optional + 92) >= 15)
  const rva = data.readUInt32LE(optional + 96 + 14 * 8)
  const count = data.readUInt16LE(peOffset + 6)
  for (let i = 0; i < count; i++) {
    const section = optional + headerSize + i * 40
    const base = data.readUInt32LE(section + 12)
    const size = data.readUInt32LE(section + 16)
    if (rva < base || rva + 20 > base + size) continue
    const clrHeader = data.readUInt32LE(section + 20) + rva - base
    assert.equal(data.readUInt32LE(clrHeader + 16), 1, "broker must remain IL-only AnyCPU")
    return
  }
  throw new Error("Missing CLR header in the pinned broker")
}
function elf(data, machine) {
  assert.equal(data.readUInt32BE(0), 0x7f454c46)
  assert.deepEqual([...data.subarray(4, 6)], [2, 1]) // 64-bit little-endian
  assert.equal(data.readUInt16LE(18), machine)
}

export async function verifyReleaseAssets(directory, version) {
  const receipt = await verifyReceipt(directory, version)
  const prefix = "yunzai-guard-v" + version
  const mode = { x64: 0x8664, arm64: 0xaa64 }
  const identity = json(path.join(repo, "native/process-identity/manifest.json"))
  const broker = json(path.join(repo, "native/windows/manifest.json"))
  for (const name of releaseAssetNames(version).filter(name => !name.endsWith(".exe"))) {
    const archive = path.join(directory, name)
    const listing = entries(archive)
    assert.ok(listing.has("yunzai-guard/dist/launcher.js"))
    assert.ok(![...listing].some(entry => entry.startsWith("yunzai-guard/node_modules")))
    const pkg = JSON.parse(member(archive, "package.json").toString("utf8"))
    assert.equal(pkg.name, "yunzai-guard")
    assert.equal(pkg.version, version)
    const runtime = [...listing].filter(entry => entry.startsWith("yunzai-guard/runtime"))
    if (name.endsWith(".zip")) {
      const arch = name === prefix + "-win-arm64.zip" ? "arm64" : "x64"
      const profile = windowsNodeProfiles[arch]
      const exeName = "node-v" + profile.version + "-win-" + arch + ".exe"
      const base = "runtime/node-v" + profile.version + "-win-" + arch
      assert.deepEqual(
        runtime.sort(),
        ["runtime", base, base + "/node.exe"].map(p => "yunzai-guard/" + p),
      )
      const node = member(archive, base + "/node.exe")
      pe(node, mode[arch])
      assert.equal(sha(node), profile.sha256)
      assert.equal(sha(node), receipt[exeName].sha256)
      pe(fs.readFileSync(path.join(directory, exeName)), mode[arch])
      const helper = identity.artifacts.find(
        item => item.platform === "win32" && item.architecture === arch,
      )
      const image = member(archive, "native/process-identity/" + helper.file)
      pe(image, mode[arch])
      assert.equal(sha(image), helper.sha256)
      const wfpImage = member(archive, "native/windows/" + broker.file)
      managedBroker(wfpImage)
      assert.equal(sha(wfpImage), broker.sha256)
    } else {
      assert.deepEqual(runtime, [])
      const executable = new Set()
      list({
        file: archive,
        sync: true,
        onReadEntry(entry) {
          if (entry.type === "File" && (entry.mode & 0o111) === 0o111) executable.add(entry.path)
        },
      })
      for (const [ix, arch] of ["x64", "arm64"].entries()) {
        const item = json(
          path.join(repo, "native/bubblewrap", ix ? "manifest-arm64.json" : "manifest.json"),
        )
        assert.equal(item.architecture, arch)
        const native = "native/bubblewrap/" + item.file
        assert.ok(executable.has("yunzai-guard/" + native), "missing bubblewrap executable bits")
        const image = member(archive, native)
        elf(image, ix ? 183 : 62)
        assert.equal(sha(image), item.sha256)
        const helper = identity.artifacts.find(
          item => item.platform === "linux" && item.architecture === arch,
        )
        const helperFile = "native/process-identity/" + helper.file
        assert.ok(
          executable.has("yunzai-guard/" + helperFile),
          "missing Linux identity executable bits",
        )
        const helperImage = member(archive, helperFile)
        elf(helperImage, ix ? 183 : 62)
        assert.equal(sha(helperImage), helper.sha256)
      }
    }
  }
  return receipt
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [output, proof] = process.argv.slice(2)
  assert.ok(output && proof, "verify-release-assets.mjs <directory> <new-proof-file>")
  const version = releaseVersion()
  const receipt = await verifyReleaseAssets(path.resolve(output), version)
  const payload = JSON.stringify({ version, receipt })
  fs.writeFileSync(path.resolve(proof), payload + "\n", { flag: "wx" })
  console.log(payload)
}
