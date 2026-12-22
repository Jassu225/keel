# keel-slack

Slack for Keel: the `slack` command and `/keel-slack:slack`. Install it in a
project whose profile names `slack` as a source
(`keel project plugins add keel-slack@keel`). The master's Briefing and the Keel rules run `slack` from PATH, and
keel's `keel start` asks it for a thread's channel
name. keel-board's Desk reads Slack itself and does not need it.

- **Needs keel.** Its config loader (the `slack.SLACK_TOKEN` token from the
  Keychain, `keel config`) and the source guard (refuses in a listed project
  whose profile does not name `slack`; `--outside-profile` for a one-off) are
  loaded from the keel plugin's folder when the command runs (`scripts/lib/keel.ts`,
  found with `keel root keel`), never copied.
- **On PATH** as `slack` (`bin/slack` for Claude's Bash tool; `keel setup apply`
  writes the `~/.local/bin` shim). It must be sandbox-excluded and the first word
  of its own Bash call: `env …`, `cd … &&`, loops and pipes run it sandboxed, where
  it dies on `listen EPERM`. Never supply `SLACK_TOKEN`: the CLI loads it.
- **Dependencies:** `scripts/ensure-deps.sh` (SessionStart) installs them: a clone
  in place, an installed copy into the plugin's data folder; `keel setup deps`
  does the same.

**Slack text with backticks goes in a file.** `slack message send`, `reply` and
`update` take `--text-file <path>` (`-` for stdin) instead of the inline text. A
backtick anywhere on the command line, even quoted, stops the sandbox from
matching `slack` as excluded, and the CLI then dies with `listen EPERM` before
posting. A trailing newline in the file is dropped.

## In Codex

The plugin has a Codex manifest (`plugin.json`) and the same skill
(`skills/slack/SKILL.md`: `/keel-slack:slack` in Claude Code, `$keel-slack:slack`
in Codex). The `slack` command is the same one, on `PATH`, and the same rules
apply: first word of its own call, never supply the token, backtick text through
`--text-file`. Not in Codex: the plugin's Claude hooks (its dependencies come
from `keel setup deps`).
