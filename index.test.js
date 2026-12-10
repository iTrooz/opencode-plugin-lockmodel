import { beforeEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import plugin from "./index.js"

let ctx, hooks, command, storage, sessions, messages

// Exercise the plugin through its public registration callbacks.
beforeEach(async () => {
  hooks = {}
  storage = new Map()
  sessions = new Map([["root", { id: "root" }], ["child", { id: "child", parentID: "root" }], ["grandchild", { id: "grandchild", parentID: "child" }], ["other", { id: "other" }]])
  messages = []
  ctx = {
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => storage.set(key, value),
      remove: async (key) => storage.delete(key),
    },
    model: { list: async () => ({ data: [{ providerID: "p", id: "one" }, { providerID: "p", id: "nested/two" }] }) },
    session: {
      hook: async (name, callback) => { hooks[name] = callback },
      get: async ({ sessionID }) => { if (!sessions.has(sessionID)) throw Error("missing session"); return sessions.get(sessionID) },
      switchModel: async ({ sessionID, model }) => { sessions.get(sessionID).model = model },
      form: {
        list: async ({ sessionID }) => messages.filter((form) => form.sessionID === sessionID),
        create: async (form) => { messages.push({ ...form, id: `frm_${messages.length}` }) },
        cancel: async ({ formID }) => { messages.splice(messages.findIndex((form) => form.id === formID), 1) },
      },
    },
    command: { transform: async (transform) => transform({ add: (value) => { command = value } }) },
  }
  // Adapt the Promise mocks to the host's Effect API while preserving mutable test fixtures.
  const lift = (target) => new Proxy(target, {
    get(object, key) {
      const value = object[key]
      if (typeof value !== "function") return lift(value)
      return (...args) => Effect.tryPromise({ try: () => value(...args), catch: (error) => error })
    },
  })
  const host = {
    ...lift(ctx),
    storage: lift(ctx.storage),
    model: lift(ctx.model),
    session: {
      ...lift(ctx.session),
      get: lift(ctx.session).get,
      switchModel: (...args) => lift(ctx.session).switchModel(...args),
      form: lift(ctx.session.form),
      hook: (name, callback) => Effect.sync(() => { hooks[name] = (event) => Effect.runPromise(callback(event)) }),
    },
    command: { transform: (transform) => Effect.sync(() => transform({ add: (value) => {
      command = { ...value, execute: (input) => Effect.runPromise(value.execute(input)) }
    } })) },
  }
  await Effect.runPromise(Effect.scoped(plugin.effect(host)))
})

// Model requests have separate resolution and final request checks.
const invoke = (sessionID, text) => command.execute({ sessionID, prompt: { text } })
const resolve = (sessionID, providerID, id, kind = "primary") => ({ sessionID, kind, model: { providerID, id } })

describe("model locks", () => {
  test("set without an argument locks the selected model and preserves its variant", async () => {
    sessions.get("root").model = { providerID: "p", id: "nested/two", variant: "high" }
    await invoke("root", "set")
    expect(storage.get("session/root")).toEqual({ providerID: "p", id: "nested/two" })
    expect(sessions.get("root").model.variant).toBe("high")
    expect(messages.at(-1).fields[0].description).toBe("Model locked to p/nested/two.")
  })

  test("set without a selected model leaves the existing lock unchanged", async () => {
    await invoke("root", "set p/one")
    sessions.get("root").model = undefined
    await invoke("root", "set")
    expect(storage.get("session/root")).toEqual({ providerID: "p", id: "one" })
    expect(messages.at(-1).fields[0].description).toContain("No model is selected")
  })

  test("set without an argument rejects an unavailable selection and descendant changes", async () => {
    sessions.get("root").model = { providerID: "p", id: "missing" }
    await invoke("root", "set")
    expect(storage.size).toBe(0)
    expect(messages.at(-1).fields[0].description).toContain("not available")
    sessions.get("child").model = { providerID: "p", id: "one" }
    await invoke("child", "set")
    expect(storage.size).toBe(0)
    expect(messages.at(-1).fields[0].description).toContain("controlled by root")
  })

  test("set, get, protect descendants, isolate unrelated roots, and clear", async () => {
    await invoke("root", "set p/one")
    expect(sessions.get("root").model).toEqual({ providerID: "p", id: "one" })
    await invoke("grandchild", "get")
    expect(messages.at(-1)).toMatchObject({ sessionID: "grandchild", metadata: { kind: "question", lockmodel: true }, fields: [{ description: "Model lock: p/one (root root)" }] })
    for (const kind of ["primary", "title", "generate", "compaction"]) {
      const event = resolve("grandchild", "p", "one", kind)
      await hooks["experimental.model.resolve"](event)
      expect(event.model).toEqual({ providerID: "p", id: "one" })
      await hooks["model.request"](event)
    }
    const other = resolve("other", "p", "nested/two")
    await hooks["experimental.model.resolve"](other)
    expect(other.model.id).toBe("nested/two")
    await invoke("child", "clear")
    expect(storage.has("session/root")).toBe(true)
    await invoke("root", "clear")
    expect(storage.size).toBe(0)
    const unlocked = resolve("grandchild", "p", "nested/two")
    await hooks["experimental.model.resolve"](unlocked)
    expect(unlocked.model.id).toBe("nested/two")
  })

  test("setting a lock preserves the selected variant only for the same model", async () => {
    sessions.get("root").model = { providerID: "p", id: "one", variant: "high" }
    await invoke("root", "set p/one")
    expect(sessions.get("root").model).toEqual({ providerID: "p", id: "one", variant: "high" })
    expect(storage.get("session/root")).toEqual({ providerID: "p", id: "one" })
    await invoke("root", "set p/nested/two")
    expect(sessions.get("root").model).toEqual({ providerID: "p", id: "nested/two" })
  })

  test("preserve a matching model variant and reject another model", async () => {
    await invoke("root", "set p/one")
    const matching = resolve("root", "p", "one")
    matching.model.variant = "high"
    await hooks["experimental.model.resolve"](matching)
    expect(matching.model.variant).toBe("high")
    const other = resolve("root", "p", "nested/two")
    other.model.variant = "different"
    await expect(hooks["experimental.model.resolve"](other)).rejects.toThrow("differs")
    expect(other.model.variant).toBe("different")
  })

  test("serialize competing commands on the same root, including after failure", async () => {
    let release
    let entered
    const started = new Promise((resolve) => { entered = resolve })
    const gate = new Promise((resolve) => { release = resolve })
    const original = ctx.session.switchModel
    ctx.session.switchModel = async (input) => { entered(); await gate; await original(input) }
    const first = invoke("root", "set p/one")
    await started
    const second = invoke("root", "set p/nested/two")
    const read = invoke("child", "get")
    await Promise.resolve()
    expect(storage.get("session/root").id).toBe("one")
    release()
    await Promise.all([first, second, read])
    expect(storage.get("session/root").id).toBe("nested/two")
    expect(sessions.get("root").model.id).toBe("nested/two")
    expect(messages.at(-1).fields[0].description).toContain("p/nested/two")
    await invoke("root", "set p/missing")
    expect(messages.find((form) => form.sessionID === "root").fields[0].description).toContain("not available")
    await invoke("root", "clear")
    expect(storage.size).toBe(0)
  })

  test("reject same-provider, cross-provider, and final-model mismatches", async () => {
    await invoke("root", "set p/one")
    for (const sessionID of ["root", "child", "grandchild"]) {
      await expect(hooks["experimental.model.resolve"](resolve(sessionID, "p", "nested/two"))).rejects.toThrow("selected model p/nested/two differs")
      await expect(hooks["experimental.model.resolve"](resolve(sessionID, "q", "one"))).rejects.toThrow("differs")
    }
    await expect(hooks["model.request"](resolve("child", "p", "nested/two"))).rejects.toThrow("refusing")
    expect(messages.find((form) => form.sessionID === "child").fields[0].description).toContain("select the locked model or clear the lock")
  })

  test("replace only this plugin's prior result without touching other forms", async () => {
    messages.push({ id: "unrelated", sessionID: "root", metadata: { kind: "question" } })
    await invoke("root", "get")
    await invoke("root", "clear")
    expect(messages.filter((form) => form.sessionID === "root")).toHaveLength(2)
    expect(messages[0].id).toBe("unrelated")
    expect(messages[1].fields[0].description).toBe("Model lock cleared.")
  })

  test("reject a mismatch even if the notification cannot be displayed", async () => {
    await invoke("root", "set p/one")
    ctx.session.form.create = async () => { throw Error("form unavailable") }
    await expect(hooks["model.request"](resolve("root", "p", "nested/two"))).rejects.toThrow("refusing")
  })

  test("reject an explicit primary selection hidden by an earlier resolver", async () => {
    await invoke("root", "set p/one")
    for (const id of ["root", "child"]) {
      sessions.get(id).model = { providerID: "p", id: "nested/two" }
      const rewritten = resolve(id, "p", "one")
      await expect(hooks["experimental.model.resolve"](rewritten)).rejects.toThrow("selected model p/nested/two differs")
      // Auxiliary requests use their own selected model, not the current session selection.
      await hooks["experimental.model.resolve"](resolve(id, "p", "one", "compaction"))
    }
    sessions.get("child").model = undefined
    await hooks["experimental.model.resolve"](resolve("child", "p", "one"))
  })

  test("validate model references, availability, and preserve old locks on error", async () => {
    await invoke("root", "set p/one")
    await invoke("root", "set p/missing")
    expect(messages.at(-1).fields[0].description).toContain("not available")
    for (const text of ["set p", "set p/x#variant", "set p/one extra", "clear extra", ""]) {
      await invoke("root", text)
      expect(messages.at(-1).fields[0].description).toContain("Usage:")
    }
    expect(storage.get("session/root").id).toBe("one")
    await invoke("root", "set p/nested/two")
    expect(storage.get("session/root").id).toBe("nested/two")
  })

  test("fail on storage, ancestry errors, cycles, and corrupt policy", async () => {
    storage.set("session/root", { providerID: "p" })
    await expect(hooks["model.request"](resolve("child", "p", "one"))).rejects.toThrow("invalid stored")
    storage.delete("session/root")
    sessions.get("root").parentID = "grandchild"
    await expect(hooks["experimental.model.resolve"](resolve("child", "p", "one"))).rejects.toThrow("cyclic")
    sessions.get("root").parentID = "missing"
    await expect(hooks["model.request"](resolve("child", "p", "one"))).rejects.toThrow("missing")
    sessions.get("root").parentID = undefined
    ctx.storage.get = async () => { throw Error("storage offline") }
    await expect(hooks["model.request"](resolve("child", "p", "one"))).rejects.toThrow("storage offline")
  })

  test("a failed switch leaves the new lock in place", async () => {
    ctx.session.switchModel = async () => { throw Error("switch failed") }
    await expect(invoke("root", "set p/one")).rejects.toThrow("switch failed")
    expect(storage.get("session/root")).toEqual({ providerID: "p", id: "one" })
    expect(messages.at(-1).fields[0].description).toContain("switching the session failed")
  })
})
