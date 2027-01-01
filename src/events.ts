export type EventType = "localTime" | "sessionReturn" | "newDay" | "turnElapsed"

export interface BaseTimeEvent {
  name: string
  type: EventType
  enabled: boolean
  prompt: string
  oncePerDay: boolean
  scope: "session" | "global"
  from: string
  to: string
  fromMinutes: number
  toMinutes: number
}

export interface LocalTimeEvent extends BaseTimeEvent {
  type: "localTime"
  at: string
  atMinutes: number
  windowMinutes: number
  onPrompt: boolean
  onActive: boolean
}

export interface SessionReturnEvent extends BaseTimeEvent {
  type: "sessionReturn"
  afterMinutes: number
  newSession: boolean
  since: "user" | "assistant"
}

export interface NewDayEvent extends BaseTimeEvent {
  type: "newDay"
}

export interface TurnElapsedEvent extends BaseTimeEvent {
  type: "turnElapsed"
  afterMinutes: number
  oncePerTurn: boolean
}

export type TimeEvent = LocalTimeEvent | SessionReturnEvent | NewDayEvent | TurnElapsedEvent

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

export function parseLocalTime(value: unknown, allow24 = false): number | null {
  if (typeof value !== "string") return null
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || minutes < 0 || minutes > 59) {
    return null
  }
  if (allow24 && hours === 24 && minutes === 0) return 1440
  if (hours < 0 || hours > 23) return null
  return hours * 60 + minutes
}

export function formatLocalMinutes(minutes: number): string {
  const normalized = Math.max(0, Math.min(1440, Math.round(minutes)))
  if (normalized === 1440) return "24:00"
  return `${pad2(Math.floor(normalized / 60))}:${pad2(normalized % 60)}`
}

export function localDayKey(now: Date): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
}

export function shiftedDayKey(now: Date, cutoffMinutes: number): string {
  return localDayKey(new Date(now.getTime() - cutoffMinutes * 60 * 1000))
}

export function localClockMinutes(now: Date): number {
  return now.getHours() * 60 + now.getMinutes()
}

export function inLocalClockWindow(
  now: Date,
  fromMinutes: number,
  toMinutes: number,
): boolean {
  const current = localClockMinutes(now)
  if (fromMinutes === toMinutes) return true
  if (fromMinutes < toMinutes) return current >= fromMinutes && current < toMinutes
  return current >= fromMinutes || current < toMinutes
}

function normalizeName(value: unknown): string {
  if (typeof value !== "string") return ""
  const name = value.trim()
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(name) ? name : ""
}

export function normalizeEvents(raw: unknown): TimeEvent[] {
  if (!Array.isArray(raw)) return []
  const events: TimeEvent[] = []
  const seen = new Set<string>()
  const parseRange = (
    item: Record<string, unknown>,
    defaultFrom: string,
    defaultTo: string,
  ): { from: string; to: string; fromMinutes: number; toMinutes: number } | null => {
    const fromMinutes = parseLocalTime(item.from ?? defaultFrom)
    const toMinutes = parseLocalTime(item.to ?? defaultTo, true)
    if (fromMinutes === null || toMinutes === null) return null
    return {
      from: formatLocalMinutes(fromMinutes),
      to: formatLocalMinutes(toMinutes),
      fromMinutes,
      toMinutes,
    }
  }
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue
    const item = entry as Record<string, unknown>
    const name = normalizeName(item.name)
    if (!name || seen.has(name)) continue
    const type = item.type
    if (
      type !== "localTime" &&
      type !== "sessionReturn" &&
      type !== "newDay" &&
      type !== "turnElapsed"
    ) {
      continue
    }
    const enabled = item.enabled !== false
    const prompt = typeof item.prompt === "string" ? item.prompt.trim() : ""
    const oncePerDay = item.oncePerDay !== false
    const scope =
      type === "newDay"
        ? item.scope === "session"
          ? "session"
          : "global"
        : item.scope === "global"
          ? "global"
          : "session"
    if (type === "localTime") {
      const atMinutes = parseLocalTime(item.at)
      if (atMinutes === null) continue
      const requestedWindow = Number(item.windowMinutes ?? 1)
      const windowMinutes =
        Number.isFinite(requestedWindow) && requestedWindow > 0
          ? Math.min(requestedWindow, 24 * 60)
          : 1
      const range = parseRange(item, "00:00", "24:00")
      if (!range) continue
      seen.add(name)
      events.push({
        name,
        type,
        enabled,
        prompt,
        oncePerDay,
        scope,
        ...range,
        at: formatLocalMinutes(atMinutes),
        atMinutes,
        windowMinutes,
        onPrompt: item.onPrompt === true,
        onActive: item.onActive !== false,
      })
    } else if (type === "sessionReturn") {
      const requestedGap = Number(item.afterMinutes ?? 300)
      const afterMinutes =
        Number.isFinite(requestedGap) && requestedGap > 0 ? requestedGap : 300
      const range = parseRange(item, "07:00", "24:00")
      if (!range) continue
      seen.add(name)
      events.push({
        name,
        type,
        enabled,
        prompt,
        oncePerDay,
        scope,
        ...range,
        afterMinutes,
        newSession: item.newSession !== false,
        since: item.since === "user" ? "user" : "assistant",
      })
    } else if (type === "newDay") {
      const range = parseRange(item, "05:00", "24:00")
      if (!range) continue
      seen.add(name)
      events.push({
        name,
        type,
        enabled,
        prompt,
        oncePerDay,
        scope,
        ...range,
      })
    } else {
      const requestedElapsed = Number(item.afterMinutes ?? 60)
      const afterMinutes =
        Number.isFinite(requestedElapsed) && requestedElapsed > 0 ? requestedElapsed : 60
      const range = parseRange(item, "00:00", "24:00")
      if (!range) continue
      seen.add(name)
      events.push({
        name,
        type,
        enabled,
        prompt,
        oncePerDay,
        scope,
        ...range,
        afterMinutes,
        oncePerTurn: item.oncePerTurn !== false,
      })
    }
  }
  return events
}

export function formatEventText(event: TimeEvent): string {
  const tag = `<event>${event.name}</event>`
  return event.prompt ? `${tag} ${event.prompt}` : tag
}

export interface LocalTimeOccurrence {
  key: string
  day: string
  startMs: number
  at: string
}

export function dueLocalTimeOccurrence(
  event: LocalTimeEvent,
  now: Date,
): LocalTimeOccurrence | null {
  if (!inLocalClockWindow(now, event.fromMinutes, event.toMinutes)) return null
  const nowMs = now.getTime()
  const windowMs = event.windowMinutes * 60 * 1000
  const hour = Math.floor(event.atMinutes / 60)
  const minute = event.atMinutes % 60
  const candidates = [
    new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0),
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, hour, minute, 0, 0),
  ]
  for (const candidate of candidates) {
    const startMs = candidate.getTime()
    if (nowMs >= startMs && nowMs < startMs + windowMs) {
      const day = localDayKey(candidate)
      return { key: `${day}@${event.at}`, day, startMs, at: event.at }
    }
  }
  return null
}

export function shouldFireSessionReturn(
  event: SessionReturnEvent,
  now: Date,
  previousPromptAt: number,
  lastAssistantResponseAt = 0,
): boolean {
  if (!inLocalClockWindow(now, event.fromMinutes, event.toMinutes)) return false
  const nowMs = now.getTime()
  const thresholdMs = event.afterMinutes * 60 * 1000
  if (event.since === "user") {
    if (!previousPromptAt) return event.newSession
    return nowMs - previousPromptAt > thresholdMs
  }
  // An assistant-relative return event is armed only by an assistant turn
  // end. A newer user message consumes or eliminates that pending event, so
  // do not compare against an older turn end while a newer turn is active.
  if (!lastAssistantResponseAt) {
    if (!previousPromptAt) return event.newSession
    return nowMs - previousPromptAt > thresholdMs
  }
  if (previousPromptAt && lastAssistantResponseAt <= previousPromptAt) {
    return false
  }
  if (!previousPromptAt && !event.newSession) {
    return false
  }
  return nowMs - lastAssistantResponseAt > thresholdMs
}

export interface TurnElapsedOccurrence {
  key: string
  bucket: number
  elapsedMs: number
}

export function dueTurnElapsed(
  event: TurnElapsedEvent,
  now: Date,
  startedAt: number,
): TurnElapsedOccurrence | null {
  if (!inLocalClockWindow(now, event.fromMinutes, event.toMinutes)) return null
  if (!Number.isFinite(startedAt) || startedAt <= 0) return null
  const elapsedMs = now.getTime() - startedAt
  if (elapsedMs < 0) return null
  const thresholdMs = event.afterMinutes * 60 * 1000
  if (elapsedMs < thresholdMs) return null
  const bucket = event.oncePerTurn ? 1 : Math.floor(elapsedMs / thresholdMs)
  return {
    key: `turn:${startedAt}:${bucket}`,
    bucket,
    elapsedMs,
  }
}
