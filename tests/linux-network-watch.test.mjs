import assert from "node:assert/strict"
import test from "node:test"
import { LinuxNetworkWatch } from "../dist/host/linux-network-watch.js"

const count = (id, action, packets, bytes = packets * 52) => ({ id, action, packets, bytes })
const policy = {
  defaultAction: "audit",
  rules: [
    { id: "local", action: "deny", address: "127.0.0.1", port: 3000, protocol: "tcp" },
    { id: "quiet", action: "allow" },
  ],
}

test("Linux network watcher combines concurrent closes and retries cleanup without duplicate counts", async () => {
  const events = []
  let reads = 0
  let closes = 0
  const watcher = new LinuxNetworkWatch(
    {
      async readCounters() {
        const total = ++reads * 2
        return [
          count("local", "deny", total),
          count("quiet", "allow", total),
          count(null, "audit", total),
        ]
      },
      close() {
        if (++closes === 1) throw new Error("scope is busy")
      },
    },
    policy,
    event => events.push(event),
  )

  const first = watcher.close()
  const concurrent = watcher.close()
  assert.equal(first, concurrent)
  await assert.rejects(first, /scope is busy/)
  await watcher.close()
  await watcher.close()
  assert.equal(reads, 2)
  assert.equal(closes, 2)
  assert.deepEqual(
    events.map(({ ruleId, blocked, packets }) => [ruleId, blocked, packets]),
    [
      ["local", true, 2],
      [undefined, false, 2],
      ["local", true, 2],
      [undefined, false, 2],
    ],
  )
  assert.equal(events[0].target, "TCP / 127.0.0.1 / 端口 3000")
})

test("Linux network watcher surfaces failed reads and counter resets without false deltas", async () => {
  const events = []
  const reads = [
    [count(null, "audit", 3)],
    new Error("nft unavailable"),
    [count(null, "audit", 1)],
    [count(null, "audit", 2)],
  ]
  const watcher = new LinuxNetworkWatch(
    {
      async readCounters() {
        const next = reads.shift()
        if (next instanceof Error) throw next
        return next
      },
      close() {
        if (reads.length) throw new Error("scope is busy")
      },
    },
    policy,
    event => events.push(event),
  )

  for (const state of ["active", "partial", "partial"]) {
    await assert.rejects(watcher.close(), /scope is busy/)
    assert.equal(watcher.status.state, state)
  }
  await watcher.close()
  assert.equal(watcher.status.state, "active")
  assert.deepEqual(
    events.map(event => event.packets),
    [3, 1],
  )
})
