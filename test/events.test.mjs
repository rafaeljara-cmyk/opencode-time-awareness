import assert from "node:assert/strict"
import test from "node:test"

import {
  dueLocalTimeOccurrence,
  dueTurnElapsed,
  formatEventText,
  formatLocalMinutes,
  inLocalClockWindow,
  localDayKey,
  normalizeEvents,
  parseLocalTime,
  shouldFireSessionReturn,
} from "../src/events.ts"

test("parses and formats local clock values", () => {
  assert.equal(parseLocalTime("00:00"), 0)
  assert.equal(parseLocalTime("7:05"), 425)
  assert.equal(parseLocalTime("24:00"), null)
  assert.equal(parseLocalTime("24:00", true), 1440)
  assert.equal(parseLocalTime("25:00", true), null)
  assert.equal(formatLocalMinutes(425), "07:05")
  assert.equal(formatLocalMinutes(1440), "24:00")
})

test("supports normal and wrapped local time windows", () => {
  assert.equal(inLocalClockWindow(new Date(2026, 0, 15, 7, 0), 420, 1440), true)
  assert.equal(inLocalClockWindow(new Date(2026, 0, 15, 6, 59), 420, 1440), false)
  assert.equal(inLocalClockWindow(new Date(2026, 0, 15, 23, 30), 1380, 360), true)
  assert.equal(inLocalClockWindow(new Date(2026, 0, 15, 2, 0), 1380, 360), true)
  assert.equal(inLocalClockWindow(new Date(2026, 0, 15, 8, 0), 1380, 360), false)
})

test("normalizes event definitions with safe defaults", () => {
  const events = normalizeEvents([
    { name: "midnight", type: "localTime", at: "00:00" },
    {
      name: "greeting",
      type: "sessionReturn",
      afterMinutes: 300,
      prompt: "Use the return ritual.",
    },
    { name: "long-turn", type: "turnElapsed", afterMinutes: 60 },
    { name: "bad", type: "localTime", at: "99:99" },
    { name: "dup", type: "localTime", at: "10:00" },
    { name: "dup", type: "localTime", at: "11:00" },
    { name: "bad name!", type: "localTime", at: "12:00" },
  ])
  assert.equal(events.length, 4)
  assert.deepEqual(events[0], {
    name: "midnight",
    type: "localTime",
    enabled: true,
    prompt: "",
    oncePerDay: true,
    scope: "session",
    from: "00:00",
    to: "24:00",
    fromMinutes: 0,
    toMinutes: 1440,
    at: "00:00",
    atMinutes: 0,
    windowMinutes: 1,
    onPrompt: false,
    onActive: true,
  })
  assert.equal(events[1].type, "sessionReturn")
  if (events[1].type === "sessionReturn") {
    assert.equal(events[1].afterMinutes, 300)
    assert.equal(events[1].newSession, true)
    assert.equal(events[1].from, "07:00")
    assert.equal(events[1].to, "24:00")
    assert.equal(events[1].oncePerDay, true)
  }
  assert.equal(events[2].name, "long-turn")
  if (events[2].type === "turnElapsed") {
    assert.equal(events[2].afterMinutes, 60)
    assert.equal(events[2].oncePerTurn, true)
  }
  assert.equal(events[3].name, "dup")
  assert.equal(formatEventText(events[1]), "<event>greeting</event> Use the return ritual.")
  assert.equal(formatEventText(events[0]), "<event>midnight</event>")
})

test("localTime events fire once per occurrence window", () => {
  const [midnight] = normalizeEvents([
    { name: "midnight", type: "localTime", at: "00:00", windowMinutes: 1 },
  ])
  assert.equal(midnight.type, "localTime")
  assert.equal(dueLocalTimeOccurrence(midnight, new Date(2026, 0, 15, 0, 0, 0))?.day, "2026-01-15")
  assert.equal(dueLocalTimeOccurrence(midnight, new Date(2026, 0, 15, 0, 0, 59))?.key, "2026-01-15@00:00")
  assert.equal(dueLocalTimeOccurrence(midnight, new Date(2026, 0, 15, 0, 1, 0)), null)
  assert.equal(dueLocalTimeOccurrence(midnight, new Date(2026, 0, 15, 23, 59, 59)), null)

  const [late] = normalizeEvents([
    { name: "late", type: "localTime", at: "23:50", windowMinutes: 20 },
  ])
  assert.equal(late.type, "localTime")
  assert.equal(dueLocalTimeOccurrence(late, new Date(2026, 0, 15, 23, 55))?.day, "2026-01-15")
  assert.equal(dueLocalTimeOccurrence(late, new Date(2026, 0, 16, 0, 5))?.key, "2026-01-15@23:50")
  assert.equal(dueLocalTimeOccurrence(late, new Date(2026, 0, 16, 0, 10)), null)
})

test("sessionReturn fires for new sessions and long gaps inside the local window", () => {
  const [greeting] = normalizeEvents([
    {
      name: "greeting",
      type: "sessionReturn",
      afterMinutes: 300,
      from: "07:00",
      to: "22:00",
    },
  ])
  assert.equal(greeting.type, "sessionReturn")
  const at = (h, m) => new Date(2026, 0, 15, h, m)
  assert.equal(shouldFireSessionReturn(greeting, at(8, 0), 0), true)
  assert.equal(shouldFireSessionReturn(greeting, at(6, 59), 0), false)
  assert.equal(shouldFireSessionReturn(greeting, at(22, 0), 0), false)
  const previous = at(8, 0).getTime()
  assert.equal(shouldFireSessionReturn(greeting, at(13, 0), previous), false)
  assert.equal(shouldFireSessionReturn(greeting, new Date(at(13, 0).getTime() + 1), previous), true)

  const [assistantGap] = normalizeEvents([
    {
      name: "welcome-back",
      type: "sessionReturn",
      since: "assistant",
      afterMinutes: 60,
      newSession: false,
      oncePerDay: false,
      from: "00:00",
      to: "24:00",
    },
  ])
  assert.equal(assistantGap.type, "sessionReturn")
  if (assistantGap.type === "sessionReturn") {
    assert.equal(assistantGap.since, "assistant")
    assert.equal(assistantGap.oncePerDay, false)
    const previousUser = at(8, 0).getTime()
    const assistantReply = at(9, 0).getTime()
    assert.equal(
      shouldFireSessionReturn(assistantGap, at(9, 50), previousUser, assistantReply),
      false,
    )
    assert.equal(
      shouldFireSessionReturn(assistantGap, at(10, 1), previousUser, assistantReply),
      true,
    )
  }
})

test("sessionReturn pending events are cleared by a newer message before the limit", () => {
  const [welcome] = normalizeEvents([
    {
      name: "welcome-back",
      type: "sessionReturn",
      since: "assistant",
      afterMinutes: 60,
      newSession: false,
      oncePerDay: false,
      from: "00:00",
      to: "24:00",
    },
  ])
  assert.equal(welcome.type, "sessionReturn")
  const at = (h, m) => new Date(2026, 0, 15, h, m)
  const previousUser = at(8, 0).getTime()
  const assistantReply = at(9, 0).getTime()

  // A message before the limit eliminates the pending return event.
  assert.equal(
    shouldFireSessionReturn(welcome, at(9, 30), previousUser, assistantReply),
    false,
  )
  // A later message before the next assistant turn ends must not reuse the
  // old turn-end timestamp, even though that old timestamp is now over an hour
  // in the past.
  assert.equal(
    shouldFireSessionReturn(welcome, at(10, 30), at(9, 30).getTime(), assistantReply),
    false,
  )
  // The next assistant turn end arms a fresh pending event.
  const nextAssistantReply = at(9, 31).getTime()
  assert.equal(
    shouldFireSessionReturn(welcome, at(10, 32), at(9, 30).getTime(), nextAssistantReply),
    true,
  )
})

test("localDayKey uses the local calendar date", () => {
  assert.equal(localDayKey(new Date(2026, 11, 31, 23, 59)), "2026-12-31")
  assert.equal(localDayKey(new Date(2027, 0, 1, 0, 0)), "2027-01-01")
})

test("turnElapsed fires once per turn or repeats by threshold", () => {
  const [once, repeating] = normalizeEvents([
    { name: "long-turn", type: "turnElapsed", afterMinutes: 60 },
    { name: "repeat-turn", type: "turnElapsed", afterMinutes: 30, oncePerTurn: false },
  ])
  assert.equal(once.type, "turnElapsed")
  assert.equal(repeating.type, "turnElapsed")
  const startedAt = new Date(2026, 0, 15, 10, 0, 0).getTime()
  assert.equal(dueTurnElapsed(once, new Date(startedAt + 59 * 60 * 1000), startedAt), null)
  assert.equal(
    dueTurnElapsed(once, new Date(startedAt + 60 * 60 * 1000), startedAt)?.key,
    `turn:${startedAt}:1`,
  )
  assert.equal(
    dueTurnElapsed(once, new Date(startedAt + 180 * 60 * 1000), startedAt)?.key,
    `turn:${startedAt}:1`,
  )
  assert.equal(
    dueTurnElapsed(repeating, new Date(startedAt + 30 * 60 * 1000), startedAt)?.bucket,
    1,
  )
  assert.equal(
    dueTurnElapsed(repeating, new Date(startedAt + 60 * 60 * 1000), startedAt)?.bucket,
    2,
  )
})

test("event time ranges block triggers outside from/to", () => {
  const [night, longTurn, wrapped] = normalizeEvents([
    {
      name: "midnight",
      type: "localTime",
      at: "00:00",
      windowMinutes: 600,
      from: "00:00",
      to: "06:00",
    },
    {
      name: "workday-turn",
      type: "turnElapsed",
      afterMinutes: 30,
      from: "08:00",
      to: "20:00",
    },
    {
      name: "late-turn",
      type: "turnElapsed",
      afterMinutes: 30,
      from: "22:00",
      to: "06:00",
    },
  ])
  assert.equal(night.type, "localTime")
  assert.equal(dueLocalTimeOccurrence(night, new Date(2026, 0, 15, 0, 5))?.day, "2026-01-15")
  assert.equal(dueLocalTimeOccurrence(night, new Date(2026, 0, 15, 6, 1)), null)
  assert.equal(dueLocalTimeOccurrence(night, new Date(2026, 0, 15, 10, 0)), null)

  const eveningStart = new Date(2026, 0, 15, 19, 45).getTime()
  assert.equal(longTurn.type, "turnElapsed")
  assert.equal(dueTurnElapsed(longTurn, new Date(2026, 0, 15, 20, 1), eveningStart), null)
  const earlyStart = new Date(2026, 0, 15, 8, 0).getTime()
  assert.equal(
    dueTurnElapsed(longTurn, new Date(2026, 0, 15, 8, 31), earlyStart)?.bucket,
    1,
  )
  assert.equal(wrapped.type, "turnElapsed")
  const wrappedStart = new Date(2026, 0, 15, 23, 50).getTime()
  assert.equal(
    dueTurnElapsed(wrapped, new Date(2026, 0, 16, 0, 30), wrappedStart)?.bucket,
    1,
  )
  const morningStart = new Date(2026, 0, 16, 5, 50).getTime()
  assert.equal(dueTurnElapsed(wrapped, new Date(2026, 0, 16, 6, 31), morningStart), null)
})

test("newDay defaults to a 05:00 cutoff in global scope and uses shifted day keys", async () => {
  const [day] = normalizeEvents([{ name: "greeting", type: "newDay" }])
  assert.equal(day.type, "newDay")
  assert.equal(day.from, "05:00")
  assert.equal(day.to, "24:00")
  assert.equal(day.scope, "global")
  const { shiftedDayKey } = await import("../src/events.ts")
  const cutoff = 5 * 60
  assert.equal(shiftedDayKey(new Date(2026, 0, 15, 4, 59), cutoff), "2026-01-14")
  assert.equal(shiftedDayKey(new Date(2026, 0, 15, 5, 0), cutoff), "2026-01-15")
  assert.equal(shiftedDayKey(new Date(2026, 0, 15, 19, 0), cutoff), "2026-01-15")
})
