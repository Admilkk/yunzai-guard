import assert from "node:assert/strict"
import { once } from "node:events"
import http from "node:http"
import test from "node:test"
import { parseSettings } from "../dist/config/index.js"
import { installInstrumentation } from "../dist/instrumentation/index.js"

test("default fetch observes every dispatched request and preserves redirect semantics", async () => {
  const received = []
  const events = []
  const server = http.createServer((request, response) => {
    received.push([request.url, request.method])
    if (request.url === "/initial") {
      response.writeHead(303, { Location: "/final?private=example" }).end()
      return
    }
    response.end("ok")
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const base = `http://127.0.0.1:${server.address().port}`
  let dispose = installInstrumentation(parseSettings({}), event => events.push(event))
  try {
    const response = await fetch(`${base}/initial`, { method: "POST", body: "message" })
    assert.equal(await response.text(), "ok")
    assert.equal(response.redirected, true)
    assert.deepEqual(received, [
      ["/initial", "POST"],
      ["/final?private=example", "GET"],
    ])
    assert.deepEqual(
      events
        .filter(event => event.operation === "fetch")
        .map(event => [event.target, event.details.method]),
      [
        [`${base}/initial`, "POST"],
        [`${base}/final`, "GET"],
      ],
    )
    dispose()
    dispose = installInstrumentation(
      parseSettings({
        rules: [
          {
            id: "deny-final-request",
            kind: "network",
            operation: "fetch",
            target: `${base}/final`,
            action: "deny",
          },
        ],
      }),
      event => events.push(event),
    )
    await assert.rejects(fetch(`${base}/initial`), {
      code: "GUARD_DENIED",
      ruleId: "deny-final-request",
    })
    assert.deepEqual(received.slice(2), [["/initial", "GET"]])
  } finally {
    dispose()
    server.close()
    await once(server, "close")
  }
})

test("fetch preserves an explicit dispatcher inherited by a cloned Request", async () => {
  const events = []
  const marker = new Error("custom dispatcher closed")
  const calls = []
  const dispatcher = {
    dispatch(options) {
      assert.equal(this, dispatcher)
      calls.push(options)
      throw marker
    },
  }
  const dispose = installInstrumentation(parseSettings({}), event => events.push(event))
  try {
    const input = new Request("http://127.0.0.1:32000/example", { dispatcher })
    await assert.rejects(fetch(new Request(input).clone()), { cause: marker })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].path, "/example")
    assert.ok(events.some(event => event.operation === "fetch"))
  } finally {
    dispose()
  }
})

test("HTTP URL overload merges options once and reports the effective request", async () => {
  const events = []
  const server = http.createServer((request, response) => response.end(request.url))
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = server.address().port
  let pathReads = 0
  const dispose = installInstrumentation(parseSettings({}), event => events.push(event))
  try {
    const response = await new Promise((resolve, reject) => {
      const request = http.get(
        new URL(`http://127.0.0.1:${port}/original`),
        {
          host: "localhost",
          get path() {
            pathReads++
            return "/options?private=example"
          },
        },
        resolve,
      )
      request.once("error", reject)
    })
    response.setEncoding("utf8")
    let body = ""
    for await (const chunk of response) body += chunk
    assert.equal(body, "/options?private=example")
    assert.equal(pathReads, 1)
    assert.ok(
      events.some(
        event =>
          event.operation === "http.get" && event.target === `http://127.0.0.1:${port}/options`,
      ),
    )
  } finally {
    dispose()
    server.close()
    await once(server, "close")
  }
})
