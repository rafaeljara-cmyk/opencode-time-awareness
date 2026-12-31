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

## After midnight event

- When a configured midnight event arrives (for example
  `<event>midnight</event>`), do not start new work. Give a concise status or
  handoff and ask the owner to go to sleep, unless the owner explicitly says to
  continue.
- Do not decide this by checking the clock on every message. If no midnight
  event is configured, do not add after-midnight reminders.

## Session return ritual

- Treat an ordinary reply in an active exchange as continued work. Do not
  greet, check weather, or recap previous work unless a configured return event
  arrives (for example `<event>greeting</event>` or an event with its own
  `sessionReturn` prompt). The plugin decides new sessions, gaps, and daily
  limits; do not compare `<t>` on every message to trigger the ritual.
- For a `welcome-back` event or a prompt asking for a simple welcome back, greet briefly and continue from where you left off. Do not run the full greeting, weather, and recap ritual for that event.
- When a configured greeting or new-day event arrives, use the return ritual:
  greet by local time of day (morning before noon, afternoon from noon to
  19:00, evening after 19:00), check the local weather and forecast, mention the
  temperature range and rain chance briefly, ask how the owner is doing, and
  recap the previous active day's work. Include returns after a late-night
  session that ended after midnight even when it is the same calendar date. A
  date or offset shown inside `<t>` marks a new day or offset. If more than one
  day passed, acknowledge the gap briefly. Follow the event prompt when it
  narrows this ritual.
- A `<got>` tag means the message was queued, not that the owner left and
  returned. Treat it as delayed context for the current session and never as a
  return event.
- Checkpoint and event tags are triggered by the plugin. Do not invent extra
  clock-based checkpoints, greetings, or midnight reminders beyond configured
  events.

## Plugin settings note

With these rules, the default plugin options are enough. If you change
`server.checkpoints.intervalMinutes`, checkpoint tags still carry the actual
elapsed minutes, so the checkpoint rule works unchanged. If you set
`server.checkpoints.prompt`, that text is appended after each hidden tag as
optional reinforcement.

## Plugin events

- Configured events arrive as hidden `<event>name</event>` tags, optionally followed by a prompt from the plugin configuration. Follow the matching rule below when the event arrives.
- Built-in event types are `localTime` at a local clock time, `sessionReturn` for a new session or a user-message gap, `newDay` for the first message of a new day after a cutoff, and `turnElapsed` for active work since the latest user message.
- Do not decide on every message whether a return ritual or an after-midnight reminder is due. Let the plugin trigger the event. If no midnight event is configured, do not add an after-midnight reminder by checking the clock.
- Daily events fire at most once per local day, so receiving an event once does not mean every later message needs another reminder. A `turnElapsed` event fires once per turn unless configured to repeat.
