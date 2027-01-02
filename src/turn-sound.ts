import { spawn } from "node:child_process"

export type QuietHours = {
  from: number
  to: number
}

export type TurnEndSoundConfig = {
  enabled: boolean
  soundFile: string
  quietHours: QuietHours | null
  volume: number
}

const DEFAULT_QUIET_HOURS: QuietHours = {
  from: 22 * 60,
  to: 8 * 60,
}

const DEFAULT_VOLUME = 0.25

export function parseClockTime(value: unknown): number | null {
  if (typeof value !== "string") return null
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return hour * 60 + minute
}

function parseQuietHours(value: unknown): QuietHours | null | undefined {
  if (value === false || value === null) return null
  if (value === undefined) return undefined
  if (typeof value !== "object") return undefined
  const from = parseClockTime((value as any).from)
  const to = parseClockTime((value as any).to)
  if (from === null || to === null) return undefined
  return { from, to }
}

function parseVolume(value: unknown): number {
  const number = typeof value === "number" ? value : Number.NaN
  if (!Number.isFinite(number)) return DEFAULT_VOLUME
  const normalized = number > 1 ? number / 100 : number
  return Math.min(1, Math.max(0, normalized))
}

export function resolveTurnEndSoundConfig(
  options: Record<string, any>,
  defaultSoundFile: string,
): TurnEndSoundConfig {
  const raw = options?.turnEndSound
  const object = typeof raw === "object" && raw !== null ? raw : {}
  const enabled =
    raw === true || (typeof raw === "object" && raw !== null && raw.enabled !== false)
  const soundFile =
    typeof object.soundFile === "string" && object.soundFile.trim()
      ? object.soundFile.trim()
      : defaultSoundFile
  const parsed = parseQuietHours(object.quietHours)
  const quietHours = parsed === undefined ? DEFAULT_QUIET_HOURS : parsed
  const volume = parseVolume(object.volume)
  return { enabled, soundFile, quietHours, volume }
}

export function isQuietHours(
  quietHours: QuietHours | null,
  nowMs: number,
): boolean {
  if (!quietHours || quietHours.from === quietHours.to) return false
  const now = new Date(nowMs)
  const minutes = now.getHours() * 60 + now.getMinutes()
  if (quietHours.from < quietHours.to) {
    return minutes >= quietHours.from && minutes < quietHours.to
  }
  return minutes >= quietHours.from || minutes < quietHours.to
}

type SpawnLike = (
  command: string,
  args: string[],
  options: { stdio: "ignore"; detached: true },
) => any

export function playSoundFile(
  soundFile: string,
  volume: number = DEFAULT_VOLUME,
  spawnImpl: SpawnLike = spawn,
): void {
  if (!(volume > 0)) return
  const level = Math.min(1, Math.max(0, volume))
  const volumeArg = String(Number(level.toFixed(3)))
  const percent = String(Math.round(level * 100))
  const players: Array<[string, string[]]> = [
    ["pw-play", ["--volume", volumeArg, soundFile]],
    ["ffplay", ["-nodisp", "-autoexit", "-loglevel", "quiet", "-volume", percent, soundFile]],
  ]
  let index = 0
  const tryNext = () => {
    const player = players[index]
    index += 1
    if (!player) return
    let fallbackStarted = false
    const fallback = () => {
      if (fallbackStarted) return
      fallbackStarted = true
      tryNext()
    }
    try {
      const child = spawnImpl(player[0], player[1], {
        stdio: "ignore",
        detached: true,
      })
      child.once("error", fallback)
      child.once("exit", (code: number | null) => {
        if (code !== 0) fallback()
      })
      child.unref()
    } catch {
      fallback()
    }
  }
  tryNext()
}
