# keel-messaging

Messages between agent sessions, whichever app (Claude Code or Codex), Mac or Claude
account they run on, and the table of who is running with the way to reach each. The
design is `docs/keel-messaging-plan.md`.

**Needs** keel-board 0.35.0 or newer (it keeps the sessions' data and runs the delivery job)
and keel.

## Routes

A message takes the first route that works from the sender; `peers` shows it per session.

| The other session | How the message goes |
|---|---|
| Same app, same Mac | The app's own way: `SendMessage` (Claude Code), `codex queue` (Codex) |
| Claude Code, other Mac, same Claude account | Remote Control (`SendMessage` to `bridge:<id>`) |
| Anything else: the other app, a Codex session on another Mac, another Claude account | The message board (this plugin), only when keel-messaging is on in **both** sessions' projects |

## Install

- Claude Code: in the project, `claude plugin install --scope local keel-messaging@keel`
  (KarmaSuite's `ks-suite` bundle may bring it). `keel setup apply` writes the
  `~/.local/bin/keel-messaging` shim and `keel setup claude-settings` the sandbox exclude;
  both only where the plugin is found on the Mac.
- Codex: `keel setup codex` installs it, off for the user; a Keel worktree's own
  `.codex/config.toml` switches it on when it is switched on for Claude Code in that project.
  Its rules (`codex/keel.rules`, written to `~/.codex/rules`) let `peers` run and ask before `send`.

## Commands

```
keel-messaging peers [--md|--json]   every running session: Recommended route and other Routes
keel-messaging send <to> "<text>"    <to>: a ticket or unit id, a session name, `master`, or a bridge: address
                  [--text-file <path>] [--route <kind>]
```

Run each as its own command, first on the line (they are sandbox-excluded). Exit codes of
`send`: 0 sent, 1 refused (the reason is printed), 2 keel-board or the store not reachable,
3 nothing sent: use the `SendMessage` tool as it says (Claude Code's own routes are a tool,
not a command). The `messaging` skill and a short SessionStart rule (Claude Code) teach the
agent the two steps.

## How delivery works

- `send` on the board route adds a record to the plugin's `messages` collection
  (`keel-board data`) for the target's Mac, status `waiting`.
- That Mac's keel-board daemon runs the `deliver` job when the record arrives (and every
  minute while any wait): a Codex target gets `codex queue`, status `delivered`; a Claude
  Code target gets a file in `~/.keel/plugins/keel-messaging/data/inbox/<session id>/`,
  status `handed`.
- In Claude Code, the plugin's module (`hooks/register.ts`) checks that folder every few
  seconds and, when the session is idle, submits the oldest file as a turn, then sets
  `delivered` (or `failed`).
- Every message starts with `[message from <session> (<app>, <Mac>) … Answer with: …]`, so it
  is never taken for the person's own words and the receiver knows how to answer.

## Statuses

`waiting` (the target isn't running, or its Mac is offline; it goes when a session works on
that ticket), `handed` (in a Claude Code session's inbox folder), `delivered`, `failed` (with
the reason), `dropped` (an identical repeat, or too many undelivered).

## Messages page

keel-board's Messages tab (built into the board for projects where the plugin is on) lists
the messages that went through the board, grouped by who talks to whom. It is read-only.
