import assert from "node:assert/strict"
import test from "node:test"
import { onlyNonListeningConnections } from "../dist/host/lock.js"
import { parseWindowsTcpTable } from "../dist/host/windows-tcp.js"

const bound = "  TCP    0.0.0.0:53000    0.0.0.0:0       BOUND         42"
const established = "  TCP    127.0.0.1:53000    127.0.0.1:12345    ESTABLISHED    42"

test("Windows TCP snapshot reads numeric IPv4, IPv6 and scoped addresses without translated headings", () => {
  const rows = parseWindowsTcpTable(
    [
      "活动连接",
      "  协议  本地地址  外部地址  状态    PID",
      bound,
      established,
      "  TCP    [::]:53000      [::]:0          BOUND          43",
      "  TCP    [fe80::1%7]:53000  [fe80::2%7]:21 SYN_SENT      43",
      "  TCP    [::]:41 [::]:0 LISTENING 17",
      "  UDP    [::]:41 [::]:0 17",
      "  TCP    127.0.0.1:80 127.0.0.1:12 TIME_WAIT 0",
    ].join("\r\n"),
  )
  assert.deepEqual(rows, [
    { localPort: 53000, owner: 42, remote: "0.0.0.0", remotePort: 0, state: "Bound" },
    { localPort: 53000, owner: 42, remote: "127.0.0.1", remotePort: 12345, state: "Established" },
    { localPort: 53000, owner: 43, remote: "::", remotePort: 0, state: "Bound" },
    { localPort: 53000, owner: 43, remote: "fe80::2%7", remotePort: 21, state: "SynSent" },
    { localPort: 41, owner: 17, remote: "::", remotePort: 0, state: "Other" },
    { localPort: 80, owner: 0, remote: "127.0.0.1", remotePort: 12, state: "Other" },
  ])
  assert.equal(onlyNonListeningConnections(rows.filter(row => row.localPort === 53000)), true)
  assert.deepEqual(parseWindowsTcpTable("Aktive Verbindungen\n"), [])
})

test("incomplete or ambiguous Windows TCP evidence never qualifies the port", () => {
  for (const line of [
    "TCP",
    "TCP 0.0.0.0:53000 0.0.0.0:0 BOUND",
    "TCP 0.0.0.0:65536 0.0.0.0:0 BOUND 42",
    "TCP 0.0.0.0:53000 0.0.0.0:0 BOUND 4294967296",
    "TCP [::]:53000 0.0.0.0:xx BOUND 42",
    "TCP 127.0.0.1:53000 [127.0.0.1]:21 ESTABLISHED 42",
    "TCP 127.0.0.1:53000 [::1:21 ESTABLISHED 42",
  ])
    assert.throws(() => parseWindowsTcpTable([bound, established, line].join("\n")), {
      message: "Invalid Windows TCP table row",
    })
  assert.throws(() => parseWindowsTcpTable("x".repeat(4 * 1024 * 1024 + 1)), {
    message: "Windows TCP table too large",
  })
  for (const lines of [
    [],
    [bound],
    [established],
    [bound.replace(/42$/, "0"), established],
    [bound, established.replace(/42$/, "43")],
    [bound, established, "TCP [::]:53000 [::]:0 LISTENING 42"],
    [bound, established, "TCP [::]:53000 [::]:0 INCONNU 42"],
  ])
    assert.equal(onlyNonListeningConnections(parseWindowsTcpTable(lines.join("\n"))), false)
})
