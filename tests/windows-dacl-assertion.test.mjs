import assert from "node:assert/strict"
import test from "node:test"
import { assertRestoredDacl } from "./helpers/windows-dacl.mjs"

test("restored Windows DACL equality accepts only the new AI marker and preserves ACE order", () => {
  const aces = "(D;;FW;;;BU)(A;OICIID;GR;;;SY)"
  assert.doesNotThrow(() => assertRestoredDacl("D:" + aces, "D:" + aces))
  assert.doesNotThrow(() => assertRestoredDacl("D:AI" + aces, "D:" + aces))
  for (const actual of [
    "D:P" + aces,
    "D:ARAI" + aces,
    "D:AI(D;;FW;;;BU)(A;OICI;GR;;;SY)",
    "D:AI(A;OICIID;GR;;;SY)(D;;FW;;;BU)",
    "D:AI(A;OICIID;GR;;;SY)",
    "D:AI" + aces + "(A;;FA;;;AC)",
    "D:NO_ACCESS_CONTROL",
  ])
    assert.throws(() => assertRestoredDacl(actual, "D:" + aces), { code: "ERR_ASSERTION" })
  assert.throws(() => assertRestoredDacl("D:" + aces, "D:AI" + aces), { code: "ERR_ASSERTION" })
})
