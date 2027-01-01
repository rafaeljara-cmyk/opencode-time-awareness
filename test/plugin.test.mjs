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
      context: async () => ctx._context ?? [],
      synthetic: async (payload) => {
        syntheticCalls.push(payload)
        return { id: `inbox-${++messageSeq}` }
      },
    },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => {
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
    runtime.turnTokens,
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

test("active-turn checkpoint uses steer delivery without resuming a new turn", async () => {
  const { ctx, hooks, syntheticCalls } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 10, 0, 0).getTime()
    Date.now = () => startedAt
    const prompt = { sessionID: "s-active", metadata: {} }
    await hooks.prompt(prompt)
    assert.ok(prompt.metadata.timeAwarenessTurn)
    const runtime = globalThis[RUNTIME_KEY]

    Date.now = () => startedAt + 5 * 60 * 1000
    await runtime.send("s-active", ctx)
    assert.equal(syntheticCalls.length, 1)
    const call = syntheticCalls[0]
    assert.equal(call.delivery, "steer")
    assert.equal(call.resume, false)
    assert.equal(call.metadata.source, "time-awareness")
    assert.equal(call.metadata.bucket, 1)
    assert.equal(call.metadata.timeAwarenessTurn, prompt.metadata.timeAwarenessTurn)
    assert.match(call.text, /<checkpoint>5m<\/checkpoint>/)
  } finally {
    await cleanup()
    resetRuntime()
    Date.now = realNow
  }
})

test("stale checkpoint synthetic after a newer user message is removed from context", async () => {
  const { ctx, hooks } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const firstAt = new Date(2026, 0, 15, 11, 0, 0).getTime()
    Date.now = () => firstAt
    const firstPrompt = { sessionID: "s-stale", metadata: {} }
    await hooks.prompt(firstPrompt)
    const firstToken = firstPrompt.metadata.timeAwarenessTurn
    assert.ok(firstToken)

    const secondAt = firstAt + 6 * 60 * 1000
    Date.now = () => secondAt
    const secondPrompt = { sessionID: "s-stale", metadata: {} }
    await hooks.prompt(secondPrompt)
    const secondToken = secondPrompt.metadata.timeAwarenessTurn
    assert.notEqual(secondToken, firstToken)

    const oldCheckpoint = {
      id: "synthetic-old",
      role: "user",
      text: "<checkpoint>5m</checkpoint>",
      metadata: {
        source: "time-awareness",
        bucket: 1,
        startedAt: firstAt,
        timeAwarenessTurn: firstToken,
      },
    }
    const currentCheckpoint = {
      id: "synthetic-current",
      role: "user",
      text: "<checkpoint>5m</checkpoint>",
      metadata: {
        source: "time-awareness",
        bucket: 1,
        startedAt: secondAt,
        timeAwarenessTurn: secondToken,
      },
    }
    const currentUser = {
      id: "user-2",
      role: "user",
      text: "new work",
      metadata: {
        timeAwarenessSentAt: secondAt,
        timeAwarenessTurn: secondToken,
      },
    }
    const messages = [oldCheckpoint, currentCheckpoint, currentUser]
    await hooks.context({ sessionID: "s-stale", messages })
    assert.equal(messages.includes(oldCheckpoint), false)
    assert.equal(messages.includes(currentCheckpoint), true)
    assert.equal(messages.includes(currentUser), true)
  } finally {
    await cleanup()
    resetRuntime()
    Date.now = realNow
  }
})

test("stale checkpoint is filtered even when visible context tags are disabled", async () => {
  const { ctx, hooks } = makeCtx({ context: false, checkpoints: { enabled: true } })
  const cleanup = await plugin.setup(ctx)
  try {
    assert.equal(typeof hooks.context, "function")
    const firstAt = new Date(2026, 0, 15, 12, 0, 0).getTime()
    Date.now = () => firstAt
    const firstPrompt = { sessionID: "s-filter", metadata: {} }
    await hooks.prompt(firstPrompt)

    const secondAt = firstAt + 6 * 60 * 1000
    Date.now = () => secondAt
    const secondPrompt = { sessionID: "s-filter", metadata: {} }
    await hooks.prompt(secondPrompt)

    const oldCheckpoint = {
      id: "synthetic-old",
      role: "user",
      text: "<checkpoint>5m</checkpoint>",
      metadata: {
        source: "time-awareness",
        bucket: 1,
        startedAt: firstAt,
        timeAwarenessTurn: firstPrompt.metadata.timeAwarenessTurn,
      },
    }
    const newUser = {
      id: "user-new",
      role: "user",
      text: "hello",
      metadata: {
        timeAwarenessSentAt: secondAt,
        timeAwarenessTurn: secondPrompt.metadata.timeAwarenessTurn,
      },
    }
    const messages = [oldCheckpoint, newUser]
    await hooks.context({ sessionID: "s-filter", messages })
    assert.equal(messages.includes(oldCheckpoint), false)
    assert.equal(messages.includes(newUser), true)
    assert.equal(newUser.text, "hello")
  } finally {
    await cleanup()
    resetRuntime()
    Date.now = realNow
  }
})

test("ended turns do not send checkpoints after execution finishes", async () => {
  const { ctx, hooks, pushEvent, syntheticCalls } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 13, 0, 0).getTime()
    Date.now = () => startedAt
    await hooks.prompt({ sessionID: "s-ended", metadata: {} })
    const runtime = globalThis[RUNTIME_KEY]
    await waitFor(() => runtime.active.has("s-ended"))

    pushEvent({ type: "session.execution.succeeded", data: { sessionID: "s-ended" } })
    await waitFor(() => !runtime.active.has("s-ended"))

    Date.now = () => startedAt + 10 * 60 * 1000
    await runtime.send("s-ended", ctx)
    assert.equal(syntheticCalls.length, 0)
  } finally {
    await cleanup()
    resetRuntime()
    Date.now = realNow
  }
})
