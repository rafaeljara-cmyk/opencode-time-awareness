import assert from "node:assert/strict"
import test from "node:test"

import plugin from "../src/index.ts"

const RUNTIME_KEY = Symbol.for("gridlery.time-awareness.checkpoint-runtime")
const realNow = Date.now

function makeCtx(options = {}) {
  const hooks = {}
  const storage = new Map()
  const queue = []
  const syntheticCalls = []
  let waiter = null
  let messageSeq = 0
  const ctx = {
    options: { server: { events: [], ...options } },
    session: {
      hook: async (name, fn) => {
        hooks[name] = fn
        return { dispose: async () => {} }
      },
      get: async ({ sessionID }) => ({ id: sessionID }),
      context: async () => {
        ctx._contextStarted = true
        if (ctx._contextGate) await ctx._contextGate
        return ctx._context ?? []
      },
      synthetic: async (payload) => {
        syntheticCalls.push(payload)
        return { id: `inbox-${++messageSeq}` }
      },
    },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => {
        if (ctx._storageSetHook) await ctx._storageSetHook(key, value)
        storage.set(key, value)
      },
      remove: async (key) => {
        storage.delete(key)
      },
    },
    event: {
      subscribe: ({ signal }) => ({
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (queue.length > 0) {
                return Promise.resolve({ done: false, value: queue.shift() })
              }
              if (signal?.aborted) {
                return Promise.resolve({ done: true, value: undefined })
              }
              return new Promise((resolve) => {
                const onAbort = () => resolve({ done: true, value: undefined })
                signal?.addEventListener("abort", onAbort, { once: true })
                waiter = (value) => {
                  signal?.removeEventListener("abort", onAbort)
                  resolve(value ? { done: false, value } : { done: true, value: undefined })
                }
              })
            },
            return() {
              return Promise.resolve({ done: true, value: undefined })
            },
          }
        },
      }),
    },
  }
  const pushEvent = (event) => {
    if (waiter) {
      const resolve = waiter
      waiter = null
      resolve(event)
    } else {
      queue.push(event)
    }
  }
  return { ctx, hooks, pushEvent, syntheticCalls }
}

function resetRuntime() {
  const runtime = globalThis[RUNTIME_KEY]
  if (!runtime) return
  if (runtime.timer) {
    clearInterval(runtime.timer)
    runtime.timer = null
  }
  for (const map of [
    runtime.active,
    runtime.lastUserMessageAt,
    runtime.lastPromptAt,
    runtime.lastAssistantResponseAt,
    runtime.contexts,
  ]) {
    map?.clear()
  }
  for (const set of [
    runtime.claims,
    runtime.sending,
    runtime.eventClaims,
    runtime.eventSending,
  ]) {
    set?.clear()
  }
  runtime.ctx = null
  runtime.send = null
}

async function waitFor(predicate, attempts = 50) {
  for (let index = 0; index < attempts; index += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error("condition was not met")
}

test("active-turn checkpoint attaches to the latest user context on the next model call", async () => {
  const { ctx, hooks, syntheticCalls } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 10, 0, 0).getTime()
    Date.now = () => startedAt
    const prompt = { sessionID: "s-active", metadata: {} }
    await hooks.prompt(prompt)
    assert.equal(prompt.metadata.timeAwarenessSentAt, startedAt)
    const runtime = globalThis[RUNTIME_KEY]

    Date.now = () => startedAt + 5 * 60 * 1000
    await runtime.send("s-active", ctx)
    const state = runtime.active.get("s-active")
    assert.equal(syntheticCalls.length, 0)
    assert.ok(state.pendingCheckpoint)
    assert.equal(state.pendingCheckpoint.bucket, 1)
    assert.equal(state.pendingCheckpoint.startedAt, startedAt)
    assert.match(state.pendingCheckpoint.text, /^<checkpoint>5m<\/checkpoint>$/)

    const user = {
      id: "user-1",
      role: "user",
      sessionID: "s-active",
      text: "keep going",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    const messages = [user]
    await hooks.context({ sessionID: "s-active", messages })
    assert.match(user.text, /<checkpoint>5m<\/checkpoint>/)
    assert.equal(state.pendingCheckpoint, undefined)

    const deliveredText = user.text
    await hooks.context({ sessionID: "s-active", messages })
    assert.equal(user.text, deliveredText)
  } finally {
    await cleanup()
    resetRuntime()
    Date.now = realNow
  }
})

test("end of turn clears a pending checkpoint before a delayed storage write finishes", async () => {
  const { ctx, hooks, pushEvent, syntheticCalls } = makeCtx()
  let releaseStorage
  const storageGate = new Promise((resolve) => {
    releaseStorage = resolve
  })
  ctx._storageSetHook = async (key) => {
    if (key.startsWith("time-awareness:lastAssistantResponse:")) await storageGate
  }
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 11, 0, 0).getTime()
    Date.now = () => startedAt
    await hooks.prompt({ sessionID: "s-ended", metadata: {} })
    const runtime = globalThis[RUNTIME_KEY]

    Date.now = () => startedAt + 5 * 60 * 1000
    await runtime.send("s-ended", ctx)
    assert.ok(runtime.active.get("s-ended")?.pendingCheckpoint)

    pushEvent({ type: "session.execution.succeeded", data: { sessionID: "s-ended" } })
    await waitFor(() => !runtime.active.has("s-ended"))

    const user = {
      id: "user-ended",
      role: "user",
      sessionID: "s-ended",
      text: "hello",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    await hooks.context({ sessionID: "s-ended", messages: [user] })
    assert.equal(user.text.includes("<checkpoint>"), false)

    releaseStorage()
    await runtime.send("s-ended", ctx)
    assert.equal(syntheticCalls.length, 0)
    assert.equal(runtime.active.has("s-ended"), false)
  } finally {
    releaseStorage()
    await cleanup()
    resetRuntime()
    Date.now = realNow
  }
})

test("a new user prompt discards the previous turn pending checkpoint", async () => {
  const { ctx, hooks } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 12, 0, 0).getTime()
    Date.now = () => startedAt
    await hooks.prompt({ sessionID: "s-reset", metadata: {} })
    const runtime = globalThis[RUNTIME_KEY]

    Date.now = () => startedAt + 5 * 60 * 1000
    await runtime.send("s-reset", ctx)
    assert.ok(runtime.active.get("s-reset")?.pendingCheckpoint)

    const nextAt = startedAt + 5 * 60 * 1000 + 30_000
    Date.now = () => nextAt
    await hooks.prompt({ sessionID: "s-reset", metadata: {} })
    assert.equal(runtime.active.get("s-reset")?.pendingCheckpoint, undefined)

    const user = {
      id: "user-new",
      role: "user",
      sessionID: "s-reset",
      text: "new request",
      metadata: { timeAwarenessSentAt: nextAt },
    }
    await hooks.context({ sessionID: "s-reset", messages: [user] })
    assert.equal(user.text.includes("<checkpoint>"), false)
  } finally {
    await cleanup()
    resetRuntime()
    Date.now = realNow
  }
})

test("checkpoints are delivered even when visible context tags are disabled", async () => {
  const { ctx, hooks } = makeCtx({ context: false, checkpoints: { enabled: true } })
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 13, 0, 0).getTime()
    Date.now = () => startedAt
    const prompt = { sessionID: "s-quiet", metadata: {} }
    await hooks.prompt(prompt)
    assert.equal(prompt.metadata.timeAwarenessSentAt, startedAt)
    const runtime = globalThis[RUNTIME_KEY]

    Date.now = () => startedAt + 5 * 60 * 1000
    await runtime.send("s-quiet", ctx)
    const user = {
      id: "user-quiet",
      role: "user",
      sessionID: "s-quiet",
      text: "hello",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    await hooks.context({ sessionID: "s-quiet", messages: [user] })
    assert.match(user.text, /<checkpoint>5m<\/checkpoint>/)
    assert.equal(user.text.includes("<t>"), false)
  } finally {
    await cleanup()
    resetRuntime()
    Date.now = realNow
  }
})

test("turn end while a checkpoint history check is in flight does not leave a pending checkpoint", async () => {
  const { ctx, hooks, pushEvent } = makeCtx()
  let releaseContext
  const contextGate = new Promise((resolve) => {
    releaseContext = resolve
  })
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 14, 0, 0).getTime()
    Date.now = () => startedAt
    await hooks.prompt({ sessionID: "s-race", metadata: {} })
    const runtime = globalThis[RUNTIME_KEY]

    Date.now = () => startedAt + 5 * 60 * 1000
    ctx._contextGate = contextGate
    const sending = runtime.send("s-race", ctx)
    await waitFor(() => ctx._contextStarted === true)

    pushEvent({ type: "session.idle", data: { sessionID: "s-race" } })
    await waitFor(() => !runtime.active.has("s-race"))

    releaseContext()
    await sending
    assert.equal(runtime.active.has("s-race"), false)
    for (const key of runtime.claims) {
      assert.equal(key.startsWith("s-race:"), false)
    }
  } finally {
    releaseContext()
    await cleanup()
    resetRuntime()
    Date.now = realNow
  }
})
