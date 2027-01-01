import { Plugin } from "@opencode/plugin"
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
const CHECKPOINT_SOURCES = new Set(["time-awareness", "gridlery.turn-checkpoint"])

interface CheckpointState {
  startedAt: number
  lastNoticeAt: number
  pendingInboxID?: string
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
  endedTurns: Map<string, number>
  lastPromptAt: Map<string, number>
  lastAssistantResponseAt: Map<string, number>
  claims: Set<string>
  sending: Set<string>
  eventClaims: Set<string>
  eventSending: Set<string>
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
      endedTurns: new Map(),
      lastPromptAt: new Map(),
      lastAssistantResponseAt: new Map(),
      claims: new Set(),
      sending: new Set(),
      eventClaims: new Set(),
      eventSending: new Set(),
      contexts: new Map(),
      ctx: null,
      send: null,
    }
    host[RUNTIME_KEY] = runtime
  }
  if (!runtime.endedTurns) runtime.endedTurns = new Map()
  if (!runtime.lastPromptAt) runtime.lastPromptAt = new Map()
  if (!runtime.lastAssistantResponseAt) runtime.lastAssistantResponseAt = new Map()
  if (!runtime.eventClaims) runtime.eventClaims = new Set()
  if (!runtime.eventSending) runtime.eventSending = new Set()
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
  return `${pad2(now.getHours())}:${pad2(now.getMinutes())}`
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
    const trackActive =
      checkpointsEnabled || activeTimeEvents.length > 0 || activeTurnEvents.length > 0
    if (!contextEnabled && !checkpointsEnabled && !eventsEnabled) return async () => {}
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
    const endedTurns = runtime.endedTurns
    const lastPromptAtMemory = runtime.lastPromptAt
    const lastAssistantResponseAt = runtime.lastAssistantResponseAt
    const checkpointClaims = runtime.claims
    const eventClaims = runtime.eventClaims
    const eventSending = runtime.eventSending
    const lastStampBySession = new Map<string, { day: string; offset: string }>()
    const ensureTimer = () => {
      if (!trackActive || runtime.timer) return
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

    const sendCheckpoint = async (sessionID: string, activeCtx: any) => {
      const state = active.get(sessionID)
      if (!state || state.pendingInboxID || state.pendingCheckpoint) return
      try {
        const session = await activeCtx.session.get({ sessionID })
        if (session.parentID) {
          active.delete(sessionID)
          return
        }
      } catch {
        // If the session lookup fails, skip this tick.
        return
      }
      if (active.get(sessionID) !== state) return
      const now = Date.now()
      const startedAt = lastUserMessageAt.get(sessionID) ?? state.startedAt
      const elapsed = now - startedAt
      if (elapsed < checkpointMs || now - state.lastNoticeAt < checkpointMs) return
      const bucket = Math.floor(elapsed / checkpointMs)
      const claimKey = `${sessionID}:${startedAt}:${bucket}`
      if (checkpointClaims.has(claimKey) || runtime.sending.has(claimKey)) {
        state.lastNoticeAt = now
        return
      }
      runtime.sending.add(claimKey)
      try {
        const reinforcement = checkpointPrompt ? ` ${checkpointPrompt}` : ""
        const minutes = Math.max(1, bucket) * checkpointMinutes
        const minutesText = Number.isInteger(minutes) ? String(minutes) : String(Number(minutes.toFixed(2)))
        const text = `<checkpoint>${minutesText}m</checkpoint>${reinforcement}`
        try {
          const messages = (await activeCtx.session.context({ sessionID })) as any[]
          const latestUserMessage = [...messages]
            .reverse()
            .find(
              (message: any) =>
                message?.role === "user" &&
                typeof message?.metadata?.timeAwarenessSentAt === "number" &&
                message.metadata.timeAwarenessSentAt > 0,
            )
          const alreadySent =
            messages.some(
              (message: any) =>
                CHECKPOINT_SOURCES.has(String(message?.metadata?.source ?? "")) &&
                Number(message?.metadata?.bucket) === bucket &&
                Math.abs(Number(message?.metadata?.startedAt) - startedAt) <= 60_000,
            ) ||
            (latestUserMessage &&
              Math.abs(Number(latestUserMessage.metadata.timeAwarenessSentAt) - startedAt) <= 60_000 &&
              contextText(latestUserMessage).includes(text))
          if (alreadySent) {
            checkpointClaims.add(claimKey)
            state.lastNoticeAt = now
            return
          }
        } catch {
          // If history cannot be read, continue with the in-memory claim.
        }
        checkpointClaims.add(claimKey)
        // Keep the checkpoint on the active turn state and inject it into the
        // latest user context on the next model call. If the turn ends first,
        // stopSession deletes it so no checkpoint appears after the turn.
        state.pendingCheckpoint = { text, bucket, startedAt }
        state.lastNoticeAt = now
      } catch {
        checkpointClaims.delete(claimKey)
        state.lastNoticeAt = now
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
          active.delete(sessionID)
          return
        }
      } catch {
        return
      }
      if (active.get(sessionID) !== state) return
      const now = Date.now()
      if (checkpointsEnabled) await sendCheckpoint(sessionID, activeCtx)
      if (active.get(sessionID) !== state || state.pendingInboxID) return
      if (activeTimeEvents.length > 0 || activeTurnEvents.length > 0) {
        await sendActiveTimeEvents(sessionID, activeCtx, state, new Date(now))
      }
    }
    runtime.send = processActiveSession
    if (trackActive && active.size > 0) ensureTimer()

    const latestHistoryPromptAt = async (sessionID: string): Promise<number> => {
      try {
        const messages = await ctx.session.context({ sessionID })
        if (!Array.isArray(messages)) return 0
        let latest = 0
        for (const message of messages) {
          if (message?.role !== "user") continue
          if (message?.metadata?.source === "time-awareness") continue
          const candidates = [
            message?.metadata?.timeAwarenessSentAt,
            message?.metadata?.sentAt,
            message?.time?.created,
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
          endedTurns.delete(event.sessionID)
          lastUserMessageAt.set(event.sessionID, now)
          active.set(event.sessionID, { startedAt: now, lastNoticeAt: now })
          ensureTimer()
          for (const key of checkpointClaims) {
            if (key.startsWith(`${event.sessionID}:`)) checkpointClaims.delete(key)
          }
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
        if (contextEnabled || pendingEvents.length > 0) {
          metadata = { ...metadata, timeAwarenessSentAt: now }
        }
        ;(event as any).metadata = metadata
      } catch {
        // Never block prompt admission when tracking fails.
      }
    })

    const deliveryCache = new Map<string, number>()
    const contextRegistration =
      contextEnabled || checkpointsEnabled || eventsEnabled
        ? await ctx.session.hook("context", async (event) => {
            try {
              const messages = event.messages as any[]
              let latestUserIndex = -1
              let latestUserSentAt = 0
              let fallbackUserIndex = -1
              for (let index = messages.length - 1; index >= 0; index -= 1) {
                const candidate = messages[index]
                if (candidate?.role !== "user") continue
                if (fallbackUserIndex < 0) fallbackUserIndex = index
                const candidateSentAt = Number(candidate?.metadata?.timeAwarenessSentAt)
                if (Number.isFinite(candidateSentAt) && candidateSentAt > 0) {
                  latestUserIndex = index
                  latestUserSentAt = candidateSentAt
                  break
                }
              }
              const eventSessionID =
                typeof (event as any).sessionID === "string"
                  ? (event as any).sessionID
                  : typeof (event as any).session_id === "string"
                    ? (event as any).session_id
                    : ""
              const messageSessionID = (index: number): string =>
                String(messages[index]?.sessionID ?? messages[index]?.session_id ?? "")
              const sessionID =
                eventSessionID ||
                (latestUserIndex >= 0
                  ? messageSessionID(latestUserIndex)
                  : fallbackUserIndex >= 0
                    ? messageSessionID(fallbackUserIndex)
                    : "")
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
              if (checkpointsEnabled && sessionID) {
                let activeState = active.get(sessionID)
                if (
                  !activeState &&
                  latestUserIndex >= 0 &&
                  latestUserSentAt > (endedTurns.get(sessionID) ?? 0)
                ) {
                  activeState = {
                    startedAt: latestUserSentAt,
                    lastNoticeAt: latestUserSentAt,
                  }
                  active.set(sessionID, activeState)
                  lastUserMessageAt.set(sessionID, latestUserSentAt)
                  ensureTimer()
                  await sendCheckpoint(sessionID, ctx)
                  activeState = active.get(sessionID) ?? activeState
                }
                if (activeState) {
                  ensureTimer()
                  if (!activeState.pendingCheckpoint) {
                    await sendCheckpoint(sessionID, ctx)
                    activeState = active.get(sessionID) ?? activeState
                  }
                }
                const pendingCheckpoint = activeState?.pendingCheckpoint
                const targetIndex =
                  latestUserIndex >= 0 ? latestUserIndex : fallbackUserIndex
                if (activeState && pendingCheckpoint && targetIndex >= 0) {
                  const target = messages[targetIndex]
                  if (!contextText(target).includes(pendingCheckpoint.text)) {
                    appendContextText(target, ` ${pendingCheckpoint.text}`)
                  }
                  activeState.pendingCheckpoint = undefined
                  activeState.lastNoticeAt = Date.now()
                }
              }
            } catch {
              // Never block a model call when delivery timing is unavailable.
            }
          })
        : null

    const stopSession = (sessionID: string) => {
      const state = active.get(sessionID)
      const endedAt = lastUserMessageAt.get(sessionID) ?? state?.startedAt
      if (endedAt && endedAt > 0) {
        endedTurns.set(sessionID, Math.max(endedTurns.get(sessionID) ?? 0, endedAt))
      }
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
            "session.inbox.enqueued",
            "session.inbox.delivered",
          ],
          signal: controller.signal,
        })) {
          const data = event.data as any
          const sessionID = String(data?.sessionID ?? "")
          if (!sessionID) continue
          if (event.type === "session.inbox.enqueued") {
            if (!trackActive || data?.item?.type !== "user") continue
            try {
              const session = await ctx.session.get({ sessionID })
              if (session.parentID) continue
            } catch {
              continue
            }
            const now = Date.now()
            lastUserMessageAt.set(sessionID, now)
            active.set(sessionID, { startedAt: now, lastNoticeAt: now })
            ensureTimer()
            for (const key of checkpointClaims) {
              if (key.startsWith(`${sessionID}:`)) checkpointClaims.delete(key)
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
            if (trackActive && !active.has(sessionID)) {
              const now = Date.now()
              active.set(sessionID, { startedAt: now, lastNoticeAt: now })
              ensureTimer()
            }
          } else {
            const now = Date.now()
            lastAssistantResponseAt.set(sessionID, now)
            try {
              await ctx.storage.set(
                `time-awareness:lastAssistantResponse:${sessionID}`,
                { at: now },
              )
            } catch {
              // Keep the in-memory response timestamp when storage is unavailable.
            }
            if (trackActive) stopSession(sessionID)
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
        runtime.send = null
      }
    }
  },
})
