import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { mock } from "node:test"

import plugin from "../src/index.ts"

const RUNTIME_KEY = Symbol.for("gridlery.time-awareness.checkpoint-runtime")
const realNow = Date.now

function makeCtx(options = {}) {
  const hooks = {}
  const storage = new Map()
  const queue = []
  const syntheticCalls = []
  const toastCalls = []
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
    tui: {
      showToast: async (payload) => {
        toastCalls.push(payload)
        return {}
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
  return { ctx, hooks, pushEvent, syntheticCalls, toastCalls }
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
    runtime.autoCompactInflight,
    runtime.autoCompactHandoffPending,
    runtime.autoCompactSuppressed,
  ]) {
    set?.clear()
  }
  runtime.autoCompactTimers?.clear()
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

test("user prompt arms a 5m checkpoint and delivers it as a fresh trailing context message", async () => {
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

    Date.now = () => startedAt + 5 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => state.pendingCheckpoint !== undefined)
    assert.equal(state.pendingCheckpoint.bucket, 1)
    assert.equal(state.pendingCheckpoint.text, "<checkpoint>5m</checkpoint>")
    assert.equal(state.armedCheckpoint.bucket, 2)
    assert.equal(state.armedCheckpoint.dueAt, startedAt + 10 * 60 * 1000)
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
    assert.equal(user.text.includes("<checkpoint>"), false)
    assert.equal(messages.length, 2)
    assert.equal(messages[1].role, "user")
    assert.equal(messages[1].content[0].text, "<checkpoint>5m</checkpoint>")
    assert.equal(state.pendingCheckpoint, undefined)

    const secondMessages = [user]
    await hooks.context({ sessionID: "s-active", messages: secondMessages })
    assert.equal(secondMessages.length, 1)

    Date.now = () => startedAt + 10 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => state.pendingCheckpoint !== undefined)
    assert.equal(state.pendingCheckpoint.bucket, 2)
    assert.equal(state.pendingCheckpoint.text, "<checkpoint>10m</checkpoint>")
    assert.equal(state.armedCheckpoint.bucket, 3)
  } finally {
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("end of turn drops an undelivered checkpoint before any model context sees it", async () => {
  useFakeTimeouts()
  const { ctx, hooks, pushEvent } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 11, 0, 0).getTime()
    Date.now = () => startedAt
    await hooks.prompt({ sessionID: "s-ended", metadata: {} })
    const runtime = globalThis[RUNTIME_KEY]
    const state = runtime.active.get("s-ended")

    Date.now = () => startedAt + 5 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => state.pendingCheckpoint !== undefined)

    pushEvent({ type: "session.execution.succeeded", data: { sessionID: "s-ended" } })
    await waitFor(() => !runtime.active.has("s-ended"))

    const user = {
      id: "user-ended",
      role: "user",
      sessionID: "s-ended",
      text: "hello",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    const messages = [user]
    await hooks.context({ sessionID: "s-ended", messages })
    assert.equal(messages.length, 1)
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
    await hooks.prompt({ sessionID: "s-reset", metadata: {} })
    const secondState = runtime.active.get("s-reset")
    assert.notEqual(secondState, firstState)
    assert.equal(firstState.armedCheckpoint, undefined)
    assert.equal(secondState.armedCheckpoint.bucket, 1)
    assert.equal(secondState.armedCheckpoint.dueAt, secondAt + 5 * 60 * 1000)

    Date.now = () => firstAt + 5 * 60 * 1000
    mock.timers.tick(3 * 60 * 1000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(secondState.pendingCheckpoint, undefined)

    Date.now = () => secondAt + 5 * 60 * 1000
    mock.timers.tick(2 * 60 * 1000)
    await waitFor(() => secondState.pendingCheckpoint !== undefined)
    assert.equal(secondState.pendingCheckpoint.startedAt, secondAt)
    assert.equal(secondState.pendingCheckpoint.text, "<checkpoint>5m</checkpoint>")
  } finally {
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("turn end before due disarms the checkpoint timer", async () => {
  useFakeTimeouts()
  const { ctx, hooks, pushEvent } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 12, 0, 0).getTime()
    Date.now = () => startedAt
    await hooks.prompt({ sessionID: "s-early", metadata: {} })
    const runtime = globalThis[RUNTIME_KEY]
    const state = runtime.active.get("s-early")

    pushEvent({ type: "session.execution.succeeded", data: { sessionID: "s-early" } })
    await waitFor(() => !runtime.active.has("s-early"))
    assert.equal(state.armedCheckpoint, undefined)

    Date.now = () => startedAt + 20 * 60 * 1000
    mock.timers.tick(20 * 60 * 1000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(runtime.active.has("s-early"), false)
  } finally {
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("turn end during a history check does not queue a checkpoint after the turn ended", async () => {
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

    pushEvent({ type: "session.execution.succeeded", data: { sessionID: "s-race" } })
    await waitFor(() => !runtime.active.has("s-race"))

    releaseContext()
    await waitFor(() => runtime.sending.size === 0)
    assert.equal(state.armedCheckpoint, undefined)
    assert.equal(state.pendingCheckpoint, undefined)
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

test("checkpoints are delivered as a trailing message even when visible context tags are disabled", async () => {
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
    const runtime = globalThis[RUNTIME_KEY]
    const state = runtime.active.get("s-quiet")
    await waitFor(() => state.pendingCheckpoint !== undefined)
    assert.equal(syntheticCalls.length, 0)

    const user = {
      id: "user-quiet",
      role: "user",
      sessionID: "s-quiet",
      text: "hello",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    const messages = [user]
    await hooks.context({ sessionID: "s-quiet", messages })
    assert.equal(user.text.includes("<t>"), false)
    assert.equal(user.text.includes("<checkpoint>"), false)
    assert.equal(messages.length, 2)
    assert.equal(messages[1].content[0].text, "<checkpoint>5m</checkpoint>")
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

test("end of turn plays the configured notification sound for a root session", async () => {
  const previousPath = process.env.PATH
  const dir = mkdtempSync(join(tmpdir(), "time-awareness-sound-"))
  const marker = join(dir, "played")
  const player = join(dir, "pw-play")
  writeFileSync(player, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(marker)}\n`)
  chmodSync(player, 0o755)
  process.env.PATH = `${dir}:${previousPath}`
  const { ctx, pushEvent } = makeCtx({
    turnEndSound: { enabled: true, quietHours: false },
  })
  const cleanup = await plugin.setup(ctx)
  try {
    pushEvent({ type: "session.execution.succeeded", data: { sessionID: "s-sound" } })
    for (let attempt = 0; attempt < 100 && !existsSync(marker); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(existsSync(marker), true)
    const args = readFileSync(marker, "utf8")
    assert.match(args, /--volume\n0\.25\n/)
    assert.match(args, /icq-message-received\.wav\n?$/)
  } finally {
    await cleanup()
    process.env.PATH = previousPath
    rmSync(dir, { recursive: true, force: true })
  }
})

test("compaction suppresses idle auto-compact until a new user message", async () => {
  useFakeTimeouts()
  const { ctx, pushEvent, syntheticCalls, toastCalls } = makeCtx({
    ecoCompacts: { enabled: true, idleMinutes: 4, minContextTokens: 100 },
  })
  const cleanup = await plugin.setup(ctx)
  try {
    ctx._context = [{ type: "assistant", tokens: { input: 500 }, role: "assistant" }]
    pushEvent({ type: "session.execution.succeeded", data: { sessionID: "s-compacted" } })
    const runtime = globalThis[RUNTIME_KEY]
    await waitFor(() => runtime.autoCompactTimers.has("s-compacted"))
    mock.timers.tick(4 * 60 * 1000)
    await waitFor(() => syntheticCalls.length === 1)
    assert.equal(toastCalls.length, 0)
    assert.equal(syntheticCalls[0].description, "Ecocompact Initiated")
    assert.match(syntheticCalls[0].text, /<event>eco-compact<\/event>/)
    assert.match(syntheticCalls[0].text, /After compaction completes, give a concise status report and wait for the user/)

    pushEvent({ type: "session.compaction.ended", data: { sessionID: "s-compacted" } })
    await waitFor(() => runtime.autoCompactSuppressed.has("s-compacted"))

    ctx._context = [
      { type: "compaction", status: "completed" },
      { type: "user", role: "user" },
      { type: "assistant", tokens: { input: 500 }, role: "assistant" },
    ]
    runtime.lastAssistantResponseAt.delete("s-compacted")
    pushEvent({ type: "session.execution.succeeded", data: { sessionID: "s-compacted" } })
    await waitFor(() => runtime.lastAssistantResponseAt.has("s-compacted"))
    mock.timers.tick(4 * 60 * 1000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(syntheticCalls.length, 1)

    pushEvent({ type: "session.inbox.enqueued", data: { sessionID: "s-compacted", item: { type: "user" } } })
    await waitFor(() => !runtime.autoCompactSuppressed.has("s-compacted"))
    pushEvent({ type: "session.execution.succeeded", data: { sessionID: "s-compacted" } })
    await waitFor(() => runtime.autoCompactTimers.has("s-compacted"))
    mock.timers.tick(4 * 60 * 1000)
    await waitFor(() => syntheticCalls.length === 2)
  } finally {
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("restart restores a running turn from the last user message and arms the next checkpoint", async () => {
  useFakeTimeouts()
  const startedAt = new Date(2026, 0, 15, 10, 0, 0).getTime()
  const first = makeCtx()
  const cleanupFirst = await plugin.setup(first.ctx)
  try {
    Date.now = () => startedAt
    await first.hooks.prompt({ sessionID: "s-restart", metadata: {} })
  } finally {
    await cleanupFirst()
    resetRuntime()
  }
  const second = makeCtx()
  const cleanupSecond = await plugin.setup(second.ctx)
  try {
    const elapsedAt = startedAt + 12 * 60 * 1000
    Date.now = () => elapsedAt
    const user = {
      id: "user-restart",
      role: "user",
      sessionID: "s-restart",
      text: "keep going",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    const restartNotice = {
      id: "notice-restart",
      role: "user",
      type: "user",
      sessionID: "s-restart",
      text: "The server restarted",
      metadata: { notice: "restart" },
    }
    const messages = [user, restartNotice]
    await second.hooks.context({ sessionID: "s-restart", messages })
    const runtime = globalThis[RUNTIME_KEY]
    const state = runtime.active.get("s-restart")
    assert.ok(state, "turn state restored")
    assert.equal(state.startedAt, startedAt)
    assert.equal(state.armedCheckpoint.bucket, 3)
    assert.equal(state.armedCheckpoint.dueAt, startedAt + 15 * 60 * 1000)
    assert.equal(state.pendingCheckpoint, undefined)
    assert.equal(JSON.stringify(messages).includes("<checkpoint>"), false)

    Date.now = () => startedAt + 15 * 60 * 1000
    mock.timers.tick(3 * 60 * 1000)
    await waitFor(() => state.pendingCheckpoint !== undefined)
    assert.equal(state.pendingCheckpoint.bucket, 3)
    assert.equal(state.pendingCheckpoint.text, "<checkpoint>15m</checkpoint>")
    assert.equal(state.armedCheckpoint.bucket, 4)
    assert.equal(state.armedCheckpoint.dueAt, startedAt + 20 * 60 * 1000)

    const deliveryMessages = [user]
    await second.hooks.context({ sessionID: "s-restart", messages: deliveryMessages })
    assert.equal(deliveryMessages.length, 2)
    assert.equal(deliveryMessages[1].content[0].text, "<checkpoint>15m</checkpoint>")
  } finally {
    await cleanupSecond()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("execution start after a restart restores timing from session history", async () => {
  useFakeTimeouts()
  const startedAt = new Date(2026, 0, 15, 10, 0, 0).getTime()
  const { ctx, pushEvent } = makeCtx()
  ctx._context = [
    {
      id: "user-history",
      role: "user",
      time: { created: startedAt },
      metadata: { timeAwarenessSentAt: startedAt },
    },
  ]
  const cleanup = await plugin.setup(ctx)
  try {
    Date.now = () => startedAt + 7 * 60 * 1000
    pushEvent({ type: "session.execution.started", data: { sessionID: "s-exec-restart" } })
    const runtime = globalThis[RUNTIME_KEY]
    await waitFor(() => runtime.active.has("s-exec-restart"))
    const state = runtime.active.get("s-exec-restart")
    assert.equal(state.startedAt, startedAt)
    assert.equal(state.armedCheckpoint.bucket, 2)
    assert.equal(state.armedCheckpoint.dueAt, startedAt + 10 * 60 * 1000)
  } finally {
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("restart inbox notice restores timing from the last user message", async () => {
  useFakeTimeouts()
  const startedAt = new Date(2026, 0, 15, 10, 0, 0).getTime()
  const { ctx, pushEvent } = makeCtx()
  ctx._context = [
    {
      id: "user-history-inbox",
      role: "user",
      time: { created: startedAt },
      metadata: { timeAwarenessSentAt: startedAt },
    },
  ]
  const cleanup = await plugin.setup(ctx)
  try {
    Date.now = () => startedAt + 4 * 60 * 1000
    pushEvent({
      type: "session.inbox.enqueued",
      data: {
        sessionID: "s-inbox-restart",
        item: { type: "user", metadata: { notice: "restart" } },
      },
    })
    const runtime = globalThis[RUNTIME_KEY]
    await waitFor(() => runtime.active.has("s-inbox-restart"))
    const state = runtime.active.get("s-inbox-restart")
    assert.equal(state.startedAt, startedAt)
    assert.equal(state.armedCheckpoint.bucket, 1)
    assert.equal(state.armedCheckpoint.dueAt, startedAt + 5 * 60 * 1000)
  } finally {
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("delayed checkpoint includes its queue wait in a got tag", async () => {
  useFakeTimeouts()
  const { ctx, hooks } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 10, 0, 0).getTime()
    Date.now = () => startedAt
    await hooks.prompt({ sessionID: "s-delayed-cp", metadata: {} })
    Date.now = () => startedAt + 5 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    const runtime = globalThis[RUNTIME_KEY]
    const state = runtime.active.get("s-delayed-cp")
    await waitFor(() => state.pendingCheckpoint !== undefined)
    assert.equal(state.pendingCheckpoint.text, "<checkpoint>5m</checkpoint>")
    Date.now = () => startedAt + 19 * 60 * 1000
    const messages = [
      {
        id: "user-delayed-cp",
        role: "user",
        sessionID: "s-delayed-cp",
        text: "work",
        metadata: { timeAwarenessSentAt: startedAt },
      },
    ]
    await hooks.context({ sessionID: "s-delayed-cp", messages })
    assert.equal(messages.length, 2)
    assert.equal(messages[1].content[0].text, "<checkpoint>5m</checkpoint> <got>+14m</got>")
  } finally {
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})

test("each queued user message receives its own got delay", async () => {
  const { ctx, hooks } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 10, 0, 0).getTime()
    Date.now = () => startedAt + 20 * 60 * 1000
    const first = {
      id: "queued-1",
      role: "user",
      type: "user",
      sessionID: "s-queued-tags",
      text: "first message",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    const second = {
      id: "queued-2",
      role: "user",
      type: "user",
      sessionID: "s-queued-tags",
      text: "second message",
      metadata: { timeAwarenessSentAt: startedAt + 5 * 60 * 1000 },
    }
    const messages = [first, second]
    await hooks.context({ sessionID: "s-queued-tags", messages })
    assert.match(first.text, /<got>\+20m<\/got>/)
    assert.match(second.text, /<got>\+15m<\/got>/)
  } finally {
    await cleanup()
    resetRuntime()
    Date.now = realNow
  }
})

test("only the latest checkpoint message remains in context", async () => {
  useFakeTimeouts()
  const { ctx, hooks } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    const startedAt = new Date(2026, 0, 15, 10, 0, 0).getTime()
    Date.now = () => startedAt
    await hooks.prompt({ sessionID: "s-cp-latest", metadata: {} })
    const runtime = globalThis[RUNTIME_KEY]
    const state = runtime.active.get("s-cp-latest")
    Date.now = () => startedAt + 5 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => state.pendingCheckpoint !== undefined)
    const user = {
      id: "user-cp-latest",
      role: "user",
      type: "user",
      sessionID: "s-cp-latest",
      text: "work",
      metadata: { timeAwarenessSentAt: startedAt },
    }
    const firstMessages = [user]
    await hooks.context({ sessionID: "s-cp-latest", messages: firstMessages })
    assert.equal(firstMessages.length, 2)
    const firstCheckpoint = firstMessages[1]
    assert.equal(firstCheckpoint.content[0].text, "<checkpoint>5m</checkpoint>")

    Date.now = () => startedAt + 10 * 60 * 1000
    mock.timers.tick(5 * 60 * 1000)
    await waitFor(() => state.pendingCheckpoint !== undefined)
    assert.equal(state.pendingCheckpoint.bucket, 2)
    const olderDuplicate = {
      id: "checkpoint-duplicate",
      role: "user",
      type: "synthetic",
      text: "<checkpoint>5m</checkpoint>",
      metadata: { source: "time-awareness", bucket: 1, startedAt },
    }
    const secondMessages = [user, olderDuplicate, firstCheckpoint]
    await hooks.context({ sessionID: "s-cp-latest", messages: secondMessages })
    const checkpoints = secondMessages.filter(
      (message) =>
        message?.role === "user" && message?.metadata?.source === "time-awareness",
    )
    assert.equal(checkpoints.length, 1)
    assert.equal(checkpoints[0].content[0].text, "<checkpoint>10m</checkpoint>")
  } finally {
    await cleanup()
    resetRuntime()
    mock.timers.reset()
    Date.now = realNow
  }
})
