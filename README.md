# OpenCode Time Awareness

An OpenCode V2 plugin that makes time visible in both directions:

- the **server part** gives the model a hidden minimal local clock, compact queue-delay awareness, compact elapsed-time checkpoints, and configurable event triggers;
- the **TUI part** shows a visible simplified `HH:MM` stamp on user messages and assistant text messages, plus a date-only stamp on the assistant footer.

It is local-only. It makes no network requests, sends no telemetry, and stores only a small delivery timestamp per user message plus the TUI timestamp settings.

## Install

Install from GitHub with OpenCode:

```sh
opencode plugin add github:rafaeljara-cmyk/opencode-time-awareness
```

The package exports both the server part (`time-awareness`) and the TUI part (`message-timestamps.tui`), so one entry loads both. For a manual configuration, add it to `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:rafaeljara-cmyk/opencode-time-awareness"]
}
```

Reload OpenCode after installing. OpenCode watches config and plugin changes; use `/reload` or `opencode service restart` if a local install does not appear.

## Configure

Pass options in the object form of the plugin entry in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness",
      "options": {
        "enabled": true,
        "server": {
          "enabled": true,
          "context": true,
          "queueWaitSeconds": 5,
          "checkpoints": {
            "enabled": true,
            "intervalMinutes": 5
          },
          "events": []
        },
        "userMessages": true,
        "assistantMessages": true,
        "showDate": true,
        "showSeconds": false,
        "showSessionPanel": false,
        "hourFormat": "locale"
      }
    }
  ]
}
```

### Server options

| Option | Default | Effect |
| --- | --- | --- |
| `server.enabled` | `true` | Turn the server time-context and checkpoint part on or off. |
| `server.context` | `true` | Turn the hidden `<t>` and `<got>` tags on or off. |
| `server.queueWaitSeconds` | `5` | Minimum queue wait before adding compact `<got>+41s</got>`. Set `0` to disable queue-delay tags. |
| `server.checkpoints.enabled` | `true` | Turn hidden elapsed-time checkpoints on or off. |
| `server.checkpoints.intervalMinutes` | `5` | Minutes between checkpoints. A positive number; checkpoints fire at each interval, for example 10, 20, 30 minutes. |
| `server.checkpoints.prompt` | `(empty)` | Optional instruction appended after each `<checkpoint>5m</checkpoint>` tag. Leave it empty when your `AGENTS.md` rule already defines what to do. |
| `server.events` | `[]` | Configurable event definitions. Off by default. Each trigger emits a hidden `<event>name</event>` tag with an optional prompt. See [Configurable events](#configurable-events). |

After an OpenCode service restart, if a session is still running, the plugin restores the turn start time from the latest real user message and arms the next future checkpoint interval from that timestamp. It does not restart the checkpoint count at the restart time or replay missed past checkpoints.

Checkpoints are delivered on the next model context. If delivery is delayed by a busy or queued session, the checkpoint message includes a `<got>+delay</got>` tag just like queued user messages, measuring the wait from the checkpoint's scheduled time to its delivery.

When several user messages pile up in one context request without an assistant reply between them, the plugin removes the earlier queued user messages from the model context and keeps only the last one. User messages separated by assistant replies are kept.

Common examples:

```jsonc
// No elapsed-time checkpoints
{ "server": { "checkpoints": { "enabled": false } } }

// Checkpoint every 10 minutes
{ "server": { "checkpoints": { "intervalMinutes": 10 } } }

// No hidden time context at all
{ "server": { "enabled": false } }

// Keep checkpoints but hide the time tags
{ "server": { "context": false } }
```

### Configurable events

Events are off by default. Define `server.events` as an array of event objects to let the plugin emit explicit triggers instead of making the model compare clocks on every message.

Common fields:

| Field | Default | Effect |
| --- | --- | --- |
| `name` | required | Event identifier. Must match `[A-Za-z0-9][A-Za-z0-9._-]*`. The hidden tag is `<event>name</event>`. |
| `type` | required | `localTime`, `sessionReturn`, `newDay`, or `turnElapsed`. |
| `enabled` | `true` | Turn this event on or off. |
| `prompt` | `(empty)` | Optional instruction appended after the event tag. |
| `oncePerDay` | `true` | Fire at most once per local calendar day. For `localTime` the daily occurrence claim always applies. |
| `scope` | `session` | Claim scope for once-per-day deduplication. Use `global` to share the daily claim across sessions. |
| `from` | `00:00` for `localTime` and `turnElapsed`, `07:00` for `sessionReturn` | Local window start, inclusive. Events never fire outside `from` to `to`. |
| `to` | `24:00` | Local window end, exclusive. Windows may wrap midnight. |

`localTime` fields:

| Field | Default | Effect |
| --- | --- | --- |
| `at` | required | Local clock time in 24-hour `HH:MM`. |
| `windowMinutes` | `1` | How long the scheduled occurrence remains due. Windows may cross midnight. |
| `onActive` | `true` | Send a hidden synthetic event while a turn is active during the window. |
| `onPrompt` | `false` | Opt in to attaching the event to a user message that arrives during the window instead of waiting for an active-turn tick. Off by default so a daily time event does not repeat on later messages. |

`sessionReturn` fields:

| Field | Default | Effect |
| --- | --- | --- |
| `afterMinutes` | `300` | Minimum gap since the reference point. Triggers when the gap is greater than this value. |
| `newSession` | `true` | Trigger on the first user message of a new session. |
| `since` | `assistant` | Measure the gap from the assistant's last response (`assistant`) or the previous user message (`user`). Assistant timing avoids false returns when a long response creates a large gap between user messages. |

`newDay` fields:

`newDay` fires on the first user message after a configurable daily cutoff, so a message at 02:00 and a message at 05:30 count as different days. It is once per local day globally by default and uses `from` as the day cutoff.

| Field | Default | Effect |
| --- | --- | --- |
| `from` | `05:00` | Local day cutoff and window start, inclusive. |
| `to` | `24:00` | Local window end, exclusive. |
| `scope` | `global` | Scope for the daily claim. |

`turnElapsed` fields:

| Field | Default | Effect |
| --- | --- | --- |
| `afterMinutes` | `60` | Elapsed minutes since the latest user message before the event becomes due. |
| `oncePerTurn` | `true` | Fire once per user turn. Set `false` to fire again each time another `afterMinutes` period elapses in the same turn. |

`turnElapsed` sends a hidden synthetic event while the turn is active, like a one-shot checkpoint with a custom threshold or message. It is useful for long-turn checkpoints after 45 or 60 minutes, for example a one-time reminder to summarize progress and suggest a stopping point.

Example: a daily midnight event while a turn is active plus a once-per-day greeting after a new session or a 5-hour absence:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.5.4",
      "options": {
        "server": {
          "events": [
            {
              "name": "midnight",
              "type": "localTime",
              "at": "00:00",
              "from": "00:00",
              "to": "06:00",
              "oncePerDay": true,
              "prompt": "It is after local midnight. Do not start new work. Give a concise handoff and ask the owner to sleep unless they explicitly said to continue."
            },
            {
              "name": "greeting",
              "type": "newDay",
              "from": "05:00",
              "to": "24:00",
              "oncePerDay": true,
              "scope": "global",
              "prompt": "A new local day has started after 05:00. Use the return ritual from AGENTS.md: greet by local time of day, mention the current local weather and forecast, ask how the owner is doing, and recap the previous active day's work."
            },
            {
              "name": "welcome-back",
              "type": "sessionReturn",
              "since": "assistant",
              "afterMinutes": 60,
              "newSession": false,
              "from": "05:00",
              "to": "24:00",
              "oncePerDay": false,
              "prompt": "The owner was away from the keyboard for over an hour. Welcome them back briefly and continue from where you left off."
            },
            {
              "name": "long-turn",
              "type": "turnElapsed",
              "enabled": false,
              "afterMinutes": 60,
              "from": "08:00",
              "to": "20:00",
              "oncePerTurn": true,
              "prompt": "This turn has been running for an hour. Summarize progress, note remaining work, and suggest a stopping point."
            }
          ]
        }
      }
    }
  ]
}
```

Every event type accepts `from`/`to` clock bounds and never fires outside them. For example, a midnight event with `from: "00:00"` and `to: "06:00"` does nothing at 10:00.

With `onPrompt` left at its default `false`, the midnight event fires only once at the scheduled time while a turn is active. It does not attach to messages sent later that night. To catch a prompt inside an overnight window instead, set `windowMinutes` and `onPrompt: true`. The once-per-day claim prevents a second trigger in the same local day for the same session. Use `"scope": "global"` if you want one claim shared across sessions.

`sessionReturn` attaches its event to the qualifying user-message context. With the default `since: "assistant"`, an assistant turn end arms a pending return event for the session. A new user message before `afterMinutes` eliminates that pending event, and another queued message while the new turn is still active cannot reuse the old turn-end time. A new user message after `afterMinutes` attaches the event as the return notification. The next assistant turn end arms a fresh pending event. `since: "user"` measures the gap between user messages instead. Set `oncePerDay: false` if you want every qualifying return to trigger it. When a `newDay` greeting fires on the same message, `sessionReturn` events are skipped to avoid duplicate greetings.

`newDay` attaches its event to the first user message of a new shifted local day after its `from` cutoff. Use it for a daily greeting that should only fire once per day, not on every new session or after every elapsed gap.

`turnElapsed` sends a hidden synthetic event while work is active. It fires once per turn by default, then stamps the event so a timer tick or plugin reload cannot duplicate it. Set `oncePerTurn: false` to repeat every `afterMinutes` within the same turn.

### TUI options

| Option | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | Turn all visible TUI timestamps on or off. |
| `userMessages` | `true` | Show the right-aligned `HH:MM` below user messages. |
| `assistantMessages` | `true` | Show a right-aligned `HH:MM` below assistant text messages and a date-only stamp in the assistant footer. |
| `showDate` | `true` | Include the weekday and date in the assistant footer stamp. The footer has no clock. |
| `showSeconds` | `false` | Accepted for settings compatibility; visible message stamps stay `HH:MM`. |
| `showSessionPanel` | `false` | Show the optional session timeline panel. |
| `hourFormat` | `locale` | Clock format: `locale` follows the system locale (may use 12-hour format), `24` forces 24-hour, or `12` forces 12-hour. |

Assistant text messages, including the final message, get a right-aligned `HH:MM` below the text. The assistant footer shows only the weekday, short month, and day, for example `Mon, Jun 15`, with no clock. The legacy `dateFormat` and `datePattern` keys are accepted for settings compatibility but do not change the footer in this fork.

To turn all visible timestamps off, set `"enabled": false` or run `/timestamp` in the TUI. The settings dialog (`/timestamp-settings`) writes `message-timestamps.json`; when that file exists it takes precedence over plugin options. Delete the file or keep it absent to manage TUI settings only from `opencode.jsonc`.

## Usage examples

### Put the checkpoint rule in `AGENTS.md`

The primary pattern is a rule in the repository or global `AGENTS.md`. The plugin’s job is to deliver a compact checkpoint tag at each interval; the rule tells the model what to do with it. For example:

```md
## Time awareness

- When a time checkpoint arrives, give the user a brief inline status update: what is done, what is running, and what comes next.
- The `<checkpoint>Nm</checkpoint>` tag gives the exact elapsed minutes since the user's latest message. Use `N` directly and never increment it from earlier checkpoint tags or status labels.
```

For a complete copy-paste template covering `<t>` clocks, `<got>` queue delays, checkpoint elapsed-time rules, ETA pacing, after-midnight behavior, and the 5-hour session return ritual, see [`examples/AGENTS.md`](examples/AGENTS.md).

With this rule in place, the default plugin setup is enough. No checkpoint prompt is needed:

```jsonc
{
  "plugins": ["github:rafaeljara-cmyk/opencode-time-awareness#v0.5.4"]
}
```

### Optional prompt reinforcement

If the `AGENTS.md` rule is not enough, or if you want a specific behavior for one session without editing `AGENTS.md`, set `server.checkpoints.prompt`. It is appended after each hidden checkpoint tag. Leave it unset to rely only on `AGENTS.md`.

**Inline status update.** Reinforce a short done/running/next update and keep working:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.5.4",
      "options": {
        "server": {
          "checkpoints": {
            "intervalMinutes": 5,
            "prompt": "Give a brief status update: done, running, next. Then continue."
          }
        }
      }
    }
  ]
}
```

**Tell the user how much time has passed.** Useful when the user is waiting on a long build or audit:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.5.4",
      "options": {
        "server": {
          "checkpoints": {
            "intervalMinutes": 10,
            "prompt": "Tell the user how much time has passed since their last message and what you have finished in that time. Keep it to two sentences, then continue."
          }
        }
      }
    }
  ]
}
```

**One-line progress heartbeat.** A compact update with elapsed time and the next milestone:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.5.4",
      "options": {
        "server": {
          "checkpoints": {
            "intervalMinutes": 5,
            "prompt": "Post a one-line progress heartbeat with elapsed time and the next milestone, then continue."
          }
        }
      }
    }
  ]
}
```

**Time-aware pacing only.** The model uses elapsed time to decide whether to keep going or wrap up, and only interrupts when there is something useful to say:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.5.4",
      "options": {
        "server": {
          "checkpoints": {
            "intervalMinutes": 15,
            "prompt": "Use the elapsed time to decide whether to keep going or wrap up. Give a short update only if work is still running and the user would benefit from knowing the time."
          }
        }
      }
    }
  ]
}
```

The checkpoint itself is hidden. The model decides whether to respond with visible prose based on your `AGENTS.md` rule or your optional prompt.

### Default setup: time-aware sessions

No options are needed. The model gets hidden `<t>HH:MM</t>` clocks, compact queue-delay tags when delivery waits, and hidden checkpoints every five minutes carrying the exact elapsed minutes, starting with `<checkpoint>5m</checkpoint>`, then `<checkpoint>10m</checkpoint>` and so on. You see `HH:MM` below user messages and assistant text messages, plus a date-only stamp on completed assistant footers. This is the right setup for normal coding and long agent runs.

```jsonc
{
  "plugins": ["github:rafaeljara-cmyk/opencode-time-awareness#v0.5.4"]
}
```

### Quiet long-running work

Keep hidden time context for the model, but turn off visible timestamps and checkpoints so the transcript stays quiet:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.5.4",
      "options": {
        "enabled": false,
        "server": { "checkpoints": { "enabled": false } }
      }
    }
  ]
}
```

### Checkpoints every 10 minutes

Useful for long builds or audits where five-minute updates are too frequent:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.5.4",
      "options": {
        "server": { "checkpoints": { "intervalMinutes": 10 } }
      }
    }
  ]
}
```

### Visible timestamps only

Show local times in the TUI without adding hidden time tags or checkpoints to model context:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.5.4",
      "options": {
        "server": { "enabled": false }
      }
    }
  ]
}
```

### Hidden time context only

Keep the model aware of time and checkpoints, but hide all visible TUI timestamps:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.5.4",
      "options": {
        "enabled": false,
        "server": { "enabled": true }
      }
    }
  ]
}
```

### Queue-wait visibility

By default `<got>+Ns</got>` is only added when a message waits at least five seconds before delivery. Lower the threshold on slow or busy servers, or set it to `0` to remove queue-delay tags entirely:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.5.4",
      "options": {
        "server": { "queueWaitSeconds": 2 }
      }
    }
  ]
}
```

### Hide the assistant footer date

Keep the visible `HH:MM` message stamps but omit the date-only assistant footer stamp:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.5.4",
      "options": {
        "showDate": false
      }
    }
  ]
}
```

### Turn everything off without uninstalling

Keep the package installed but disable both parts:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.5.4",
      "options": {
        "enabled": false,
        "server": { "enabled": false }
      }
    }
  ]
}
```

In the TUI, `/timestamp` toggles visible timestamps immediately, and `/timestamp-settings` edits the TUI options interactively. Those write `message-timestamps.json`, which overrides the TUI keys in `opencode.jsonc` until you delete it.

## What the model sees

The server part attaches hidden minimal tags to user messages before each model call. Nothing is added to the visible transcript.

- **Local clock.** A hidden suffix is attached to each user message using the system locale hour format, for example `<t>9:30 AM</t>` in `en-US` or `<t>09:30</t>` in 24-hour locales.
  The date and UTC offset are added only when the day or offset changes, for example `<t>2026-06-16 12:02 AM +00:00</t>`.
- **Queue delay.** When delivery happens at least five seconds after the send time, a compact tag records only the delay:
  `<got>+12s</got>`.
  It tells the assistant the message may refer to stale work. Short waits add no tag.
- **Elapsed-time checkpoints.** When a user message is created, the plugin arms a hidden checkpoint due five minutes later. When it comes due during an active turn, the checkpoint is held on the active turn state and delivered on the next model context as a final hidden trailing message, without editing any earlier message or putting an item in the session inbox. The next checkpoint is armed immediately at ten minutes from the user message, then fifteen minutes, twenty minutes, and so on. Each new user message disarms the previous schedule and re-arms from the new message. When OpenCode reports the end of the turn, the armed timer, active state, and any undelivered checkpoint are discarded immediately, so a checkpoint is never delivered after the turn. Change `server.checkpoints.intervalMinutes` to move the interval, or set `server.checkpoints.enabled` to `false` to turn checkpoints off. Each checkpoint is a compact hidden tag carrying the exact elapsed minutes since the latest user message, for example `<checkpoint>5m</checkpoint>`, `<checkpoint>10m</checkpoint>` and `<checkpoint>15m</checkpoint>`. The number is a fresh measurement, not cumulative with earlier checkpoint tags or status labels, and each user message resets the baseline. The behavior comes from your `AGENTS.md` rule; if you set `server.checkpoints.prompt`, that instruction is appended after the tag as optional reinforcement. Each active session has one armed timer at a time, even when multiple plugin instances are loaded or several sessions are active. Checkpoints are deduplicated across plugin reloads and multiple server instances, and carry no visible description. A legacy checkpoint synthetic message left over from an earlier turn is filtered from the outgoing context.
- **Configurable events.** `server.events` can emit explicit `<event>name</event>` triggers for `localTime` schedules and `sessionReturn` windows. Events are off by default, carry at most one trigger per local day per session unless configured otherwise, and never repeat on every message. See [Configurable events](#configurable-events).
- **Scope.** Only root sessions are tracked. Subagent sessions are left alone.

The checkpoint text is a hidden trailing context message for the assistant, not a visible UI notification. If a model or client ignores hidden context messages, only the visible TUI timestamps remain.

## What the user sees

The TUI part is a modified fork of
[`opencode-message-timestamps`](https://github.com/alextanase24/opencode-message-timestamps).

- **User messages:** a local clock appears right-aligned below the message, using the system locale format by default (for example `7:27 PM` in `en-US` or `19:27` in 24-hour locales).
- **Assistant text messages:** every assistant message with text, including the final one, gets a right-aligned `HH:MM` stamp below its text. Thought and command-only rows are not stamped.
- **Assistant footer:** the footer keeps a date-only stamp after the model, elapsed time, and tokens-per-second metadata, for example:
  `Build · model · Mon, Jun 15 · elapsed · tok/s`.
  It appears only when the response has a completion time.
- **Local time:** timezone and locale come from the system through `Intl`.

### TUI commands and settings

- `/timestamp` toggles all visible timestamps.
- `/timestamp-settings` opens the settings dialog for enabling stamps, user or assistant stamps, dates, seconds, the session panel, date format, and hour format.

Settings are stored in `message-timestamps.json` next to `cli.json` (normally `~/.config/opencode/message-timestamps.json` on Linux and macOS). The defaults are:

```json
{
  "enabled": true,
  "userMessages": true,
  "assistantMessages": true,
  "showDate": true,
  "showSeconds": false,
  "showSessionPanel": false,
  "dateFormat": "custom",
  "datePattern": "MMM DD",
  "hourFormat": "locale"
}
```

User message clocks and assistant message clocks follow the system locale hour format by default; `hourFormat` can force `24` or `12`. `showDate` controls the date-only assistant footer. Invalid or missing settings fall back to the defaults.

## Development

The server part is TypeScript in `src/index.ts`. The TUI part is the compiled fork in `tui/dist/src`. Run the timestamp checks with:

```sh
npm test
```

The server part imports `@opencode/plugin` and is loaded by OpenCode directly from the package export.

## License

MIT. See [LICENSE](./LICENSE). The TUI fork retains the upstream MIT license in [tui/LICENSE](./tui/LICENSE); see [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
