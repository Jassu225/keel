# keel-master

The master session of a project: one long-lived Claude session per project that
does the work the user hands it (it plans it, starts and follows sessions on any
Mac of the board: `delegate`), and where Briefing applies reads the project's
sources every six hours and puts everything that needs the user on the
keel-board board's **Desk** page with a due time. It restarts itself before its
context fills up and ends itself when the board stops it. The design and every
file format are in [`plugins/keel/board/docs/briefing.md`](../keel/board/docs/briefing.md);
this README covers the plugin.

Loaded **only** by `keel master start` (`plugins/keel/scripts/`). Don't add it to
`KEEL_EXTRA_PLUGINS`: without the launcher's environment its mod does nothing,
and its skills only make sense in a master.

**One master per project.** Every project can have its own, on the device chosen
for it in keel-board's Settings → **Masters** (any device of the board; at most
one device runs a project's master). Only that device's daemon writes the
schedule requests and starts the master when you press Start (never on its own: a master that is gone is marked stopped and stays down until Start). A board on another
device sends Brief me / Restart / Stop as a `masterRequests` doc or a settings
change in the store, which that daemon turns into a file in `requests/`, so the
mod sees no difference (keel-board README, "Several devices").

- **The app.** Claude Code, or Codex when the board's Settings → Master says so (keel 2.36.0). In Codex there is
  no Remote Control, the project's own master-only plugins give it their skills only, and the keel-board daemon does what
  `hooks/register.ts` does in Claude Code (`plugins/keel/board/docs/briefing.md`, "A master in Codex").
- **Names.** Claude's peer name and the Remote Control name are
  `<project name>-master` (the project's name in `~/.keel/config/projects.json`),
  for example `karmasuite-master` and `agent-works-master`. `keel board peers`
  lists it under that name, without a device prefix.
- **Briefing applies** to a project when it is on in the board's settings and a
  source is checked under Settings → Briefing → Read from that the project can
  use: Slack (the `slack` command of keel-slack) or Grain (the `grain` command of
  keel-grain), its plugin installed and switched on in the project. Never saved,
  Read from is Slack. A pass reads each with its own subagent; `--since <date>`
  and `--only <source>` make a back-fill that leaves the cursor alone. A master
  of a project without sources still exists, for `delegate`.
- **Work only on request.** A master starts sessions only when the user asks it
  for work (`delegate`), and never restarts or replaces a session the user did not
  ask about.

## What's in it

| Path | What |
|---|---|
| `hooks/register.ts` | The wake-up mod (below) |
| `hooks/master.ts` | Its logic without `$` (request order, ownership, defaults), tested in `master.test.ts` |
| `instructions.md` | The master instructions. `keel master start` fills in this launch's paths, writes them to `<master folder>/instructions.md` and passes them in Claude Code's system prompt, so they are sent once and hold through a compaction; `KEEL_MASTER_INSTRUCTED=1` tells the mod. Without that flag (a keel before 2.48) the mod attaches them as hidden `prompt.submit` context to the first prompt and to every wake-up. Not `prompt.compose`: on Team/Enterprise accounts Claude Code's built-in guard `cc-plugin-sec-default` sends that event past user-tier plugins |
| `<master-dir>/mod.log` | One line per wake-up the mod submits, then `ran` (a slash command, through `$.command.run`: Claude Code refuses a plugin's `$.prompt.submit` that starts with `/`), `entered`, `dropped: <reason>` or `failed: <reason>` (the last two also written as `done/<request>.dropped`) |
| `skills/start` | `/keel-master:start`: every new master's first message. Reads the newest master handoff (none = first master), finishes what it left half done, reports in two lines. Never resumes a ticket or project workflow |
| `skills/briefing` | `/keel-master:briefing <trigger> [slot]`, trigger `schedule`, `catchup` (one pass after a stop that missed slots), `button`, `manual`: one pass over the project's sources, read from keel's `scripts/project-context` (Slack today; a project with none of them gets no run). The master opens and closes the run; a subagent reads Slack and writes the items |
| `skills/approve-plan` | `/keel-master:approve-plan`: an auto-mode ticket session's `[auto <unit id>] plan` message (the plan's path and full content) is checked against the ticket brief, the Phase 1 user context and the Phase 2 research (what the message carries, plus the master's own checkout and Linear when it has them; a subagent checks the code claims). It checks scope, that the plan is grounded, that its P0 requirements can be run in a browser and cover the brief, and that nothing is left open, then answers `approve` or `changes` with reasons by SendMessage to the sender. Style never blocks; a later round checks only the earlier reasons. Never edits the plan |
| `skills/delegate` | `/keel-master:delegate`: when the user asks for work (a ticket, or words, maybe naming a Mac or a project), plan it, split it into sessions when it splits cleanly and start them: a ticket with `keel board device-run <device|self> start-ticket KAR-123` on any Mac (its own too: `keel start` refuses without a terminal); words with `keel start "<words>" --no-launch` + `keel session start --dir <worktree> "<prompt>"` on its own Mac (its own window, like a ticket), `new-session <checkout>` (then the task as a message: device commands carry no free text) on another. It finds sessions with `keel board peers --md`, messages them, follows their cards, and reports through the Plannotator Inbox when one needs a decision, is stuck or finishes. Never starts a session unasked, never restarts or replaces one the user didn't ask about |
| `stash/skills/` | `log-in` and `log-off`, kept for later and not loaded (Claude Code reads only `skills/`, as with `plugins/keel/stash/skills/`). The Daily log page is gone, so no daily logs are written; `keel board briefing daily set` and `get` stays in the CLI for them |
| `skills/restart` | `/keel-master:restart <reason>`: handoff into the master handoffs folder, then `keel master restart --handoff <file>` |
| `skills/stop` | `/keel-master:stop <reason>`: when the user asks the master to stop, it runs `keel board master stop` (the project's Stop switch, so the daemon does not bring it back) and ends the turn; on the board's stop request it closes a running Briefing run, writes the handoff, then runs `keel master stop --handoff <file>`, which ends the session and starts none |
| `skills/docs-review` | `/keel-master:docs-review [paths]`: strict review of the uncommitted changes in the project's knowledge base (`knowledge.path` in its profile) before the user commits them. The base's own `CLAUDE.md` is the standard. A subagent checks the format, product knowledge vs code detail, the three gotcha checks (reusable, recurring, not local), and size and duplication. It returns a table with 1–5 scores (product value, reusability, recurrence, conciseness) and keep/trim/discard per file, plus trimmed text for each trim. Report only: it never edits, deletes, verifies or commits. The rubric and the report format are in `references/reviewer.md`; calibration pairs are in `references/examples.md` (general ones; a project's own go in `review-examples.md` at the top of its knowledge base) |

## Starting, restarting and stopping

Every command takes the project: `--project <id>` (its id in
`~/.keel/config/projects.json`; `keel project list`). Without it, inside a master
session it is that master's own (`$KEEL_MASTER_PROJECT`), else the project of the
folder it runs in.

- `keel master start [--project <id>]` — in a terminal window (without one only when none opens). Typed in a
  terminal it runs there; otherwise (the keel-board daemon, an agent) in a new
  window (Ghostty, else Terminal.app). Closing the window ends the master, and the
  board shows it stopped until Start. No window possible (nobody logged in at the
  screen): it does not start and says so. `--dry-run` — print the project
  and what it would start, start nothing.
- `keel master restart [--project <id>] [--handoff <file>] [--force] [--dry-run]` —
  open a new window, end the running master from there (its own window closes) and
  start the new one in it. If no window can be opened, the running master is left as
  it is. A graceful restart needs a handoff written since the master started
  (`--handoff` records it); `--force` skips that.
- `keel master stop [--project <id>] [--handoff <file>]` —
  record the handoff and end the session (its window closes), start nothing
  (the stop skill's last step). A stopped master stays stopped until it is started
  again on the board.
- Neither starts a second master of a project: while `session.json` has no pid yet, both
  find the process by session id in `~/.claude/sessions/*.json`, and one
  under 3 minutes old with no process yet counts as still starting (refused,
  exit 1).

See `plugins/keel/scripts/README.md`, "keel-board master".

The launcher runs `keel session start --local-plugin keel-master` (this folder, so edits
hot-reload; no `claude plugin install` needed) in the project's main checkout
(its first root in `projects.json` that exists), with Remote Control on (name
`<project name>-master`), a fresh `--session-id`, and the first message
`/keel-master:start`. It exports:

| Variable | Value |
|---|---|
| `KEEL_MASTER_DIR` | `<keel-board data dir>/master/<project id>` — the data dir from `plugins/keel/board/src/lib/datadir.mjs` (honours `KEEL_BOARD_DATA`) |
| `KEEL_MASTER_HANDOFFS` | `$KEEL_MASTER_DIR/handoffs` |
| `KEEL_MASTER_PROJECT` | the project's id |
| `KEEL_MASTER_PROJECT_NAME` | the project's name |
| `KEEL_MASTER_NAME` | `<project name>-master` (every character but A-Z a-z 0-9 _ - as `-`): the peer and Remote Control name; the instructions' `{{MASTER_NAME}}`, and what the skills pass as `--from` |

The mod reads the data dir from `KEEL_MASTER_DIR` rather than resolving it again
(a mod can't import `datadir.mjs` or run git cheaply); the launcher resolved it
with keel-board's own resolver, so they agree. An inherited `KEEL_MASTER_DIR` is
used only when its last folder is the project's id, so one project's master never
starts another's in its own folder.

**Files per project**, all in `<dataDir>/master/<project id>/`: `session.json`,
`heartbeat.json`, `requests/`, `done/`, `daemon-state.json`, `notices.json`,
`launch.log`, `mod.log` and `handoffs/`. Nothing is read or written
in `<dataDir>/master/` itself any more.

**Auto-mode sessions.** A ticket the user put on auto-mode (`/keel:auto on`, `keel board device-run <device|self> start-ticket … --auto`, the board card's switch) runs without asking them: its questions, phase-skip proposals and plan reach the master as messages whose first line is `[auto <unit id>] question`, `skip?` or `plan`, over Remote Control where the sender's app has it (`keel board master-address --json` gives the sender the master's Address, whether it is `reachable`, and in `next` what to do), else by another route the sender's instructions give. The master answers the way a message came, or the way its label says. A `[auto <unit id>] note` (the session telling it asked the Inbox after 20 minutes) needs no reply. The master answers `answer`, `skip` / `no-skip`, `approve` / `changes` with the same first-line form; for anything not trivial a subagent researches first, it skips a phase only for a clear, small change, it checks plans with `approve-plan`, and it asks the user in the Plannotator Inbox only when it is unsure, relaying the answer. The rules are in `instructions.md`; the sender's side is in keel's auto-mode page (`skills/project-manager/references/auto-mode.md`).

**Handoffs travel with the master.** From keel-board 0.16 the master handoffs go through the store (collection `masterHandoffs`): every device's daemon uploads the `*.md` files in its `master/<project id>/handoffs/` that the store lacks (newest 10 per project kept; files over 512 KB skipped), and the daemon of the project's master device writes the missing ones into its own `handoffs/`, never overwriting or deleting a local file. So moving a master to another Mac needs no copying. (A PocketBase board is one Mac and has nothing to carry.)

**Moving old handoffs by hand** (only before keel-board 0.16, once; a new master with no handoff
starts clean). The old ones are in the project's `workflow/<user>/keel-master/handoffs`;
the new folder is under keel-board's data dir:

```bash
mkdir -p "<dataDir>/master/<karmasuite id>/handoffs"
cp -n "<karmasuite root>/workflow/<user>/keel-master/handoffs/"*.md "<dataDir>/master/<karmasuite id>/handoffs/"
```

`<dataDir>` is what `node "$(keel root keel-board)/src/lib/datadir.mjs" --cwd <karmasuite root>`
prints, `<karmasuite id>` the id in `keel project list`.

A master started before keel 2.19.0 runs in tmux. The next restart or stop ends it as
any other and closes its tmux window and viewer.

## The wake-up mod

All under `$KEEL_MASTER_DIR` (this project's folder):

- **session.json** — written by the launcher (`pid: null`). The mod finds its
  own pid in `~/.claude/sessions/<pid>.json` (matched by session id; after three
  misses, `$PPID` of a child process) and writes it in. It only touches the
  file while it is the master the file names: same session id, or same pid
  (after `/clear` changes the id, it writes the new id). An old master still
  shutting down while a new one starts is neither, so it stops writing the
  heartbeat and taking requests.
- **heartbeat.json** — `{ sessionId, at, busy }` every 30 s, and at the start
  and end of every main-loop turn.
- **requests/** — checked every 15 s. When the session is idle, the oldest file
  (`<iso>-<trigger>.json` sorts by time) is moved to `done/` with `mv` — the
  claim — and its `prompt` submitted with `$.prompt.submit`. A later request
  with the same trigger and any unreadable file are moved to `done/` without
  being submitted. A request with no `prompt` gets its trigger's default:
  `schedule` → `/keel-master:briefing schedule <slot>`, `button` →
  `/keel-master:briefing button`, `catchup` → `/keel-master:briefing catchup`,
  `restart` → `/keel-master:restart requested from the board`, `stop` →
  `/keel-master:stop requested from the board`. A `stop` request goes first and
  drops every other pending one (a stopped project runs no Briefing); a `restart`
  or `stop` written before this master started is dropped (it was meant for an
  earlier one).
- **Context** — after each turn the mod reads `$.session.usage().context.percent`;
  past 70 % it submits `/keel-master:restart context N%` once, when idle.

**Idle vs busy.** The mod API has no "is a turn running" call. The mod counts
it from `turn.start` / `turn.complete` on the main loop (no `agentId`): a turn
runs from the prompt to the final answer, tool calls and permission prompts
included, so `busy` covers all of it. Background subagents don't count. A mod
reload (only at a turn's end) starts it at idle.

**Does `$.prompt.submit` queue?** Yes: the API documents a plugin's prompt as
"a turn of its own, once the session is idle" — it never interrupts a running
turn, and its promise resolves once the turn started or was queued. The mod
still waits for idle before taking a request, so a request stays in
`requests/` (where the daemon's stuck check sees it) until it really runs.

## Sandbox

In the project's sandbox, `keel board`, `slack` (keel-slack), `keel time`, `keel start`,
`keel start` and `keel session restart` must be excluded first-word commands
(`"keel board *"`, `"keel session restart *"`, …), and PocketBase on 127.0.0.1
reachable.

## Checks

```bash
claude plugin validate plugins/keel-master
claude plugin test plugins/keel-master
```
