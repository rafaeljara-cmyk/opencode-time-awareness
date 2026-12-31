# Third-party notices

The TUI part under `tui/` is a modified fork of
[`opencode-message-timestamps`](https://github.com/alextanase24/opencode-message-timestamps)
version 0.7.0, Copyright (c) 2026 alextassy24, licensed under the MIT License.
The original license text is included at `tui/LICENSE`.

Changes in this fork:

- User message timestamps are rendered right-aligned below the message as a
  simple `HH:MM` clock.
- Assistant text messages get a right-aligned `HH:MM` stamp below the text,
  matching user-message stamps. The assistant footer shows a date-only stamp
  with weekday, short month, and day, and the default settings omit seconds and
  the session panel.
- The fork is packaged alongside the server-side time-awareness plugin.
