import assert from "node:assert/strict"
import { setImmediate } from "node:timers/promises"
import test from "node:test"
import {
  parseWindowsNetworkBatch,
  WindowsNetworkEvents,
} from "../dist/host/windows-network-events.js"

const started = 1700000000000
const row = {
  id: "9007199254740992",
  time: started + 20,
  pid: 27,
  direction: "%%14593",
  code: 5156,
  protocol: "6",
  address: "192.0.2.1",
  port: "443",
}

test("Windows WFP batches retain exact cursors and validate endpoint fields", () => {
  const cursor = "9007199254740997"
  const batch = parseWindowsNetworkBatch(
    JSON.stringify({
      cursor,
      rootCreated: started,
      rows: [
        { ...row, id: cursor, protocol: "17", code: 5157, address: "2001:db8::1", port: "53" },
        { ...row, id: "9007199254740996", direction: "%%14592" },
        { ...row, id: "9007199254740995", address: "127.0.0.1" },
        { ...row, id: "9007199254740994", port: "65536" },
        { ...row, id: "9007199254740993", time: started - 1 },
        row,
      ],
    }),
    started,
  )
  assert.equal(batch.cursor, cursor)
  assert.equal(batch.rootCreated, started)
  assert.deepEqual(
    batch.events.map(({ protocol, outcome, remote, direction, pid }) => [
      protocol,
      outcome,
      remote,
      direction,
      pid,
    ]),
    [
      ["tcp", "allowed", "192.0.2.1:443", "outbound", 27],
      ["udp", "blocked", "[2001:db8::1]:53", "outbound", 27],
    ],
  )
  assert.throws(
    () => parseWindowsNetworkBatch(JSON.stringify({ cursor: Number(cursor), rows: [] }), started),
    /Invalid Windows WFP query response/,
  )
})

test("Windows WFP separates access denial, an empty log, and truncated batches", () => {
  const parse = batch => parseWindowsNetworkBatch(JSON.stringify(batch), started)
  assert.deepEqual(parse({ error: "access-denied" }), {
    events: [],
    dropped: 0,
    reason: "access-denied",
  })
  assert.equal(parse({ cursor: "0", rows: [] }).reason, undefined)
  assert.equal(parse({ cursor: "0", rows: [], reset: true }).reason, "log-reset")
  const capped = parse({ cursor: row.id, rows: [row], truncated: true })
  assert.equal(capped.reason, "record-limit")
  assert.equal(capped.dropped, 1)
})

test("Windows WFP polling carries the cursor and root identity across reads", async () => {
  const reads = []
  const events = []
  const event = parseWindowsNetworkBatch(JSON.stringify({ cursor: row.id, rows: [row] }), started)
    .events[0]
  const watch = new WindowsNetworkEvents(
    27,
    started,
    item => events.push(item),
    async (...args) => {
      reads.push(args)
      if (reads.length === 1) return { events: [], cursor: "4", rootCreated: started, dropped: 0 }
      if (reads.length === 2)
        return { events: [event], cursor: row.id, dropped: 1, reason: "record-limit" }
      return { events: [], dropped: 0, reason: "access-denied" }
    },
  )
  watch.start()
  try {
    await setImmediate()
    assert.equal(watch.status.reason, "no-matching-events")
    await watch.sample()
    assert.deepEqual(reads[1].slice(0, 4), [27, started, "4", started])
    assert.equal(reads[1][4], reads[0][4])
    assert.deepEqual(events, [event])
    assert.equal(watch.status.state, "partial")
    assert.equal(watch.status.dropped, 1)
    await watch.sample()
    assert.equal(watch.status.state, "unavailable")
    assert.equal(watch.status.cursor, row.id)
    assert.equal(watch.status.eventCount, 1)
  } finally {
    watch.stop()
  }
})

test("stopped Windows WFP polling ignores an in-flight response", async () => {
  const response = Promise.withResolvers()
  let delivered = 0
  const watch = new WindowsNetworkEvents(
    27,
    started,
    () => delivered++,
    () => response.promise,
  )
  watch.start()
  watch.stop()
  response.resolve({ events: [{}], dropped: 0, cursor: "1" })
  await setImmediate()
  assert.equal(delivered, 0)
  assert.equal(watch.status.state, "pending")
})
