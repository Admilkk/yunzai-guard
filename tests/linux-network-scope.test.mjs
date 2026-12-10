import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import dgram from "node:dgram"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import test from "node:test"
import { bundledBubblewrap } from "../dist/dependencies/linux-bwrap.js"
import { createLinuxNetworkScope } from "../dist/sandbox/linux-network.js"

const run = promisify(execFile)
const optIn = process.env.GUARD_TEST_LINUX_NETWORK_SCOPE === "1" && process.platform === "linux"
const tcpProbe = `
const socket = require("node:net").connect(Number(process.argv[1]), process.argv[2])
socket.on("connect", () => { console.log("connected"); socket.destroy() })
socket.on("error", () => { console.log("blocked"); socket.destroy() })
socket.setTimeout(1000, () => { console.log("timeout"); socket.destroy() })
`
const udpProbe = `
const socket = require("node:dgram").createSocket("udp4")
socket.send(process.argv[2], Number(process.argv[1]), "127.0.0.1", () => socket.close())
`
const nativeProbe = `
const addon = require(process.argv[1])
console.log(addon.sendLoopback(Number(process.argv[2]), process.argv[3] === "udp"))
`

async function listen(t, ip) {
  const server = net.createServer(socket => socket.destroy())
  server.listen(0, ip)
  await once(server, "listening")
  t.after(() => server.close())
  return server.address().port
}

test(
  "scoped IP egress preserves unrelated traffic and counts rule verdicts",
  { skip: !optIn },
  async t => {
    // The caller must run this fixture in fresh network and mount namespaces.
    assert.notEqual(fs.readlinkSync("/proc/self/ns/net"), fs.readlinkSync("/proc/1/ns/net"))
    assert.notEqual(fs.readlinkSync("/proc/self/ns/mnt"), fs.readlinkSync("/proc/1/ns/mnt"))
    assert.equal(fs.statfsSync("/sys/fs/cgroup").type, 0x63677270)

    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "guard-linux-network-"))
    const previousTemp = process.env.TMPDIR
    const batchTemp = path.join(temporary, "batches")
    fs.mkdirSync(batchTemp, { mode: 0o700 })
    process.env.TMPDIR = batchTemp
    t.after(() => {
      if (previousTemp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previousTemp
      fs.rmSync(temporary, { recursive: true, force: true })
    })
    const addon = path.join(temporary, "loopback.node")
    const source = fileURLToPath(new URL("./fixtures/linux-network-addon.c", import.meta.url))
    await run("cc", [
      "-shared",
      "-fPIC",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-I",
      process.env.GUARD_TEST_NODE_INCLUDE ?? "/usr/include/node",
      "-o",
      addon,
      source,
    ])

    const auditPort = await listen(t, "127.0.0.1")
    const allowPort = await listen(t, "127.0.0.1")
    const denyPort = await listen(t, "127.0.0.1")
    const auditV6 = await listen(t, "::1")
    const received = []
    const udp = dgram.createSocket("udp4")
    udp.on("message", data => received.push(data.toString()))
    udp.bind(0, "127.0.0.1")
    await once(udp, "listening")
    t.after(() => udp.close())
    const udpPort = udp.address().port
    const blockedUdp = dgram.createSocket("udp4")
    blockedUdp.on("message", data => received.push(data.toString()))
    blockedUdp.bind(0, "127.0.0.1")
    await once(blockedUdp, "listening")
    t.after(() => blockedUdp.close())

    const scope = createLinuxNetworkScope({
      defaultAction: "deny",
      rules: [
        {
          id: "tcp-allow",
          action: "allow",
          address: "127.0.0.1",
          port: allowPort,
          protocol: "tcp",
        },
        {
          id: "tcp-audit",
          action: "audit",
          address: "127.0.0.0/8",
          port: auditPort,
          protocol: "tcp",
        },
        { id: "v6-audit", action: "audit", address: "::1/128", port: auditV6, protocol: "tcp" },
        { id: "udp-audit", action: "audit", port: udpPort },
        { id: "tcp-deny", action: "deny", address: "127.0.0.1", protocol: "tcp" },
      ],
    })
    t.after(() => scope.close())
    assert.deepEqual(fs.readdirSync(batchTemp), [], "The private nft batch must not be retained")
    const initial = await scope.readCounters()
    assert.deepEqual(
      initial.map(row => row.packets),
      [0, 0, 0, 0, 0, 0],
    )

    const probe = async (script, ...args) => {
      const launch = scope.command(process.execPath, ["-e", script, ...args])
      return (await run(launch.command, launch.args, { timeout: 3000 })).stdout.trim()
    }
    assert.equal(await probe(tcpProbe, String(auditPort), "127.0.0.1"), "connected")
    assert.equal(await probe(tcpProbe, String(allowPort), "127.0.0.1"), "connected")
    assert.equal(await probe(tcpProbe, String(auditV6), "::1"), "connected")
    assert.equal(await probe(tcpProbe, String(denyPort), "127.0.0.1"), "blocked")
    const unscoped = await run(process.execPath, ["-e", tcpProbe, String(denyPort), "127.0.0.1"])
    assert.equal(unscoped.stdout.trim(), "connected")

    const datagram = once(udp, "message", { signal: AbortSignal.timeout(1500) })
    await probe(udpProbe, String(udpPort), "audit")
    await datagram
    await probe(udpProbe, String(blockedUdp.address().port), "blocked")
    await delay(30)
    assert.deepEqual(received, ["audit"])
    const bubblewrap =
      process.env.GUARD_TEST_BWRAP_PATH ||
      bundledBubblewrap(fileURLToPath(new URL("../", import.meta.url)))
    const node = fs.realpathSync(process.execPath)
    const systemDirs = ["/usr", "/bin", "/lib", "/lib64"].filter(dir => fs.existsSync(dir))
    const sandboxArgs = [
      "--unshare-user",
      "--unshare-pid",
      "--die-with-parent",
      "--cap-drop",
      "ALL",
      "--clearenv",
      "--chdir",
      "/",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      ...systemDirs.flatMap(dir => ["--ro-bind", dir, dir]),
      ...(!systemDirs.some(dir => node.startsWith(dir + "/")) ? ["--ro-bind", node, node] : []),
      "--ro-bind",
      addon,
      addon,
    ]
    const probeAddon = async (port, transport) => {
      const launch = scope.command(bubblewrap, [
        ...sandboxArgs,
        node,
        "-e",
        nativeProbe,
        addon,
        String(port),
        transport,
      ])
      return (await run(launch.command, launch.args, { timeout: 3000 })).stdout.trim()
    }
    assert.equal(await probeAddon(auditPort, "tcp"), "true")
    assert.equal(await probeAddon(denyPort, "tcp"), "false")
    const nativeDatagram = once(udp, "message", { signal: AbortSignal.timeout(1500) })
    await probeAddon(udpPort, "udp")
    await nativeDatagram
    await probeAddon(blockedUdp.address().port, "udp")
    await delay(30)
    assert.deepEqual(received, ["audit", "native"])

    const counters = await scope.readCounters()
    assert.deepEqual(
      counters.map(({ id, action }) => [id, action]),
      [
        ["tcp-allow", "allow"],
        ["tcp-audit", "audit"],
        ["v6-audit", "audit"],
        ["udp-audit", "audit"],
        ["tcp-deny", "deny"],
        [null, "deny"],
      ],
    )
    for (const counter of counters) {
      assert.ok(counter.packets > 0)
      assert.ok(counter.bytes >= counter.packets)
    }

    const holding = scope.command(process.execPath, [
      "-e",
      'process.stdout.write("ready"); setInterval(() => {}, 1000)',
    ])
    const child = spawn(holding.command, holding.args, { stdio: ["ignore", "pipe", "inherit"] })
    try {
      await once(child.stdout, "data", { signal: AbortSignal.timeout(1500) })
      assert.throws(() => scope.close(), { code: "EBUSY" })
      assert.ok(fs.existsSync(scope.cgroupDirectory))
      assert.equal(await probe(tcpProbe, String(denyPort), "127.0.0.1"), "blocked")
    } finally {
      const exited = once(child, "exit")
      child.kill()
      await exited
    }
    scope.close()
    assert.equal(fs.existsSync(scope.cgroupDirectory), false)
    await assert.rejects(() => scope.readCounters(), /closed/)

    const changed = createLinuxNetworkScope({ rules: [], defaultAction: "deny" })
    t.after(() => changed.close())
    await run("/usr/sbin/nft", ["flush", "chain", "inet", changed.tag, "scoped_egress"])
    await assert.rejects(() => changed.readCounters(), /table changed/)
    await run("/usr/sbin/nft", ["delete", "table", "inet", changed.tag])
    changed.close()
    assert.equal(fs.existsSync(changed.cgroupDirectory), false)
  },
)
