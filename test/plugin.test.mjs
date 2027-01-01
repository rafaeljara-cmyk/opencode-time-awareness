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

test("user prompt arms 5m checkpoint and at 5m arms the 10m checkpoint", async () => {
  useFakeTimeouts()
  const { ctx, hooks, syntheticCalls } = makeCtx()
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
    assert.equal(state.pendingCheckpoints, undefined)

    Date.now = () => startedAt + 5 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => state.pendingCheckpoints?.length === 1)
    assert.equal(state.armedCheckpoint.bucket, 2)
    assert.equal(state.armedCheckpoint.dueAt, startedAt + 10 * 60 * 1000)
    assert.deepEqual(
      state.pendingCheckpoints.map((item) => item.bucket),
      [1],
    )
    assert.equal(state.pendingCheckpoints[0].text, "<checkpoint>5m</checkpoint>")
    assert.equal(syntheticCalls.length, 0)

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
    assert.equal(state.pendingCheckpoints, undefined)
    const deliveredText = user.text
    await hooks.context({ sessionID: "s-active", messages })
    assert.equal(user.text, deliveredText)

    Date.now = () => startedAt + 10 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => state.pendingCheckpoints?.length === 1)
    assert.equal(state.pendingCheckpoints[0].bucket, 2)
    assert.equal(state.pendingCheckpoints[0].text, "<checkpoint>10m</checkpoint>")
    assert.equal(state.armedCheckpoint.bucket, 3)
  } finally {
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("all due checkpoints are queued in order until the next model context", async () => {
  useFakeTimeouts()
  const { ctx, hooks } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 11, 0, 0).getTime()
    Date.now = () => startedAt
    await hooks.prompt({ sessionID: "s-queue", metadata: {} })
    const runtime = globalThis[RUNTIME_KEY]
    const state = runtime.active.get("s-queue")

    Date.now = () => startedAt + 5 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => state.pendingCheckpoints?.length === 1)
    Date.now = () => startedAt + 10 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => state.pendingCheckpoints?.length === 2)
    assert.deepEqual(
      state.pendingCheckpoints.map((item) => item.text),
      ["<checkpoint>5m</checkpoint>", "<checkpoint>10m</checkpoint>"],
    )

    const user = {
      id: "user-queue",
      role: "user",
      sessionID: "s-queue",
      text: "working",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    await hooks.context({ sessionID: "s-queue", messages: [user] })
    assert.match(user.text, /<checkpoint>5m<\/checkpoint> <checkpoint>10m<\/checkpoint>/)
    assert.equal(state.pendingCheckpoints, undefined)
  } finally {
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("end of turn disarms future checkpoints and drops due ones before storage completes", async () => {
  useFakeTimeouts()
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
    const startedAt = new Date(2026, 0, 15, 12, 0, 0).getTime()
    Date.now = () => startedAt
    await hooks.prompt({ sessionID: "s-ended", metadata: {} })
    const runtime = globalThis[RUNTIME_KEY]
    const state = runtime.active.get("s-ended")

    Date.now = () => startedAt + 5 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => state.pendingCheckpoints?.length === 1)
    assert.equal(state.armedCheckpoint.bucket, 2)

    pushEvent({ type: "session.execution.succeeded", data: { sessionID: "s-ended" } })
    await waitFor(() => !runtime.active.has("s-ended"))
    assert.equal(state.armedCheckpoint, undefined)
    assert.equal(state.pendingCheckpoints, undefined)

    const user = {
      id: "user-ended",
      role: "user",
      sessionID: "s-ended",
      text: "hello",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    await hooks.context({ sessionID: "s-ended", messages: [user] })
    assert.equal(user.text.includes("<checkpoint>"), false)

    Date.now = () => startedAt + 15 * 60 * 1000
    mock.timers.tick(10 * 60 * 1000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(runtime.active.has("s-ended"), false)
    assert.equal(syntheticCalls.length, 0)
    releaseStorage()
  } finally {
    releaseStorage()
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("a new user prompt disarms the old turn and arms 5m from the new message", async () => {
  useFakeTimeouts()
  const { ctx, hooks } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const firstAt = new Date(2026, 0, 15, 13, 0, 0).getTime()
    Date.now = () => firstAt
    await hooks.prompt({ sessionID: "s-reset", metadata: {} })
    const runtime = globalThis[RUNTIME_KEY]
    const firstState = runtime.active.get("s-reset")

    const secondAt = firstAt + 2 * 60 * 1000
    Date.now = () => secondAt
    const secondPrompt = { sessionID: "s-reset", metadata: {} }
    await hooks.prompt(secondPrompt)
    const secondState = runtime.active.get("s-reset")
    assert.notEqual(secondState, firstState)
    assert.equal(firstState.armedCheckpoint, undefined)
    assert.equal(secondState.armedCheckpoint.bucket, 1)
    assert.equal(secondState.armedCheckpoint.dueAt, secondAt + 5 * 60 * 1000)

    Date.now = () => firstAt + 5 * 60 * 1000
    mock.timers.tick(3 * 60 * 1000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(secondState.pendingCheckpoints, undefined)

    Date.now = () => secondAt + 5 * 60 * 1000
    mock.timers.tick(2 * 60 * 1000)
    await waitFor(() => secondState.pendingCheckpoints?.length === 1)
    assert.equal(secondState.pendingCheckpoints[0].startedAt, secondAt)
    assert.equal(secondState.pendingCheckpoints[0].text, "<checkpoint>5m</checkpoint>")
  } finally {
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

test("checkpoints are delivered even when visible context tags are disabled", async () => {
  useFakeTimeouts()
  const { ctx, hooks } = makeCtx({ context: false, checkpoints: { enabled: true } })
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 14, 0, 0).getTime()
    Date.now = () => startedAt
    const prompt = { sessionID: "s-quiet", metadata: {} }
    await hooks.prompt(prompt)
    assert.equal(prompt.metadata.timeAwarenessSentAt, startedAt)
    const runtime = globalThis[RUNTIME_KEY]
    const state = runtime.active.get("s-quiet")

    Date.now = () => startedAt + 5 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => state.pendingCheckpoints?.length === 1)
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
    mock.timers.reset()
    Date.now = realNow
  }
})

test("turn end during a history check leaves no pending or armed checkpoint", async () => {
  useFakeTimeouts()
  const { ctx, hooks, pushEvent } = makeCtx()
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

    pushEvent({ type: "session.idle", data: { sessionID: "s-race" } })
    await waitFor(() => !runtime.active.has("s-race"))

    releaseContext()
    await waitFor(() => runtime.sending.size === 0)
    assert.equal(state.armedCheckpoint, undefined)
    assert.equal(state.pendingCheckpoints, undefined)
    for (const key of runtime.claims) {
      assert.equal(key.startsWith("s-race:"), false)
    }
    Date.now = () => startedAt + 15 * 60 * 1000
    mock.timers.tick(10 * 60 * 1000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(runtime.active.has("s-race"), false)
  } finally {
    releaseContext()
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})
