import assert from "node:assert/strict"
import test, { mock } from "node:test"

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

async function waitFor(predicate, attempts = 100) {
  for (let index = 0; index < attempts; index += 1) {
    if (predicate()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error("condition was not met")
}

function useFakeTimeouts() {
  mock.timers.enable({ apis: ["setTimeout"] })
}

test("user prompt arms a 5m checkpoint and sends it as a hidden synthetic message", async () => {
  useFakeTimeouts()
  const { ctx, hooks, pushEvent, syntheticCalls } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 10, 0, 0).getTime()
    Date.now = () => startedAt
    const prompt = { sessionID: "s-active", metadata: {} }
    await hooks.prompt(prompt)
    assert.equal(prompt.metadata.timeAwarenessSentAt, startedAt)
    const runtime = globalThis[RUNTIME_KEY]
    const state = runtime.active.get("s-active")
    assert.equal(state.armedCheckpoint.bucket, 1)
    assert.equal(state.armedCheckpoint.dueAt, startedAt + 5 * 60 * 1000)

    Date.now = () => startedAt + 5 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => syntheticCalls.length === 1)
    const call = syntheticCalls[0]
    assert.equal(call.delivery, "steer")
    assert.equal(call.resume, false)
    assert.equal(call.metadata.source, "time-awareness")
    assert.equal(call.metadata.bucket, 1)
    assert.equal(call.metadata.startedAt, startedAt)
    assert.equal(call.text, "<checkpoint>5m</checkpoint>")
    assert.equal(state.pendingInboxID, "inbox-1")
    assert.equal(state.armedCheckpoint.bucket, 2)
    assert.equal(state.armedCheckpoint.dueAt, startedAt + 10 * 60 * 1000)

    pushEvent({ type: "session.inbox.delivered", data: { sessionID: "s-active", inboxID: "inbox-1" } })
    await waitFor(() => state.pendingInboxID === undefined)

    Date.now = () => startedAt + 10 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => syntheticCalls.length === 2)
    assert.equal(syntheticCalls[1].metadata.bucket, 2)
    assert.equal(syntheticCalls[1].text, "<checkpoint>10m</checkpoint>")
    assert.equal(state.armedCheckpoint.bucket, 3)
  } finally {
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("checkpoint synthetic messages are not appended to an earlier user message", async () => {
  useFakeTimeouts()
  const { ctx, hooks } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 11, 0, 0).getTime()
    Date.now = () => startedAt
    await hooks.prompt({ sessionID: "s-cache", metadata: {} })
    const runtime = globalThis[RUNTIME_KEY]
    const state = runtime.active.get("s-cache")
    Date.now = () => startedAt + 5 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => state.pendingInboxID !== undefined)

    const user = {
      id: "user-cache",
      role: "user",
      sessionID: "s-cache",
      text: "keep going",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    await hooks.context({ sessionID: "s-cache", messages: [user] })
    assert.equal(user.text.includes("<checkpoint>"), false)
  } finally {
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("new user prompt disarms the old turn and arms 5m from the new message", async () => {
  useFakeTimeouts()
  const { ctx, hooks, syntheticCalls } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const firstAt = new Date(2026, 0, 15, 13, 0, 0).getTime()
    Date.now = () => firstAt
    await hooks.prompt({ sessionID: "s-reset", metadata: {} })
    const runtime = globalThis[RUNTIME_KEY]
    const firstState = runtime.active.get("s-reset")

    const secondAt = firstAt + 2 * 60 * 1000
    Date.now = () => secondAt
    await hooks.prompt({ sessionID: "s-reset", metadata: {} })
    const secondState = runtime.active.get("s-reset")
    assert.notEqual(secondState, firstState)
    assert.equal(firstState.armedCheckpoint, undefined)
    assert.equal(secondState.armedCheckpoint.bucket, 1)
    assert.equal(secondState.armedCheckpoint.dueAt, secondAt + 5 * 60 * 1000)

    Date.now = () => firstAt + 5 * 60 * 1000
    mock.timers.tick(3 * 60 * 1000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(syntheticCalls.length, 0)

    Date.now = () => secondAt + 5 * 60 * 1000
    mock.timers.tick(2 * 60 * 1000)
    await waitFor(() => syntheticCalls.length === 1)
    assert.equal(syntheticCalls[0].metadata.startedAt, secondAt)
    assert.equal(syntheticCalls[0].text, "<checkpoint>5m</checkpoint>")
  } finally {
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("turn end before due disarms the checkpoint timer", async () => {
  useFakeTimeouts()
  const { ctx, hooks, pushEvent, syntheticCalls } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 12, 0, 0).getTime()
    Date.now = () => startedAt
    await hooks.prompt({ sessionID: "s-ended", metadata: {} })
    const runtime = globalThis[RUNTIME_KEY]
    const state = runtime.active.get("s-ended")

    pushEvent({ type: "session.execution.succeeded", data: { sessionID: "s-ended" } })
    await waitFor(() => !runtime.active.has("s-ended"))
    assert.equal(state.armedCheckpoint, undefined)

    Date.now = () => startedAt + 20 * 60 * 1000
    mock.timers.tick(20 * 60 * 1000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(syntheticCalls.length, 0)
    assert.equal(runtime.active.has("s-ended"), false)
  } finally {
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("turn end during a history check does not send a checkpoint after the turn ended", async () => {
  useFakeTimeouts()
  const { ctx, hooks, pushEvent, syntheticCalls } = makeCtx()
  let releaseContext
  const contextGate = new Promise((resolve) => {
    releaseContext = resolve
  })
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 15, 0, 0).getTime()
    Date.now = () => startedAt
    await hooks.prompt({ sessionID: "s-race", metadata: {} })
    const runtime = globalThis[RUNTIME_KEY]
    const state = runtime.active.get("s-race")

    ctx._contextGate = contextGate
    Date.now = () => startedAt + 5 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => ctx._contextStarted === true)

    pushEvent({ type: "session.execution.succeeded", data: { sessionID: "s-race" } })
    await waitFor(() => !runtime.active.has("s-race"))

    releaseContext()
    await waitFor(() => runtime.sending.size === 0)
    assert.equal(state.armedCheckpoint, undefined)
    assert.equal(syntheticCalls.length, 0)
    for (const key of runtime.claims) {
      assert.equal(key.startsWith("s-race:"), false)
    }
  } finally {
    releaseContext()
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("hidden clock tag follows the system locale hour format", async () => {
  const { ctx, hooks } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 14, 5, 0).getTime()
    Date.now = () => startedAt
    await hooks.prompt({ sessionID: "s-clock", metadata: {} })
    const user = {
      id: "user-clock",
      role: "user",
      sessionID: "s-clock",
      text: "hello",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    await hooks.context({ sessionID: "s-clock", messages: [user] })
    const expected = new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(startedAt))
    assert.equal(user.text.includes(`<t>${expected}</t>`), true)
  } finally {
    await cleanup()
    resetRuntime()
    Date.now = realNow
  }
})

test("checkpoint synthetic messages are sent even when visible context tags are disabled", async () => {
  useFakeTimeouts()
  const { ctx, hooks, syntheticCalls } = makeCtx({ context: false, checkpoints: { enabled: true } })
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 14, 0, 0).getTime()
    Date.now = () => startedAt
    const prompt = { sessionID: "s-quiet", metadata: {} }
    await hooks.prompt(prompt)
    assert.equal(prompt.metadata.timeAwarenessSentAt, startedAt)

    Date.now = () => startedAt + 5 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => syntheticCalls.length === 1)
    assert.match(syntheticCalls[0].text, /<checkpoint>5m<\/checkpoint>/)
    const user = {
      id: "user-quiet",
      role: "user",
      sessionID: "s-quiet",
      text: "hello",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    await hooks.context({ sessionID: "s-quiet", messages: [user] })
    assert.equal(user.text.includes("<t>"), false)
    assert.equal(user.text.includes("<checkpoint>"), false)
  } finally {
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("stale checkpoint synthetic messages from an earlier turn are removed from context", async () => {
  const { ctx, hooks } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const firstAt = new Date(2026, 0, 15, 11, 0, 0).getTime()
    const secondAt = firstAt + 6 * 60 * 1000
    Date.now = () => secondAt
    const staleCheckpoint = {
      id: "synthetic-old",
      role: "user",
      type: "synthetic",
      text: "<checkpoint>5m</checkpoint>",
      metadata: { source: "time-awareness", bucket: 1, startedAt: firstAt },
    }
    const currentCheckpoint = {
      id: "synthetic-current",
      role: "user",
      type: "synthetic",
      text: "<checkpoint>5m</checkpoint>",
      metadata: { source: "time-awareness", bucket: 1, startedAt: secondAt + 5 },
    }
    const currentUser = {
      id: "user-2",
      role: "user",
      type: "user",
      text: "new work",
      metadata: { timeAwarenessSentAt: secondAt },
    }
    const messages = [staleCheckpoint, currentCheckpoint, currentUser]
    await hooks.context({ sessionID: "s-stale", messages })
    assert.equal(messages.includes(staleCheckpoint), false)
    assert.equal(messages.includes(currentCheckpoint), true)
    assert.equal(messages.includes(currentUser), true)
  } finally {
    await cleanup()
    resetRuntime()
    Date.now = realNow
  }
})
