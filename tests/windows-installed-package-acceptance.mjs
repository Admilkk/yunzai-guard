import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { windowsNodeProfiles, bundledNode } from "../dist/dependencies/node.js"
import { assetName, checksumFor, stageRelease, swapPackage } from "../dist/update/install.js"

const [out, arch] = process.argv.slice(2)
assert.equal(process.platform, "win32")
assert.ok(arch === "arm64" || arch === "x64")
assert.equal(process.arch, arch, "the local updater must run on the target architecture")
const version = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version
const archive = assetName(version)
assert.equal(archive, "yunzai-guard-v" + version + "-win-" + arch + ".zip")
const sums = "SHA256SUMS.txt"
const sumsPath = path.join(out, sums)
const zip = path.join(out, archive)
const profile = windowsNodeProfiles[arch]
const expectedMachine = arch === "arm64" ? 0xaa64 : 0x8664
const other = arch === "arm64" ? "x64" : "arm64"
const otherArchive = assetName(version, "win32", other)
const sha = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex")
const archiveHash = sha(zip)
assert.equal(archiveHash, checksumFor(fs.readFileSync(sumsPath, "utf8"), archive))

function assertMachine(file) {
  const image = fs.readFileSync(file)
  assert.equal(image.readUInt16LE(0), 0x5a4d)
  const offset = image.readUInt32LE(0x3c)
  assert.equal(image.readUInt32LE(offset), 0x4550)
  assert.equal(image.readUInt16LE(offset + 4), expectedMachine)
}

const temp = fs.realpathSync.native(os.tmpdir())
const install = fs.mkdtempSync(path.join(temp, "guard-installed-package-"))
const configFile = path.join(install, "keep-user-data.txt")
const packageFile = path.join(install, "package.json")
const oldVersion = "0.0.0"
fs.writeFileSync(configFile, "untouched")
fs.writeFileSync(packageFile, JSON.stringify({ name: "yunzai-guard", version: oldVersion }))
const requested = []
const server = http.createServer((request, response) => {
  const name = request.url.slice(1)
  requested.push(name)
  const file = name === sums ? sumsPath : name === archive ? zip : undefined
  if (!file) return response.writeHead(404).end()
  response.writeHead(200, { "Content-Length": fs.statSync(file).size })
  fs.createReadStream(file)
    .on("error", error => response.destroy(error))
    .pipe(response)
})
let swap
try {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const base = "http://127.0.0.1:" + server.address().port
  const staged = await stageRelease(
    {
      tag: "v" + version,
      version,
      name: version,
      url: base,
      notes: "",
      publishedAt: "",
      assets: [otherArchive, archive, sums].map(name => ({
        name,
        url: base + "/" + name,
        size: 0,
      })),
    },
    install,
    oldVersion,
  )
  assert.deepEqual(
    requested,
    [sums, archive],
    "the updater must not request the other architecture",
  )
  server.close()
  await once(server, "close")
  swap = swapPackage(staged, install)
  assert.equal(JSON.parse(fs.readFileSync(packageFile, "utf8")).version, version)
  assert.equal(fs.existsSync(path.join(install, "node_modules")), false)
  assert.equal(fs.existsSync(bundledNode(install, other)), false)
  const exe = bundledNode(install, arch)
  assertMachine(exe)
  assert.equal(sha(exe), profile.sha256)
  assert.equal(sha(exe), sha(path.join(out, "node-v" + profile.version + "-win-" + arch + ".exe")))
  const bundle = path.join(install, "native", "process-identity")
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, "manifest.json"), "utf8"))
  const artifact = manifest.artifacts.find(
    row => row.platform === "win32" && row.architecture === arch,
  )
  assert.equal(artifact?.file, "bin/win32-" + arch + "/process-identity.exe")
  const native = path.join(bundle, artifact.file)
  assertMachine(native)
  assert.equal(sha(native), artifact.sha256)

  const env = { ...process.env }
  for (const key of Object.keys(env))
    if (
      /^YUNZAI_GUARD_/i.test(key) ||
      /^(NODE_PATH|NODE_OPTIONS|PM2_.+|pm_id|NODE_APP_INSTANCE)$/i.test(key)
    )
      delete env[key]
  env.GUARD_TEST_SIGNALS_PACKAGE_ROOT = install
  const smoke = spawnSync(
    exe,
    [
      "--test",
      "--test-reporter=tap",
      "--test-name-pattern",
      "^manager IPC ready follows core online and Windows-compatible shutdown message runs cleanup$",
      fileURLToPath(new URL("./environment-signals.test.mjs", import.meta.url)),
    ],
    { cwd: install, env, windowsHide: true, encoding: "utf8", timeout: 110000 },
  )
  process.stdout.write(smoke.stdout ?? "")
  process.stderr.write(smoke.stderr ?? "")
  if (smoke.error) throw smoke.error
  assert.equal(smoke.status, 0, "the installed packaged launcher failed its real lifecycle test")
  assert.match(smoke.stdout, /^# pass 1\r?$/m)
  assert.match(smoke.stdout, /^# skipped 0\r?$/m)

  swap.rollback()
  swap = undefined
  assert.equal(JSON.parse(fs.readFileSync(packageFile, "utf8")).version, oldVersion)
  assert.equal(fs.existsSync(exe), false)
  assert.equal(fs.existsSync(path.join(install, "dist", "launcher.js")), false)
  assert.equal(fs.readFileSync(configFile, "utf8"), "untouched")
  console.log(
    JSON.stringify({
      arch,
      archive,
      archiveHash,
      nodeHash: profile.sha256,
      helperHash: artifact.sha256,
      lifecycle: "passed",
      offlineRollback: "passed",
    }),
  )
} finally {
  if (server.listening) {
    server.close()
    server.closeAllConnections()
  }
  swap?.rollback()
  assert.equal(path.dirname(fs.realpathSync.native(install)), temp)
  assert.match(path.basename(install), /^guard-installed-package-[A-Za-z0-9]+$/)
  fs.rmSync(install, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
