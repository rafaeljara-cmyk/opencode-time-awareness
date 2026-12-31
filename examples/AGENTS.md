# Example AGENTS.md for OpenCode Time Awareness

Copy this file to `~/.config/opencode/AGENTS.md` for global use, or to a
project's `AGENTS.md`. Keep the sections you want and adjust thresholds or
wording to match your workflow. Remove the return ritual and weather parts if
you do not want them.

## Time tags and pacing

- The plugin appends a hidden local clock tag `<t>HH:MM</t>` before each model
  call. A date and offset appear only when the day or offset changes, for
  example `<t>2026-12-31 00:02 -03:00</t>`. Treat `<t>` as the current local
  time and use it to pace work considerately. Do not append timestamps to
  responses. The TUI shows them.
- When a user message was queued for at least five seconds before delivery,
  the plugin appends a compact delay tag such as `<got>+41s</got>`. This records
  delivery delay, not a session gap. Re-check the current state before acting
  on a queued message.
- When work continues, the plugin appends a hidden checkpoint tag once per
  interval, for example `<checkpoint>5m</checkpoint>`,
  `<checkpoint>10m</checkpoint>`, or `<checkpoint>15m</checkpoint>`. The number
  `N` is the exact elapsed minutes since the latest user message. Each new user
  message resets the baseline. Read `N` directly from the tag. Never add or
  increment elapsed time from earlier checkpoint tags or assistant status
  labels.
- At every checkpoint, give a brief status update: elapsed time using `N`,
  completed work, running work, remaining work, and a revised ETA. Then
  continue unless the owner interrupts.
- Estimate work in wall-clock time, not step count. When starting a new task,
  emit a short ETA immediately, with a range when unmeasured. For work likely to
  take more than a few minutes, give a range and a next-status clock time.
  Apply a calibration rule when estimates run long, for example report the
  lower end divided by 2 or the upper end divided by 3. Say when an estimate
  is unmeasured or open-ended.

## After midnight

- After 00:00 local time, do not start new work. Give a concise status or
  handoff and ask the owner to go to sleep, unless the owner explicitly says to
  continue.

## Session return ritual

- Treat an ordinary reply in an active exchange as continued work, not a
  session return. Compare the new `<t>` with the previous user message's
  `<t>`: a gap of 5 hours or less stays in the same session. Do not greet,
  check weather, or recap previous work on those replies.
- Only when the owner starts a new session, or returns after more than 5 hours
  away, use the return ritual after 07:00 local time: greet by local time of
  day (morning before noon, afternoon from noon to 19:00, evening after 19:00),
  check the local weather and forecast, mention the temperature range and rain
  chance briefly, ask how the owner is doing, and recap the previous active
  day's work. Include returns after a late-night session that ended after
  midnight even when it is the same calendar date. A date or offset shown
  inside `<t>` marks a new day or offset. If more than one day passed,
  acknowledge the gap briefly.
- A `<got>` tag means the message was queued, not that the owner left and
  returned. Treat it as delayed context for the current session.

## Plugin settings note

With these rules, the default plugin options are enough. If you change
`server.checkpoints.intervalMinutes`, checkpoint tags still carry the actual
elapsed minutes, so the checkpoint rule works unchanged. If you set
`server.checkpoints.prompt`, that text is appended after each hidden tag as
optional reinforcement.
