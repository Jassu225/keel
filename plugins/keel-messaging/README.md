# keel-messaging

Messages between agent sessions, whichever app (Claude Code or Codex), Mac or Claude
account they run on, and the table of who is running with the way to reach each. The
design is `docs/keel-messaging-plan.md`.

**Needs** keel 2.54.0 or newer, the board being part of it (`keel board`; its plugin data, `record` trigger,
board pages, `devices --json --cache`, and each session's `plugins` and each device's `projectPlugins`;
`keel-plugin.json` `requires` it, and the daemon runs none of this plugin's jobs below it).

## Routes

A message takes the first route that works from the sender; `peers` shows it per session.

| The other session | How the message goes |
|---|---|
| Same app, same Mac | The app's own way: `SendMessage` (Claude Code), `codex queue` (Codex) |
| Claude Code, other Mac, same Claude account | Remote Control (`SendMessage` to `bridge:<id>`) |
| Anything else: the other app, a Codex session on another Mac, another Claude account | The message board (this plugin), only when keel-messaging is on in **both** sessions' projects |

## Install

By itself: keel-board (0.46.0) puts it on a project's plugin list once the project is on a second Mac, or on
a Mac that has Codex, and every Mac then switches it on. Take it off with `keel project plugins remove
keel-messaging`; it then stays off until someone adds it again. By hand:

- Claude Code: in the project, `keel project plugins add keel-messaging@keel` (after `keel project plugins seed`
  if it has no plugin list yet), then `keel setup sync`. `keel setup apply` writes the
  `~/.local/bin/keel-messaging` shim and `keel setup claude-settings` the sandbox exclude;
  both only where the plugin is found on the Mac.
- Codex: `keel setup codex` installs it, off for the user, only where Claude Code has it
  installed; a Keel worktree's own `.codex/config.toml` switches it on when it is switched on
  for Claude Code in that project. Its command rules (`codex/keel-messaging.rules`, written to
  `~/.codex/rules` only while Claude Code has it installed, removed after) let `peers` and
  `send` run without asking.
- `keel doctor` (keel 2.23.0) warns about a project that runs Keel in both apps (its
  default agent is Codex, or Keel is on for Codex in one of its checkouts or worktrees) where
  this plugin isn't installed or switched on: there the two apps' sessions can't message each
  other.

## Commands

```
keel-messaging peers [--md|--json]   every running session: Recommended route and other Routes
keel-messaging send <to> "<text>"    <to>: a ticket or unit id, a session name, `master`, or a bridge: address
                  [--text-file <path>] [--route <kind>] [--wait-reply <time>]
keel-messaging inbox-dir             the folder with one inbox folder per session (the module asks it once)
```

From a plain terminal (no session of its own) only `codex queue` (a Codex session on this Mac) and the
board are offered, never `SendMessage` or Remote Control.

The master is a target like any session (`send master`): there is no master-only command (`ask-master`, before
0.2.0, is gone).

### --wait-reply (a reminder when no answer comes)

`send <to> … --wait-reply <time>` (`20m`, `90s`, `1h`; 1 minute to 24 hours) also starts a wait on `<to>`, when the
command sent the message itself and a running session sent it (a plain terminal has no one to remind; after exit 3
nothing was sent, so nothing waits; both say so on stderr). Auto-mode uses it to reach the master with its 20-minute
fallback; any session may use it for anyone.

A background `sleep` wakes no idle Codex session, so `deliver` keeps the clock. A wait is one file,
`<data>/waits/<id>.json` (`lib/waits.mjs`): `{ id, project, from, to, afterMs, sentAt, about }`, `from` the sender and
`to` the party written to, each `{ sessionId, unitId, name }` (a restarted ticket keeps its unit, a restarted master
its name), `about` the message's first line. The every-minute `deliver` run, for the wait's project on that Mac:

- past `afterMs`, queues a labelled note to the sender's session, else its ticket's newest live session (`codex
  queue` for Codex; a file in its inbox, which the module submits, for Claude Code): "No answer from `<to>` in 20
  minutes to your message `<about>`. Ignore this if an answer already came." Then the wait is removed. After a sleep
  or a reboot the next run catches up, once;
- removes the wait when it hands or delivers to the sender a message from the party waited on (by session id, unit or
  name), whatever it says; `send` does the same on its own Mac when that party sends to the sender by any route
  (`codex queue`, or a tool after exit 3), so a reply that comes first cancels the note;
- keeps a wait while the session's module has not said it runs, and while no session of the sender is live here
  (between phases, or its window being replaced); drops one, with a line on stderr, only after 7 days; gives a
  failing `codex queue` five runs;
- turns an older version's `ask-master` ask (`<data>/auto-asks/<unit>.json`) into a 20-minute wait on the master.

The timed run still reads only local files and the daemon's devices cache. The wait folder is declared in
`keel-plugin.json` (`sandbox.write`), so `keel setup codex` offers it to a Codex permission profile that keeps
`send` in the sandbox.

Run each as its own command, first on the line (they are sandbox-excluded). Exit codes of
`send`: 0 sent, 1 refused (the reason is printed), 2 keel-board or the store not reachable,
3 nothing sent: use the `SendMessage` tool as it says (Claude Code's own routes are a tool,
not a command). The `messaging` skill and its rule teach the agent the two steps. The rule is
`rules/messaging.md`, the one copy (it also covers auto-mode's ask to the master), added only where the plugin is on: by its SessionStart hook in
Claude Code, by Keel's `keel hook event` in Codex. Keel's own texts never mention this plugin.

## How delivery works

One writer: only `scripts/deliver.mjs`, the plugin's job `deliver` run by keel-board's daemon,
updates message records in the store. The Claude Code module never runs `keel board`; it only
reads and writes local files.

- `send` on the board route adds a record to the plugin's `messages` collection
  (`keel board data`) for the target's Mac, status `waiting`, with no label. A ticket with no live
  session (between phases) is sent to the Mac that has its card (`keel board card-owner`), when
  that Mac's daemon says keel-messaging is on for the project there (`projectPlugins` in
  `keel board devices --json --cache`); otherwise `send` refuses with the reason.
- That Mac's daemon runs `deliver` when the record arrives, at its start, and **every minute**.
  The every-minute run is the retry: there is no `retry` in `keel-plugin.json`. It reads only
  local files and the daemon's devices cache (no timed store reads) and touches the store only to
  tell an outcome. Its timeout is 3 minutes: a `codex queue` call may take 60 s.
- Every incoming record is saved in the job's state folder (`waiting/<uid>.json`) before any other
  work, so a run that dies early strands none; the outcomes the board has not been told yet come
  after, with a budget of their own (20 s). At the daemon's start (and Run now) the job lists the
  store's records of the last 7 days (`--since`, `--limit 500`) and takes the waiting ones.
  The target is found in the devices cache: the session the record names, else the newest session
  on its ticket that has keel-messaging, else the session with its exact name (a restarted master).
  A session of the other app, or one without keel-messaging, is never a target: a message to a named
  session without it fails with the reason.
- A Codex target gets `codex queue` (60 s timeout), status `delivered`. A timeout may have queued
  and Codex has no way to ask, so it is `delivered` with `note: "codex queue timed out; probably
  queued"`, never sent again (a run killed inside the call is read the same way next run). A missing
  `codex` or a clear failure keeps the message `waiting` with the reason (told once), tried by the
  next minute's run, and `failed` after 5 runs.
- A Claude Code target gets a file in `<inbox>/<session id>/` (`keel-messaging inbox-dir` prints
  `<inbox>`), status `handed`, but only when that session's **module** said it runs: the module
  writes `<inbox>/<session id>/module.json` (`{ startedAt, seenAt, version }`) at once and every
  minute, and `deliver` hands to a session whose `seenAt` is under 5 minutes old. The devices
  cache's `plugins` comes from settings files, so a session opened before keel-messaging was
  switched on (no module loaded) reads as having it; with no marker the message stays `waiting`
  with why `no keel-messaging module in that session yet`, or goes to another session of the ticket
  that has one. At most 10 messages a minute go from one sender to one target, and at most 50 files
  wait in one inbox: the rest stay `waiting` (a full inbox waits, it does not drop) and the next
  run takes them.
- In Claude Code, the plugin's module (`hooks/register.ts`) checks its session's folder every few
  seconds and, when the session is idle, claims the oldest file into `taking/`, submits it as a turn,
  writes `reports/<uid>.json` (`delivered`, or `dropped` with the reason), and only then moves the
  file to `done/`: a file in `done/` always has its report (a report that cannot be written keeps the
  file in `taking/` and is retried each check). `deliver` reads the report, writes the status to the
  store, and deletes the report and the done file (older done files and reports go after 7 days;
  `mod.log` is rotated once at about 1 MB). The module's timer starts at `session.start` (Claude Code
  raises it again for a reloaded or newly enabled module) and, as a retry, at a turn event; after
  `/clear` the new session id gets its folder and marker at the next check.
- A handed message that its session does not take is not lost:
  - the session ended: `deliver` takes the file out of the old inbox (a rename, the claim), sets the
    record back to `waiting`, and the ticket's next session gets it. A file already in `taking/` may
    have been submitted, so it is taken back only when the session has been gone for two runs in a row;
  - the session lives, and for 15 minutes in a row the file is still in `inbox/` while the session is
    exactly `idle` (its published `status`, nothing `waiting` on the person) or its module has not been
    seen for 5 minutes: the file is taken back and the message prefers another session of the ticket.
    A busy session, one waiting on the person, and one whose status is unknown or missing are never
    taken back (the module takes files only when idle). After 3 take-backs it is `failed` with the reason;
  - the file is nowhere (the run that handed it died between writing the handed record and the
    file): looked for 5 runs, then taken back the same way.
- `data update` outcomes: exit 0 done; exit 1 means the board refused the patch for good, so it is
  dropped (said in the run's summary and stderr, the uid stays remembered so the message is never
  redelivered); exit 2, a timeout or a missing command is retried by the next run, and one such
  failure stops the run's other calls to the store. A record the board would hold with less than
  2,000 bytes spare (900,000 bytes as JSON, escapes counted) is refused by `send`.
- A waiting message whose target never comes back is `failed` after 7 days with why `no session for
  7 days`. The inbox folders of sessions gone for 7 days, applied reports and old temporary files
  are removed hourly.
- The label is built on the receiving Mac, by `deliver`, from the record: the sender's name (control
  characters, newlines and brackets removed, 64 characters at most), the sender's app (`claude` or
  `codex`), the Mac that created the record, and the way to answer (`keel-messaging send <ticket or
  name> "…"`; none for a terminal). A stored `label` is ignored. The module submits only text that
  starts with `[message from `, so it is never taken for the person's own words.

## Statuses

`waiting` (the target isn't running or has no module yet, its Mac is offline, its inbox is full or the
rate limit is reached; it goes when a session works on that ticket; a `why` says when there is one),
`handed` (in a Claude Code session's inbox folder), `delivered` (a `note` when the call timed out),
`failed` (with the reason: no such thread, a target without keel-messaging, five failed Codex or job
runs, three take-backs, no session for 7 days), `dropped` (an identical repeat within a minute, the
session refused the turn, or a file with no report). `delivered`, `failed` and `dropped` are final
(the job remembers them for 14 days and skips a record seen again); the one step back is `handed` to
`waiting`, above.

## Tests

- `node --test` in `scripts/`: `deliver.test.mjs`, `keel-messaging.test.mjs`, `lib/routes.test.mjs`,
  `wait-reply.test.mjs` (the clock injected), `codex-rules.test.mjs` (the real
  `codex execpolicy check`, skipped without codex).
- `claude plugin test plugins/keel-messaging`: `hooks/inbox.test.ts` (the pure parts) and
  `hooks/register.test.ts` (the module as a session runs it, over a file system in memory).
- The Messages page's logic: from `board-tests/`, `node --import
  ../../keel/board/src/node_modules/tsx/dist/loader.mjs --test threads.spec.ts`.

## Messages page

keel-board's Messages tab (built into the board for projects where the plugin is on) lists
the messages that went through the board, grouped by who talks to whom. It is read-only.
