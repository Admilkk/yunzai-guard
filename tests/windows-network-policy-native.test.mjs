import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import dgram from "node:dgram"
import { once } from "node:events"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { assertRestoredDacl } from "./helpers/windows-dacl.mjs"
import { fileURLToPath } from "node:url"
import { setTimeout as sleep } from "node:timers/promises"

const enabled = process.platform === "win32" && process.env.GUARD_TEST_NATIVE_WFP === "1"
const source = relative => fileURLToPath(new URL(relative, import.meta.url))
const execOptions = { encoding: "utf8", windowsHide: true, timeout: 30000 }
const systemRoot = process.env.SystemRoot || "C:\\Windows"
const compiler = path.join(systemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe")
const powerShell = path.join(systemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe")

function scratchDirectory(t) {
  const temp = fs.realpathSync.native(os.tmpdir())
  const scratch = fs.mkdtempSync(path.join(temp, "guard-native-wfp-"))
  t.after(async () => {
    const info = await fs.promises.lstat(scratch)
    assert.ok(info.isDirectory() && !info.isSymbolicLink())
    const canonical = fs.realpathSync.native(scratch)
    assert.equal(path.dirname(canonical), temp)
    assert.match(path.basename(canonical), /^guard-native-wfp-[a-z0-9]+$/i)
    // Windows may briefly retain an executable mapping after its process and job exit.
    // Do not force ACL takeover or hide a persistent deletion failure.
    await fs.promises.rm(canonical, {
      recursive: true,
      force: false,
      maxRetries: 10,
      retryDelay: 100,
    })
    await assert.rejects(fs.promises.lstat(canonical), { code: "ENOENT" })
  })
  return scratch
}

function readDacls(...paths) {
  const script =
    "$ErrorActionPreference='Stop';" +
    "$paths=[string[]](ConvertFrom-Json $env:GUARD_WFP_DACL_PATHS);" +
    "$acls=@(foreach($p in $paths){$acl=[IO.Directory]::GetAccessControl($p);" +
    "@{owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value;dacl=$acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)}});" +
    "ConvertTo-Json -InputObject $acls -Compress"
  return JSON.parse(
    execFileSync(powerShell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      ...execOptions,
      env: { ...process.env, GUARD_WFP_DACL_PATHS: JSON.stringify(paths) },
    }),
  )
}

test(
  "elevated WFP dynamic policy installs ordered package filters and removes them at close",
  { skip: enabled ? false : "requires elevated Windows and GUARD_TEST_NATIVE_WFP=1" },
  t => {
    const scratch = scratchDirectory(t)
    const probe = path.join(scratch, "probe.exe")
    execFileSync(
      compiler,
      [
        "/nologo",
        "/target:exe",
        "/reference:System.Web.Extensions.dll",
        `/out:${probe}`,
        source("../native/windows/GuardNetworkPolicy.cs"),
        source("./fixtures/windows-network-policy-probe.cs"),
      ],
      execOptions,
    )
    const policy = path.join(scratch, "egress.json")
    fs.writeFileSync(
      policy,
      JSON.stringify({
        defaultAction: "deny",
        rules: [
          {
            id: "allow-tcp4",
            action: "allow",
            address: "192.0.2.14/24",
            protocol: "tcp",
            port: 443,
          },
          {
            id: "deny-udp6",
            action: "deny",
            address: "2001:db8::3/64",
            protocol: "udp",
            port: 53,
          },
          { id: "audit-udp", action: "audit", protocol: "udp" },
          { id: "deny-port", action: "deny", port: 5353 },
        ],
      }),
    )
    const invalid = path.join(scratch, "invalid.json")
    fs.writeFileSync(
      invalid,
      JSON.stringify({ defaultAction: "allow", rules: [{ id: "bad", action: "deny", port: 0 }] }),
    )
    const output = execFileSync(probe, [policy, invalid], execOptions)
    assert.match(output, /verified ten ordered, SID-scoped filters/)
    assert.match(output, /confirmed cleanup after session close/)
  },
)

test(
  "AppContainer outbound WFP policy applies to worker and descendants before network use",
  {
    skip: enabled ? false : "requires elevated Windows and GUARD_TEST_NATIVE_WFP=1",
    timeout: 60000,
  },
  async t => {
    const descendantStdio = process.env.GUARD_TEST_WFP_DESCENDANT_STDIO ?? "ignore"
    assert.ok(["ignore", "inherit"].includes(descendantStdio))
    const scratch = scratchDirectory(t)
    const broker = path.join(scratch, "GuardSandbox.exe")
    execFileSync(
      compiler,
      [
        "/nologo",
        "/target:exe",
        "/reference:System.Web.Extensions.dll",
        `/out:${broker}`,
        ...[
          "GuardSandbox.cs",
          "GuardSharedLabels.cs",
          "GuardDeniedDirectories.cs",
          "CanonicalMetadata.cs",
          "GuardNetworkPolicy.cs",
        ].map(name => source(`../native/windows/${name}`)),
      ],
      execOptions,
    )
    const project = path.join(scratch, "project")
    const data = path.join(project, "data")
    const session = path.join(scratch, "session")
    fs.mkdirSync(data, { recursive: true })
    fs.mkdirSync(session)
    const journal = path.join(session, "journal.json")
    const originalDacls = readDacls(project, data)
    const executable = path.join(project, "node.exe")
    fs.copyFileSync(process.execPath, executable)
    const descendantExecutable = path.join(project, "descendant-node.exe")
    fs.copyFileSync(process.execPath, descendantExecutable)
    const targets = []
    const listeners = []
    let child
    let executionClosed
    let exempted
    let diagnostics = ""
    const exemptions = path.join(systemRoot, "System32/CheckNetIsolation.exe")
    try {
      for (const [address, protocol, allowed] of [
        ["127.0.0.1", "tcp", true],
        ["127.0.0.1", "udp", false],
        ["::1", "tcp", false],
        ["::1", "udp", true],
        ["127.0.0.1", "tcp", false],
      ]) {
        let received = 0
        let listener
        if (protocol === "tcp") {
          listener = net.createServer(socket => {
            received++
            socket.end("ok")
          })
          listener.listen(0, address)
        } else {
          listener = dgram.createSocket(address === "::1" ? "udp6" : "udp4")
          listener.on("message", (_message, remote) => {
            received++
            listener.send("ok", remote.port, remote.address)
          })
          listener.bind(0, address)
        }
        listeners.push(listener)
        await once(listener, "listening")
        targets.push({
          address,
          protocol,
          allowed,
          port: listener.address().port,
          received: () => received,
        })
      }
      const proceed = path.join(data, "proceed")
      const report = path.join(data, "report.json")
      const descendantReport = path.join(data, "descendant.json")
      const policy = path.join(session, "egress.json")
      fs.writeFileSync(
        policy,
        JSON.stringify({
          defaultAction: "deny",
          rules: [
            ...targets.slice(0, 4).map(({ address, protocol, allowed, port }, index) => ({
              id: `destination-${index}`,
              address,
              port,
              protocol,
              action: allowed ? "allow" : "deny",
            })),
            { id: "later-allow", action: "allow", port: targets[1].port, protocol: "udp" },
            { id: "later-deny", action: "deny", port: targets[0].port, protocol: "tcp" },
          ],
        }),
      )
      const program = `
import fs from "node:fs"
import net from "node:net"
import dgram from "node:dgram"
import { spawn } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
const targets = ${JSON.stringify(targets)}
const probeChild = process.argv[1] === "descendant"
console.error(probeChild ? "descendant started" : "worker started")
async function probe({address, port, protocol}) {
  return new Promise(resolve => {
    const client = protocol === "tcp"
      ? net.connect({host: address, port})
      : dgram.createSocket(address === "::1" ? "udp6" : "udp4")
    const done = value => {
      clearTimeout(timer)
      if (protocol === "tcp") client.destroy()
      else client.close()
      resolve(value)
    }
    const timer = setTimeout(() => done("timeout"), 1000)
    client.once("error", error => done(error.code))
    if (protocol === "tcp") client.once("data", message => done(message.toString()))
    else {
      client.once("message", message => done(message.toString()))
      client.send("probe", port, address)
    }
  })
}
if (!probeChild) {
  for (let tries = 0; !fs.existsSync(${JSON.stringify(proceed)}); tries++) {
    if (tries === 500) throw new Error("Probe did not receive its local test signal")
    await sleep(20)
  }
}
console.error("probing local sockets")
const results = await Promise.all(targets.map(probe))
console.error(JSON.stringify(results))
if (probeChild) fs.writeFileSync(${JSON.stringify(descendantReport)}, JSON.stringify(results))
else {
  const child = spawn(${JSON.stringify(descendantExecutable)}, [...process.execArgv, "descendant"], { windowsHide: true, stdio: ${JSON.stringify(descendantStdio)} })
  const exit = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill()
      reject(new Error("Timed out waiting for AppContainer descendant"))
    }, 8000)
    child.once("error", error => { clearTimeout(timeout); reject(error) })
    child.once("exit", code => { clearTimeout(timeout); resolve(code) })
  })
  if (exit !== 0) throw new Error("AppContainer descendant exit " + exit)
  const childResults = JSON.parse(fs.readFileSync(${JSON.stringify(descendantReport)}, "utf8"))
  fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify([results, childResults]))
}
`
      child = spawn(
        broker,
        [
          "--root",
          project,
          "--journal",
          journal,
          "--write",
          data,
          "--network",
          "host",
          "--egress-policy",
          policy,
          "--",
          executable,
          "--input-type=module",
          "-e",
          program,
        ],
        { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
      )
      executionClosed = once(child, "close")
      child.stderr.on("data", data => {
        diagnostics += data
      })
      let output = ""
      let ready
      child.stdout.setEncoding("utf8").on("data", data => {
        output += data
        for (const line of output.split("\n").slice(0, -1)) {
          const frame = JSON.parse(line)
          if (frame.base64 && frame.type === "stderr")
            diagnostics += Buffer.from(frame.base64, "base64").toString("utf8")
          else if (frame.type !== "stdout") diagnostics += line + "\n"
          if (frame.type === "ready") ready = frame
        }
        output = output.slice(output.lastIndexOf("\n") + 1)
      })
      const deadline = Date.now() + 20000
      while (!ready && child.exitCode === null && Date.now() < deadline) await sleep(25)
      if (!ready && child.exitCode !== null) await executionClosed
      assert.ok(ready?.egressPolicy, diagnostics || "WFP policy did not become ready")
      assert.match(ready.appContainerSid, /^S-1-15-2(?:-[0-9]+){7}$/)
      exempted = ready.appContainerSid
      execFileSync(exemptions, ["LoopbackExempt", "-a", `-p=${exempted}`], execOptions)
      fs.writeFileSync(proceed, "")
      const closed = await Promise.race([executionClosed, sleep(15000, undefined, { ref: false })])
      assert.ok(closed, "Timed out waiting for packet results\n" + diagnostics)
      const [exit] = closed
      assert.equal(exit, 0, diagnostics + output)
      const results = JSON.parse(fs.readFileSync(report, "utf8"))
      assert.equal(results.length, 2)
      for (const row of results) {
        assert.deepEqual(
          row.map(value => value === "ok"),
          targets.map(target => target.allowed),
          JSON.stringify({ results, diagnostics }),
        )
        for (const index of [2, 4]) assert.ok(["EACCES", "EPERM"].includes(row[index]), row[index])
      }
      assert.deepEqual(
        targets.map(target => target.received()),
        [2, 0, 0, 2, 0],
      )
      t.diagnostic("Verified worker and descendant egress verdicts and loopback receiver counts")
      assert.doesNotMatch(
        diagnostics,
        /WFP session cleanup failed|Sandbox cleanup journal retained/,
      )
      assert.throws(() => fs.lstatSync(journal), { code: "ENOENT" })
      const restored = readDacls(project, data)
      assert.equal(restored.length, originalDacls.length)
      for (const [index, acl] of restored.entries()) {
        assert.equal(
          acl.owner,
          originalDacls[index].owner,
          "Sandbox must preserve fixture ownership",
        )
        assertRestoredDacl(acl.dacl, originalDacls[index].dacl, "Sandbox must restore fixture DACL")
      }
      t.diagnostic("Verified broker cleanup journal removal and original fixture DACLs")
    } finally {
      try {
        if (exempted)
          execFileSync(exemptions, ["LoopbackExempt", "-d", `-p=${exempted}`], execOptions)
      } finally {
        if (child?.exitCode === null) {
          child.stdin.on("error", () => {})
          child.stdin.end('{"type":"stop"}\n')
          await Promise.race([executionClosed, sleep(5000, undefined, { ref: false })])
          if (child.exitCode === null) child.kill()
          await executionClosed
        }
        for (const listener of listeners) listener.close()
      }
    }
  },
)
