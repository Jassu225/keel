# keel-messaging: messages between sessions of different apps

Approved and built 2026-12-18 (keel-board 0.35.0, keel 2.22.0, keel-messaging 0.1.0), not
released or tried yet. What differs from this text is in `plugins/keel-messaging/README.md`.

## The goal

An agent finds another session and messages it, whichever app and Mac it runs on:

| The other session | How the message goes |
|---|---|
| Same app, same Mac | The app's own way: `SendMessage` (Claude Code), `codex queue` (Codex) |
| Claude Code, other Mac, same Claude account | Remote Control (`SendMessage` to `bridge:<id>`) |
| Anything else: the other app, a Codex session on another Mac, another Claude account | The message board (this plugin) |

The first two exist and stay as they are. The board is only for what they can't reach.

Done already (keel-board, uncommitted): each published session has `app` and a hash of
its Mac's Claude `account`. `messaging` (below) comes with the plugin. `keel-board peers` shows an App column and says why a row has
no address (`no Remote Control`, `other account`, `other app`).

## Who can reach whom

Each published session gets a third field, `messaging`: true when keel-messaging is
switched on in that session's project on its Mac (set by its daemon, as `app` and
`account` are). A session reaches another by the first route that works:

| Route | Needs | Without keel-messaging |
|---|---|---|
| The app's own, same Mac | same app | works |
| Remote Control | Claude Code on both, same Claude account, the target has Remote Control | works |
| The board | `messaging` true on **both** sessions | not possible |

So a session without the plugin can still talk to, and answer, sessions of its own app on
its own Mac, and Claude Code sessions of its own account on other Macs. It can't reach,
or answer, a session of the other app or of another Claude account, and such a session
can't reach it. `keel-messaging peers` shows this per row ("Reach with": the route, or
why there is none: `no keel-messaging there`, `other account`, …), and `send` refuses with
the same reason. Every message says how to answer, so a reply takes the same way back.
An older daemon publishes no `messaging`: it counts as false.

### Routes are worked out by the command, not by the model

What is stored per session are facts: Mac, `app`, `account`, `messaging`, Remote Control
id, name. The routes depend on who asks, so `keel-messaging peers` works them out each time
it runs, from the asking session (found by `$CLAUDE_PID` in Claude Code, by `$CODEX_THREAD_ID`
in Codex, which Codex sets in every command it runs) and the newest peers data (at most 15 s old). Each row gets two more fields:

- `routes`: every way that works from the asker, best first, each with exactly what to
  use: `SendMessage` to `A:KAR-1`; `SendMessage` to `bridge:session_…`; `codex queue
  --thread "A:agent-works/AGW-5" --message "…"`; `keel-messaging send AGW-5 "…"`.
- `recommended`: the first of them, or null with the reason none works.

The order: the app's own way on the same Mac, then Remote Control, then the board. The
table shows both by default (user, 2026-12-18): a Recommended column, and a Routes column
with every other route that works; `--json` gives the same. `keel-messaging send` takes the
recommended route itself where a command can (`codex queue`, the board) and, where only a
tool can (`SendMessage`), stops and says which tool and address to use.

## Only where it is installed

Today `keel-board peers` belongs to keel-board, so every project with keel-board has it.
The board belongs to `keel-messaging`, switched on per project like `keel-linear`:

- A project without it has no Messages page, and its daemon delivers nothing.
- A message to a session whose Mac doesn't have it switched on for that project is
  refused at once, with the reason, so it never sits waiting.
- Each daemon publishes which projects it has the plugin on, as it does for the sources
  (`projects/<id>.sources` today).

## Where each part lives

Everything about messages is in keel-messaging (user, 2026-12-18). keel-board first gets
two features any plugin can use (`docs/keel-plugins.md`, "Data" and "Board pages"):

- **Plugin data:** records in the shared store through `keel-board data`, both stores,
  and a job trigger `record` that runs a plugin's job within seconds when a record for
  this Mac arrives.
- **Plugin pages:** a plugin's React pages compiled into the board, with a tab only in
  projects where it is switched on, and `@keel-board/sdk` for live records and the
  board's look.

What stays in keel-board, because others use it too: the peers data (the master,
auto-mode and the Keel rules read it), now with Codex sessions and, for every session,
the Keel plugins switched on for it (`plugins`); `messaging` is that list holding
`keel-messaging`.

**keel-messaging** (`plugins/keel-messaging`):
- `keel-messaging peers` and `send` (routes worked out by `lib/routes.mjs`).
- Its `messages` collection, and the delivery job (`on: { record: "messages" }`):
  `codex queue` for a Codex session, a file in `inbox/<session id>/` for a Claude Code one.
- **The Claude Code receiver:** its own function-hook module. It checks the session's
  inbox folder every few seconds and, when the session is idle, submits the oldest with
  `$.prompt.submit` (as keel-master and Plannotator do), then records the outcome. The
  module API has no file watcher; starting a watcher process from the module was set
  aside as a hack (user). Claude Code's Channels would be a real push: backlog.
- The Messages page (`board/messages.tsx`).
- A skill and short rules, loaded only where it is on; the manifests for both apps, a
  `~/.local/bin` shim, a sandbox exclude and its own `codex/keel-messaging.rules` (Keel's
  `codex/keel.rules` never names it).

## Rules for every message

The same as Claude Code's own messages between sessions (its "Limitations"), no more:

- **Labelled:** it arrives as `[message from <session> (<app>, <Mac>)]` with how to answer,
  never as the person's own words. It can't approve anything, and a command in it
  (`/compact`) is never run: the label comes first, so the text never starts with `/`,
  which matters in Codex, where `codex queue` text is read like typed input.
- **Loops are slowed:** a receiver takes repeated messages from one sender at a limited
  rate, drops identical repeats that come within a short time, and holds at most 50
  undelivered. Two agents that keep answering each other otherwise use up the plan.
- **Size:** at most 80 % of the store's 1 MiB per record: 838,860 bytes of text (about
  840,000 characters of plain English, fewer for other scripts). Claude Code's own cap is
  about a million characters. Nothing about limits goes into the skill or the rules
  (user: a waste of context); `send` refuses a message that passes one, with the
  reason, and the model learns it then.
- **No expiry for now:** a message to a ticket waits until a session works on that ticket,
  as a Remote Control message waits for its Mac. How long messages are kept comes with
  the store-wide TTL work (backlog).

## The Messages page

Read-only. Messages are grouped by **who talks to whom**, not by session, because a ticket
goes through several sessions (one per phase, restarts) and they all belong together.

- **A party** is a ticket (or unit), else the project's master, else a folder on one Mac
  (a session in the main checkout that isn't the master). A ticket keeps its party when
  it moves to another Mac or gets a new session.
- **One row per pair of parties:** `AGW-5 ↔ master`, `KAR-12 ↔ KAR-14`. It shows both
  names with their apps, the last message's first line, when, and how many still wait.
- **Opening a row** shows its messages in order. Each says which session sent it (name,
  app, Mac), when, and what happened: delivered to which session, waiting, or refused
  with the reason.
- The project selector filters the list, as on the other pages; a card's details link to
  its conversations.

Addressing follows the parties: `keel-messaging send AGW-5 "…"` goes to the session working
on AGW-5 now. With two sessions on the same ticket, it goes to the one started last, and
the row shows which one got it; `send` can name a session to pick the other. A message
sent while none runs waits for the next one, so it survives a phase change.

Only messages that went through keel-messaging's own board are shown (user,
2026-12-18). What the apps send themselves (`SendMessage`, `codex queue`) stays with them.

## Decided (2026-12-18)

- Free text in the store: yes, with only the rules above (user: no limits beyond what
  Claude Code's own messaging has).
- The Messages page is read-only.
- Built now, once the design discussion is finished; on its own branch is still the
  proposal, since about 100 files of Keel in Codex are uncommitted.

## First step, before the rest

Prove that a function-hook module of a new plugin loads in an ordinary ticket session
and can turn a file into a turn while the session is idle. Codex's side (`codex queue`)
is tested; this one isn't. If it fails, the Claude side needs another way (a background
hook, which works but arrives labelled as a hook error).
