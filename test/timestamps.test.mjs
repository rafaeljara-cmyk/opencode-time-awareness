import assert from "node:assert/strict"
import test from "node:test"

import { formatClock, formatTimestamp } from "../tui/dist/src/timestamps.js"

const sample = new Date(Date.UTC(2026, 0, 15, 14, 5))

test("formatClock renders 24-hour clocks", () => {
  const options = { timeZone: "UTC" }
  assert.equal(formatClock(sample.getTime(), "24", false, options), "14:05")
  assert.equal(formatClock(sample.getTime(), "24", true, options), "14:05:00")
})

test("formatClock follows the system locale format by default", () => {
  const timestamp = sample.getTime()
  assert.equal(
    formatClock(timestamp, "locale", false, { locale: "en-US", timeZone: "UTC" }),
    "2:05 PM",
  )
  assert.equal(
    formatClock(timestamp, "locale", false, { locale: "en-GB", timeZone: "UTC" }),
    "14:05",
  )
  assert.equal(
    formatClock(timestamp, "locale", true, { locale: "en-US", timeZone: "UTC" }),
    "2:05:00 PM",
  )
})

test("formatTimestamp renders weekday, date, and clock", () => {
  const options = {
    locale: "en-US",
    timeZone: "UTC",
    showDate: true,
    showSeconds: false,
    hourFormat: "24",
  }
  assert.equal(formatTimestamp(sample.getTime(), options, sample.getTime()), "Thu, Jan 15, 14:05")
})
