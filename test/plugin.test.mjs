import assert from "node:assert/strict"
import test from "node:test"

import plugin from "../src/index.ts"

const RUNTIME_KEY = Symbol.for("gridlery.time-awareness.checkpoint-runtime")
const realNow = Date.now

function makeCtx(options = {}) {
  const hooks = {}
  const storage = new Map()
  const queue = []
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
      synthetic: async () => ({ id: `inbox-${++messageSeq}` }),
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
  return { ctx, hooks, pushEvent }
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
    runtime.endedTurns,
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

test("checkpoint tags land once per five-minute bucket on the latest user message", async () => {
  const { ctx, hooks } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 10, 0, 0).getTime()
    Date.now = () => startedAt
    const prompt = { sessionID: "s-basic", metadata: {} }
    await hooks.prompt(prompt)
    assert.equal(prompt.metadata.timeAwarenessSentAt, startedAt)
    await hooks.context({
      sessionID: "s-basic",
      messages: [{ id: "m1", role: "user", text: "work", metadata: { ...prompt.metadata } }],
    })
    const runtime = globalThis[RUNTIME_KEY]

    Date.now = () => startedAt + 5 * 60 * 1000
    await runtime.send("s-basic", ctx)
    const first = {
      id: "m1",
      role: "user",
      text: "work",
      metadata: { ...prompt.metadata },
    }
    await hooks.context({ sessionID: "s-basic", messages: [first] })
    assert.match(first.text, /<t>10:00<\/t> <checkpoint>5m<\/checkpoint>$/)

    await runtime.send("s-basic", ctx)
    const sameBucket = {
      id: "m1",
      role: "user",
      text: "work",
      metadata: { ...prompt.metadata },
    }
    await hooks.context({ sessionID: "s-basic", messages: [sameBucket] })
    assert.doesNotMatch(sameBucket.text, /<checkpoint>/)

    Date.now = () => startedAt + 10 * 60 * 1000
    await runtime.send("s-basic", ctx)
    const second = {
      id: "m1",
      role: "user",
      text: "work",
      metadata: { ...prompt.metadata },
    }
    await hooks.context({ sessionID: "s-basic", messages: [second] })
    assert.match(second.text, /<checkpoint>10m<\/checkpoint>$/)
  } finally {
    await cleanup()
    resetRuntime()
    Date.now = realNow
  }
})

test("checkpoints still reach the model after context compaction", async () => {
  const { ctx, hooks } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 11, 0, 0).getTime()
    Date.now = () => startedAt
    const prompt = { sessionID: "s-compaction", metadata: {} }
    await hooks.prompt(prompt)
    const runtime = globalThis[RUNTIME_KEY]

    Date.now = () => startedAt + 10 * 60 * 1000
    await runtime.send("s-compaction", ctx)
    const summary = {
      role: "user",
      text: "<conversation-checkpoint>Earlier summary</conversation-checkpoint>",
      metadata: { keepID: "msg_previous" },
    }
    await hooks.context({
      sessionID: "s-compaction",
      messages: [summary, { role: "assistant", text: "" }],
    })
    assert.match(summary.text, /<checkpoint>10m<\/checkpoint>$/)

    const fresh = {
      role: "user",
      text: "<conversation-checkpoint>Fresh summary</conversation-checkpoint>",
      metadata: {},
    }
    await hooks.context({ sessionID: "s-compaction", messages: [fresh] })
    assert.doesNotMatch(fresh.text, /<checkpoint>/)
  } finally {
    await cleanup()
    resetRuntime()
    Date.now = realNow
  }
})

test("a checkpoint is recovered after plugin reload mid-turn", async () => {
  const first = makeCtx()
  const firstCleanup = await plugin.setup(first.ctx)
  const startedAt = new Date(2026, 0, 15, 12, 0, 0).getTime()
  try {
    Date.now = () => startedAt
    await first.hooks.prompt({ sessionID: "s-reload", metadata: {} })
  } finally {
    await firstCleanup()
    resetRuntime()
  }

  const second = makeCtx()
  const secondCleanup = await plugin.setup(second.ctx)
  try {
    Date.now = () => startedAt + 5 * 60 * 1000
    const message = {
      id: "m-reload",
      role: "user",
      text: "work",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    await second.hooks.context({ sessionID: "s-reload", messages: [message] })
    assert.match(message.text, /<checkpoint>5m<\/checkpoint>$/)
  } finally {
    await secondCleanup()
    resetRuntime()
    Date.now = realNow
  }
})

test("plugin reloads keep the 10-minute checkpoint bucket schedule", async () => {
  const first = makeCtx()
  const firstCleanup = await plugin.setup(first.ctx)
  const startedAt = new Date(2026, 0, 15, 14, 0, 0).getTime()
  try {
    Date.now = () => startedAt
    const prompt = { sessionID: "s-reload-bucket", metadata: {} }
    await first.hooks.prompt(prompt)
    await first.hooks.context({
      sessionID: "s-reload-bucket",
      messages: [{ id: "m-bucket", role: "user", text: "work", metadata: { ...prompt.metadata } }],
    })
    const runtime = globalThis[RUNTIME_KEY]
    Date.now = () => startedAt + 5 * 60 * 1000
    await runtime.send("s-reload-bucket", first.ctx)
    const firstMessage = {
      id: "m-bucket",
      role: "user",
      text: "work",
      metadata: { ...prompt.metadata },
    }
    await first.hooks.context({ sessionID: "s-reload-bucket", messages: [firstMessage] })
    assert.match(firstMessage.text, /<checkpoint>5m<\/checkpoint>$/)
  } finally {
    await firstCleanup()
  }

  const second = makeCtx()
  const secondCleanup = await plugin.setup(second.ctx)
  try {
    Date.now = () => startedAt + 10 * 60 * 1000
    const nextMessage = {
      id: "m-bucket",
      role: "user",
      text: "work",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    await second.hooks.context({
      sessionID: "s-reload-bucket",
      messages: [nextMessage],
    })
    assert.match(nextMessage.text, /<checkpoint>10m<\/checkpoint>$/)
    assert.doesNotMatch(nextMessage.text, /<checkpoint>5m<\/checkpoint>/)
  } finally {
    await secondCleanup()
    resetRuntime()
    Date.now = realNow
  }
})

test("ended turns do not deliver checkpoints on later synthetic context calls", async () => {
  const { ctx, hooks, pushEvent } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 13, 0, 0).getTime()
    Date.now = () => startedAt
    const prompt = { sessionID: "s-ended", metadata: {} }
    await hooks.prompt(prompt)
    const runtime = globalThis[RUNTIME_KEY]
    await waitFor(() => runtime.active.has("s-ended"))

    pushEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "s-ended" },
    })
    await waitFor(() => !runtime.active.has("s-ended"))

    Date.now = () => startedAt + 10 * 60 * 1000
    const message = {
      id: "m-ended",
      role: "user",
      text: "work",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    await hooks.context({ sessionID: "s-ended", messages: [message] })
    assert.doesNotMatch(message.text, /<checkpoint>/)
  } finally {
    await cleanup()
    resetRuntime()
    Date.now = realNow
  }
})
