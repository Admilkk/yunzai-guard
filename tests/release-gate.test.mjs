import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { assertReleaseDispatch, publishExactDraft } from "../scripts/publish-release.mjs"
import { releaseAssetNames, verifyReceipt } from "../scripts/verify-release-assets.mjs"

const candidate = "a".repeat(40)
const tag = "v1.7.0"
const old = { id: 1, tag_name: "v1.6.2", draft: false, prerelease: false }
const files = {
  "yunzai-guard-v1.7.0-win-arm64.zip": { sha256: "b".repeat(64), bytes: 13 },
  "SHA256SUMS.txt": { sha256: "c".repeat(64), bytes: 27 },
}
const plan = { tag, candidate, body: "synthetic release notes", files }

function fixture({
  latest = old,
  existingTag,
  existingDraft = false,
  moveMain = false,
  changedAsset = false,
} = {}) {
  const events = []
  const assets = []
  let published = false
  let draft
  const service = {
    mainSHA: () => (moveMain && assets.length ? "d".repeat(40) : candidate),
    tagSHA: () => (published ? candidate : existingTag),
    latest: () => (published ? { ...draft, draft: false } : latest),
    hasRelease: () => existingDraft,
    createDraft(metadata) {
      events.push("draft")
      draft = { ...metadata, id: 2 }
      return draft
    },
    async upload(draftId, name) {
      assert.equal(draftId, 2)
      events.push("upload")
      const file = files[name]
      assets.push({
        name,
        state: "uploaded",
        size: file.bytes,
        digest: "sha256:" + (changedAsset ? "1".repeat(64) : file.sha256),
      })
    },
    get(draftId) {
      assert.equal(draftId, 2)
      events.push("verify")
      return { ...draft, assets }
    },
    publish(draftId) {
      assert.equal(draftId, 2)
      events.push("publish")
      published = true
      return { ...draft, draft: false, assets }
    },
  }
  return { service, events }
}

test("release can be dispatched only for the exact main SHA in the original repository", () => {
  const trusted = {
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REPOSITORY: "Admilkk/yunzai-guard",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: candidate,
    GH_TOKEN: "synthetic",
  }
  assert.doesNotThrow(() => assertReleaseDispatch(trusted, candidate))
  for (const changes of [
    { GITHUB_ACTIONS: undefined },
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_REF: "refs/heads/dot/guard-arm64-test" },
    { GITHUB_SHA: "b".repeat(40) },
    { GITHUB_REPOSITORY: "fork/yunzai-guard" },
    { GH_TOKEN: undefined },
  ])
    assert.throws(() => assertReleaseDispatch({ ...trusted, ...changes }, candidate))
  assert.throws(() => assertReleaseDispatch(trusted, candidate.slice(0, 7)))
})

test("release never replaces an old tag, existing draft, or current latest", async () => {
  for (const input of [
    { existingTag: candidate },
    { existingDraft: true },
    { latest: { ...old, tag_name: tag } },
  ]) {
    const { service, events } = fixture(input)
    await assert.rejects(publishExactDraft(plan, service))
    assert.deepEqual(events, [], "ineligible versions should never write a draft")
  }
})

test("a draft with a changed remote digest or moved main never becomes public", async () => {
  for (const input of [{ moveMain: true }, { changedAsset: true }]) {
    const { service, events } = fixture(input)
    await assert.rejects(publishExactDraft(plan, service))
    assert.deepEqual(events, ["draft", "upload", "upload", "verify"])
  }
})

test("release publishes once after server digests, target and latest checks match", async () => {
  const { service, events } = fixture()
  const result = await publishExactDraft(plan, service)
  assert.equal(result.draft, false)
  assert.deepEqual(events, ["draft", "upload", "upload", "verify", "publish"])
})

test("release receipts require each architecture separately and refuse missing, duplicate or changed files", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-receipt-"))
  const names = releaseAssetNames("1.7.0")
  const assets = [...names, "SHA256SUMS.txt"]
  t.after(() => {
    for (const asset of assets) fs.rmSync(path.join(dir, asset), { force: true })
    fs.rmdirSync(dir)
  })
  const digest = data => createHash("sha256").update(data).digest("hex")
  const sums = path.join(dir, "SHA256SUMS.txt")
  for (const name of names) fs.writeFileSync(path.join(dir, name), name)
  const actual = names.map(name => digest(name) + "  " + name).join("\n") + "\n"
  fs.writeFileSync(sums, actual)
  const receipt = await verifyReceipt(dir, "1.7.0")
  assert.deepEqual(Object.keys(receipt), assets)
  const arm = names.find(name => name.endsWith("-win-arm64.zip"))
  const first = path.join(dir, arm)
  fs.unlinkSync(first)
  await assert.rejects(verifyReceipt(dir, "1.7.0"))
  fs.writeFileSync(first, "not the checked ARM package")
  await assert.rejects(verifyReceipt(dir, "1.7.0"), /checksum mismatch: .*win-arm64\.zip/)
  fs.writeFileSync(first, arm)
  fs.appendFileSync(sums, digest(arm) + "  " + arm + "\n")
  await assert.rejects(verifyReceipt(dir, "1.7.0"))
})
