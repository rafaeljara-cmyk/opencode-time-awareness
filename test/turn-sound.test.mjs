import assert from "node:assert/strict"
import test from "node:test"

import {
  isQuietHours,
  parseClockTime,
  playSoundFile,
  resolveTurnEndSoundConfig,
} from "../src/turn-sound.ts"

const DEFAULT_FILE = "/plugin/assets/icq-message-received.wav"

test("parses clock times for quiet hours", () => {
  assert.equal(parseClockTime("22:00"), 22 * 60)
  assert.equal(parseClockTime("8:05"), 8 * 60 + 5)
  assert.equal(parseClockTime("24:00"), null)
  assert.equal(parseClockTime("12:60"), null)
  assert.equal(parseClockTime("night"), null)
})

test("turn-end sound is opt-in and configurable", () => {
  assert.deepEqual(resolveTurnEndSoundConfig({}, DEFAULT_FILE), {
    enabled: false,
    soundFile: DEFAULT_FILE,
    quietHours: { from: 22 * 60, to: 8 * 60 },
    volume: 0.25,
  })
  assert.equal(resolveTurnEndSoundConfig({ turnEndSound: false }, DEFAULT_FILE).enabled, false)
  assert.equal(
    resolveTurnEndSoundConfig({ turnEndSound: { enabled: false } }, DEFAULT_FILE).enabled,
    false,
  )
  assert.deepEqual(
    resolveTurnEndSoundConfig(
      {
        turnEndSound: {
          enabled: true,
          soundFile: "/custom/sound.wav",
          quietHours: { from: "23:30", to: "06:15" },
          volume: 40,
        },
      },
      DEFAULT_FILE,
    ),
    {
      enabled: true,
      soundFile: "/custom/sound.wav",
      quietHours: { from: 23 * 60 + 30, to: 6 * 60 + 15 },
      volume: 0.4,
    },
  )
  assert.equal(
    resolveTurnEndSoundConfig(
      { turnEndSound: { enabled: true, quietHours: false } },
      DEFAULT_FILE,
    ).quietHours,
    null,
  )
})

test("quiet hours wrap across midnight and respect their boundary", () => {
  const quiet = { from: 22 * 60, to: 8 * 60 }
  const local = (hour, minute) => new Date(2026, 0, 15, hour, minute, 0).getTime()
  assert.equal(isQuietHours(quiet, local(21, 59)), false)
  assert.equal(isQuietHours(quiet, local(22, 0)), true)
  assert.equal(isQuietHours(quiet, local(0, 41)), true)
  assert.equal(isQuietHours(quiet, local(7, 59)), true)
  assert.equal(isQuietHours(quiet, local(8, 0)), false)
  assert.equal(isQuietHours({ from: 9 * 60, to: 17 * 60 }, local(12, 0)), true)
  assert.equal(isQuietHours(null, local(0, 41)), false)
})

test("sound playback passes volume and falls back to the next player", async () => {
  const calls = []
  const makeChild = () => {
    const listeners = new Map()
    return {
      once(event, listener) {
        listeners.set(event, listener)
      },
      unref() {},
      emit(event, ...args) {
        listeners.get(event)?.(...args)
      },
    }
  }
  const spawnImpl = (command, args) => {
    calls.push([command, args])
    const child = makeChild()
    if (command === "pw-play") {
      process.nextTick(() => child.emit("error", new Error("missing")))
    }
    return child
  }
  playSoundFile("/tmp/sound.wav", 0.4, spawnImpl)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, [
    ["pw-play", ["--volume", "0.4", "/tmp/sound.wav"]],
    ["ffplay", ["-nodisp", "-autoexit", "-loglevel", "quiet", "-volume", "40", "/tmp/sound.wav"]],
  ])
})
