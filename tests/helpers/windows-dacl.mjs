import assert from "node:assert/strict"

/** Windows can mark a DACL auto-inherited on the first ACL write. Require identical ordered ACEs. */
export function assertRestoredDacl(actual, before, message) {
  if (before.startsWith("D:(") && actual === "D:AI" + before.slice(2)) return
  assert.equal(actual, before, message)
}
