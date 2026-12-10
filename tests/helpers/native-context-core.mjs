// Synthetic plugin base for Guard's context protocol tests. This is not upstream core code.
const conversations = new Map()

function keyFor(plugin, isGroup) {
  const { self_id, user_id, group_id } = plugin.e
  return JSON.stringify([
    plugin.name,
    self_id,
    isGroup ? "group" : "user",
    isGroup ? group_id : user_id,
  ])
}

function store(plugin, isGroup, method, value) {
  const key = keyFor(plugin, isGroup)
  let entries = conversations.get(key)
  if (!entries) conversations.set(key, (entries = new Map()))
  entries.set(method, value)
  return value
}

export default class ContextFixturePlugin {
  constructor({ name }) {
    this.name = name
    this.rule = []
  }

  setContext(method, isGroup) {
    return store(this, isGroup, method, this.e)
  }

  getContext(method, isGroup) {
    const entries = conversations.get(keyFor(this, isGroup))
    return method === false ? Object.fromEntries(entries ?? []) : entries?.get(method)
  }

  finish(method, isGroup) {
    const key = keyFor(this, isGroup)
    const entries = conversations.get(key)
    if (!entries) return
    entries.delete(method)
    if (!entries.size) conversations.delete(key)
  }

  awaitContext(isGroup) {
    return new Promise(resolve => store(this, isGroup, "resolveContext", { isGroup, resolve }))
  }

  resolveContext({ isGroup, resolve }) {
    this.finish("resolveContext", isGroup)
    resolve(this.e)
  }
}
