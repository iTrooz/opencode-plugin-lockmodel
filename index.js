import { Effect, Semaphore } from "effect"

// Enforce a root session's durable model policy on its descendant sessions.
export default {
  id: "lockmodel",
  effect: (ctx) => Effect.gen(function* () {
    const commands = new Map()

    // Resolve ancestry for each operation so resumed children inherit the current policy.
    const root = (sessionID) => Effect.gen(function* () {
      const seen = new Set()
      let id = sessionID
      while (true) {
        if (seen.has(id)) throw new Error("lockmodel: cyclic session ancestry")
        seen.add(id)
        const session = yield* ctx.session.get({ sessionID: id })
        if (!session || typeof session !== "object") throw new Error("lockmodel: session unavailable")
        if (!session.parentID) return id
        if (typeof session.parentID !== "string") throw new Error("lockmodel: invalid parent session")
        id = session.parentID
      }
    })

    // Treat corrupted policy data as an error rather than disabling enforcement.
    const policy = (sessionID) => Effect.gen(function* () {
      const id = yield* root(sessionID)
      const model = yield* ctx.storage.get(`session/${id}`)
      if (model === undefined) return { id }
      if (!model || typeof model.providerID !== "string" || !model.providerID || typeof model.id !== "string" || !model.id)
        throw new Error("lockmodel: invalid stored model policy")
      return { id, model }
    })

    // Form events must retain the command's Location so both clients see them immediately.
    const showResult = (sessionID, text) => Effect.gen(function* () {
      const old = yield* ctx.session.form.list({ sessionID })
      yield* ctx.session.form.create({
        sessionID,
        title: "Model lock",
        metadata: { kind: "question", lockmodel: true },
        fields: [{ key: "ack", type: "string", title: "Model lock", description: text,
          options: [{ value: "OK", label: "OK" }] }],
      })
      for (const form of old.filter((item) => item.metadata?.lockmodel === true)) {
        yield* ctx.session.form.cancel({ sessionID, formID: form.id }).pipe(Effect.catch((error) =>
          ctx.session.form.list({ sessionID }).pipe(Effect.flatMap((pending) =>
            pending.some((item) => item.id === form.id) ? Effect.fail(error) : Effect.void)),
        ))
      }
    })

    // Report mismatches when possible, but never let a notification failure permit a request.
    const reject = (sessionID, message) => Effect.gen(function* () {
      yield* showResult(sessionID, message).pipe(Effect.catchCause(() => Effect.void))
      throw new Error(message)
    })

    yield* ctx.session.hook("experimental.model.resolve", (event) => Effect.gen(function* () {
      const { model } = yield* policy(event.sessionID)
      if (!model) return
      // Earlier resolvers can rewrite the event; primary requests also check the session's explicit selection.
      if (event.kind === "primary") {
        const selected = (yield* ctx.session.get({ sessionID: event.sessionID })).model
        if (selected && (selected.providerID !== model.providerID || selected.id !== model.id))
          return yield* reject(event.sessionID, `lockmodel: selected model ${selected.providerID}/${selected.id} differs from locked model ${model.providerID}/${model.id}; select the locked model or clear the lock`)
      }
      if (event.model.providerID !== model.providerID || event.model.id !== model.id)
        return yield* reject(event.sessionID, `lockmodel: selected model ${event.model.providerID}/${event.model.id} differs from locked model ${model.providerID}/${model.id}; select the locked model or clear the lock`)
    }))

    // Check the final resolved model again in case another resolver changed it.
    yield* ctx.session.hook("model.request", (event) => Effect.gen(function* () {
      const { model } = yield* policy(event.sessionID)
      if (model && (event.model.providerID !== model.providerID || event.model.id !== model.id))
        return yield* reject(event.sessionID, `lockmodel: refusing ${event.model.providerID}/${event.model.id}; locked to ${model.providerID}/${model.id}; select the locked model or clear the lock`)
    }))

    yield* ctx.command.transform((editor) => editor.add({
      name: "lockmodel",
      description: "Lock this session tree to a model: set [provider/model], get, clear",
      execute: ({ sessionID, prompt }) => Effect.gen(function* () {
        const args = (prompt.text || "").trim().split(/\s+/).filter(Boolean)
        const id = yield* root(sessionID)
        let queue = commands.get(id)
        if (!queue) {
          queue = { semaphore: Semaphore.makeUnsafe(1), users: 0 }
          commands.set(id, queue)
        }
        queue.users++
        yield* Effect.gen(function* () {
          const { model } = yield* policy(sessionID)
          let text
          if (args.length === 1 && args[0] === "get") {
            text = model ? `Model lock: ${model.providerID}/${model.id} (root ${id})` : "Model lock: not set"
          } else if (sessionID !== id) {
            text = `Model lock is controlled by root session ${id}; use /lockmodel there.`
          } else if (args.length === 1 && args[0] === "clear") {
            yield* ctx.storage.remove(`session/${id}`)
            text = "Model lock cleared."
          } else if (args[0] === "set" && (args.length === 1 || (args.length === 2 && /^[^\s/#]+\/[^\s#]+$/.test(args[1])))) {
            const selected = (yield* ctx.session.get({ sessionID })).model
            const slash = args[1]?.indexOf("/")
            const requested = args[1]
              ? { providerID: args[1].slice(0, slash), id: args[1].slice(slash + 1) }
              : selected && { providerID: selected.providerID, id: selected.id }
            if (!requested) {
              text = "No model is selected for this session; select one or specify /lockmodel set provider/model. The existing lock is unchanged."
            } else if (!(yield* ctx.model.list()).data.some((item) => item.providerID === requested.providerID && item.id === requested.id)) {
              text = `Model ${requested.providerID}/${requested.id} is not available; the existing lock is unchanged.`
            } else {
              const reference = `${requested.providerID}/${requested.id}`
              yield* ctx.storage.set(`session/${id}`, requested)
              if (selected?.providerID !== requested.providerID || selected.id !== requested.id) {
                yield* ctx.session.switchModel({ sessionID, model: requested }).pipe(Effect.catch((error) =>
                  showResult(sessionID, `Model locked to ${reference}, but switching the session failed. Select it manually or clear the lock. ${error instanceof Error ? error.message : String(error)}`).pipe(Effect.andThen(Effect.fail(error))),
                ))
              }
              text = `Model locked to ${reference}.`
            }
          } else {
            text = "Usage: /lockmodel set [provider/model] | /lockmodel get | /lockmodel clear"
          }
          yield* showResult(sessionID, text)
        }).pipe(
          Semaphore.withPermit(queue.semaphore),
          Effect.ensuring(Effect.sync(() => {
            if (--queue.users === 0) commands.delete(id)
          })),
        )
      }),
    }))
  }),
}
