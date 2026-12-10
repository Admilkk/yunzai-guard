import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { cleanupWindowsSandbox } from "../dist/sandbox/windows.js"
import { M } from "../dist/shared/messages.js"

const remove = fs.rmSync
const helper = "unexpected-journal-recovery"
function fixture(t, removal) {
  const parent = fs.realpathSync.native(os.tmpdir())
  const session = fs.mkdtempSync(path.join(parent, "yunzai-guard-windows-cleanup-"))
  const journal = path.join(session, "journal.json")
  const marker = path.join(session, "owned-fixture.txt")
  fs.writeFileSync(marker, "owned synthetic fixture")
  t.after(() => remove(session, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  let attempts = 0
  t.mock.method(fs, "rmSync", (target, options) => {
    if (target !== session) return remove(target, options)
    attempts++
    removal(attempts, journal)
    return remove(target, options)
  })
  return { session, journal, marker, attempts: () => attempts }
}
const fsFailure = code => Object.assign(new Error(code + " synthetic removal error"), { code })

test("Windows cleanup retries temporary EPERM only after verifying the journal is absent", async t => {
  const item = fixture(t, count => {
    if (count <= 2) throw fsFailure("EPERM")
  })
  await cleanupWindowsSandbox(helper, item.session)
  assert.equal(item.attempts(), 3)
  assert.equal(fs.existsSync(item.session), false)
})

test("Windows cleanup fails closed after bounded persistent EPERM", async t => {
  const item = fixture(t, () => {
    throw fsFailure("EPERM")
  })
  await assert.rejects(cleanupWindowsSandbox(helper, item.session), { code: "EPERM" })
  assert.equal(item.attempts(), 6)
  assert.equal(fs.readFileSync(item.marker, "utf8"), "owned synthetic fixture")
})

test("Windows cleanup preserves a journal that appears after the first removal attempt", async t => {
  const item = fixture(t, (count, journal) => {
    assert.equal(count, 1)
    fs.writeFileSync(journal, "synthetic recovery record")
    throw fsFailure("EPERM")
  })
  await assert.rejects(cleanupWindowsSandbox(helper, item.session))
  assert.equal(item.attempts(), 1)
  assert.equal(fs.readFileSync(item.journal, "utf8"), "synthetic recovery record")
  assert.equal(fs.existsSync(item.marker), true)
})

test("Windows cleanup refuses an ordinary same-name replacement directory after EPERM", async t => {
  let oldDirectory
  const item = fixture(t, (count, journal) => {
    assert.equal(count, 1)
    const directory = path.dirname(journal)
    oldDirectory = directory + "-original"
    fs.renameSync(directory, oldDirectory)
    fs.mkdirSync(directory)
    fs.writeFileSync(path.join(directory, "replacement.txt"), "replacement not owned by cleanup")
    throw fsFailure("EPERM")
  })
  t.after(() => {
    if (oldDirectory) remove(oldDirectory, { recursive: true, force: true })
  })
  await assert.rejects(cleanupWindowsSandbox(helper, item.session), {
    message: M.sandbox.sessionChanged,
  })
  assert.equal(item.attempts(), 1)
  assert.equal(
    fs.readFileSync(path.join(item.session, "replacement.txt"), "utf8"),
    "replacement not owned by cleanup",
  )
  assert.equal(
    fs.readFileSync(path.join(oldDirectory, "owned-fixture.txt"), "utf8"),
    "owned synthetic fixture",
  )
})

test("Windows cleanup does not report a moved session as deleted after EPERM", async t => {
  let moved
  const item = fixture(t, (_count, journal) => {
    const directory = path.dirname(journal)
    moved = directory + "-moved"
    fs.renameSync(directory, moved)
    throw fsFailure("EPERM")
  })
  t.after(() => {
    if (moved) remove(moved, { recursive: true, force: true })
  })
  await assert.rejects(cleanupWindowsSandbox(helper, item.session), {
    message: M.sandbox.sessionChanged,
  })
  assert.equal(item.attempts(), 1)
  assert.equal(fs.existsSync(path.join(moved, "owned-fixture.txt")), true)
})

test("Windows cleanup does not retry unrelated removal failures or touch a foreign path", async t => {
  const item = fixture(t, () => {
    throw fsFailure("EACCES")
  })
  await assert.rejects(cleanupWindowsSandbox(helper, item.session), { code: "EACCES" })
  await assert.rejects(cleanupWindowsSandbox(helper, path.join(item.session, "outside")))
  assert.equal(item.attempts(), 1)
  assert.equal(fs.existsSync(item.marker), true)
})
