import assert from "node:assert/strict"
import test from "node:test"

import { formatClock, formatTimestamp } from "../tui/dist/src/timestamps.js"

const sample = new Date(Date.UTC(2026, 11, 31, 1, 39, 5))

test("formatClock renders 24-hour clocks", () => {
  assert.equal(formatClock(sample.getTime(), "24", false), "22:39")
  assert.equal(formatClock(sample.getTime(), "24", true), "22:39:05")
})

test("formatTimestamp renders weekday, date, and clock", () => {
  const options = {
    locale: "en-US",
    timeZone: "America/Santiago",
    showDate: true,
    showSeconds: false,
    hourFormat: "24",
  }
  assert.equal(formatTimestamp(sample.getTime(), options, sample.getTime()), "Wed, Dec 30, 22:39")
})
