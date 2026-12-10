import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { releaseVersion, verifyReceipt, versionPattern } from "./verify-release-assets.mjs"

const repository = "Admilkk/yunzai-guard"
const source = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)))
const route = "repos/" + repository + "/releases"
const fullSHA = /^[a-f0-9]{40}$/

export function assertReleaseDispatch(env, candidate) {
  assert.match(candidate, fullSHA, "A full candidate SHA is required")
  assert.ok(
    env.GITHUB_ACTIONS === "true" &&
      env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      env.GITHUB_REPOSITORY === repository &&
      env.GITHUB_REF === "refs/heads/main" &&
      candidate === env.GITHUB_SHA &&
      env.GH_TOKEN,
    "Publishing is available only to an explicitly dispatched exact main candidate",
  )
}

function newerThan(next, previous) {
  assert.match(next, versionPattern)
  assert.match(previous, versionPattern)
  const before = previous.split(".").map(BigInt)
  const after = next.split(".").map(BigInt)
  const different = after.findIndex((part, index) => part !== before[index])
  return different >= 0 && after[different] > before[different]
}

function verifyServerAssets(assets, expected) {
  assert.deepEqual(assets.map(asset => asset.name).sort(), Object.keys(expected).sort())
  for (const { name, state, size, digest } of assets) {
    assert.equal(state, "uploaded", "Incomplete asset " + name)
    assert.equal(size, expected[name].bytes, "Wrong asset length " + name)
    assert.equal(digest, "sha256:" + expected[name].sha256, "Wrong server digest " + name)
  }
}

/** Only this transaction can promote a draft, after validating every server-side asset. */
export async function publishExactDraft({ tag, candidate, body, files }, service) {
  assert.match(tag.slice(1), versionPattern)
  assert.match(candidate, fullSHA)
  const version = tag.slice(1)
  assert.equal(tag, "v" + version)
  assert.ok(body.trim() && Object.keys(files).length)
  const checkTarget = record => {
    assert.equal(record.tag_name, tag)
    assert.equal(record.target_commitish, candidate)
    assert.equal(record.prerelease, false)
  }
  const checkVersion = () => {
    assert.equal(service.mainSHA(), candidate, "Candidate is no longer the exact main head")
    assert.equal(service.tagSHA(tag), undefined, "Existing tags are never overwritten")
    const previous = service.latest()
    assert.ok(!previous.draft && !previous.prerelease)
    assert.match(previous.tag_name, /^v/)
    assert.ok(
      newerThan(version, previous.tag_name.slice(1)),
      "Cannot publish a version at or below latest",
    )
  }
  checkVersion()
  assert.ok(!service.hasRelease(tag), "A release or draft for this version already exists")
  const draft = service.createDraft({
    tag_name: tag,
    target_commitish: candidate,
    name: tag,
    body,
    draft: true,
    prerelease: false,
  })
  assert.ok(Number.isSafeInteger(draft.id) && draft.id > 0)
  checkTarget(draft)
  assert.equal(draft.draft, true)
  for (const name of Object.keys(files)) await service.upload(draft.id, name)
  const staged = service.get(draft.id)
  checkTarget(staged)
  assert.equal(staged.draft, true)
  verifyServerAssets(staged.assets, files)
  checkVersion()

  const published = service.publish(draft.id)
  checkTarget(published)
  assert.equal(published.draft, false)
  verifyServerAssets(published.assets, files)
  assert.equal(service.tagSHA(tag), candidate)
  assert.equal(service.latest().id, draft.id)
  return published
}

async function main() {
  const [assetDir, proofFile, tag, candidate] = process.argv.slice(2)
  assertReleaseDispatch(process.env, candidate)
  assert.ok(assetDir && proofFile)
  const version = releaseVersion()
  assert.equal(tag, "v" + version)
  const proof = JSON.parse(fs.readFileSync(proofFile, "utf8"))
  const files = await verifyReceipt(path.resolve(assetDir), version)
  assert.deepEqual(
    proof,
    { version, receipt: files },
    "Do not publish bytes differing from qualification",
  )

  function run(command, args, { missing = false, input } = {}) {
    const result = spawnSync(command, args, {
      cwd: source,
      input,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 60000,
    })
    if (result.error) throw result.error
    if (missing && result.status === 2) return undefined
    if (result.status !== 0)
      throw new Error(command + " failed during release (exit " + result.status + ")")
    return result.stdout.trim()
  }
  function api(endpoint, method, body) {
    const args = ["api"]
    if (method) args.push("--method", method, "--input", "-")
    return JSON.parse(run("gh", [...args, endpoint], { input: body && JSON.stringify(body) }))
  }
  assert.equal(run("git", ["rev-parse", "HEAD"]), candidate)

  // Only the version PR's top changelog section can become the release notes.
  const changelog = fs.readFileSync(path.join(source, "CHANGELOG.md"), "utf8")
  const headers = [
    ...changelog.matchAll(
      /^## (?:\[([0-9]+\.[0-9]+\.[0-9]+)\]\([^\r\n]+\)|([0-9]+\.[0-9]+\.[0-9]+))[^\r\n]*$/gm,
    ),
  ]
  const head = headers[0]
  assert.equal(head?.[1] ?? head?.[2], version)
  const body = changelog.slice(head.index + head[0].length, headers[1]?.index).trim()

  const published = await publishExactDraft(
    { tag, candidate, body, files },
    {
      mainSHA: () =>
        run("git", ["ls-remote", "--exit-code", "origin", "refs/heads/main"]).split(/\s/)[0],
      tagSHA(name) {
        const ref = "refs/tags/" + name
        const refs = run("git", ["ls-remote", "--exit-code", "origin", ref, ref + "^{}"], {
          missing: true,
        })
        if (!refs) return undefined
        const listed = new Map(refs.split(/\r?\n/).map(line => line.split(/\t/).reverse()))
        return listed.get(ref + "^{}") ?? listed.get(ref)
      },
      latest: () => api(route + "/latest"),
      hasRelease: name =>
        run("gh", ["api", "--paginate", "--jq", ".[].tag_name", route + "?per_page=100"])
          .split(/\r?\n/)
          .includes(name),
      createDraft: metadata => api(route, "POST", metadata),
      get: id => api(route + "/" + id),
      publish: id => api(route + "/" + id, "PATCH", { draft: false, make_latest: "true" }),
      async upload(id, name) {
        // Upload to the exact private draft ID, never to an asset selected by tag or from a redirect.
        const endpoint = new URL("https://uploads.github.com/" + route + "/" + id + "/assets")
        endpoint.searchParams.set("name", name)
        const file = await fs.openAsBlob(path.resolve(assetDir, name))
        assert.equal(file.size, files[name].bytes)
        const response = await fetch(endpoint, {
          method: "POST",
          redirect: "error",
          headers: {
            Authorization: "Bearer " + process.env.GH_TOKEN,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/octet-stream",
          },
          signal: AbortSignal.timeout(360000),
          body: file,
        })
        if (response.status !== 201) {
          await response.body?.cancel()
          throw new Error(
            "Uploading " + name + " failed (HTTP " + response.status + "); release remains a draft",
          )
        }
        const asset = await response.json()
        assert.equal(asset.name, name)
        assert.equal(asset.size, files[name].bytes)
      },
    },
  )
  console.log(
    JSON.stringify({
      release: published.html_url,
      tag,
      candidate,
      assets: Object.keys(files).length,
    }),
  )
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main()
