import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import test from "node:test"

const here = fileURLToPath(import.meta.url)
const version = "24.22.1"
const sha256 = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex")
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const [mode, input, pkgArg] = process.argv.slice(2)
const workerMode = mode === "--owned-broker-session"
const pkg = fs.realpathSync.native(workerMode ? pkgArg : process.env.GUARD_BOUNDARY_PACKAGE_ROOT)
const supported = {
  x64: [0x8664, "d702daa815eabbff763c7d3808e235cf031cf2ca70211b56847bc72f51e240e5"],
  arm64: [0xaa64, "8bea91dc437fe01e7d92ef0efc6c9eaf654369aaba9b2d3e9841552ea7b95a00"],
}
assert.equal(process.platform, "win32")
assert.ok(Object.hasOwn(supported, process.arch))
assert.equal(path.basename(pkg), "yunzai-guard")
assert.equal(fs.existsSync(path.join(pkg, "node_modules")), false)
const [machine, pinned] = supported[process.arch]
const exe = path.join(pkg, "runtime", "node-v" + version + "-win-" + process.arch, "node.exe")
assert.equal(fs.realpathSync.native(exe), fs.realpathSync.native(process.execPath))
assert.equal(process.version, "v" + version)
assert.equal(sha256(exe), pinned)
const pe = fs.readFileSync(exe)
assert.equal(pe.readUInt16LE(0), 0x5a4d)
const header = pe.readUInt32LE(0x3c)
assert.equal(pe.readUInt32LE(header), 0x4550)
assert.equal(pe.readUInt16LE(header + 4), machine)

const cleanEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(?:NODE_OPTIONS|NODE_PATH|PM2_.+|pm_id|NODE_APP_INSTANCE|YUNZAI_GUARD_.+)$/i.test(key),
    ),
  )
const temp = fs.realpathSync.native(os.tmpdir())
const powershell = path.join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32/WindowsPowerShell/v1.0/powershell.exe",
)
async function until(fn, label, ms = 12000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() >= end) throw new Error(label)
    await sleep(20)
  }
}
async function deadline(promise, label, ms) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
function ownRoot(t, name) {
  const root = fs.mkdtempSync(path.join(temp, "guard-boundary-" + name + "-"))
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(root)), temp)
    assert.match(path.basename(root), /^guard-boundary-[a-z]+-[A-Za-z0-9]+$/)
    const active = path.join(root, "data/yunzai-guard/windows-sandbox-active.json")
    const control = path.join(root, "data/yunzai-guard/control.json")
    // Never recursively remove an unresolved fixture session or actively owned project.
    if (fs.existsSync(active) || fs.existsSync(control)) return
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  return root
}
function monitor(child) {
  const exit = once(child, "exit")
  void exit.catch(() => {})
  return exit
}
const diag = (t, record) => t.diagnostic("BOUNDARY: " + JSON.stringify(record))
const read = file => JSON.parse(fs.readFileSync(file, "utf8"))
const importPackage = name => import(pathToFileURL(path.join(pkg, "dist", name)).href)
function startSandbox(spawnWindowsSandbox, project) {
  return spawnWindowsSandbox(
    project,
    { shutdownTimeout: 1000, sandbox: { network: "none", writablePaths: ["plugins/fixture"] } },
    {
      executable: exe,
      args: [path.join(project, "probe.cjs")],
      env: cleanEnv(),
      forwardOutput: false,
    },
  )
}

if (workerMode) {
  // Only this process owns this direct ChildProcess. Exiting immediately prevents JS cleanup
  // in the driver, so the ordinary broker must leave an authentic recovery journal.
  assert.equal(path.dirname(fs.realpathSync.native(input)), temp)
  assert.match(path.basename(input), /^guard-boundary-broker-[A-Za-z0-9]+$/)
  const { spawnWindowsSandbox } = await importPackage("sandbox/windows.js")
  const broker = startSandbox(spawnWindowsSandbox, input)
  broker.on("error", () => {
    process.exitCode = 2
  })
  broker.once("sandbox-ready", frame => {
    if (!frame.appContainer || frame.job !== "kill-on-close-no-breakaway") return
    process.send({ ready: true, ownedPid: broker.pid }, error => {
      if (error || !broker.kill("SIGKILL")) process.exit(92)
      process.exit(91)
    })
  })
} else {
  const output = fs.realpathSync.native(process.env.GUARD_BOUNDARY_ASSETS)
  const { assetName, checksumFor, stageRelease, swapPackage, workPaths } =
    await importPackage("update/install.js")
  const { M } = await importPackage("shared/messages.js")
  const current = read(path.join(pkg, "package.json")).version
  const previous = "0.0.0"
  const sums = "SHA256SUMS.txt"
  const name = assetName(current)
  const zip = path.join(output, name)
  const length = fs.statSync(zip).size
  const sha = checksumFor(fs.readFileSync(path.join(output, sums), "utf8"), name)
  assert.equal(sha256(zip), sha)
  const head = fs.readFileSync(zip).subarray(0, 262144)
  assert.ok(head.length < length)
  const oldManifest = '{"name":"yunzai-guard","version":"0.0.0"}'
  const oldData = "synthetic-user-settings"

  async function withArchive(hold, callback) {
    const server = http.createServer((request, reply) => {
      if (request.url === "/" + sums) return reply.end(sha + "  " + name + "\n")
      if (request.url !== "/" + name) return reply.writeHead(404).end()
      reply.writeHead(200, { "Content-Length": length })
      if (hold) reply.write(head)
      else
        fs.createReadStream(zip)
          .on("error", error => reply.destroy(error))
          .pipe(reply)
    })
    server.listen(0, "127.0.0.1")
    try {
      await deadline(once(server, "listening"), "own archive listener timed out", 3000)
      const url = "http://127.0.0.1:" + server.address().port
      return await callback({
        tag: "v" + current,
        version: current,
        name: current,
        url,
        notes: "",
        publishedAt: "",
        assets: [name, sums].map(n => ({ name: n, url: url + "/" + n, size: 0 })),
      })
    } finally {
      if (server.listening) {
        const closed = once(server, "close")
        server.close()
        server.closeAllConnections()
        await closed
      }
    }
  }

  test(
    "owned download interruption and real NTFS promotion rollback",
    { timeout: 42000 },
    async t => {
      const project = ownRoot(t, "update")
      const locked = path.join(project, "dist/held.txt")
      fs.mkdirSync(path.dirname(locked))
      fs.writeFileSync(locked, "old-business-bytes")
      fs.writeFileSync(path.join(project, "index.js"), "old-entry")
      fs.writeFileSync(path.join(project, "package.json"), oldManifest)
      fs.writeFileSync(path.join(project, "user.fixture"), oldData)
      const unchanged = (checkHeld = true) => {
        assert.equal(fs.readFileSync(path.join(project, "index.js"), "utf8"), "old-entry")
        assert.equal(fs.readFileSync(path.join(project, "package.json"), "utf8"), oldManifest)
        assert.equal(fs.readFileSync(path.join(project, "user.fixture"), "utf8"), oldData)
        assert.equal(fs.existsSync(path.join(project, "dist/launcher.js")), false)
        if (checkHeld) assert.equal(fs.readFileSync(locked, "utf8"), "old-business-bytes")
      }
      const partial = path.join(workPaths(project).download, name)
      await withArchive(true, async release => {
        const child = spawn(
          exe,
          [
            "--input-type=module",
            "-e",
            "const {stageRelease}=await import(process.env.OWN_MODULE);await stageRelease(JSON.parse(process.env.OWN_RELEASE),process.env.OWN_TARGET,'0.0.0')",
          ],
          {
            windowsHide: true,
            stdio: "ignore",
            env: {
              ...cleanEnv(),
              OWN_MODULE: pathToFileURL(path.join(pkg, "dist/update/install.js")).href,
              OWN_RELEASE: JSON.stringify(release),
              OWN_TARGET: project,
            },
          },
        )
        const exited = monitor(child)
        try {
          await until(
            () => {
              const size = fs.statSync(partial, { throwIfNoEntry: false })?.size
              return size > 0 && size < length
            },
            "owned download did not reach a partial file",
            8000,
          )
          assert.equal(child.kill("SIGKILL"), true)
          assert.notEqual((await deadline(exited, "owned updater did not exit", 5000))[0], 0)
        } finally {
          if (child.exitCode === null && child.signalCode === null && child.pid)
            child.kill("SIGKILL")
        }
      })
      assert.ok(fs.statSync(partial).size < length)
      unchanged()
      const staged = await withArchive(false, release => stageRelease(release, project, previous))
      assert.equal(fs.statSync(partial).size, length)
      unchanged()
      const locker = spawn(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$ErrorActionPreference='Stop';$h=[IO.File]::Open($env:OWN_FIXTURE_FILE,'Open','Read','None');try{[Console]::WriteLine('held');[Console]::Out.Flush();[void][Console]::ReadLine()}finally{$h.Dispose()}",
        ],
        {
          windowsHide: true,
          stdio: ["pipe", "pipe", "ignore"],
          env: { ...cleanEnv(), OWN_FIXTURE_FILE: locked },
        },
      )
      const lockExit = monitor(locker)
      let lockReady = ""
      locker.stdout.on("data", b => {
        lockReady = (lockReady + b).slice(-100)
      })
      locker.stdin.on("error", () => {})
      try {
        await until(() => lockReady.trim() === "held", "owned NTFS lock not established", 6000)
        assert.throws(
          () => swapPackage(staged, project),
          error => error.message.startsWith(M.update.swapFailed("").trim()),
        )
        assert.equal(
          fs.existsSync(path.join(staged.directory, "index.js")),
          false,
          "first component had really moved",
        )
        assert.equal(fs.existsSync(locked), true)
        unchanged(false)
      } finally {
        if (locker.exitCode === null) locker.stdin.end("release\n")
        try {
          await deadline(lockExit, "owned NTFS lock holder did not exit", 5000)
        } catch (error) {
          if (locker.exitCode === null && locker.pid) locker.kill("SIGKILL")
          throw error
        }
      }
      unchanged()
      diag(t, {
        case: "offline",
        terminatedPartialTransfer: true,
        retryClearedPartial: true,
        realNTFSLock: true,
        firstReplacementRolledBack: true,
        userBytesPreserved: true,
      })
    },
  )

  function query(identity, command, split = false) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: "127.0.0.1", port: identity.port })
      const request = JSON.stringify({ token: identity.token, command }) + "\n"
      let first = "",
        finished = false,
        timer
      const finish = (err, result) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        socket.destroy()
        if (err) reject(err)
        else resolve(result)
      }
      socket.once("connect", () => {
        if (!split) socket.write(request)
        else {
          socket.write(request.slice(0, 12))
          timer = setTimeout(() => {
            if (!finished) socket.write(request.slice(12))
          }, 5)
        }
      })
      socket.on("error", error => finish(error))
      socket.on("end", () => finish(new Error("owned control closed")))
      socket.setTimeout(2500, () => finish(new Error("owned control timed out")))
      socket.on("data", bytes => {
        first += bytes.toString()
        if (!first.includes("\n")) return
        try {
          finish(null, JSON.parse(first.split("\n")[0]))
        } catch (error) {
          finish(error)
        }
      })
    })
  }

  test(
    "packed manager concurrency, fragmented requests and disconnect",
    { timeout: 45000 },
    async t => {
      const project = ownRoot(t, "manager")
      const dir = path.join(project, "data/yunzai-guard")
      const control = path.join(dir, "control.json")
      const lifecycle = path.join(project, "owned.ndjson")
      const workers = () => fs.readFileSync(lifecycle, "utf8").trim().split("\n").map(JSON.parse)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, "panel.json"), '{"enabled":false}')
      fs.writeFileSync(
        path.join(dir, "settings.json"),
        '{"shutdownTimeout":5000,"startupTimeout":10000,"update":{"check":false}}',
      )
      fs.writeFileSync(path.join(project, "package.json"), '{"type":"module"}')
      fs.writeFileSync(path.join(project, "user.fixture"), oldData)
      fs.writeFileSync(
        path.join(project, "app.js"),
        [
          'import fs from "node:fs"',
          'import {EventEmitter} from "node:events"',
          'const mark=event=>fs.appendFileSync("owned.ndjson",JSON.stringify({event,pid:process.pid,exe:process.execPath})+"\\n")',
          "const b=new EventEmitter();b.em=()=>{};b.prepareEvent=()=>{};b.redisExit=async()=>{}",
          'b.exitEvent=async()=>{mark("clean");await new Promise(r=>setTimeout(r,125))}',
          'globalThis.Bot=b;mark("start");setTimeout(()=>b.emit("online"),100);setInterval(()=>{},250)',
        ].join("\n"),
      )
      const processes = []
      async function launch() {
        const child = spawn(exe, [path.join(pkg, "dist/launcher.js")], {
          cwd: project,
          env: cleanEnv(),
          windowsHide: true,
          stdio: ["ignore", "ignore", "ignore", "ipc"],
        })
        const exited = monitor(child)
        const messages = []
        processes.push({ child, exited })
        child.on("message", message => messages.push(message))
        await until(
          () => messages.includes("ready") && fs.existsSync(control),
          "own packaged manager did not become ready",
        )
        assert.equal(messages.filter(m => m === "ready").length, 1)
        return { child, exited, connection: read(control) }
      }
      try {
        const a = await launch()
        const initial = await query(a.connection, "status")
        assert.equal(initial.phase, "online")
        assert.equal(initial.hostPid, a.child.pid)
        assert.equal(initial.update.enabled, false)
        let requests = 0
        for (let batch = 0; batch < 8; batch++) {
          const replies = await Promise.all(
            Array.from({ length: 16 }, (_, i) => query(a.connection, "status", i % 2 === 0)),
          )
          for (const row of replies) {
            assert.equal(row.phase, "online")
            assert.equal(row.workerPid, initial.workerPid)
            assert.equal(row.generation, initial.generation)
            requests++
          }
        }
        const stops = Array.from({ length: 8 }, () => query(a.connection, "stop"))
        const settled = Promise.allSettled(stops)
        await Promise.any(stops)
        const ipc = await Promise.all(
          Array.from(
            { length: 4 },
            () =>
              new Promise(resolve => {
                a.child.send("shutdown", error => resolve(error == null))
              }),
          ),
        )
        if (a.child.connected) a.child.disconnect()
        assert.ok(ipc.some(Boolean) || !a.child.connected)
        assert.ok((await settled).some(row => row.status === "fulfilled"))
        assert.deepEqual(await deadline(a.exited, "competing stops did not finish", 10000), [
          0,
          null,
        ])
        assert.equal(fs.existsSync(control), false)
        assert.deepEqual(
          workers().map(row => [row.event, row.pid]),
          [
            ["start", initial.workerPid],
            ["clean", initial.workerPid],
          ],
        )
        const b = await launch()
        const next = await query(b.connection, "status")
        assert.notEqual(next.workerPid, initial.workerPid)
        b.child.disconnect()
        assert.deepEqual(
          await deadline(b.exited, "owned manager disconnect did not finish", 10000),
          [0, null],
        )
        assert.equal(fs.existsSync(control), false)
        assert.deepEqual(
          workers().map(row => [row.event, row.pid]),
          [
            ["start", initial.workerPid],
            ["clean", initial.workerPid],
            ["start", next.workerPid],
            ["clean", next.workerPid],
          ],
        )
        for (const row of workers())
          assert.equal(fs.realpathSync.native(row.exe), fs.realpathSync.native(exe))
        assert.equal(fs.readFileSync(path.join(project, "user.fixture"), "utf8"), oldData)
        diag(t, {
          case: "manager",
          authenticatedStatus: requests,
          fragmentedRequests: requests / 2,
          gracefulWorkers: 2,
          activeStateCleared: true,
        })
      } finally {
        for (const { child, exited } of processes) {
          if (child.exitCode !== null || child.signalCode !== null) continue
          if (child.connected) child.send("shutdown", () => {})
          try {
            await deadline(exited, "own manager cleanup timed out", 3500)
          } catch {
            if (child.exitCode === null && child.signalCode === null && child.pid)
              child.kill("SIGKILL")
            await deadline(exited, "own manager forced cleanup timed out", 3500)
          }
        }
      }
    },
  )

  test(
    "real broker crash journal is recovered through the next boxed launch",
    { timeout: 38000 },
    async t => {
      const project = ownRoot(t, "broker")
      fs.mkdirSync(path.join(project, "plugins/fixture"), { recursive: true })
      const entry = path.join(project, "probe.cjs")
      fs.writeFileSync(entry, "setInterval(()=>{},250)")
      const sentinel = path.join(project, "plugins/fixture/user.fixture")
      fs.writeFileSync(sentinel, oldData)
      const seed = sha256(entry)
      const driver = spawn(exe, [here, "--owned-broker-session", project, pkg], {
        cwd: project,
        env: cleanEnv(),
        windowsHide: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      })
      const exited = monitor(driver)
      let prepared
      driver.on("message", receipt => {
        prepared = receipt
      })
      try {
        assert.deepEqual(await deadline(exited, "own broker crash driver did not finish", 12000), [
          91,
          null,
        ])
        assert.equal(prepared?.ready, true)
      } finally {
        if (driver.exitCode === null && driver.signalCode === null && driver.pid)
          driver.kill("SIGKILL")
      }
      const active = path.join(project, "data/yunzai-guard/windows-sandbox-active.json")
      const old = read(active)
      assert.equal(old.root, fs.realpathSync.native(project))
      assert.equal(path.dirname(old.session), temp)
      assert.match(path.basename(old.session), /^yunzai-guard-windows-[A-Za-z0-9-]+$/)
      const journal = read(path.join(old.session, "journal.json"))
      assert.equal(journal.projectRoot, old.root)
      assert.equal(journal.brokerPid, prepared.ownedPid)
      assert.match(journal.brokerCreated, /^\d+$/)
      // Read only the exact process associated with our own receipt, never send a PID-based signal.
      const stopped = spawnSync(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$ErrorActionPreference='Stop';$p=Get-Process -Id ([int]$env:OWN_BROKER) -ErrorAction SilentlyContinue;if($p -and $p.StartTime.ToUniversalTime().Ticks.ToString() -eq $env:OWN_BIRTH){exit 3};exit 0",
        ],
        {
          windowsHide: true,
          stdio: "ignore",
          timeout: 4500,
          env: {
            ...cleanEnv(),
            OWN_BROKER: String(prepared.ownedPid),
            OWN_BIRTH: journal.brokerCreated,
          },
        },
      )
      assert.equal(stopped.status, 0, "the owned original broker must have really exited")
      const { spawnWindowsSandbox } = await importPackage("sandbox/windows.js")
      const next = startSandbox(spawnWindowsSandbox, project)
      try {
        const [ready] = await deadline(
          once(next, "sandbox-ready"),
          "recovered own AppContainer did not become ready",
          9000,
        )
        assert.equal(ready.appContainer, true)
        assert.equal(fs.existsSync(old.session), false)
        assert.notEqual(next.sandboxSession, old.session)
        assert.equal(read(active).session, next.sandboxSession)
      } finally {
        await next.sandboxDispose()
      }
      assert.equal(fs.existsSync(next.sandboxSession), false)
      assert.equal(fs.existsSync(active), false)
      assert.equal(sha256(entry), seed)
      assert.equal(fs.readFileSync(sentinel, "utf8"), oldData)
      diag(t, {
        case: "broker",
        originalJournalRetained: true,
        actualProcessExit: true,
        normalRelaunchRecovery: true,
        bothSessionsClean: true,
        userBytesPreserved: true,
      })
    },
  )
}
