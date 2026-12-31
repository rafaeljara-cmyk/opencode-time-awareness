import { Plugin } from "@opencode/plugin"

const CHECK_EVERY_MS = 15 * 1000
const DEFAULT_CHECKPOINT_MINUTES = 5
const DEFAULT_QUEUE_WAIT_SECONDS = 5
const CLAIM_KEY = Symbol.for("time-awareness.checkpoint-claims")
function checkpointClaimSet(): Set<string> {
  const host = globalThis as Record<symbol, unknown>
  if (!(host[CLAIM_KEY] instanceof Set)) host[CLAIM_KEY] = new Set<string>()
  return host[CLAIM_KEY] as Set<string>
}
const checkpointClaims = checkpointClaimSet()

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes === 0) return `${seconds}s`
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`
}

function compactTimestamp(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0")
  const offsetMinutes = -now.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? "+" : "-"
  const absoluteOffset = Math.abs(offsetMinutes)
  const offset = `${sign}${pad(Math.floor(absoluteOffset / 60))}:${pad(absoluteOffset % 60)}`
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} ${offset}`
}

function compactClock(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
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

function parseCompactTimestamp(value: string): number {
  const match = value.match(/(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2}:\d{2})/)
  if (!match) return 0
  const parsed = Date.parse(`${match[1]}T${match[2]}${match[3]}`)
  return Number.isFinite(parsed) ? parsed : 0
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
  const append = (value: string) => (value.includes("<time>") ? value : `${value}${suffix}`)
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
    if (!contextEnabled && !checkpointsEnabled) return async () => {}
    const checkpointMs =
      positiveNumber(checkpointOptions.intervalMinutes, DEFAULT_CHECKPOINT_MINUTES) * 60 * 1000
    const checkpointPrompt =
      typeof checkpointOptions.prompt === "string" ? checkpointOptions.prompt.trim() : ""
    const queueWaitMs =
      Number(serverOptions.queueWaitSeconds ?? DEFAULT_QUEUE_WAIT_SECONDS) > 0
        ? Number(serverOptions.queueWaitSeconds ?? DEFAULT_QUEUE_WAIT_SECONDS) * 1000
        : 0

    const active = new Map<
      string,
      { startedAt: number; lastNoticeAt: number; pendingInboxID?: string }
    >()
    const lastUserMessageAt = new Map<string, number>()
    const finishClaimed = new Set<string>()
    let timer: ReturnType<typeof setInterval> | null = null
    const ensureTimer = () => {
      if (!checkpointsEnabled || timer) return
      timer = setInterval(() => {
        for (const sessionID of active.keys()) void sendCheckpoint(sessionID)
      }, CHECK_EVERY_MS)
    }
    const stopTimer = () => {
      if (!timer) return
      clearInterval(timer)
      timer = null
    }

    const sendCheckpoint = async (sessionID: string) => {
      const state = active.get(sessionID)
      if (!state || state.pendingInboxID) return
      try {
        const session = await ctx.session.get({ sessionID })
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
      if (checkpointClaims.has(claimKey)) {
        state.lastNoticeAt = now
        return
      }
      try {
        const messages = await ctx.session.context({ sessionID })
        const alreadySent = messages.some(
          (message: any) =>
            message?.metadata?.source === "time-awareness" &&
            Number(message?.metadata?.startedAt) === startedAt &&
            Number(message?.metadata?.bucket) === bucket,
        )
        if (alreadySent) {
          checkpointClaims.add(claimKey)
          state.lastNoticeAt = now
          return
        }
      } catch {
        // If history cannot be read, continue with the in-memory claim.
      }
      checkpointClaims.add(claimKey)
      const reinforcement = checkpointPrompt ? ` ${checkpointPrompt}` : ""
      const text =
        `<turn-checkpoint>${compactTimestamp(new Date(now))}; ${formatDuration(elapsed)} since last user message.` +
        `${reinforcement}</turn-checkpoint>`
      try {
        const inbox = await ctx.session.synthetic({
          sessionID,
          text,
          delivery: "steer",
          resume: true,
          metadata: {
            source: "time-awareness",
            elapsedMs: elapsed,
            startedAt,
            bucket,
          },
        })
        state.pendingInboxID = inbox.id
        state.lastNoticeAt = now
      } catch {
        checkpointClaims.delete(claimKey)
        state.lastNoticeAt = now
      }
    }

    const registration = await ctx.session.hook("prompt", async (event) => {
      try {
        const session = await ctx.session.get({ sessionID: event.sessionID })
        if (session.parentID) return
        const now = Date.now()
        if (checkpointsEnabled) {
          lastUserMessageAt.set(event.sessionID, now)
          active.set(event.sessionID, { startedAt: now, lastNoticeAt: now })
          finishClaimed.delete(event.sessionID)
          ensureTimer()
          for (const key of checkpointClaims) {
            if (key.startsWith(`${event.sessionID}:`)) checkpointClaims.delete(key)
          }
        }
        if (contextEnabled) {
          ;(event as any).metadata = {
            ...((event as any).metadata ?? {}),
            timeAwarenessSentAt: now,
          }
        }
      } catch {
        // Never block prompt admission when tracking fails.
      }
    })

    const deliveryCache = new Map<string, number>()
    const contextRegistration = contextEnabled
      ? await ctx.session.hook("context", async (event) => {
          try {
            const messages = event.messages as any[]
            for (let index = 0; index < messages.length; index += 1) {
              const message = messages[index]
              const metadata = message?.metadata
              if (message?.role !== "user" || typeof metadata?.timeAwarenessSentAt !== "number") {
                continue
              }
              const sentAt = metadata.timeAwarenessSentAt
              if (!(sentAt > 0)) continue
              const text = contextText(message)
              if (text.includes("<time>")) continue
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

              let lastFinish = 0
              for (let earlier = index - 1; earlier >= 0; earlier -= 1) {
                const candidate = messages[earlier]
                if (candidate?.metadata?.source !== "time-awareness.finish-time") continue
                const endMatch = contextText(candidate).match(/<end>([^<]+)<\/end>/)
                if (endMatch) {
                  const parsed = parseCompactTimestamp(endMatch[1])
                  if (parsed > 0) lastFinish = parsed
                  break
                }
              }
              const gap =
                lastFinish > 0
                  ? `; since prev finish ${formatGap(Math.max(0, sentAt - lastFinish))}`
                  : ""
              let suffix = ` <time>${compactTimestamp(new Date(sentAt))}${gap}</time>`
              const elapsedMs = Math.max(0, deliveredAt - sentAt)
              if (queueWaitMs > 0 && elapsedMs >= queueWaitMs) {
                const deliveredDate = new Date(deliveredAt)
                const sentAtDate = compactTimestamp(new Date(sentAt)).slice(0, 10)
                const deliveredDay = compactTimestamp(deliveredDate).slice(0, 10)
                const deliveredLabel =
                  deliveredDay === sentAtDate
                    ? compactClock(deliveredDate)
                    : compactTimestamp(deliveredDate)
                suffix += ` <got>${deliveredLabel} +${formatGap(elapsedMs)}</got>`
              }
              appendContextText(message, suffix)
            }
          } catch {
            // Never block a model call when delivery timing is unavailable.
          }
        })
      : null

    const stopSession = (sessionID: string) => {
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
    const isOwnSession = (session: any) =>
      !session?.parentID &&
      (!ctx.location?.directory || session?.location?.directory === ctx.location.directory)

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
            if (!checkpointsEnabled || data?.item?.type !== "user") continue
            try {
              const session = await ctx.session.get({ sessionID })
              if (session.parentID) continue
            } catch {
              continue
            }
            const now = Date.now()
            lastUserMessageAt.set(sessionID, now)
            active.set(sessionID, { startedAt: now, lastNoticeAt: now })
            finishClaimed.delete(sessionID)
            ensureTimer()
            for (const key of checkpointClaims) {
              if (key.startsWith(`${sessionID}:`)) checkpointClaims.delete(key)
            }
          } else if (event.type === "session.inbox.delivered") {
            if (!checkpointsEnabled) continue
            const state = active.get(sessionID)
            if (!state) continue
            const inboxID = String(data?.inboxID ?? "")
            if (state.pendingInboxID && inboxID === state.pendingInboxID) {
              state.pendingInboxID = undefined
              state.lastNoticeAt = Date.now()
            }
          } else if (event.type === "session.execution.started") {
            finishClaimed.delete(sessionID)
            if (checkpointsEnabled && !active.has(sessionID)) {
              const now = Date.now()
              active.set(sessionID, { startedAt: now, lastNoticeAt: now })
              ensureTimer()
            }
          } else if (event.type === "session.execution.succeeded") {
            if (checkpointsEnabled) stopSession(sessionID)
            if (!contextEnabled || finishClaimed.has(sessionID)) continue
            try {
              const session = await ctx.session.get({ sessionID })
              if (!isOwnSession(session)) continue
              finishClaimed.add(sessionID)
              const now = new Date()
              await ctx.session.synthetic({
                sessionID,
                text: `<end>${compactTimestamp(now)}</end>`,
                delivery: "steer",
                resume: false,
                metadata: {
                  source: "time-awareness.finish-time",
                },
              })
            } catch {
              // Leave the completed turn alone if the finish notice cannot be queued.
            }
          } else if (checkpointsEnabled) {
            stopSession(sessionID)
          }
        }
      } catch {
        // Subscription closes during plugin cleanup.
      }
    })()

    return async () => {
      stopTimer()
      controller.abort()
      await eventLoop
      await registration.dispose()
      if (contextRegistration) await contextRegistration.dispose()
    }
  },
})
