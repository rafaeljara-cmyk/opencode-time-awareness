import { Plugin } from "@opencode/plugin"
import { fileURLToPath } from "node:url"
import {
  isQuietHours,
  playSoundFile,
  resolveTurnEndSoundConfig,
} from "./turn-sound.ts"
import {
  dueLocalTimeOccurrence,
  dueTurnElapsed,
  formatEventText,
  inLocalClockWindow,
  localDayKey as eventDayKey,
  normalizeEvents,
  shiftedDayKey,
  shouldFireSessionReturn,
  type LocalTimeEvent,
  type TimeEvent,
  type TurnElapsedEvent,
} from "./events.ts"

const CHECK_EVERY_MS = 15 * 1000
const DEFAULT_CHECKPOINT_MINUTES = 5
const DEFAULT_QUEUE_WAIT_SECONDS = 5
const RUNTIME_KEY = Symbol.for("gridlery.time-awareness.checkpoint-runtime")
const TURN_END_SOUND_FILE = fileURLToPath(
  new URL("./assets/icq-message-received.wav", import.meta.url),
)
const CHECKPOINT_SOURCES = new Set(["time-awareness", "gridlery.turn-checkpoint"])

interface ArmedCheckpoint {
  bucket: number
  startedAt: number
  dueAt: number
  timer: ReturnType<typeof setTimeout>
}

interface CheckpointState {
  startedAt: number
  lastNoticeAt: number
  pendingInboxID?: string
  armedCheckpoint?: ArmedCheckpoint
  latestCheckpointBucket?: number
  pendingCheckpoint?: {
    text: string
    bucket: number
    startedAt: number
  }
}

interface CheckpointRuntime {
  timer: ReturnType<typeof setInterval> | null
  active: Map<string, CheckpointState>
  lastUserMessageAt: Map<string, number>
  lastPromptAt: Map<string, number>
  lastAssistantResponseAt: Map<string, number>
  claims: Set<string>
  sending: Set<string>
  eventClaims: Set<string>
  eventSending: Set<string>
  autoCompactTimers: Map<string, ReturnType<typeof setTimeout>>
  autoCompactInflight: Set<string>
  autoCompactHandoffPending: Set<string>
  autoCompactSuppressed: Set<string>
  contexts: Map<object, any>
  ctx: any | null
  send: ((sessionID: string, activeCtx: any) => Promise<void>) | null
}

function checkpointRuntime(): CheckpointRuntime {
  const host = globalThis as Record<symbol, unknown>
  let runtime = host[RUNTIME_KEY] as CheckpointRuntime | undefined
  if (!runtime) {
    runtime = {
      timer: null,
      active: new Map(),
      lastUserMessageAt: new Map(),
      lastPromptAt: new Map(),
      lastAssistantResponseAt: new Map(),
      claims: new Set(),
      sending: new Set(),
      eventClaims: new Set(),
      eventSending: new Set(),
      autoCompactTimers: new Map(),
      autoCompactInflight: new Set(),
      autoCompactHandoffPending: new Set(),
      autoCompactSuppressed: new Set(),
      contexts: new Map(),
      ctx: null,
      send: null,
    }
    host[RUNTIME_KEY] = runtime
  }
  if (!runtime.lastPromptAt) runtime.lastPromptAt = new Map()
  if (!runtime.lastAssistantResponseAt) runtime.lastAssistantResponseAt = new Map()
  if (!runtime.eventClaims) runtime.eventClaims = new Set()
  if (!runtime.eventSending) runtime.eventSending = new Set()
  if (!runtime.autoCompactTimers) runtime.autoCompactTimers = new Map()
  if (!runtime.autoCompactInflight) runtime.autoCompactInflight = new Set()
  if (!runtime.autoCompactHandoffPending) runtime.autoCompactHandoffPending = new Set()
  if (!runtime.autoCompactSuppressed) runtime.autoCompactSuppressed = new Set()
  return runtime
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

function localDay(now: Date): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
}

function localOffset(now: Date): string {
  const offsetMinutes = -now.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? "+" : "-"
  const absoluteOffset = Math.abs(offsetMinutes)
  return `${sign}${pad2(Math.floor(absoluteOffset / 60))}:${pad2(absoluteOffset % 60)}`
}

function localClock(now: Date): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
    }).format(now)
  } catch {
    return `${pad2(now.getHours())}:${pad2(now.getMinutes())}`
  }
}

function timeTag(now: Date, previous?: { day: string; offset: string }): string {
  const day = localDay(now)
  const offset = localOffset(now)
  const clock = localClock(now)
  if (!previous) return `<t>${clock}</t>`
  if (previous.day !== day) return `<t>${day} ${clock} ${offset}</t>`
  if (previous.offset !== offset) return `<t>${clock} ${offset}</t>`
  return `<t>${clock}</t>`
}

function formatGap(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  if (totalMinutes < 60) return `${totalMinutes}m`
  const totalHours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (totalHours < 24) return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`
  const days = Math.floor(totalHours / 24)
  const hours = totalHours % 24
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`
}

function contextText(message: any): string {
  if (typeof message?.text === "string") return message.text
  if (typeof message?.content === "string") return message.content
  if (Array.isArray(message?.content)) {
    return (
      message.content.find((part: any) => part?.type === "text" && typeof part?.text === "string")
        ?.text ?? ""
    )
  }
  return ""
}

function appendContextText(message: any, suffix: string): void {
  if (!suffix.trim()) return
  const append = (value: string) => `${value}${suffix}`
  if (typeof message?.text === "string") {
    message.text = append(message.text)
    return
  }
  if (typeof message?.content === "string") {
    message.content = append(message.content)
    return
  }
  if (Array.isArray(message?.content)) {
    for (const part of message.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        part.text = append(part.text)
        return
      }
    }
  }
}

function positiveNumber(value: unknown, fallback: number): number {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

export default Plugin.define({
  id: "time-awareness",
  async setup(ctx) {
    const options = ((ctx as any).options ?? {}) as Record<string, any>
    const serverOptions =
      options.server && typeof options.server === "object"
        ? (options.server as Record<string, any>)
        : {}
    if (serverOptions.enabled === false) return async () => {}
    const contextEnabled = serverOptions.context !== false
    const checkpointOptions =
      serverOptions.checkpoints && typeof serverOptions.checkpoints === "object"
        ? (serverOptions.checkpoints as Record<string, any>)
        : {}
    const checkpointsEnabled = checkpointOptions.enabled !== false
    const autoCompactRaw = serverOptions.ecoCompacts ?? serverOptions.autoCompact
    const autoCompactOptions =
      autoCompactRaw && typeof autoCompactRaw === "object"
        ? (autoCompactRaw as Record<string, any>)
        : {}
    const autoCompactEnabled =
      autoCompactRaw === true || autoCompactOptions.enabled === true
    const autoCompactIdleMs =
      positiveNumber(autoCompactOptions.idleMinutes, 4) * 60 * 1000
    const configuredMinTokens = Number(autoCompactOptions.minContextTokens)
    const autoCompactMinTokens =
      Number.isFinite(configuredMinTokens) && configuredMinTokens > 0
        ? configuredMinTokens
        : 0
    const turnEndSound = resolveTurnEndSoundConfig(serverOptions, TURN_END_SOUND_FILE)
    const eventDefs = normalizeEvents(serverOptions.events)
    const enabledEvents = eventDefs.filter((entry) => entry.enabled)
    const activeTimeEvents = enabledEvents.filter(
      (entry): entry is LocalTimeEvent => entry.type === "localTime" && entry.onActive,
    )
    const activeTurnEvents = enabledEvents.filter(
      (entry): entry is TurnElapsedEvent => entry.type === "turnElapsed",
    )
    const promptEventDefs = enabledEvents
      .filter(
        (entry) =>
          entry.type === "sessionReturn" ||
          entry.type === "newDay" ||
          (entry.type === "localTime" && entry.onPrompt),
      )
      .sort((a, b) => Number(b.type === "newDay") - Number(a.type === "newDay"))
    const eventsEnabled = enabledEvents.length > 0
    const hasTimedEvents = activeTimeEvents.length > 0 || activeTurnEvents.length > 0
    const trackActive = checkpointsEnabled || hasTimedEvents
    if (!contextEnabled && !checkpointsEnabled && !eventsEnabled && !autoCompactEnabled)
      return async () => {}
    const checkpointMinutes = positiveNumber(
      checkpointOptions.intervalMinutes,
      DEFAULT_CHECKPOINT_MINUTES,
    )
    const checkpointMs = checkpointMinutes * 60 * 1000
    const checkpointPrompt =
      typeof checkpointOptions.prompt === "string" ? checkpointOptions.prompt.trim() : ""
    const queueWaitMs =
      Number(serverOptions.queueWaitSeconds ?? DEFAULT_QUEUE_WAIT_SECONDS) > 0
        ? Number(serverOptions.queueWaitSeconds ?? DEFAULT_QUEUE_WAIT_SECONDS) * 1000
        : 0

    const runtime = checkpointRuntime()
    const instance = {}
    runtime.contexts.set(instance, ctx)
    runtime.ctx = ctx
    const active = runtime.active
    const lastUserMessageAt = runtime.lastUserMessageAt
    const lastPromptAtMemory = runtime.lastPromptAt
    const lastAssistantResponseAt = runtime.lastAssistantResponseAt
    const checkpointClaims = runtime.claims
    const eventClaims = runtime.eventClaims
    const eventSending = runtime.eventSending
    const autoCompactTimers = runtime.autoCompactTimers
    const autoCompactInflight = runtime.autoCompactInflight
    const autoCompactHandoffPending = runtime.autoCompactHandoffPending
    const autoCompactSuppressed = runtime.autoCompactSuppressed
    const cancelAutoCompact = (sessionID: string) => {
      const timer = autoCompactTimers.get(sessionID)
      if (!timer) return
      clearTimeout(timer)
      autoCompactTimers.delete(sessionID)
    }
    const estimateContextTokens = async (sessionID: string): Promise<number> => {
      try {
        const messages = (await ctx.session.context({ sessionID })) as any[]
        if (!Array.isArray(messages)) return 0
        let compaction = -1
        let lastUser = -1
        for (let index = 0; index < messages.length; index += 1) {
          const message = messages[index]
          if (message?.type === "compaction" && message?.status === "completed") {
            compaction = index
          }
          if (message?.role === "user" || message?.type === "user") {
            lastUser = index
          }
        }
        // A compaction after the latest user message already shrank this context.
        // Do not auto-compact it again while the user is away.
        if (compaction >= 0 && compaction > lastUser) return 0
        for (let index = messages.length - 1; index > compaction; index -= 1) {
          const message = messages[index]
          if (message?.type !== "assistant" || !message?.tokens) continue
          const tokens = message.tokens
          const used =
            Number(tokens.input ?? 0) +
            Number(tokens.output ?? 0) +
            Number(tokens.reasoning ?? 0) +
            Number(tokens.cache?.read ?? 0) +
            Number(tokens.cache?.write ?? 0)
          if (used > 0) return used
        }
      } catch {
        // Fall back to skipping compaction when context usage is unknown.
      }
      return 0
    }
    const scheduleAutoCompact = (sessionID: string) => {
      if (!autoCompactEnabled || autoCompactSuppressed.has(sessionID) || typeof ctx.session.synthetic !== "function") return
      cancelAutoCompact(sessionID)
      const timer = setTimeout(async () => {
        if (autoCompactTimers.get(sessionID) !== timer) return
        autoCompactTimers.delete(sessionID)
        if (autoCompactSuppressed.has(sessionID)) return
        try {
          const session = await ctx.session.get({ sessionID })
          if (session?.parentID) return
          if (autoCompactTimers.has(sessionID) || autoCompactInflight.has(sessionID)) return
          if (autoCompactHandoffPending.has(sessionID)) return
          if (trackActive && active.has(sessionID)) return
          const tokens = await estimateContextTokens(sessionID)
          if (tokens <= 0 || tokens < autoCompactMinTokens) return
          if (autoCompactTimers.has(sessionID) || autoCompactInflight.has(sessionID)) return
          if (autoCompactHandoffPending.has(sessionID)) return
          if (trackActive && active.has(sessionID)) return
          autoCompactHandoffPending.add(sessionID)
          try {
            await ctx.session.synthetic({
              sessionID,
              description: "Ecocompact Initiated",
              text:
                "<event>eco-compact</event> The session has been idle for " +
                `${Math.round(autoCompactIdleMs / 60000)} minutes and the prompt cache is about to expire. ` +
                "The objective is to reduce uncached tokens on the next turn. Before compacting, save key information that would likely be lost in a compaction summary (exact decisions, file paths, commands, validation results, open risks, user constraints, next steps) in durable handoff notes. " +
                "Do not start new work. Trigger compaction now. After compaction completes, give a concise status report and wait for the user.",
              delivery: "steer",
              resume: true,
              metadata: {
                source: "time-awareness",
                eventName: "eco-compact",
              },
            })
          } catch {
            autoCompactHandoffPending.delete(sessionID)
          }
        } catch {
          // Session may have been deleted or become unavailable.
        }
      }, autoCompactIdleMs)
      timer.unref?.()
      autoCompactTimers.set(sessionID, timer)
    }
    const lastStampBySession = new Map<string, { day: string; offset: string }>()
    const deliveryCache = new Map<string, number>()
    const ensureTimer = () => {
      if (!hasTimedEvents || runtime.timer) return
      runtime.timer = setInterval(() => {
        const activeCtx = runtime.ctx
        if (!activeCtx || !runtime.send) return
        for (const sessionID of [...runtime.active.keys()]) {
          void runtime.send(sessionID, activeCtx)
        }
      }, CHECK_EVERY_MS)
    }
    const stopTimer = () => {
      if (!runtime.timer) return
      clearInterval(runtime.timer)
      runtime.timer = null
    }

    const disarmCheckpoint = (state: CheckpointState | undefined) => {
      if (!state) return
      if (state.armedCheckpoint) {
        clearTimeout(state.armedCheckpoint.timer)
        state.armedCheckpoint = undefined
      }
    }

    const checkpointTextFor = (bucket: number, queueMs = 0): string => {
      const reinforcement = checkpointPrompt ? ` ${checkpointPrompt}` : ""
      const minutes = Math.max(1, bucket) * checkpointMinutes
      const minutesText = Number.isInteger(minutes)
        ? String(minutes)
        : String(Number(minutes.toFixed(2)))
      const queueTag =
        queueWaitMs > 0 && queueMs >= queueWaitMs ? ` <got>+${formatGap(queueMs)}</got>` : ""
      return `<checkpoint>${minutesText}m</checkpoint>${queueTag}${reinforcement}`
    }

    const stopSession = (sessionID: string) => {
      const state = active.get(sessionID)
      disarmCheckpoint(state)
      active.delete(sessionID)
      lastUserMessageAt.delete(sessionID)
      for (const key of checkpointClaims) {
        if (key.startsWith(`${sessionID}:`)) checkpointClaims.delete(key)
      }
      if (active.size === 0) {
        stopTimer()
        deliveryCache.clear()
      }
    }

    const armCheckpoint = (
      sessionID: string,
      state: CheckpointState,
      bucket: number,
      startedAt: number,
    ) => {
      if (!checkpointsEnabled || active.get(sessionID) !== state) return
      if (state.armedCheckpoint) {
        clearTimeout(state.armedCheckpoint.timer)
        state.armedCheckpoint = undefined
      }
      const dueAt = startedAt + bucket * checkpointMs
      const delay = Math.max(0, dueAt - Date.now())
      const armed = {
        bucket,
        startedAt,
        dueAt,
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
      }
      armed.timer = setTimeout(() => {
        if (state.armedCheckpoint !== armed) return
        state.armedCheckpoint = undefined
        if (active.get(sessionID) !== state) return
        state.latestCheckpointBucket = Math.max(state.latestCheckpointBucket ?? 0, bucket)
        // Arm the next interval immediately when this checkpoint becomes due.
        armCheckpoint(sessionID, state, bucket + 1, startedAt)
        const activeCtx = runtime.ctx ?? ctx
        void deliverCheckpoint(sessionID, state, bucket, startedAt, activeCtx)
      }, delay)
      if (active.get(sessionID) === state) {
        state.armedCheckpoint = armed
      } else {
        clearTimeout(armed.timer)
      }
    }

    const startTurn = (sessionID: string, now: number, firstBucket = 1): CheckpointState => {
      const previous = active.get(sessionID)
      if (previous) disarmCheckpoint(previous)
      const state: CheckpointState = { startedAt: now, lastNoticeAt: now }
      lastUserMessageAt.set(sessionID, now)
      active.set(sessionID, state)
      if (checkpointsEnabled) {
        armCheckpoint(sessionID, state, Math.max(1, Math.floor(firstBucket)), now)
      }
      if (hasTimedEvents) ensureTimer()
      for (const key of checkpointClaims) {
        if (key.startsWith(`${sessionID}:`)) checkpointClaims.delete(key)
      }
      return state
    }

    const deliverCheckpoint = async (
      sessionID: string,
      state: CheckpointState,
      bucket: number,
      startedAt: number,
      activeCtx: any,
    ) => {
      if (active.get(sessionID) !== state || !activeCtx || state.pendingInboxID) return
      const claimKey = `${sessionID}:${startedAt}:${bucket}`
      if (checkpointClaims.has(claimKey) || runtime.sending.has(claimKey)) return
      runtime.sending.add(claimKey)
      try {
        try {
          const session = await activeCtx.session.get({ sessionID })
          if (session?.parentID) {
            if (active.get(sessionID) === state) stopSession(sessionID)
            return
          }
        } catch {
          return
        }
        if (active.get(sessionID) !== state) return
        const text = checkpointTextFor(bucket)
        try {
          const messages = (await activeCtx.session.context({ sessionID })) as any[]
          const alreadySent = Array.isArray(messages) && messages.some(
            (message: any) =>
              CHECKPOINT_SOURCES.has(String(message?.metadata?.source ?? "")) &&
              Number(message?.metadata?.bucket) === bucket &&
              Math.abs(Number(message?.metadata?.startedAt) - startedAt) <= 60_000,
          )
          if (alreadySent) {
            if (active.get(sessionID) === state) {
              checkpointClaims.add(claimKey)
              state.lastNoticeAt = Date.now()
            }
            return
          }
        } catch {
          // If history cannot be read, still send the due checkpoint.
        }
        if (active.get(sessionID) !== state) return
        if (
          state.latestCheckpointBucket !== undefined &&
          bucket < state.latestCheckpointBucket
        ) {
          return
        }
        checkpointClaims.add(claimKey)
        state.pendingCheckpoint = { text, bucket, startedAt }
        state.lastNoticeAt = Date.now()
      } finally {
        runtime.sending.delete(claimKey)
      }
    }
    const eventClaimId = (def: TimeEvent, sessionID: string, occurrenceKey: string): string =>
      `${def.scope === "global" ? "global" : sessionID}:${def.name}:${occurrenceKey}`
    const eventClaimStorageKey = (
      def: TimeEvent,
      sessionID: string,
      occurrenceKey: string,
    ): string =>
      `time-awareness:event:${def.scope === "global" ? "global" : sessionID}:${def.name}:${occurrenceKey}`
    const eventAlreadyClaimed = async (
      storageCtx: any,
      def: TimeEvent,
      sessionID: string,
      occurrenceKey: string,
    ): Promise<boolean> => {
      const id = eventClaimId(def, sessionID, occurrenceKey)
      if (eventClaims.has(id) || eventSending.has(id)) return true
      try {
        const stored: any = await storageCtx.storage.get(
          eventClaimStorageKey(def, sessionID, occurrenceKey),
        )
        if (stored && Number.isFinite(Number(stored.at))) {
          eventClaims.add(id)
          return true
        }
      } catch {
        // If storage is unavailable, keep the in-memory claim.
      }
      return false
    }
    const markEventClaim = async (
      storageCtx: any,
      def: TimeEvent,
      sessionID: string,
      occurrenceKey: string,
    ): Promise<void> => {
      eventClaims.add(eventClaimId(def, sessionID, occurrenceKey))
      try {
        await storageCtx.storage.set(
          eventClaimStorageKey(def, sessionID, occurrenceKey),
          { at: Date.now() },
        )
      } catch {
        // The in-memory claim still prevents duplicate events in this process.
      }
    }

    const sendActiveTimeEvents = async (
      sessionID: string,
      activeCtx: any,
      state: CheckpointState,
      now: Date,
    ): Promise<void> => {
      for (const def of activeTimeEvents) {
        const occurrence = dueLocalTimeOccurrence(def, now)
        if (!occurrence) continue
        const id = eventClaimId(def, sessionID, occurrence.key)
        if (eventClaims.has(id) || eventSending.has(id)) continue
        if (await eventAlreadyClaimed(activeCtx, def, sessionID, occurrence.key)) continue
        eventSending.add(id)
        try {
          const inbox = await activeCtx.session.synthetic({
            sessionID,
            text: formatEventText(def),
            delivery: "steer",
            resume: true,
            metadata: {
              source: "time-awareness",
              eventName: def.name,
              eventKey: occurrence.key,
              eventDay: occurrence.day,
            },
          })
          state.pendingInboxID = inbox.id
          await markEventClaim(activeCtx, def, sessionID, occurrence.key)
          break
        } catch {
          // Retry on the next timer tick if the synthetic message fails.
        } finally {
          eventSending.delete(id)
        }
      }
      for (const def of activeTurnEvents) {
        const occurrence = dueTurnElapsed(def, now, state.startedAt)
        if (!occurrence) continue
        const id = eventClaimId(def, sessionID, occurrence.key)
        if (eventClaims.has(id) || eventSending.has(id)) continue
        if (await eventAlreadyClaimed(activeCtx, def, sessionID, occurrence.key)) continue
        eventSending.add(id)
        try {
          const inbox = await activeCtx.session.synthetic({
            sessionID,
            text: formatEventText(def),
            delivery: "steer",
            resume: true,
            metadata: {
              source: "time-awareness",
              eventName: def.name,
              eventKey: occurrence.key,
              elapsedMs: occurrence.elapsedMs,
            },
          })
          state.pendingInboxID = inbox.id
          await markEventClaim(activeCtx, def, sessionID, occurrence.key)
          break
        } catch {
          // Retry on the next timer tick if the synthetic message fails.
        } finally {
          eventSending.delete(id)
        }
      }
    }

    const processActiveSession = async (sessionID: string, activeCtx: any) => {
      const state = active.get(sessionID)
      if (!state || state.pendingInboxID) return
      try {
        const session = await activeCtx.session.get({ sessionID })
        if (session?.parentID) {
          if (active.get(sessionID) === state) stopSession(sessionID)
          return
        }
      } catch {
        return
      }
      if (active.get(sessionID) !== state) return
      if (hasTimedEvents) {
        await sendActiveTimeEvents(sessionID, activeCtx, state, new Date(Date.now()))
      }
    }
    runtime.send = processActiveSession

    const userMessageTime = (message: any): number => {
      if (!message) return 0
      const role = message.role ?? message.type
      if (role !== "user") return 0
      const metadata = message.metadata ?? {}
      if (metadata.source === "time-awareness") return 0
      if (metadata.notice) return 0
      const candidates = [
        metadata.timeAwarenessSentAt,
        metadata.sentAt,
        message?.time?.created,
        message?.createdAt,
        message?.created,
      ]
      let latest = 0
      for (const candidate of candidates) {
        if (candidate === undefined || candidate === null) continue
        const value = Number(candidate)
        if (Number.isFinite(value) && value > latest) latest = value
      }
      return latest
    }
    const latestPromptAtFromMessages = (messages: any[]): number => {
      if (!Array.isArray(messages)) return 0
      let latest = 0
      for (const message of messages) {
        const value = userMessageTime(message)
        if (value > latest) latest = value
      }
      return latest
    }
    const latestHistoryPromptAt = async (sessionID: string): Promise<number> => {
      try {
        return latestPromptAtFromMessages(await ctx.session.context({ sessionID }))
      } catch {
        return 0
      }
    }
    const restoreTurnFromLastUser = async (
      sessionID: string,
      knownLastUserAt = 0,
    ): Promise<CheckpointState | null> => {
      if (!trackActive) return null
      const existing = active.get(sessionID)
      if (existing) return existing
      let startedAt = Number.isFinite(knownLastUserAt) && knownLastUserAt > 0 ? knownLastUserAt : 0
      if (startedAt <= 0) startedAt = await latestHistoryPromptAt(sessionID)
      if (!(startedAt > 0)) return null
      try {
        const session = await ctx.session.get({ sessionID })
        if (session?.parentID) return null
      } catch {
        // Session lookup is best-effort; without it, restore only on context demand.
      }
      const raced = active.get(sessionID)
      if (raced) return raced
      const now = Date.now()
      const elapsed = Math.max(0, now - startedAt)
      const firstBucket = checkpointsEnabled ? Math.floor(elapsed / checkpointMs) + 1 : 1
      const state = startTurn(sessionID, startedAt, firstBucket)
      state.lastNoticeAt = now
      return state
    }

    const latestHistoryAssistantAt = async (sessionID: string): Promise<number> => {
      try {
        const messages = await ctx.session.context({ sessionID })
        if (!Array.isArray(messages)) return 0
        let latest = 0
        for (const message of messages) {
          if (message?.role !== "assistant") continue
          const candidates = [
            message?.metadata?.timeAwarenessResponseAt,
            message?.time?.completed,
            message?.time?.created,
            message?.completedAt,
            message?.createdAt,
            message?.created,
          ]
          for (const candidate of candidates) {
            const value = Number(candidate)
            if (Number.isFinite(value) && value > latest) latest = value
          }
        }
        return latest
      } catch {
        return 0
      }
    }

    const registration = await ctx.session.hook("prompt", async (event) => {
      try {
        const session = await ctx.session.get({ sessionID: event.sessionID })
        if (session.parentID) return
        const now = Date.now()
        const nowDate = new Date(now)
        if (trackActive) {
          startTurn(event.sessionID, now)
        }
        let metadata = ((event as any).metadata ?? {}) as Record<string, any>
        const pendingEvents: Array<{ name: string; prompt: string }> = []
        for (const entry of Array.isArray(metadata.timeAwarenessEvents)
          ? metadata.timeAwarenessEvents
          : []) {
          if (
            entry &&
            typeof entry.name === "string" &&
            /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(entry.name) &&
            !pendingEvents.some((item) => item.name === entry.name)
          ) {
            pendingEvents.push({
              name: entry.name,
              prompt: typeof entry.prompt === "string" ? entry.prompt.trim() : "",
            })
          }
        }
        const addPendingEvent = (def: TimeEvent): void => {
          if (pendingEvents.some((item) => item.name === def.name)) return
          pendingEvents.push({ name: def.name, prompt: def.prompt })
        }
        if (eventsEnabled) {
          const hasReturnEvents = promptEventDefs.some((entry) => entry.type === "sessionReturn")
          const hasNewDayEvents = promptEventDefs.some((entry) => entry.type === "newDay")
          const needsPromptHistory = hasReturnEvents || hasNewDayEvents
          let previousPromptAt = lastPromptAtMemory.get(event.sessionID) ?? 0
          let previousAssistantAt = lastAssistantResponseAt.get(event.sessionID) ?? 0
          if (needsPromptHistory) {
            try {
              const stored: any = await ctx.storage.get(
                `time-awareness:lastPrompt:${event.sessionID}`,
              )
              if (stored && Number.isFinite(Number(stored.at))) {
                previousPromptAt = Math.max(previousPromptAt, Number(stored.at))
              }
            } catch {
              // Fall back to the in-memory prompt timestamp and session history.
            }
            try {
              const globalStored: any = await ctx.storage.get("time-awareness:lastPromptGlobal")
              if (globalStored && Number.isFinite(Number(globalStored.at))) {
                previousPromptAt = Math.max(previousPromptAt, Number(globalStored.at))
              }
            } catch {
              // Global history is best-effort.
            }
            previousPromptAt = Math.max(
              previousPromptAt,
              await latestHistoryPromptAt(event.sessionID),
            )
          }
          if (hasReturnEvents) {
            try {
              const stored: any = await ctx.storage.get(
                `time-awareness:lastAssistantResponse:${event.sessionID}`,
              )
              if (stored && Number.isFinite(Number(stored.at))) {
                previousAssistantAt = Math.max(previousAssistantAt, Number(stored.at))
              }
            } catch {
              // Fall back to runtime and session history.
            }
            previousAssistantAt = Math.max(
              previousAssistantAt,
              await latestHistoryAssistantAt(event.sessionID),
            )
          }
          let newDayTriggered = false
          for (const def of promptEventDefs) {
            if (def.type === "localTime") {
              const occurrence = dueLocalTimeOccurrence(def, nowDate)
              if (!occurrence) continue
              if (await eventAlreadyClaimed(ctx, def, event.sessionID, occurrence.key)) continue
              await markEventClaim(ctx, def, event.sessionID, occurrence.key)
              addPendingEvent(def)
            } else if (def.type === "newDay") {
              if (!inLocalClockWindow(nowDate, def.fromMinutes, def.toMinutes)) continue
              const dayKey = shiftedDayKey(nowDate, def.fromMinutes)
              const previousDayKey = previousPromptAt
                ? shiftedDayKey(new Date(previousPromptAt), def.fromMinutes)
                : ""
              if (previousDayKey === dayKey) continue
              const occurrenceKey = `day:${dayKey}`
              if (
                def.oncePerDay &&
                (await eventAlreadyClaimed(ctx, def, event.sessionID, occurrenceKey))
              ) {
                continue
              }
              if (def.oncePerDay) {
                await markEventClaim(ctx, def, event.sessionID, occurrenceKey)
              }
              addPendingEvent(def)
              newDayTriggered = true
            } else {
              if (newDayTriggered) continue
              const dayKey = eventDayKey(nowDate)
              const occurrenceKey = `day:${dayKey}`
              if (
                def.oncePerDay &&
                (await eventAlreadyClaimed(ctx, def, event.sessionID, occurrenceKey))
              ) {
                continue
              }
              if (
                !shouldFireSessionReturn(
                  def,
                  nowDate,
                  previousPromptAt,
                  previousAssistantAt,
                )
              ) {
                continue
              }
              if (def.oncePerDay) {
                await markEventClaim(ctx, def, event.sessionID, occurrenceKey)
              }
              addPendingEvent(def)
            }
          }
          if (needsPromptHistory) {
            lastPromptAtMemory.set(event.sessionID, now)
            try {
              await ctx.storage.set(`time-awareness:lastPrompt:${event.sessionID}`, {
                at: now,
              })
            } catch {
              // Keep the in-memory prompt timestamp.
            }
            try {
              await ctx.storage.set("time-awareness:lastPromptGlobal", { at: now })
            } catch {
              // Global history is best-effort.
            }
          }
          if (pendingEvents.length > 0) {
            metadata = { ...metadata, timeAwarenessEvents: pendingEvents }
          }
        }
        if (contextEnabled || checkpointsEnabled || pendingEvents.length > 0) {
          metadata = { ...metadata, timeAwarenessSentAt: now }
        }
        ;(event as any).metadata = metadata
      } catch {
        // Never block prompt admission when tracking fails.
      }
    })

    const contextRegistration =
      contextEnabled || checkpointsEnabled || eventsEnabled
        ? await ctx.session.hook("context", async (event) => {
            try {
              const messages = event.messages as any[]
              if (trackActive && Array.isArray(messages)) {
                let contextSessionID =
                  typeof (event as any).sessionID === "string" ? (event as any).sessionID : ""
                if (!contextSessionID) {
                  for (let index = messages.length - 1; index >= 0; index -= 1) {
                    const candidate = messages[index]?.sessionID ?? messages[index]?.session_id
                    if (typeof candidate === "string" && candidate) {
                      contextSessionID = candidate
                      break
                    }
                  }
                }
                if (contextSessionID && !active.has(contextSessionID)) {
                  const lastUserAt = latestPromptAtFromMessages(messages)
                  if (lastUserAt > 0) {
                    await restoreTurnFromLastUser(contextSessionID, lastUserAt)
                  }
                }
              }
              if (checkpointsEnabled) {
                const latestSentAt = [...messages]
                  .reverse()
                  .find(
                    (message: any) =>
                      (message?.role === "user" || message?.type === "user") &&
                      typeof message?.metadata?.timeAwarenessSentAt === "number" &&
                      message.metadata.timeAwarenessSentAt > 0,
                  )?.metadata.timeAwarenessSentAt
                if (typeof latestSentAt === "number" && latestSentAt > 0) {
                  let keptCurrentCheckpoint = false
                  for (let index = messages.length - 1; index >= 0; index -= 1) {
                    const meta = messages[index]?.metadata
                    if (
                      !meta ||
                      !CHECKPOINT_SOURCES.has(String(meta.source ?? "")) ||
                      typeof meta.startedAt !== "number"
                    ) {
                      continue
                    }
                    if (Math.abs(meta.startedAt - latestSentAt) > 10_000) {
                      messages.splice(index, 1)
                      continue
                    }
                    if (keptCurrentCheckpoint) {
                      messages.splice(index, 1)
                      continue
                    }
                    keptCurrentCheckpoint = true
                  }
                }
              }
              for (let index = 0; index < messages.length; index += 1) {
                const message = messages[index]
                const metadata = message?.metadata
                if (message?.role !== "user" || typeof metadata?.timeAwarenessSentAt !== "number") {
                  continue
                }
                const sentAt = metadata.timeAwarenessSentAt
                if (!(sentAt > 0)) continue
                const text = contextText(message)
                let suffix = ""
                const eventSessionID =
                  typeof (event as any).sessionID === "string" ? (event as any).sessionID : ""
                const sessionID =
                  eventSessionID || String(message?.sessionID ?? message?.session_id ?? "")
                if (contextEnabled && !text.includes("<t>") && !text.includes("<time>")) {
                  const now = new Date(sentAt)
                  const previous = lastStampBySession.get(sessionID)
                  const tag = timeTag(now, previous)
                  const messageID = String(message.id ?? `${sentAt}:${index}`)
                  let deliveredAt = deliveryCache.get(messageID)
                  if (!deliveredAt) {
                    try {
                      const stored: any = await ctx.storage.get(`delivery:${messageID}`)
                      if (stored && Number.isFinite(Number(stored.deliveredAt))) {
                        deliveredAt = Number(stored.deliveredAt)
                      }
                    } catch {
                      // fall through to compute a delivery record
                    }
                  }
                  if (!deliveredAt) {
                    deliveredAt = Date.now()
                    try {
                      await ctx.storage.set(`delivery:${messageID}`, { deliveredAt })
                    } catch {
                      // keep the in-memory record for this run
                    }
                  }
                  deliveryCache.set(messageID, deliveredAt)

                  suffix += ` ${tag}`
                  const elapsedMs = Math.max(0, deliveredAt - sentAt)
                  if (queueWaitMs > 0 && elapsedMs >= queueWaitMs) {
                    suffix += ` <got>+${formatGap(elapsedMs)}</got>`
                  }
                  lastStampBySession.set(sessionID, {
                    day: localDay(now),
                    offset: localOffset(now),
                  })
                }
                for (const entry of Array.isArray(metadata.timeAwarenessEvents)
                  ? metadata.timeAwarenessEvents
                  : []) {
                  if (
                    !entry ||
                    typeof entry.name !== "string" ||
                    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(entry.name)
                  ) {
                    continue
                  }
                  const tag = `<event>${entry.name}</event>`
                  if (text.includes(tag) || suffix.includes(tag)) continue
                  const prompt =
                    typeof entry.prompt === "string" ? entry.prompt.trim() : ""
                  suffix += ` ${tag}${prompt ? ` ${prompt}` : ""}`
                }
                if (suffix.trim()) appendContextText(message, suffix)
              }
              if (checkpointsEnabled) {
                const eventSessionID =
                  typeof (event as any).sessionID === "string" ? (event as any).sessionID : ""
                const activeState = eventSessionID ? active.get(eventSessionID) : undefined
                const pending = activeState?.pendingCheckpoint
                if (activeState && pending) {
                  for (let index = messages.length - 1; index >= 0; index -= 1) {
                    const meta = messages[index]?.metadata
                    if (
                      meta &&
                      CHECKPOINT_SOURCES.has(String(meta.source ?? "")) &&
                      typeof meta.startedAt === "number" &&
                      Math.abs(meta.startedAt - pending.startedAt) <= 10_000
                    ) {
                      messages.splice(index, 1)
                    }
                  }
                  const now = Date.now()
                  const dueAt = pending.startedAt + pending.bucket * checkpointMs
                  const queueMs = Math.max(0, now - dueAt)
                  const text = checkpointTextFor(pending.bucket, queueMs)
                  messages.push({
                    role: "user",
                    content: [{ type: "text", text }],
                    metadata: {
                      source: "time-awareness",
                      bucket: pending.bucket,
                      startedAt: pending.startedAt,
                      ...(queueMs >= queueWaitMs && queueWaitMs > 0 ? { queueMs } : {}),
                    },
                  })
                  activeState.pendingCheckpoint = undefined
                  activeState.lastNoticeAt = now
                }
              }
            } catch {
              // Never block a model call when delivery timing is unavailable.
            }
          })
        : null

    const maybePlayTurnEndSound = async (sessionID: string, now: number) => {
      if (!turnEndSound.enabled) return
      if (isQuietHours(turnEndSound.quietHours, now)) return
      try {
        const session = await ctx.session.get({ sessionID })
        if (session?.parentID) return
      } catch {
        return
      }
      playSoundFile(turnEndSound.soundFile, turnEndSound.volume)
    }

    const controller = new AbortController()
    const eventLoop = (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [
            "session.execution.started",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.idle",
            "session.compaction.started",
            "session.compaction.ended",
            "session.compaction.failed",
            "session.inbox.enqueued",
            "session.inbox.delivered",
          ],
          signal: controller.signal,
        })) {
          const data = event.data as any
          const sessionID = String(data?.sessionID ?? "")
          if (!sessionID) continue
          if (
            event.type === "session.compaction.started" ||
            event.type === "session.compaction.ended" ||
            event.type === "session.compaction.failed"
          ) {
            cancelAutoCompact(sessionID)
            autoCompactHandoffPending.delete(sessionID)
            if (event.type === "session.compaction.ended") {
              autoCompactSuppressed.add(sessionID)
            }
            continue
          }
          if (event.type === "session.inbox.enqueued") {
            if ((!trackActive && !autoCompactEnabled) || data?.item?.type !== "user") continue
            try {
              const session = await ctx.session.get({ sessionID })
              if (session.parentID) continue
            } catch {
              continue
            }
            cancelAutoCompact(sessionID)
            autoCompactHandoffPending.delete(sessionID)
            const item = data?.item
            const itemMetadata = item?.metadata ?? {}
            const syntheticInbox =
              item?.synthetic === true ||
              item?.source === "time-awareness" ||
              itemMetadata.source === "time-awareness" ||
              itemMetadata.eventName === "eco-compact" ||
              itemMetadata.eventName === "auto-compact"
            if (!syntheticInbox) autoCompactSuppressed.delete(sessionID)
            if (trackActive) {
              if (itemMetadata.notice === "restart") {
                await restoreTurnFromLastUser(sessionID)
              } else {
                startTurn(sessionID, Date.now())
              }
            }
          } else if (event.type === "session.inbox.delivered") {
            if (!trackActive) continue
            const state = active.get(sessionID)
            if (!state) continue
            const inboxID = String(data?.inboxID ?? "")
            if (state.pendingInboxID && inboxID === state.pendingInboxID) {
              state.pendingInboxID = undefined
              state.lastNoticeAt = Date.now()
            }
          } else if (event.type === "session.execution.started") {
            cancelAutoCompact(sessionID)
            if (trackActive && !active.has(sessionID)) {
              await restoreTurnFromLastUser(sessionID)
            }
          } else {
            const now = Date.now()
            lastAssistantResponseAt.set(sessionID, now)
            // Clear the active turn and pending checkpoint as soon as OpenCode
            // reports the end of the turn, before any storage write can delay it.
            if (trackActive) stopSession(sessionID)
            try {
              await ctx.storage.set(
                `time-awareness:lastAssistantResponse:${sessionID}`,
                { at: now },
              )
            } catch {
              // Keep the in-memory response timestamp when storage is unavailable.
            }
            if (autoCompactEnabled) {
              if (event.type === "session.execution.succeeded") {
                if (!autoCompactHandoffPending.has(sessionID)) scheduleAutoCompact(sessionID)
              } else if (
                event.type === "session.execution.failed" ||
                event.type === "session.execution.interrupted"
              ) {
                autoCompactHandoffPending.delete(sessionID)
                cancelAutoCompact(sessionID)
              }
            }
            if (turnEndSound.enabled) void maybePlayTurnEndSound(sessionID, now)
          }
        }
      } catch {
        // Subscription closes during plugin cleanup.
      }
    })()

    return async () => {
      controller.abort()
      await eventLoop
      await registration.dispose()
      if (contextRegistration) await contextRegistration.dispose()
      runtime.contexts.delete(instance)
      if (runtime.ctx === ctx) {
        runtime.ctx = [...runtime.contexts.values()].at(-1) ?? null
      }
      if (runtime.contexts.size === 0) {
        stopTimer()
        for (const timer of runtime.autoCompactTimers.values()) clearTimeout(timer)
        runtime.autoCompactTimers.clear()
        runtime.autoCompactInflight.clear()
        runtime.autoCompactHandoffPending.clear()
        runtime.autoCompactSuppressed.clear()
        for (const state of runtime.active.values()) disarmCheckpoint(state)
        runtime.active.clear()
        runtime.lastUserMessageAt.clear()
        runtime.lastPromptAt.clear()
        runtime.lastAssistantResponseAt.clear()
        runtime.claims.clear()
        runtime.sending.clear()
        runtime.eventClaims.clear()
        runtime.eventSending.clear()
        runtime.send = null
      }
    }
  },
})
