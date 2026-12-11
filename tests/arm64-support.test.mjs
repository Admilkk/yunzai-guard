import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import https from "node:https"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { bundledBubblewrap } from "../dist/dependencies/linux-bwrap.js"
import { bundledNode, prepareNode } from "../dist/dependencies/node.js"
import { resolveBundle } from "../dist/native-process/bundle.js"
import { linuxSeccompFilter } from "../dist/sandbox/linux.js"
import { stageRelease } from "../dist/update/install.js"
import { fetchLatestRelease } from "../dist/update/release.js"

const root = fileURLToPath(new URL("../", import.meta.url))
const sha256 = value => createHash("sha256").update(value).digest("hex")
function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-arm64-test-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
function platform(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const old = Object.getOwnPropertyDescriptor(process, name)
    Object.defineProperty(process, name, { ...old, value })
    t.after(() => Object.defineProperty(process, name, old))
  }
}
function copiedBundle(t) {
  const target = temporary(t)
  fs.cpSync(path.join(root, "native/bubblewrap"), path.join(target, "native/bubblewrap"), {
    recursive: true,
  })
  return target
}

test("bundled bubblewrap selects and verifies distinct x64 and ARM64 ELF files", () => {
  for (const [arch, machine] of [
    ["x64", 62],
    ["arm64", 183],
  ]) {
    const file = bundledBubblewrap(root, arch)
    assert.ok(file.endsWith(path.join(`linux-${arch}`, "bwrap")))
    assert.equal(fs.readFileSync(file).readUInt16LE(18), machine)
  }
  assert.throws(() => bundledBubblewrap(root, "arm"), /ARM64/)
})

test("an absent ARM manifest never falls back to the x64 artifact", t => {
  const target = copiedBundle(t)
  fs.unlinkSync(path.join(target, "native/bubblewrap/manifest-arm64.json"))
  assert.throws(() => bundledBubblewrap(target, "arm64"), /ENOENT/)
  assert.ok(bundledBubblewrap(target, "x64"))
})

test("an ARM manifest cannot relabel a correctly hashed x64 binary", t => {
  const target = copiedBundle(t)
  const bundle = path.join(target, "native/bubblewrap")
  const manifestPath = path.join(bundle, "manifest-arm64.json")
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
  const x64 = fs.readFileSync(path.join(bundle, "bin/linux-x64/bwrap"))
  fs.writeFileSync(path.join(bundle, manifest.file), x64)
  manifest.sha256 = sha256(x64)
  manifest.bytes = x64.length
  fs.writeFileSync(manifestPath, JSON.stringify(manifest))
  assert.throws(() => bundledBubblewrap(target, "arm64"))
})

test("ARM bundle metadata, target path and tampered bytes are rejected", t => {
  const target = copiedBundle(t)
  const bundle = path.join(target, "native/bubblewrap")
  const file = path.join(bundle, "manifest-arm64.json")
  const original = JSON.parse(fs.readFileSync(file, "utf8"))
  for (const patch of [
    { architecture: "x64" },
    { file: "bin/linux-x64/bwrap" },
    { format: "elf-dynamic" },
    { version: "0.11.0" },
    { bytes: original.bytes + 1 },
  ]) {
    fs.writeFileSync(file, JSON.stringify({ ...original, ...patch }))
    assert.throws(() => bundledBubblewrap(target, "arm64"))
  }
  fs.writeFileSync(file, JSON.stringify(original))
  fs.appendFileSync(path.join(bundle, original.file), "changed")
  assert.throws(() => bundledBubblewrap(target, "arm64"))
})

test("ARM updates refuse an x64-only release before making a network request", async t => {
  platform(t, { platform: "linux", arch: "arm64" })
  const network = t.mock.method(globalThis, "fetch", () => {
    throw new Error("No download expected")
  })
  const target = temporary(t)
  await assert.rejects(
    stageRelease(
      {
        version: "1.2.3",
        assets: [
          {
            name: "yunzai-guard-v1.2.3-linux-x64.tar.gz",
            url: "https://invalid.example/x64",
            size: 1,
          },
          { name: "SHA256SUMS.txt", url: "https://invalid.example/sums", size: 1 },
        ],
      },
      target,
      "1.2.2",
    ),
    /linux-arm64/,
  )
  assert.equal(network.mock.calls.length, 0)
  assert.deepEqual(fs.readdirSync(target), [])
})

test("release redirect fallback advertises a separate Linux ARM64 asset", async t => {
  t.mock.method(globalThis, "fetch", async url => {
    if (url.startsWith("https://api.github.com/")) throw new Error("API unavailable")
    return new Response(null, {
      status: 302,
      headers: { location: "https://github.com/Admilkk/yunzai-guard/releases/tag/v1.2.3" },
    })
  })
  const result = await fetchLatestRelease("1.2.2")
  assert.ok(
    result.release.assets.some(item => item.name === "yunzai-guard-v1.2.3-linux-arm64.tar.gz"),
  )
  assert.ok(result.release.assets.some(item => item.name === "yunzai-guard-v1.2.3-win-arm64.zip"))
})

test("native Windows ARM64 update refuses an x64-only release before download", async t => {
  platform(t, { platform: "win32", arch: "arm64" })
  const network = t.mock.method(globalThis, "fetch", () => {
    throw new Error("No download expected")
  })
  const target = temporary(t)
  await assert.rejects(
    stageRelease(
      {
        version: "1.2.3",
        assets: [
          { name: "yunzai-guard-v1.2.3-win-x64.zip", url: "https://invalid.example/x64", size: 1 },
          { name: "SHA256SUMS.txt", url: "https://invalid.example/sums", size: 1 },
        ],
      },
      target,
      "1.2.2",
    ),
    /win-arm64/,
  )
  assert.equal(network.mock.calls.length, 0)
  assert.deepEqual(fs.readdirSync(target), [])
})

test("ARM64 native identity selects its ELF and refuses an x64 replacement", t => {
  platform(t, { platform: "linux", arch: "arm64" })
  const source = path.join(root, "native/process-identity")
  const bundle = temporary(t)
  fs.cpSync(source, bundle, { recursive: true })
  const file = resolveBundle({ bundleRoot: bundle }).executable
  assert.equal(file, path.join(bundle, "bin/linux-arm64/process-identity"))
  assert.equal(fs.readFileSync(file).readUInt16LE(18), 183)
  const x64 = fs.readFileSync(path.join(bundle, "bin/linux-x64/process-identity"))
  const manifestFile = path.join(bundle, "manifest.json")
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"))
  const arm64 = manifest.artifacts.find(
    item => item.platform === "linux" && item.architecture === "arm64",
  )
  fs.writeFileSync(file, x64)
  arm64.sha256 = sha256(x64)
  arm64.bytes = x64.length
  fs.writeFileSync(manifestFile, JSON.stringify(manifest))
  assert.throws(
    () => resolveBundle({ bundleRoot: bundle }),
    error => error.code === "UNSUPPORTED_PLATFORM_OR_ARCH",
  )
  manifest.artifacts = manifest.artifacts.filter(item => item !== arm64)
  fs.writeFileSync(manifestFile, JSON.stringify(manifest))
  assert.throws(
    () => resolveBundle({ bundleRoot: bundle }),
    error => error.code === "UNSUPPORTED_PLATFORM_OR_ARCH",
  )
})

test("32-bit Windows runtime remains fail-closed", async t => {
  platform(t, { platform: "win32", arch: "arm" })
  const download = t.mock.method(https, "get", () => {
    throw new Error("No download expected")
  })
  await assert.rejects(prepareNode(temporary(t)), /Windows x64/)
  assert.equal(download.mock.calls.length, 0)
})

test("Windows ARM64 identity uses its own PE and refuses a relabelled x64 image", t => {
  platform(t, { platform: "win32", arch: "arm64" })
  const original = path.join(root, "native/process-identity")
  const first = resolveBundle({ bundleRoot: original }).executable
  assert.equal(path.basename(path.dirname(first)), "win32-arm64")
  const temporaryBundle = path.join(temporary(t), "bundle")
  fs.cpSync(original, temporaryBundle, { recursive: true })
  const manifestFile = path.join(temporaryBundle, "manifest.json")
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"))
  const arm = manifest.artifacts.find(
    item => item.platform === "win32" && item.architecture === "arm64",
  )
  const x86 = manifest.artifacts.find(
    item => item.platform === "win32" && item.architecture === "x64",
  )
  fs.copyFileSync(path.join(temporaryBundle, x86.file), path.join(temporaryBundle, arm.file))
  arm.sha256 = x86.sha256
  arm.bytes = x86.bytes
  fs.writeFileSync(manifestFile, JSON.stringify(manifest))
  assert.throws(() => resolveBundle({ bundleRoot: temporaryBundle }), {
    code: "UNSUPPORTED_NODE_PROFILE",
  })
})

test("an unreadable Windows ARM64 runtime never falls back to the x64 path or a download", async t => {
  const repository = temporary(t)
  platform(t, {
    platform: "win32",
    arch: "arm64",
    execPath: path.join(repository, "unqualified.exe"),
  })
  const native = bundledNode(repository, "arm64")
  assert.notEqual(native, bundledNode(repository, "x64"))
  fs.mkdirSync(path.dirname(native), { recursive: true })
  fs.writeFileSync(native, "not the qualified ARM64 Node")
  const request = t.mock.method(https, "get", () => {
    throw new Error("Unexpected download")
  })
  await assert.rejects(prepareNode(repository))
  assert.equal(request.mock.calls.length, 0)
})

// Interpret only the small cBPF vocabulary emitted by linuxSeccompFilter.
// This validates generated instructions, not the host kernel's seccomp implementation.
function verdict(program, arch, syscall, flags = 0) {
  const data = Buffer.alloc(64)
  data.writeUInt32LE(syscall, 0)
  data.writeUInt32LE(arch, 4)
  data.writeUInt32LE(flags, 16)
  let accumulator = 0
  for (let at = 0; at < program.length / 8; at++) {
    const code = program.readUInt16LE(at * 8),
      jt = program[at * 8 + 2],
      jf = program[at * 8 + 3],
      k = program.readUInt32LE(at * 8 + 4)
    if (code === 0x20) accumulator = data.readUInt32LE(k)
    else if (code === 0x15) at += accumulator === k ? jt : jf
    else if (code === 0x35) at += accumulator >= k ? jt : jf
    else if (code === 0x45) at += (accumulator & k) !== 0 ? jt : jf
    else if (code === 0x06) return k
    else throw new Error(`Unexpected BPF opcode ${code}`)
  }
  throw new Error("Missing seccomp verdict")
}

test("ARM64 seccomp validates ABI, isolation syscalls and network-denial variant", () => {
  const normal = linuxSeccompFilter("arm64"),
    offline = linuxSeccompFilter("arm64", true)
  const arm = 0xc00000b7,
    allow = 0x7fff0000,
    denied = 0x00050001
  assert.equal(verdict(normal, 0xc000003e, 172), 0x80000000)
  assert.equal(verdict(normal, arm, 172), allow) // getpid
  assert.equal(verdict(normal, arm, 117), denied) // ptrace
  assert.equal(verdict(normal, arm, 220, 0x100), allow) // ordinary clone
  assert.equal(verdict(normal, arm, 220, 0x10000000), denied) // new user namespace
  assert.equal(verdict(normal, arm, 435), 0x00050026) // clone3 returns ENOSYS
  for (const nr of [203, 206, 211, 269]) {
    assert.equal(verdict(normal, arm, nr), allow)
    assert.equal(verdict(offline, arm, nr), denied)
  }
  for (const nr of [425, 426, 427]) assert.equal(verdict(offline, arm, nr), denied)
})
