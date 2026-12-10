import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import https from "node:https"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import test from "node:test"
import { prepareNode, windowsNodeProfiles } from "../dist/dependencies/node.js"
import { usePreparedNode } from "../dist/dependencies/start.js"
import {
  assertOriginalWindowsChildProbeRuntime,
  createNativeIdentityAdapter,
} from "../dist/native-process/index.js"
import { resolveBundle } from "../dist/native-process/bundle.js"
import { assetName } from "../dist/update/install.js"

const enabled = process.env.GUARD_TEST_WINDOWS_ARM64 === "1"
test(
  "actual Windows ARM64 hardware keeps native ARM and emulated x64 qualification distinct",
  {
    skip: enabled ? false : "requires explicit Windows ARM64 acceptance runner",
  },
  async t => {
    assert.equal(process.platform, "win32")
    const hostArchitecture = execFileSync(
      "pwsh.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()",
      ],
      { encoding: "utf8", windowsHide: true, timeout: 10000 },
    ).trim()
    assert.equal(hostArchitecture, "Arm64")
    assert.equal(process.arch, process.env.GUARD_TEST_EXPECT_NODE_ARCH)
    assert.ok(["x64", "arm64"].includes(process.arch))
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "guard-win-arm64-"))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const network = t.mock.method(https, "get", () => {
      throw new Error("Unexpected runtime download")
    })
    const architecture = process.arch
    assert.equal(
      createHash("sha256").update(fs.readFileSync(process.execPath)).digest("hex"),
      windowsNodeProfiles[architecture].sha256,
    )
    assert.doesNotThrow(assertOriginalWindowsChildProbeRuntime)
    assert.equal(await prepareNode(root), process.execPath)
    const connected = Object.getOwnPropertyDescriptor(process, "connected")
    Object.defineProperty(process, "connected", { configurable: true, writable: true, value: true })
    try {
      assert.equal(
        await usePreparedNode(),
        false,
        "qualified IPC-managed Node must not be replaced",
      )
    } finally {
      if (connected) Object.defineProperty(process, "connected", connected)
      else delete process.connected
    }
    assert.equal(assetName("1.6.2"), `yunzai-guard-v1.6.2-win-${architecture}.zip`)
    const { executable } = resolveBundle({})
    assert.equal(path.basename(path.dirname(executable)), `win32-${architecture}`)
    if (architecture === "arm64") {
      assert.match(os.machine(), /^(arm64|aarch64)$/i)
      await assert.rejects(
        createNativeIdentityAdapter().openInspectorParent({ remainingBudgetMs: 1000 }),
        { code: "UNSUPPORTED_PLATFORM_OR_ARCH", result: "refused-before-action" },
      )
    }
    assert.equal(network.mock.calls.length, 0)
    assert.deepEqual(fs.readdirSync(root), [])
  },
)
