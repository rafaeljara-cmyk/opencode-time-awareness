# OpenCode Time Awareness

An OpenCode V2 plugin that makes time visible in both directions:

- the **server part** gives the model hidden send-time, queue-wait, previous-finish, and elapsed-time context;
- the **TUI part** shows visible timestamps on user messages and completed assistant responses.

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
          }
        },
        "userMessages": true,
        "assistantMessages": true,
        "showDate": true,
        "showSeconds": false,
        "showSessionPanel": false,
        "hourFormat": "24"
      }
    }
  ]
}
```

### Server options

| Option | Default | Effect |
| --- | --- | --- |
| `server.enabled` | `true` | Turn the server time-context and checkpoint part on or off. |
| `server.context` | `true` | Turn the hidden `<time>`, `<got>`, and `<end>` tags on or off. |
| `server.queueWaitSeconds` | `5` | Minimum queue wait before adding `<got>`. Set `0` to disable queue-wait tags. |
| `server.checkpoints.enabled` | `true` | Turn hidden elapsed-time checkpoints on or off. |
| `server.checkpoints.intervalMinutes` | `5` | Minutes between checkpoints. A positive number; checkpoints fire at each interval, for example 10, 20, 30 minutes. |
| `server.checkpoints.prompt` | `(empty)` | Optional instruction appended to each checkpoint after the timestamp and elapsed time. Leave it empty when your `AGENTS.md` rule already defines what to do. |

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

### TUI options

| Option | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | Turn all visible TUI timestamps on or off. |
| `userMessages` | `true` | Show the right-aligned `HH:MM` below user messages. |
| `assistantMessages` | `true` | Append the completion timestamp to the assistant footer. |
| `showDate` | `true` | Include the weekday and date in the assistant footer timestamp. |
| `showSeconds` | `false` | Include seconds in the assistant footer timestamp. |
| `showSessionPanel` | `false` | Show the optional session timeline panel. |
| `hourFormat` | `24` | `locale`, `24`, or `12` for the assistant footer. |

The footer always uses weekday, short month, and day, for example `Mon, Jun 15, 09:30`. The legacy `dateFormat` and `datePattern` keys are accepted for settings compatibility but do not change the footer in this fork.

To turn all visible timestamps off, set `"enabled": false` or run `/timestamp` in the TUI. The settings dialog (`/timestamp-settings`) writes `message-timestamps.json`; when that file exists it takes precedence over plugin options. Delete the file or keep it absent to manage TUI settings only from `opencode.jsonc`.

## Usage examples

### Put the checkpoint rule in `AGENTS.md`

The primary pattern is a rule in the repository or global `AGENTS.md`. The plugin’s job is to deliver the timestamp and elapsed time at each interval; the rule tells the model what to do with it. For example:

```md
## Time awareness

- When a time checkpoint arrives after 5 or more minutes of active work, give the user a brief inline status update: what is done, what is running, and what comes next.
- If the user has been waiting, say how much time has passed since their last message.
```

With this rule in place, the default plugin setup is enough. No checkpoint prompt is needed:

```jsonc
{
  "plugins": ["github:rafaeljara-cmyk/opencode-time-awareness#v0.3.1"]
}
```

### Optional prompt reinforcement

If the `AGENTS.md` rule is not enough, or if you want a specific behavior for one session without editing `AGENTS.md`, set `server.checkpoints.prompt`. It is appended to each hidden checkpoint after the timestamp and elapsed time. Leave it unset to rely only on `AGENTS.md`.

**Inline status update.** Reinforce a short done/running/next update and keep working:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.3.1",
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
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.3.1",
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
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.3.1",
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
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.3.1",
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

No options are needed. The model gets hidden send times, queue-wait tags, finish gaps, and checkpoints every five minutes containing the local time and elapsed time. You see `HH:MM` below each user message and a weekday/date/time stamp on completed assistant footers. This is the right setup for normal coding and long agent runs.

```jsonc
{
  "plugins": ["github:rafaeljara-cmyk/opencode-time-awareness#v0.3.1"]
}
```

### Quiet long-running work

Keep hidden time context for the model, but turn off visible timestamps and checkpoints so the transcript stays quiet:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.3.1",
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
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.3.1",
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
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.3.1",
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
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.3.1",
      "options": {
        "enabled": false,
        "server": { "enabled": true }
      }
    }
  ]
}
```

### Queue-wait visibility

By default `<got>` is only added when a message waits at least five seconds before delivery. Lower the threshold on slow or busy servers, or set it to `0` to remove queue-wait tags entirely:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.3.1",
      "options": {
        "server": { "queueWaitSeconds": 2 }
      }
    }
  ]
}
```

### 12-hour footer with seconds

Use a 12-hour clock and seconds on the assistant footer:

```jsonc
{
  "plugins": [
    {
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.3.1",
      "options": {
        "showSeconds": true,
        "hourFormat": "12"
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
      "package": "github:rafaeljara-cmyk/opencode-time-awareness#v0.3.1",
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

The server part attaches hidden metadata to user messages before each model call. Nothing is added to the visible transcript.

- **Send time and gap.** A hidden suffix is attached to the user message:
  `<time>2026-06-15 09:30:00 +00:00; since prev finish 2m</time>`.
  The timestamp includes the local UTC offset. The gap is measured from the previous assistant finish notice when one is available.
- **Queue wait.** When delivery happens at least five seconds after the send time, a second hidden tag records it:
  `<got>09:30:12 +12s</got>`.
  Short waits add no tag.
- **Finish notice.** After a root-session turn finishes, the plugin queues a hidden `<end>YYYY-MM-DD HH:MM:SS ±HH:MM</end>` notice. It is not a new user turn and is used to calculate the next send gap.
- **Elapsed-time checkpoints.** While a turn is active, the plugin queues one hidden checkpoint at each interval, by default at 5 minutes, then 10, 15, 20 minutes and so on. Each new user message resets the baseline, so the elapsed time and next checkpoint are measured from the latest message. When the turn ends, active monitoring and the checkpoint timer stop until the next turn. Change `server.checkpoints.intervalMinutes` to move the interval, or set `server.checkpoints.enabled` to `false` to turn checkpoints off. Each checkpoint includes the local time and elapsed time. The behavior comes from your `AGENTS.md` rule; if you set `server.checkpoints.prompt`, that instruction is appended as optional reinforcement. Checkpoints are deduplicated across plugin reloads and multiple server instances, and carry no visible description.
- **Scope.** Only root sessions are tracked. Subagent sessions are left alone.

The checkpoint text is a hidden prompt to the assistant, not a visible UI notification. If a model or client ignores hidden synthetic messages, only the visible TUI timestamps remain.

## What the user sees

The TUI part is a modified fork of
[`opencode-message-timestamps`](https://github.com/alextanase24/opencode-message-timestamps).

- **User messages:** a simple `HH:MM` clock appears right-aligned below the message.
- **Assistant responses:** the completion time is appended to the footer after the model, elapsed time, and tokens-per-second metadata, for example:
  `Build · model · Mon, Jun 15, 09:30 · elapsed · tok/s`.
  The stamp is only added when the response has a completion time; streaming and interrupted responses get no stamp.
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
  "hourFormat": "24"
}
```

The user message clock is intentionally always a simple 24-hour `HH:MM` below the message. The assistant footer uses the date and clock settings. Invalid or missing settings fall back to the defaults.

## Development

The server part is TypeScript in `src/index.ts`. The TUI part is the compiled fork in `tui/dist/src`. Run the timestamp checks with:

```sh
npm test
```

The server part imports `@opencode/plugin` and is loaded by OpenCode directly from the package export.

## License

MIT. See [LICENSE](./LICENSE). The TUI fork retains the upstream MIT license in [tui/LICENSE](./tui/LICENSE); see [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
