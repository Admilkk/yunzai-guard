import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { randomBytes, randomInt } from "node:crypto"
import { once } from "node:events"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { createInterface } from "node:readline"
import test from "node:test"
import { pathToFileURL } from "node:url"

assert.equal(process.platform, "win32")
const dist = process.env.GUARD_BOUNDARY_PACKAGE_ROOT
  ? pathToFileURL(path.join(process.env.GUARD_BOUNDARY_PACKAGE_ROOT, "dist") + path.sep)
  : new URL("../dist/", import.meta.url)
const { acquireProjectLock, excludedPortRanges, onlyNonListeningConnections } = await import(
  new URL("host/lock.js", dist)
)
const { sampleUsage, UsageWatch } = await import(new URL("host/usage.js", dist))
const { readWindowsTcpTable } = await import(new URL("host/windows-tcp.js", dist))
const system = path.join(process.env.SystemRoot || "C:\\Windows", "System32")

const error = code => Object.assign(new Error("owned test bind refusal"), { code })
const diag = (t, value) => t.diagnostic("TCP: " + JSON.stringify(value))
const errCode = e =>
  typeof e?.code === "string" && /^[A-Z][A-Z0-9_]{0,31}$/.test(e.code) ? e.code : "UNKNOWN"
async function stage(t, phase, operation) {
  try {
    return await operation()
  } catch (e) {
    diag(t, { phase, error: errCode(e) })
    throw e
  }
}
const close = server => new Promise(resolve => server.close(resolve))
async function listen(t, host) {
  const accepted = new Set()
  const server = net.createServer(socket => {
    accepted.add(socket)
    socket.once("close", () => accepted.delete(socket))
    socket.on("error", () => {})
  })
  server.listen({ host, port: 0, exclusive: true })
  await once(server, "listening")
  t.after(async () => {
    for (const socket of accepted) socket.destroy()
    await close(server)
  })
  return server.address().port
}

async function child(t, executable, args) {
  const owned = spawn(executable, args, {
    env: { ...process.env, NODE_OPTIONS: "", NODE_PATH: "" },
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  })
  const exited = once(owned, "close")
  void exited.catch(() => {})
  owned.stdin.on("error", () => {})
  t.after(async () => {
    owned.stdin.end()
    const guard = setTimeout(() => owned.kill(), 2000)
    try {
      await exited
    } finally {
      clearTimeout(guard)
    }
  })
  const lines = createInterface({ input: owned.stdout })
  let timer
  try {
    const value = await Promise.race([
      once(lines, "line").then(([line]) => line),
      exited.then(() => {
        throw new Error("Owned socket fixture exited before it was ready")
      }),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Owned socket fixture did not become ready")),
          6000,
        )
      }),
    ])
    return { pid: owned.pid, value }
  } finally {
    lines.close()
    clearTimeout(timer)
  }
}

test(
  "real Windows IPv4 and IPv6 loopback connections and child resources are sampled",
  { timeout: 35000 },
  async t => {
    const four = await listen(t, "127.0.0.1")
    const six = await listen(t, "::1")
    const { pid, value } = await child(t, process.execPath, [
      "-e",
      [
        "const {connect}=require('node:net');",
        "const {once}=require('node:events');",
        "const clients=[connect(+process.argv[1],'127.0.0.1'),connect(+process.argv[2],'::1')];",
        "Promise.all(clients.map(s=>once(s,'connect'))).then(()=>console.log('ready'));",
        "process.stdin.resume(); process.stdin.once('end',()=>clients.forEach(s=>s.destroy()));",
      ].join(""),
      String(four),
      String(six),
    ])
    assert.equal(value, "ready")
    const start = performance.now()
    const rows = (await readWindowsTcpTable()).filter(
      row => row.owner === pid && row.state === "Established",
    )
    const queryMs = Math.round(performance.now() - start)
    assert.ok(rows.some(row => row.remote === "127.0.0.1" && row.remotePort === four))
    assert.ok(rows.some(row => row.remote === "::1" && row.remotePort === six))
    const usage = await sampleUsage(pid)
    assert.ok(
      usage && usage.processes >= 1 && usage.loopback === 2,
      JSON.stringify({ sample: !!usage, processes: usage?.processes, loopback: usage?.loopback }),
    )
    assert.ok(usage.rssBytes > 0 && usage.readBytes > 0 && usage.writeBytes > 0)
    assert.ok(usage.cpuSeconds >= 0)
    assert.deepEqual(usage.remote, [])
    let points = 0,
      observed = 0
    const watch = new UsageWatch(
      pid,
      () => observed++,
      sample => {
        if (sample.loopback === 2) points++
      },
    )
    assert.equal((await watch.sample())?.loopback, 2)
    assert.equal(points, 1)
    assert.equal(observed, 0)
    t.diagnostic(
      "TCP: " + JSON.stringify({ queryMs, loopback: usage.loopback, resourceSample: true }),
    )
  },
)

async function socket(t, destination) {
  const raw = await stage(t, "readExcludedRanges", () =>
    execFileSync(
      path.join(system, "netsh.exe"),
      ["interface", "ipv4", "show", "excludedportrange", "protocol=tcp"],
      { encoding: "utf8", windowsHide: true, timeout: 5000, maxBuffer: 65536 },
    ),
  )
  const excluded = await stage(t, "parseExcludedRanges", () => excludedPortRanges(raw))
  // Windows may allocate only from a narrow dynamic range outside the Guard range.
  // Reserve one of a bounded set of explicit localhost candidates instead.
  const offset = randomInt(20000)
  const candidates = Array.from(
    { length: 40 },
    (_, i) => 40000 + ((offset + i * 431) % 20000),
  ).filter(port => !excluded.some(([low, high]) => port >= low && port <= high))
  diag(t, { phase: "chooseOwnedPort", eligible: candidates.length })
  assert.ok(candidates.length > 0, "No eligible fixture ports in this host's legacy range")
  const script = [
    "$ErrorActionPreference='Stop'",
    "$s=$null",
    "foreach($p in " +
      candidates.join(",") +
      "){$s=[Net.Sockets.Socket]::new([Net.Sockets.AddressFamily]::InterNetwork,[Net.Sockets.SocketType]::Stream,[Net.Sockets.ProtocolType]::Tcp);$s.ExclusiveAddressUse=$true;try{$s.Bind([Net.IPEndPoint]::new([Net.IPAddress]::Loopback,$p));break}catch{$s.Dispose();$s=$null}}",
    "if(!$s){[Console]::WriteLine('noSocket');exit 20}",
    destination === undefined
      ? "$null"
      : "try{$s.Connect([Net.IPAddress]::Loopback," +
        destination +
        ")}catch{[Console]::WriteLine('connectFailed');exit 21}",
    "[Console]::WriteLine($s.LocalEndPoint.Port);[void][Console]::In.ReadLine();$s.Dispose()",
  ].join(";")
  const { pid, value } = await stage(t, "startOwnedSocketHelper", () =>
    child(t, path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"), [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ]),
  )
  diag(t, {
    phase: "readOwnedSocketHelper",
    outcome: /^\d{5}$/.test(value)
      ? "ready"
      : value === "noSocket" || value === "connectFailed"
        ? value
        : "unexpected",
  })
  assert.match(value, /^\d{5}$/)
  const port = Number(value)
  assert.ok(candidates.includes(port))
  return { pid, port }
}

async function ownedPortRows(t, port, pid) {
  const rows = await stage(t, "readRealTcpTable", async () =>
    (await readWindowsTcpTable()).filter(row => row.localPort === port),
  )
  diag(t, {
    phase: "readRealTcpTable",
    ownBound: rows.filter(row => row.owner === pid && row.state === "Bound").length,
    ownEstablished: rows.filter(row => row.owner === pid && row.state === "Established").length,
    ownOther: rows.filter(
      row => row.owner === pid && row.state !== "Bound" && row.state !== "Established",
    ).length,
    otherOwners: rows.filter(row => row.owner !== pid).length,
  })
  return rows
}

function lockOptions(t, port) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "guard-tcp-fixture-"))
  t.after(() => fs.rmdirSync(root))
  return {
    projectId: (port - 40000).toString(16).padStart(6, "0") + randomBytes(5).toString("hex"),
    controlPath: path.join(root, "control.json"),
  }
}

function eaccesWithRealPipe() {
  let guardPipe
  return {
    get guardPipe() {
      return guardPipe
    },
    async listen(endpoint) {
      if (typeof endpoint === "number") throw error("EACCES")
      guardPipe = net.createServer(connection => connection.destroy())
      guardPipe.listen({ path: endpoint, exclusive: true })
      await once(guardPipe, "listening")
      return guardPipe
    },
  }
}

test(
  "only fully identified real outbound sockets can qualify the legacy fallback",
  { timeout: 30000 },
  async t => {
    const destination = await listen(t, "127.0.0.1")
    const { pid, port } = await socket(t, destination)
    const rows = await ownedPortRows(t, port, pid)
    assert.ok(rows.length >= 2 && rows.every(row => row.owner === pid))
    assert.equal(onlyNonListeningConnections(rows), true)
    const options = lockOptions(t, port)
    let actual = "EACCES with real socket"
    try {
      const lock = await acquireProjectLock(options)
      try {
        assert.equal(lock.legacyBridgeReason, "non-listening-connections")
        assert.equal(lock.kind, "named-pipe")
      } finally {
        await lock.close()
      }
    } catch (failure) {
      // Some supported Windows builds return WSAEADDRINUSE for the same owned socket;
      // the production policy must still reject it. Independently exercise only the
      // EACCES entry condition with an injected bind result, not a fake TCP table.
      diag(t, { phase: "naturalOutboundBind", error: errCode(failure) })
      if (failure.code !== "EADDRINUSE") throw failure
      actual = "EADDRINUSE refused; EACCES injected"
      const fixture = eaccesWithRealPipe()
      const lock = await stage(t, "injectedOutboundAdmission", () =>
        acquireProjectLock(options, fixture),
      )
      try {
        assert.equal(lock.kind, "named-pipe")
        assert.equal(lock.legacyBridgeReason, "non-listening-connections")
        assert.equal(lock.servers.length, 1)
      } finally {
        await lock.close()
      }
      assert.equal(fixture.guardPipe.listening, false)
    }
    t.diagnostic("TCP: " + JSON.stringify({ outboundEvidence: true, actual }))
  },
)

test(
  "bound-only ownership without a matching connection refuses admission and releases the pipe",
  { timeout: 30000 },
  async t => {
    const { pid, port } = await socket(t)
    const rows = await ownedPortRows(t, port, pid)
    assert.ok(rows.some(row => row.owner === pid && row.state === "Bound"))
    assert.equal(onlyNonListeningConnections(rows), false)
    const options = lockOptions(t, port)
    await stage(t, "naturalUncertainRefusal", () =>
      assert.rejects(acquireProjectLock(options), { code: /^(?:EACCES|EADDRINUSE)$/ }),
    )
    const fixture = eaccesWithRealPipe()
    await stage(t, "injectedUncertainRefusal", () =>
      assert.rejects(acquireProjectLock(options, fixture), { code: "EACCES" }),
    )
    assert.equal(fixture.guardPipe.listening, false)
    t.diagnostic("TCP: " + JSON.stringify({ ambiguousRefused: true, pipeReleased: true }))
  },
)
