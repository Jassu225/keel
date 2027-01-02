# keel-board

A per-project Kanban board over your Claude Code sessions, plus macOS notifications the moment a session blocks waiting for you.

The board is part of the **keel** plugin (`plugins/keel/board/`; since keel 2.54.0, before that a plugin of its own). It is installed, updated and versioned with Keel: its version is keel's. Its command is `keel board <sub>` (`keel-board` until keel 2.56.0). `keel-board` is still what the board, its daemon and its files are called.

`keel-board` watches the append-only JSONL transcripts Claude Code writes for every session, joins them to the keel workflow `state.yaml` files, and renders a live board. **Columns are the workflow phases defined per project** (from `state.yaml`), not hard-coded statuses. Cards are work-units (tickets/projects); each sits in the column of its current phase, and the Claude sessions working it contribute live activity + a "waiting on you" badge.

It is **read-only** with respect to Claude Code: it observes and notifies, never launches or resumes a session.

## Scope: the projects on this Mac's list

The daemon follows every project added with `keel project add` on this Mac whose board switch is on (`--no-board`, or `keel project set <project> board off`, keeps one off, on this Mac only). It tracks **only** sessions whose working directory belongs to such a project or one of its git worktrees, keyed off the project's shared git-common-dir. Every other session on the machine is ignored. The board's hooks are keel's (`plugins/keel/hooks/hooks.json`; `keel hook event` in Codex), which run in every folder, so each script applies the same project filter.

## Architecture

```
keel project list ─► each one's git common dir (git rev-parse --git-common-dir)
                │
~/.claude/projects/<in-project dirs>/<sessionId>.jsonl ──► ingester daemon (launchd, always-on)
                                                            │ filter by common-dir, derive, batch upsert
                                                            ▼
keel's hooks (hooks.json)                              the store (this Mac's own / a shared Firestore)
  PreToolUse[AskUserQuestion|ExitPlanMode]                 {workUnits,sessions,…} (flat)  
  PermissionRequest, Elicitation                           │ real-time (SSE / onSnapshot)
  │ filter on .cwd → terminal-notifier + events.jsonl      ▼
  ▼                                                  Next.js board (keel board open)
(notification, daemon-independent)                   COLUMNS = phase model the board derives from every card

<main_worktree>/workflow/<user>/**/state.yaml ─► daemon ─► WorkUnitDoc (deviceId = this device)
```

- **Writer** = the ingester daemon (the only writer of cards and sessions; with [several devices](#several-devices), each daemon writes only its own).
- **Hook scripts** = notify + append local events (never touch the DB).
- **Reader** = the Next.js board (subscribes in real time, never writes).

Ingestion bookkeeping (byte offsets, inode) stays in a local `checkpoints.json` in the board's data folder (`<dataDir>` in this file: `~/.keel/plugins/keel/data/board`; `KEEL_BOARD_DATA` overrides) — per-line churn that must not incur cloud writes. Only derived session/work-unit documents go to the DB.

**Log rotation.** The daemon rolls both its logs **daily**, keeping the **last 30 days**: the hook-appended `events.jsonl` → `events.<YYYY-MM-DD>.jsonl` and the daemon's own `daemon.log` → `daemon.<YYYY-MM-DD>.log` (all in `<dataDir>`). The roll happens at the first tick past midnight (60s granularity) — `events.jsonl` is drained to EOF first so no event is lost, then its read offset resets; a same-day restart **appends** to the day's `daemon.log`, and a leftover file from a day the daemon was down is rolled out at startup. Older rolls past 30 are pruned.

**One clock.** Every periodic job in the daemon runs off a single 15s clock (`src/lib/schedule.ts`, the same shape as the keel mod's). Each tick runs the jobs whose interval has passed since their last run (kept in memory). A job still running from an earlier tick is skipped rather than stacked, and after sleep each overdue job runs once on the first tick.

| Job | Every | Gate |
|---|---|---|
| `stateYaml` | 15s (1 tick) | re-parse only `state.yaml` files whose mtime changed |
| `reminders` | 30s (2 ticks) | stop-nudges + due custom reminders; a gap > 2 min means the Mac woke |
| `worktrees` | 60s (4 ticks) | `git worktree list` vs the known set; on a change, recompute + kick `stateYaml` |
| `liveSessions` | 15s (1 tick) | re-read `~/.claude/sessions/*.json`; recompute only when the set of live processes changed |
| `backup` | 60s (4 ticks) | enabled → not tried today → no sweep running → not swept today → past the time (or > 24h) |
| `rotateLogs` | 60s (4 ticks) | today's date differs from the open log's |
| `linear` | 3 min (12 ticks) | every ticket with a live worktree, Done ones included; one `linear issue batch-get` call |
| `inbox` | 15s (1 tick) | Plannotator Inbox: read only what its project logs appended; `inbox.json` each tick, a health check every minute; recompute only on a change (see **Plannotator Inbox**) |

**Live Linear fields.** A card's title, status, priority, estimate and Linear URL start as the `state.yaml` snapshot taken when the ticket was started. The `linear` job reads the current values for every ticket on the board in one call (the keel-linear plugin's `linear issue batch-get`, one GraphQL query per team) and lays them over the snapshot in the daemon's memory, so the card, its column and its Done check follow Linear without anything rewriting `state.yaml`. A failed call keeps the last values and logs one line. Once Linear says a ticket is finished (by status name, or by Linear's `completed`/`canceled` state type, so custom names like "Shipped" count), the card moves to the **Done** column. It is still polled while its worktree exists, so a reopened ticket moves back to its phase column.

Each card's header is a **status ribbon** in the colour Linear uses for that state (before the first sync, Linear's default colour for the status). Its **↻ refreshes the whole card** now: the board appends a `RefreshCard` event to `events.jsonl`, and the daemon runs the per-card form (`runFor`) of every clock job that has one, in table order — `worktrees` (the one `git worktree list`), `liveSessions` (re-read the running Claude processes), `stateYaml` (re-parse this card's `state.yaml` copies, ignoring the mtime gate), `linear` (`batch-get` for this ticket alone), `inbox` (the same read as the tick: one read covers every card) — then catches up the card's session transcripts and rewrites it with `cardRefreshedAt` (and `cardRefreshError` naming any step that failed). The board re-reads the backup status at the same time. `reminders`, the `backup` sweep and `rotateLogs` have no per-card form: they notify, upload or roll logs rather than read card data. The spinner stops when `cardRefreshedAt` moves; a failed step, or no answer in 60s, shows `!` with the reason in its tooltip.

Event-driven work stays off the clock: the chokidar watchers, the session-upsert (1s) and device-recompute (0.7s) debounces, and the local store's respawn. At start-up, backfill scans `state.yaml` and a reminder pass runs after the stop-nudges are re-armed; the clock's first tick follows 15s later.

**Live sessions (pid per card).** Claude Code writes `~/.claude/sessions/<pid>.json` (pid, session id, cwd, process start time, tmux pane) when a session starts and deletes it on a clean exit. The daemon reads that folder on each add/unlink and on the `liveSessions` tick, which catches a crash's leftover file. A file counts only while its pid is alive **and** `ps lstart` matches its recorded start time, since macOS reuses pids. Each live interactive process whose `cwd` is inside a card's worktree goes on that card as `liveSessions[]` (newest first). The newest one is also stored as `activeSession`: `{ pid, sessionId, cwd, procStart, startedAt, tmuxPane, name }`. Only fields that never change for the process are kept, so busy/idle flips don't rewrite the card. `keel board session <unit> --json` reads them back. The keel plugin's `keel session restart` uses it to find the session to replace. A session moved to the background goes on in a process of its own (`kind: "bg"`): `keel board peers` lists that one, which has the Remote Control address, in place of the terminal it came from; the card keeps the terminal.

**Codex sessions on the card.** A card joins its Codex sessions as it does Claude Code's, by folder (`lib/codex-sessions.ts`), so they give it the same things: running, busy or idle, earlier sessions, last activity, "waiting", the Inbox's NEEDS YOU sash (the Inbox keeps Codex's own session id) and the pause button.
- **Running ones** come from keel's live records (`<keel data>/codex-sessions/<session id>.live.json`), read at once when one changes and on the `liveSessions` tick. The card keeps them as `codexSessions[]`, apart from `liveSessions[]`, because scripts end the process `liveSessions` names as a Claude Code one. Busy and idle are the hook's own record of the turn.
- **Waiting** comes from `<session id>.wait.json` beside it, which keel's hook writes for a permission request, a question and a plan to review, and removes when it is answered. A question asked with `request_user_input_async` stays until your next message, since that tool doesn't stop the session. Two limits: Codex sends no event when you allow a command, so a long one you allowed keeps the card on "waiting" until it ends; and a permission asked by a Codex subagent doesn't show (it gives no notice either).
- **Earlier ones** come from Codex's own files, `rollout-*.jsonl` under `~/.codex/sessions` and `archived_sessions`. OpenAI calls their format unstable, so only the first line is read (id, folder, start, branch, a subagent's parent), and the file's time is the last activity. A format this can't read costs the card its earlier Codex sessions, not the running one. Their backup: [Codex's session files](#codexs-session-files).
- **In the store** they are `sessions` docs with `app: 'codex'` (absent: Claude Code), without message counts. An older board shows them as sessions like any other.

**Grok Build sessions on the card** (only where `keel setup grok` was run). The same, from `<keel data>/grok-sessions/`; earlier ones from Grok's `agent-host/sessions/<id>/meta.json` (`lib/grok-sessions.ts`). They are in fields of their own, `agentSessions` on the card and on the device's record, each with its `app`: an older Keel takes an app it doesn't know for Claude Code. Their transcripts are not backed up.

### Work-unit sourcing & I/O

A ticket's `state.yaml` lives in its worktree while in progress; on completion the workflow is copied back to the main checkout and the worktree is deleted. The same unit can therefore appear in both places, so the daemon dedups per unit by **source precedence**: a **worktree copy always overrides the main-checkout copy**, and the main copy wins only once no worktree carries that unit (i.e. after cleanup).

Both the start-up backfill and the 15s rescan are gated to avoid needless work:
- **Read gate** — `state.yaml` is re-parsed only when its `mtime` changed (completed tickets' files in the main checkout accumulate forever but never change, so they're stat-ed, not re-parsed).
- **Write gate** — a work-unit/device doc is upserted only when its content actually changed (signature compare, excluding `updatedAt`), so a single edit doesn't re-write the whole set.

Both gates are in-memory, so a daemon restart does one cold pass, then steady-state stays cheap.

## Setup

The board comes with keel: there is nothing to install or switch on for it. A
project has a board once it is on this Mac's list (`keel project add` in its
checkout) with its board switch on, which is the default. `./init` here hands
over to `keel setup apply`.

Prerequisites (`keel doctor` checks them): `node` ≥ 18.17, `npm`, `git`,
`jq`; `terminal-notifier` (notifications), `zstd` (backups) and Ghostty
or Terminal.app (the master); the KarmaSuite checkout as `KEEL_PROJECT_ROOT_PATH`;
the Slack and Linear tokens in the Keychain (`keel config secret …`).

The daemon, the store and the board are self-bootstrapping: no build step.
On a session start in such a project `scripts/bootstrap.sh` (run by keel's
SessionStart hook) builds the daemon into `<dataDir>` and registers the
always-on launchd agent (`com.keel.board`). It records no folder (only
deprecated try mode still does): `keel root keel-board` names keel's `board/`
folder live (the dev marker's clone, then Keel's own copy,
`~/.keel/plugins/keel/code/current/board`). A Claude Code cache copy whose
version is not newer than Keel's own copy hands the build over to that copy
(`scripts/newer-build.sh kb_keel_copy_root`; while a rollback by `keel setup
copies use` holds, a newer one up to the version left does too), so the daemon
runs from one folder per release (`docs/app-neutral-setup-plan.md`, "Step 3").
The board's page is built and opened only by `keel board open` (or `start`).
`keel setup store` picks the store (`local`, this Mac's own, or `firestore
--project <id> --credentials <key.json>`, shared between Macs). The board's Remove runs `keel worktree remove -D
{{path}}` from the project root unless Settings names another command.

The data folder is `~/.keel/plugins/keel/data/board`, and the config folder
(`.env`, `board-settings.json`, `plugin-options.env`) is
`~/.keel/plugins/keel/config/board`.

### Brand-new setup

For a new person on a new Mac, from nothing. Each step is safe to re-run.

1. **Tools.** `brew install node jq terminal-notifier zstd` (and `git`,
   Claude Code). Clone the KarmaSuite repo; it is `KEEL_PROJECT_ROOT_PATH` below.
2. **Keel.** Clone the keel repo anywhere and run its `init`:

   ```bash
   git clone https://github.com/Jassu225/keel
   keel/plugins/keel/init
   ```

   It runs step 3 and then installs each project's plugins from its shared list
   (`keel project plugins list`), which a joined board brings with it.

   `keel-master` is not installed, on the master device either: its launcher loads it
   from Keel's own copy, so any device can be the master.

   Nothing is enabled user-wide: the switch lives in the checkout's gitignored
   `.claude/settings.local.json`.
3. **`keel setup apply`** in a terminal (on a new Mac, the first install's `init` runs it). It
   sets up the config folder, `~/.local/bin` shims and the PATH line, asks whether to join a
   board your other Macs share (its store) before your projects, adds them, starts keel-board,
   and lists what is left (`keel doctor` checks at any time).
4. **Tokens**, typed by you with hidden input, never in chat (`!` runs a
   command from the Claude prompt; in a terminal, leave it out):

   ```bash
   ! keel config secret linear.LINEAR_API_KEY
   ! keel config secret slack.SLACK_TOKEN          # Desk (Briefing)
   ! keel config secret grain.GRAIN_API_TOKEN      # optional
   ```

   With Claude Code's sandbox on, Claude running setup first asks you to run
   `! keel setup claude-settings --self` (only `keel setup` leaves the sandbox), then,
   once you agree, runs `keel setup claude-settings --yes` itself: the other Keel
   commands' sandbox entries (`keel board`'s too), the Keychain
   deny rules and the statusline env.
5. **Store.** This Mac's own store needs nothing. For the shared
   Firestore board, get the `ks-flow-store@ks-flow` service-account key file
   from whoever runs the GCP project and copy it onto the Mac yourself (AirDrop,
   a password manager): it is a secret file, never sent through chat or
   committed to git. Keep it outside every repo, then:

   ```bash
   ! keel setup store firestore --project ks-flow --credentials <path to key.json>
   ```
6. **Cloud backup** (optional): the GCS credentials go in the board's
   `.env` (Settings → **Edit .env**; see [GCS archive on removal](#gcs-archive-on-removal)).
7. **Start.** `keel board start`, then `keel board open`. `keel doctor` and
   `keel board status` should be clean.
8. **Another device already uses this store?** Then this one is an extra
   device: see [Several devices](#several-devices), "Adding a device".

**From a clone** (developing the plugins): `git clone <keel repo>`, then
`plugins/keel/init-dev` in place of steps 2–3. It loads the clone as the
`keel` directory marketplace in your KarmaSuite checkout (plugins read in
place; edits apply on `/reload-plugins`), installs the CLI dependencies, and
runs `keel setup apply` and `keel setup claude-settings`. Steps 4–8 are the same.

### Options (all optional)

Read from `~/.keel/plugins/keel/config/board/plugin-options.env`, one
`key=value` line each; `CLAUDE_PLUGIN_OPTION_<key>` in the environment wins.
They were the plugin's `userConfig` when the board was a plugin of its own: on a
Mac from then, `bootstrap.sh` saves the values in its launchd job to that file
once (`scripts/options.sh`).

| Key | Default | Notes |
|-----|---------|-------|
| `project_path` | — | Old: one project's root. The daemon follows the project list, not this. |
| `workflow_user` | auto | The `workflow/<username>/` segment. |
| `db_provider` | auto | `local` (this Mac's own store) or `firestore` (with `firestore_mode=cloud`). Blank: Firestore when a cloud project is set, else local. `pocketbase`, from before keel 2.59.0, means `local`. |
| `store_port` | 8090 | The local store's port on 127.0.0.1. |
| `firestore_mode` | — | `cloud` for the shared Firestore; anything else is the local store. |
| `gcp_project_id` | — | Required when `cloud`. |
| `firestore_credentials` | — | Path to the Admin SDK service-account key JSON (daemon, board server, CLIs). Raw env: `FIRESTORE_CREDENTIALS`. Falls back to Application Default Credentials. |
| `idle_minutes` | 30 | Idle threshold. |
| `notify_throttle_sec` | 20 | Repeat-notification suppression window. |
| `board_port` | 4317 | Next.js board port. |

### This Mac's own store — the default

Every board starts here, whether or not you have Google Cloud, and one Mac needs
no more. Firestore online is a choice, for a board you want online, and suggested
when you add a second Mac: `keel setup` asks whether you use Keel on another Mac,
and Settings → Devices shows the steps.

The board keeps its data on this Mac: nothing to
set up, no account, no credentials, works offline. The daemon runs
[Firenook](https://github.com/firenook-dev/firenook) (Apache-2.0), a program that
answers as Firestore and saves to a folder, so the board has one code path: the
only difference is where the store is (`storeMode` in `src/lib/config.ts`, twin
`web/lib/storeMode.ts`).

- **The program** is an npm package pinned in `src/package.json`
  (`@firenook/cli-darwin-arm64` / `-x64`), installed with the daemon's other
  packages and checked against the lock file. It is run directly, not through
  Firenook's launcher, which looks for updates daily.
- **The daemon starts it** (`src/lib/localstore.ts`) before anything else, starts
  it again when it ends, and stops it with itself. Its log lines are in the
  daemon's log as `[store]`.
- **The data** is in `<dataDir>/store`. To back it up, run
  `keel board stop` and copy the folder. It grows with use and doesn't shrink by itself.
- **Who can reach it:** it listens on 127.0.0.1 only, but like Google's own
  emulator it answers any web page open in this Mac's browser. So the data is
  under a random project id, made once in `<dataDir>/store/project-id` (readable
  by your user only), which Firenook never tells: a page that doesn't know it
  finds nothing and can't change or clear the board. Keep that file with the
  data: without it the board starts empty. An option to refuse pages outright is
  asked for in [firenook#295](https://github.com/firenook-dev/firenook/issues/295).
- **A board from before keel 2.59.0** kept its data in PocketBase. It isn't
  carried over: cards and sessions are read again from disk; reminders, Desk
  items and the backup index start empty. The old data stays in
  `<dataDir>/pocketbase/pb_data`.

### Store: Firestore (cloud)

The KarmaSuite setup keeps the store in Firestore: GCP project `ks-flow`, its
`(default)` database (shared with ks-works' `slack_user_tokens`). The GCP
project holds one board, so the collections are **flat, at the database root**
(no per-project level): `devices`, `meta/settings`, `workUnits`, `sessions`,
`reminders`, `backupUnits`, `backupRuns`, `briefingItems`, `briefingRuns`,
`dailyLogs`, `masterEvents`, `masterRequests`, `masterHandoffs`, `deviceCommands` (the
[message board](#message-board-commands)) and the `slack_names` cache.
`meta/project` is retired: the [device backfill](#several-devices) moves it into
`devices/<id>`. One board may span [several devices](#several-devices); a
second *board* (another person, another project) on the same database would mix
its data in, so give it its own GCP project.

**Every read and write uses the Admin SDK.** That covers the daemon, the CLIs
and the board's own Next.js server. The browser never talks to Firestore: the
board server streams it the live collections over Server-Sent Events
(`/api/store/live?scope=board,briefing,activity`), one stream per tab for all three: a browser keeps at most 6 connections per site, so a stream per page part would starve every other request once two tabs are open. The
server keeps one listener per query for every tab, until 5 minutes after the last one closes
(`web/lib/liveHub.ts`), so a new tab or a reload reads nothing again. So there is no Firebase Auth,
no browser API key, and no client access at all.

**No timed reads: listeners only.** Nothing reads Firestore on a timer. The
daemon keeps one snapshot listener per collection a job needs (`src/lib/live-sources.ts`):
`meta/settings`, `devices`, the cards other devices own (`workUnits` where
`deviceId != self`), `reminders`, the open `briefingItems`, the newest 100
`backupRuns`, `backupUnits`, `masterHandoffs`, and `masterRequests` on the master device. Its jobs
read their latest copies from memory. A listener costs one read per doc when it
attaches and one per changed doc after that, so an idle store costs nothing. The
daemon has **one timer, every 15 s**: it first attaches again any listener that
stopped (an error ends a Firestore listener for good; the wait doubles from 15 s
up to 15 min), then runs every job that is due (each job's interval is a multiple
of 15 s). The board's polled routes read only files that the daemon keeps current
from those listeners:
- `backup-status.json` holds each card's backup chip and Restore, the last sweep
  and the Activity Log's Backup rows. The bucket is listed again only after a
  backup changes the index or a run.
- `devices.json` holds the master chip on another device (each device's `masters`, one status per project). The daemon also mirrors `meta/settings.masters` into `board-settings.json` (`masters`), which the board reads to tell where a project's master runs.
- `errors.json` drives the ⚠ icon.

**Sleep.** In a DarkWake (Power Nap and maintenance wakes: seconds on battery,
on power often over an hour) a Mac runs timers with the network often down, and every listener used to fail at
once ("A backoff operation is already in progress."), each a notice. So the
daemon stops its listeners when the Mac is about to sleep and attaches them all
again on a full wake; while asleep its 15 s timer does nothing, so no job runs in
a DarkWake either. The signal comes from a small Swift helper
(`src/lib/power-watch.swift`, macOS's will-sleep, did-wake and screens-did-wake
notices; neither wake notice comes in a DarkWake, and none is needed when a
DarkWake goes back to sleep: the daemon just stays paused), compiled once per version into
`<dataDir>/cache/power-watch-<hash>` with the Xcode Command Line Tools and run
by the daemon (`src/lib/power.ts`). Failures in the 2 min after a wake (the
network coming back) are retried at the next tick and not reported; without the
helper (no Command Line Tools), a gap of over a minute between ticks counts as a
wake the same way. The screens waking also resumes a paused daemon, in case the
wake notice was missed; how long the timer has ticked never does, since a
DarkWake on power can tick it for hours.

The board's live data comes from its SSE stream's listeners.

**Problems: the Errors page (`/errors`).** Each device's daemon records what
fails in `<dataDir>/errors.json`:
- a listener that stopped, with its error and the time of the next attempt
- a job that throws
- the fix: an entry resolves when the listener delivers again or the job next
  succeeds; resolved entries stay 7 days

When something fails:
- **macOS notice:** sent once when a problem opens (for a job, from its third
  failure in a row) and once when it works again.
- **Header:** a ⚠ icon links to the page; it turns red, with the count, while
  any problem is open.
- **Doctor:** `keel doctor` reports them as `keel-board:errors`.

**The live security rules deny everything** (`firestore.rules`: `allow read,
write: if false` on every document). No browser or app can read or write the
database; the Admin SDK ignores rules, so keel-board and ks-works (which shares
the `(default)` database and also uses only the Admin SDK) are unaffected.
`firebase deploy --only firestore:rules --project ks-flow` replaces the whole
database's ruleset: only ever deploy this deny-all file, never a rule that
allows anything.

**Writes are whole documents**: a cleared
field (a note's due time) is gone, not merged back. The exceptions are
`devices/<id>` (the daemon and the board each merge only their own fields) and
the backfill's `deviceId` tags.

**Config:** one source, the board's `.env` (`~/.keel/plugins/keel/config/board/.env`). The daemon, the board server
and `bootstrap.sh` all read it:

```
DB_PROVIDER=firestore
FIRESTORE_MODE=cloud
FIREBASE_PROJECT_ID=keel-board
FIRESTORE_CREDENTIALS=/Users/<you>/Documents/tkns/GCP/ks-flow/ks-flow-store.json
```

**Credentials:** a dedicated service account, `ks-flow-store@ks-flow`, with
`roles/datastore.user`. Its key is referenced by path. The private key is
never copied into the launchd plist.

**Moving from this Mac's own store:** one command, typed in a terminal on that Mac
(it asks once before it writes, and has no `--yes`):

```
keel board store-switch --go --project ks-flow --credentials <key.json>
```

A relative key path is taken from the folder you run it in and stored as an
absolute one; `~/…` is stored as typed.

1. **It checks** that it can: this Mac is on its own store and it answers
   (it runs with the daemon), the key file reads, Firestore answers, and the
   database's data format is not newer than this board's.
2. **It counts and asks.** Per collection it prints how many rows it would
   add and how many the database already has, then asks `y/N`. After a yes it
   reads both stores again, so what changed while the question waited is
   included. It covers what the daemon can't rebuild:
   - reminders, including pause flags (and any old notes)
   - Briefing items, runs and daily logs
   - master events
   - backup runs and units (so the next sweep doesn't re-upload everything)
   - `slack_names`
   - plugins' records (`pluginRecords`). Each Mac's jobs follow only the records
     addressed to it, so no other Mac acts on this one's.
3. **It brings the projects.** One the database lacks is created from this Mac's
   row. One it has (the same id, or the same git remote under another id) stays
   as it is, and this Mac's rows go under its id, backup rows excepted. The unit and
   Desk counters are raised to cover both Macs, never lowered. A Desk card
   whose number another card there already has gets the next free one; a card
   of a Slack thread the database has too takes its number there. The command
   lists the numbers that changed.
4. **It copies, and only adds.** A row the database does not have is added.
   A row the database already has is left as it is and is not compared (the
   same Briefing item or daily log can exist on both sides: the shared
   board's stays). Nothing is deleted, in either store.
5. **Settings.** A new, empty database gets its settings from this Mac, and
   this Mac becomes the master device. A database other Macs already use is
   left as it is: this Mac joins that board. A database from before devices
   needs the one-time backfill first; the command says so and stops.
6. **It switches** this Mac to Firestore (the four `.env` lines above, written
   by `keel setup store firestore`) and restarts keel-board. The daemon's startup
   backfill writes the cards and sessions.

If it stops before step 6, the Mac is still on its own store as it was: run it
again. keel-board keeps running during the copy, so a note changed in those
seconds stays in this Mac's store.

**Rollback:** `keel setup store local`, then `keel board restart`. This Mac's store
still holds the data as of the switch (keep `<dataDir>/store`); what was
written after the switch stays in Firestore. No command copies data from
Firestore back to it.

**Offline mode.** firebase-admin keeps no local copy, so keel-board keeps its own.

- **Writes:** every write gets 8 s. On a network failure, or that timeout, it
  goes to `<dataDir>/outbox/` instead, one JSON file per write (named
  `<epoch-ms>-<pid>-<seq>.json`, so it sorts FIFO), and the caller carries on.
  While the outbox holds anything, new writes queue behind it too, so an old
  write can never overwrite a newer one.
- **Sync:** only the daemon syncs. Every 5 s while anything is queued, backing
  off from 30 s to 5 min while offline. It folds each document's entries into
  one whole-doc write, applies them in batches, and deletes each file once it
  lands.
  - A write Firestore refuses for any other reason (bad data) moves to
    `outbox/failed/` and is logged.
  - A write that timed out is given 70 s to settle before anything is synced,
    because firebase-admin may still deliver it late.
- **Reads:** the board server keeps the last snapshot of each live scope in
  `<dataDir>/cache/<scope>.json`. A board opened offline shows that, with the
  queued writes laid over it, so a Desk item typed offline shows at once. Desk
  reads on the server fall back to the same view.
  - The header shows **offline · N changes waiting to sync** until everything
    is synced.
- **Status:** `keel board status` prints the store's reachability, this device's
  id, whether the store is set up for devices, and the outbox count.

The backup sweep still needs the store (and GCS), and the master's Briefing
needs Slack, so neither runs offline.

## Several devices

One board can span several Macs: each device runs its own daemon and board, all
on the same Firestore store, and every board shows every device's cards.
Nothing counts devices: three or five work the same way as two. A board on
a Mac's own store is that one device.

### What a device is

- **Its id** is generated once, on the daemon's first start, and stored in
  `~/.keel/config/keel.env` as `KEEL_DEVICE_ID` (keel config `keel.KEEL_DEVICE_ID`, one
  value for the whole machine). Every later start, the board, the CLIs and the
  one-off scripts read it back instead of generating it again.
- **Generated** as `HMAC-SHA256(key "ks-flow-device", the machine's hardware
  id)`, first 16 hex characters. The hardware id is the logic board's
  `IOPlatformUUID` on macOS (`/usr/sbin/ioreg`, called by absolute path because
  launchd's PATH has no `/usr/sbin`; `/etc/machine-id` on Linux). It is never
  logged, stored or sent: only the hash leaves the machine. A machine with no
  hardware id falls back to a hash of its host name, which is not stored, and
  the daemon logs a warning.
- **Kept** across OS updates, major upgrades, an erase-and-reinstall (the
  hardware gives the same id again) and a logic-board replacement (the stored
  id is kept; doctor warns that it no longer matches the hardware).
- **Never copy it to another Mac.** A config copied with Migration Assistant,
  synced dotfiles or a copy of `~/.keel/config` brings the first Mac's id along,
  and two Macs with one id overwrite each other's cards. The daemon's log and
  `keel doctor` (`keel-board:device-id`) warn when the stored id is not this
  Mac's own. On the copy: `keel config unset keel.KEEL_DEVICE_ID`, then
  `keel board restart`.
- **`KEEL_DEVICE_ID`** in the environment (or the board's `.env`) overrides
  the stored id, for test daemons side by side. To keep an old id on new
  hardware, `keel config set keel.KEEL_DEVICE_ID <id>` before the first start.
- The daemon also writes `<dataDir>/device.json` for the CLIs and the board:
  `{ deviceId, defaultName, label, name, deviceCount }` (`label`: its label
  below, or null; `name`: your name for it, or null; `deviceCount`: devices
  not forgotten). It is rewritten on the heartbeat whenever the label, the name
  or the count changes; a file from before 0.4.0 reads as `label: null,
  name: null, deviceCount: 1`. `keel board device-id --json` prints the id, where
  it came from and whether it matches the hardware; `keel doctor` shows it
  (`keel-board:device`).
- **A daemon that ran under a wrong id** (the 0.2.0 dev build under launchd):
  stop it, wait 3 minutes, then move that id's docs to this device and delete
  its record with
  `cd src && npx tsx ../scripts/one-off/retag-device.ts --from <wrong id> --dry-run`
  (then without `--dry-run`).
- **Its name** starts as the Mac's ComputerName (else the host name). Rename it
  in Settings → **Devices**; the new name shows everywhere at once.
- **Its label** is a short tag (`A`, `B`, … `A2`), shown before its name on
  every chip (`B · Mac mini`, `A · This device`), so Claude sessions can be
  named `<label>:<unit>` (`B:KAR-123`) and peers listed per device. A label is
  1–3 characters, `A`–`Z`/`0`–`9`, a letter first, unique among the devices not
  forgotten. The daemon gives its device one on the heartbeat when it has none:
  the lowest free of `A`..`Z`, then `A2`..`Z2`, `A3`…. When two devices hold one
  label (two new devices picking at once), the master device keeps it, else the
  smaller id, and the other picks again a minute later. A valid label nobody
  else holds is never changed by a daemon: set your own in Settings →
  **Devices** (uppercased as you type; a label another device holds is refused;
  empty = a free one is assigned). A forgotten device taken back onto a label
  someone else holds now gives it up and gets a free one. `keel board devices`
  lists them all.
- **Its running sessions** (`sessions`), for `keel board peers`: one entry per
  live `~/.claude/sessions/<pid>.json` (pid alive), and one per running Codex
  session, read from keel's live records
  (`<keel data>/codex-sessions/<session id>.live.json`, written by `keel hook event`;
  counted only while the pid is alive and started at the recorded `procStart`, a
  stale file is ignored, never deleted; `lib/codex-sessions.ts`): the peer name, session id,
  Remote Control's id (`bridgeSessionId`: message it as `bridge:<id>`), pid,
  the card it works on (matched by folder, as the card's live sessions are)
  with the card's title, the folder's **name** (never the path), tmux pane,
  start time, the session's own busy/idle and whether it waits on you, the app
  (`claude` or `codex`; a Codex session has no Remote Control, tmux pane or
  account), a hash of the Mac's Claude account (`account`; never the id,
  name or email; null when signed in with an API key, and for Codex) and `plugins`
  (the plugins switched on for the session, names without `@marketplace`: for Claude
  Code the `enabledPlugins` of its project's main checkout, its own folder's
  `.claude/settings.local.json` and `~/.claude/settings.json`, none outside a followed
  project; for Codex the `enabled = true` tables of the worktree's `.codex/config.toml`;
  cached by file size and mtime, `lib/session-plugins.ts`). No prompt, no transcript. Its daemon checks every 15 s and writes them only when
  something changed. (`liveSessionNames`, the names-only list before it, is
  cleared.)
- **The local devices cache**, `<dataDir>/devices.json`: on each heartbeat's
  read of the devices the daemon writes
  `{ updatedAt, self, devices: [the rows of keel board devices --json] }`
  (write-then-rename; `updatedAt` is the last successful store read).
  `keel board devices` reads it (instant, works offline; `stale` is worked out
  against now) and says how old it is; `--live` reads the store instead, as
  does a missing cache.
- **Its record**, `devices/<id>`, is written by its own daemon every 60 s: name,
  platform, Keel version (`daemonVersion`), data
  format and dev build, last seen, the project path, its current worktrees,
  its Plannotator Inbox address, when it last read Linear, and, on the master
  device, the master's status (written when it changes, and at least every
  ~30 s while the master is alive, since its heartbeat moves), its label
  when it has none, and its live session names when they change. The board writes only its name, its label and `forgotten`
  (Settings → Devices; the route `/api/devices` answers 409 until the backfill
  has run).

### Each card belongs to one device

A ticket is worked in one session on one device. A card's `deviceId` is the
device whose daemon wrote it, and **a daemon never writes a card another device
owns**: there is no takeover. The skip is logged once per card.

Each device acts only on its own cards. On another device's card:

- **Remove**, **☁ backup** and the ribbon's **↻** are hidden.
- **Restore** is hidden on a live card, and allowed on a removed one from any
  device (it restores onto this device).
- **⧉ path** stays, with "path on <name>".
- The **NEEDS YOU** sash stays, but its Inbox links are off ("open the Inbox on
  <name>"): that Inbox runs on the other device's own `localhost`.
- Reminders, pause and the Linear / Slack / PR links stay: they only touch the
  store.

A card shows its device's chip (bottom-left of the footer) while the board has
two or more devices that aren't forgotten; the chip's colour comes from a
12-colour palette, picked by a hash of the id, so it is the same on every
board. Each daemon
reads Linear only for its own tickets, and backs up only its own cards.

**Moving a ticket between devices.** `keel start` checks the card's owner
first (`keel board card-owner`):

- On another device that still has its worktree or a live session, it refuses:
  `KAR-123 is on <name>: remove it there first`.
- When the owner no longer works it (removed there, or the device forgotten),
  it moves the card: `moving KAR-123 from <A> to <B>` (`keel board card-move`).
  This is the only way a card changes device.
- With the store unreachable, or an older keel-board, it goes on as before.

### Sleeping and stale devices

A device whose last heartbeat is over 5 minutes old is asleep or offline. Its
chip dims ("<name>: last seen 2 h ago"); its cards keep their place but lose the
active glow, show "sessions unknown" for the live-session count, and their
Linear status stays frozen until it wakes, since only the owner reads it.

**Forget** (Settings → Devices) is for a device that is gone: sold, replaced, or
given a new id. It is offered only on a stale device that is neither this one
nor the master; `/api/devices` itself refuses to forget this device, a device
seen in the last 5 minutes, or a device that runs a master. **Take back** undoes Forget. It marks the device
`forgotten: true`; nothing is deleted. Its
cards stay tagged to it and are shown as removed cards (behind **show removed**,
in Done), with Restore and archiving like any removed card, never vanishing
silently. Its chip shows the name in grey, struck through. `keel start` can then
move any of its tickets to the device you're on.

### One master per project

Every project can have its own master session. Each project's master runs on
one device, chosen in Settings → **Masters** (`meta/settings.masters[projectId]`,
`{ deviceId, stopped, stoppedAt }`; a project with no entry, or with a null
`deviceId`, has no master). Any device on the board can be picked, and at most one
device runs a project's master. Only that device's daemon runs the project's
Briefing schedule and starts and supervises its master. A board on any other
device sends Brief me and Restart as a `masterRequests` doc (with the
`projectId`) that the master device's daemon turns into a request file, and
reads the master's status from that device's record
(`devices/<id>.masters[projectId]`). The master chip, for the selected project,
says "on <name>".

- A master is **off until you press Start**: the first fill-in, a device picked
  for a project, and a switch to another device all leave it stopped. Once
  started, it is never restarted by itself: when it crashes, exits or the Mac
  reboots, its device's daemon marks it stopped, and it stays down (scheduled
  runs counted as missed) until you press Start (one catch-up run).
- On a switch, the old device's daemon stops supervising within a minute; the
  new one waits for Start. The old master session is **left running**
  (only its supervision stops); close its window yourself once the new one is up.
- While the master device is asleep or offline, Brief me is disabled ("master
  device <name> is offline"). After an hour, Settings → Masters asks you to pick
  another device for it. A master never moves on its own.
- **Stop** keeps a project's master stopped: no restarts and no scheduled runs.
  The board writes `masters[projectId].stopped` first (so nothing restarts it);
  the master device's daemon then asks the master to write a handoff and end. A
  stopped master is started again with **Start** (Desk's master card or Settings →
  Masters); if scheduled runs were missed meanwhile, it does one Briefing run.
- The master device needs Ghostty or Terminal.app (the master runs in a window,
  and closing it ends the master), and (where Briefing
  applies) the Slack token. `keel-master` itself is never installed: its launcher
  loads it.
- A store from before data format 4 has one master (`masterDeviceId` and
  `masterProjectId`); the first 0.15 daemon fills `masters` in from them, and
  until then the board reads those two fields as the master of that one project.

Reminders and Briefing notices fire **on every device**: each keeps its own
"already notified" state (reminders in `<dataDir>/reminders-fired.json`,
Briefing notices in `<dataDir>/master/<projectId>/notices.json`). Stop-nudges and blocked-session notices come from the
session's own device.

### Upgrading to devices: the one-time backfill

A store from before devices holds `meta/project` and cards with no `deviceId`.
The backfill moves it to the devices model. Run it **once, on the device that
has been using the board, before keel-board starts on any other device**.

1. Update Keel on that device (`keel update`; a clone: `git pull`).
2. `keel board stop`: the daemon and the board. Don't open a Claude session in the
   checkout until step 5: its SessionStart would start the daemon again.
3. Dry run, which prints per collection how many docs it would tag and writes
   nothing:

   ```bash
   cd "$(keel root keel-board)/src"
   npm ci                                          # its dependencies, once
   npx tsx ../scripts/one-off/backfill-devices.ts --dry-run
   ```

   The script finds the configured data dir itself, as `keel-board` does
   (`KEEL_BOARD_DATA`, else the configured project's); `--data-dir <dir>`
   overrides it. The command the daemon logs while the backfill is due (and
   the one `keel doctor` prints) can be pasted as-is: it has the data dir
   filled in. Inside Claude's sandbox, use `node --import tsx` in place of
   `npx tsx`.
4. The same command without `--dry-run`. It:
   - creates `meta/settings` from this device's `board-settings.json` (Briefing,
     Reminders, GCS archive, transcript backup), with this device as the
     master. It refuses when `meta/settings` already exists; a run cut short
     finishes when re-run on the same device.
   - tags every `workUnits`, `sessions`, `backupRuns`, `backupUnits` and
     `masterEvents` doc that has no `deviceId` with this device (merges, 500 or
     fewer per batch, through the offline outbox);
   - copies `meta/project` into `devices/<this id>`, then deletes it.
5. `keel board start`: the daemon and the board **together** (`start` starts the board too), so a
   new board never talks to an old daemon or the other way round.
6. `keel doctor`: `keel-board:device` says the store is set up for devices.

Until the backfill has run, a new daemon keeps the one-device behaviour, writes
no device data, and logs that the backfill is due. Upgrade the existing device
first; add the others after.

### Adding a device

On the new device:

1. [Brand-new setup](#brand-new-setup) steps 1–4: tools, plugins, `keel setup apply`,
   and **its own tokens** (`! keel config secret …`): the Keychain doesn't travel.
2. **Its own copy of the Firestore key file**, copied over by you (never
   through chat or git), then
   `! keel setup store firestore --project ks-flow --credentials <key.json>`.
3. **Its own GCS credentials** in its `.env`, if cloud backup is on. The switch
   and the bucket are shared and already set.
4. **Check no device id came along**, if `~/.keel/config` was copied (Migration
   Assistant, synced dotfiles): `keel config get keel.KEEL_DEVICE_ID` must print
   nothing before the first start. If it prints an id, `keel config unset
   keel.KEEL_DEVICE_ID`. The daemon then generates this Mac's own on its first start.
5. `keel board start`, then `keel board open`. Within a minute the device appears in
   Settings → Devices on every board.
6. **Name it** in Settings → Devices.
7. **Remote Control in the project**, on every device: `keel setup apply` suggests it
   from the second device: `keel setup remote-control --yes`. Claude sessions in the
   KarmaSuite checkout then start with Remote Control, so agents on different
   Macs see each other in `/peers` and can message each other.
7. **Masters:** leave each project's master where it is, or pick this device for
   one in Settings → Masters (it needs a terminal app and, for Briefing, the Slack token).
8. `keel doctor` shows `this device: <name> (<id>); store set up for
   devices`.
9. **Shared memory**, if the other Macs use it: `keel setup memory init <repo URL>`
   and `keel setup memory link` (below).

### Shared memory

Claude Code keeps its auto memory per Mac (`~/.claude/projects/<path>/memory/`),
and its docs offer no remote or synced memory. Its `autoMemoryDirectory` setting
can move a project's memory anywhere, so with several Macs it can live in one
**private git repo**, cloned on every Mac at `~/git/claude-memory`, one folder
per project. Optional: off until `keel.KEEL_MEMORY_DIR` is set.

- **Set up** (`keel setup apply` suggests it from the second device): create an empty
  private repo once, then on each Mac `keel setup memory init <repo URL>` (clones
  it, seeds an empty one, sets `keel.KEEL_MEMORY_DIR`) and `keel setup memory link
  [<project folder>…]` (default: the KarmaSuite checkout).
- **Linking a project:**
  - Moves this Mac's memories into `<clone>/<project>/`, never overwriting the
    repo's, and merges `MEMORY.md`.
  - Keeps the old folder as `memory.linked-<date>`.
  - Sets `"autoMemoryDirectory": "~/git/claude-memory/<project>"` in the
    project's `.claude/settings.local.json`, which its worktrees read too.
  - Writes the setting in the `~/` form, so it is the same on every Mac whatever
    the user name. `keel setup memory status` lists what is and isn't linked.
- **Sync: no longer keel-board's** (removed in 0.25.0). The project's own plugin
  syncs it with two plugin jobs that this daemon runs (see "Plugin jobs" below);
  KarmaSuite's are `ks-karmasuite`'s `memory-push` and `memory-pull`.
  - **Push:** a `watch` job on the clone, with a 2-minute quiet window. It
    commits, pulls (rebase), pushes, and publishes the new HEAD as its signal.
  - **Pull:** a `peer` job that runs when another Mac's push signal is new.
  - **Folder:** the folder comes from the project's shared settings,
    `settings.plugins.<plugin>.memory.dir` in `projects.json`, not from
    `keel.KEEL_MEMORY_DIR`. That variable now only tells `keel setup memory`
    where the clone is.
  - **Old field:** `devices/{id}.memoryHead` stays in the store, unused.
- **Home paths:** every Mac reads the same files, and the home folder differs per
  Mac. Before each commit the push job rewrites `/Users/<name>/…` to `~/…` in the
  changed memories; `memory link` does it for the ones it moves in, and the Keel
  rules ask agents to write `~/…` in the first place.
- **Conflicts:** memories are one fact per file, and `MEMORY.md` merges with
  git's union driver (`.gitattributes`), so index lines added on two Macs at
  once both stay. A real conflict (one memory changed on both Macs) aborts the
  rebase, and the sync retries every 2 min. It reaches the Errors page after the
  3rd failure: resolve it in the clone (`git pull --rebase`).
- **git runs through the login shell**, as the message board's commands do, so
  your SSH agent, Keychain or `gh` credentials work under launchd.
- **Sandbox:** `keel setup claude-settings` adds the clone to
  `sandbox.filesystem.allowWrite`, so an agent can delete a stale memory there.
- **Cloud sessions** (claude.ai/code, routines) start on a fresh machine and
  keep nothing. To give them the memory, the environment's setup script can
  clone the repo and set `autoMemoryDirectory`; they don't push back unless it
  is set up to.

### Project profiles, shared between devices (`src/lib/profile-sync.ts`)

Each project's profile (`keelProfile`) and shared settings live in each Mac's
`~/.keel/config/projects.json` (keel's `scripts/README.md`, "Profiles in
`projects.json`"). Each daemon syncs them with the store's `projects/<id>.profile`
and `meta/settings.projectSettings[<id>]`. The design is in
`docs/project-layers.md`.

- **Newest wins**, by the store's clock:
  - Firestore stamps `profileUpdatedAt` with server time, so an offline edit is
    stamped when it arrives.
  - On a Mac's own store, its clock is the store's clock.
- **A Mac compares three copies**: the file, what it last synced
  (`<dataDir>/projects.synced.json`) and the store.
  - It pushes a local edit.
  - It pulls a newer store copy.
  - When both changed, the store wins: the local edit is saved and a notice
    says so.
- **Every push is checked first** (`keel project profile check`). A profile
  with problems isn't sent; its problems go on the Errors page.
- **Versions:** the store keeps the newest 10 of each project's profile
  (`profileVersions`), and the board's Settings offers Restore.
- **Hand edits sync too.** The daemon watches `projects.json`, and every write
  it makes goes through `keel project sync-write`, under keel's file lock.
- **Settings:** a hand edit to the file's `settings` merge-writes only the keys
  that changed.
- **The first sync** imports a legacy `profile.json` with
  `keel project profile import`, which waits until every reference resolves.
- **Files it writes:**
  - `<dataDir>/projects.last-good.json`: keel's fallback when the file is
    broken.
  - `<dataDir>/projects-sync.json`: written after each pass that read the
    store. Until it lists a project, keel warns that the Mac hasn't synced
    and `create-worktree` stops.
- **Store changes are additive:** optional `projects` fields, plus the new
  `profileVersions` collection.
  Saved versions past the newest 10 are the one delete this adds.

### Shared plugin lists applied here (`src/lib/plugin-sync.ts`, 0.39.0)

A project's shared plugin list (`settings.keelPlugins`, synced with the rest of
its settings) is applied on each Mac by keel's `keel setup sync`
(docs/app-neutral-setup-plan.md, "Step 2"). The daemon's `pluginSync` job runs
it: on any tick where a project's list in `projects.json` differs from the one
applied here (`keelPluginsApplied`), unless that same list failed and is
waiting its turn (keel's `plugin-sync.json`), and as a full pass at start and
every 15 min, or at once when a project's plugins that aren't Keel's
(`settings.externalPlugins`) changed: only a full pass applies those. One run at a
time, a child process through the login shell (15 min cap, git never prompts). A failure or conflict is an Errors entry
(`plugin-sync:<project>`) with one notice per list; a plugin it switched off is
a notice. Exit 3 (another update holds the lock) waits for the next tick; exit 2
(a keel without `sync`) stops asking until the daemon restarts.
`daemon-status.json` says `pluginSync: true`, so keel's SessionStart hook leaves
the work to the daemon. Nothing in the store changes.

**keel-messaging is put on the list by itself** (0.46.0, `messagingDue`, every minute, from
`projects.json` and `devices.json`, no store read): for a project that is on a second Mac, or on a Mac
that has Codex, which can reach the master for auto-mode only through it. The daemon runs `keel project
plugins add keel-messaging@keel` and sends one notice. It leaves alone a project without a list or
with its board off on this Mac, and one where a person took keel-messaging off: `keel project plugins remove`
notes that in `settings.keelPluginsOff` (synced like the list), and `add` clears it.
keel-tasks, Codex's task list, goes on the same way (`tasksDue`) for a project on a Mac that has Codex.

### Plugin jobs (`src/lib/plugin-jobs.ts`, `plugin-jobs-runner.ts`)

Any plugin switched on in a project can give the daemon jobs, in a
`keel-plugin.json` at its root. How to write one: `docs/keel-plugins.md`.

- **A job runs only when its `enabled` is true.** There is no other switch.
- **`requires` holds it back.** When the plugin's `keel-plugin.json` names
  `"requires": { "<plugin>": ">=x.y.z" }` and a named plugin is older here
  (`keel-board`, still answered: this daemon's running code, whose version is keel's), each enabled job is not armed,
  with the reason on the Errors page, until that plugin is updated.
- **A plugin with `"autoUpdate": true` is updated with Keel.** The release
  check (`keel update --check`) reports its new releases too, so this
  daemon's self-update installs them; no restart is needed for its jobs (they
  are discovered again every minute).
- **Its id is `<plugin>/<name>`.**
  - The name is unique within its plugin; a duplicate is refused, with the
    reason on the Errors page.
  - If two marketplaces give a plugin of the same name, the first in sort
    order wins.
  - Locks belong to the plugin.
- **Triggers:**
  - `every`: on the 15 s clock.
  - `watch`: paths, which may hold `{dotted.key}` placeholders from the
    project config, with a quiet window.
  - `peer`: another device's `devices/<id>.jobSignals` entry.
  - `start` and `wake`: a full wake only.
  - Run now: on the Processes page.
- **The script gets one JSON object on stdin:** the job, the project and its
  merged config, the device, a state folder, and the last run.
  - It gets no store keys.
  - The last line of its stdout may be `{"summary", "signal"}`.
  - Its third failure in a row goes on the Errors page as
    `job:<plugin>/<name>:<project>`.
- **Where to see them:** the Processes page's Jobs section lists each job with
  its last run, summary and failures. Try mode runs no plugin jobs.

### Plugin data, the `record` trigger and plugin pages (0.35.0)

What a plugin may use is in `docs/keel-plugins.md`, "Data" and "Board pages".

- **Records:** one store collection for every plugin, `pluginRecords`, `{ uid, plugin, collection, projectId,
  device?, data, createdAt, updatedAt, createdBy }`. Plugins reach it only through
  `keel board data add|update|get|list` (`src/data-cli.ts`), which checks that the
  plugin is switched on in the project and declares the collection in
  `data.collections`; `update` merges top-level keys of `data`, never replacing the
  record. Writes go through the outbox; equality-only queries, no index.
- **`record` trigger:** one listener per (plugin, collection) that armed jobs on this
  Mac need, for records addressed to this Mac (`src/lib/plugin-record-handover.ts`, in
  the live mirror, so it shows on the Processes page and pauses with sleep). The first
  snapshot is a baseline (nothing old is replayed); each record is handed to the job
  once per Mac (`jobs-state.json`), gathered for 1.5 s, at most 100 a run.
- **`devices/<id>.projectPlugins`:** the plugins switched on in each project this Mac
  follows (`{ <projectId>: [names] }`), from its plugin list as this Mac applied it, checked every
  60 s (no store read), written whole to this device's record only when the map changed.
  Per Mac, so Macs that applied different lists never overwrite each other. The board shows a
  plugin's tabs only where its own device lists it; `keel board devices --json` carries
  it per device (`projectPlugins`), next to each device's `sessions` and `apps`.
- **`devices/<id>.pluginStatus`:** what Claude Code and Codex on this Mac have of each
  project's plugins, for **Settings → Plugins** on every Mac's board (one table: a row per
  plugin, a column per Mac and app; `web/lib/pluginStatus.ts`). The daemon runs `keel setup
  sync --status --json` when one of the files it is read from changed (stats every 60 s) and
  every 15 min, and writes the answer whole to this device's record only when it changed: the
  state now, no history, each reason one short line without sign-in details
  (`src/lib/plugin-status.ts`). Display only: no Mac decides an install from it. A look that
  failed keeps the last answer and says so (`error`). **Try again** posts `sync-plugins`.
  `external` has the plugins and programs that aren't Keel's (0.53.0): added, removed and
  their updates switched from the same page (`/api/plugins/external` runs `keel project
  plugins …` in the project's folder), Plannotator without a Remove.
- **The launchd job is the account's, not HOME's** (2.55.1): `bootstrap.sh` and `keel board stop`
  do nothing under a HOME that isn't the account's own (`scripts/launchd-home.sh`; a Codex test's
  throwaway home once replaced the real daemon). A loaded job that came from another file is
  reloaded from ours, and `keel board update` fails when the daemon doesn't run after its restart.
- **Available from Keel** (2.55.0): Settings → Plugins lists Keel's own optional plugins the
  project doesn't have, each with **Add**; one it has gets **Set up** (its steps for each Mac)
  and **Remove**. `/api/plugins/keel` runs `keel project plugins add|remove`, only for plugins
  in keel's `scripts/lib/optional-plugins.ts`. The rows follow the store's `keelPlugins`, so
  one just added shows before a Mac has it. Each asks to confirm first (2.55.4). Both stream into a log panel: the change, then
  `keel setup sync` for this Mac (2.55.3). The board never takes a token: the steps name the
  command to type.
- **Pages:** `scripts/plugin-pages.mjs` lists every switched-on plugin's
  `board.pages`; `keel board open` copies each page (its entry and the files it imports
  from its folder) into the built board as `plugin-pages/<plugin>/<id>`, writes
  `plugin-pages/registry.ts`, and rebuilds when they change. A page that breaks the
  build is left out and listed on the Errors page (`plugin-page:<plugin>/<id>`); the
  rest builds. Route `/p/<plugin>/<id>`; the SDK is `web/lib/plugin-sdk`
  (`@keel-board/sdk`), its live records from `/api/store/live` scope `pluginRecords`.

### Versioning

Devices may run different Keel versions for a while. `meta/settings` holds
two numbers, plus who raised them last and when (`versionBy`, `versionAt`):

- `schemaVersion`: the data format, an integer raised only by a change that
  older code would break (`SCHEMA_VERSION` in `src/lib/versioning.ts`; the
  devices model is 1).
- `version`: the release, Keel's version (semver), read from
  `board/.claude-plugin/plugin.json`, which says `keel-board` at keel's version
  (not a plugin of its own). Each device's `daemonVersion` is this too
  (bootstrap leaves it in `<dataDir>/daemon/build.json`), not the daemon's
  `package.json`.

**Raising.** Every daemon follows `meta/settings`. On start, a daemon running
newer code raises `version` (and `schemaVersion` if its code needs it) in a
transaction, only upward; nothing is raised before the device backfill. A
**dev build** never raises them: a clone that isn't on `main`, or has
uncommitted changes to tracked files (git in the plugin's folder), or any build
while [dev mode](#dev-mode-test-a-change-on-the-real-board-binkeel-board-dev) is on. Its board
shows **dev build** next to the device chip (**DEV** in dev mode), and Settings → Devices marks it.

**Behind on the data format** (the code's schema is older than the store's):

- The daemon drops every store write from this device, rather than queueing
  it in the outbox, where replaying old-format writes after the update would
  undo the new format. Writes queued before stay queued (not flushed) for the
  updated daemon. The backup and Briefing CLIs on the device drop theirs too:
  the gate is the local `<dataDir>/version-status.json`.
- It keeps reading local files, logging and sending local notices.
- The board goes read-only: a red banner, and every API route that writes to
  the store answers 409 with the reason. Local actions (Processes, Edit .env)
  still work.
- After the update, the daemon rebuilds its cards and sessions from local
  files, as on any start.

**Behind only on `version`:** it keeps working, with a banner.

**New release.** The store only says another device runs something newer, so
the daemon also looks for a new Keel release itself: at most once an hour it runs
keel's `keel update --check` (again right after an update, ten minutes later
when another update is running, never from a dev build or while an update
runs). The answer is kept in `<dataDir>/release-check.json` and shown as
`release` in `version-status.json`; when it says a newer keel,
keel-master, keel-browser, keel-linear, keel-slack or keel-grain is out, the daemon starts the same update
(a project's own plugins, such as KarmaSuite's ks-karmasuite, are updated by hand).
It also checks at once when an installed version changed since its last check
(a `keel update` run by hand).

**Release announcements** (`src/lib/release-announce.ts`). A push reaches the
other devices in a minute or two instead of at their hourly check:
`meta/settings.releases` holds each Keel plugin's newest pushed version. A daemon
running from a clone that is on `main`, clean and level with its upstream
(pushed), and not in dev mode, raises it once a minute from the clone's `.claude-plugin/marketplace.json`,
only upward, in a transaction; anything unpushed is never announced. Every
daemon watches `meta/settings` (onSnapshot): when it names a plugin newer than
the one installed here, the daemon runs its release check at once, and an
available release starts the update (a new target is not held by the hourly
limit).

**Auto-update, always on** (no setting). A device behind on either, or with a
new release, starts `keel board update` as a detached process (its own session,
so the daemon restart can't kill it), output in
`<dataDir>/update.log`, the outcome in `<dataDir>/update-state.json`. Each
update records its target (the store's version, or the new release): a target
it already tried is retried at most once an hour, so a release that can't be
fetched yet doesn't loop, while a newer target (e.g. a release out minutes
after the last update) starts at once. The banner says "updating" only while an
update runs; otherwise it says how to start one. A dev
build never updates itself. `keel update` does the whole update; `keel board
update` is another name for it, recorded for the board (also by hand;
`--dry-run` prints the plan):

1. **New code**, fetched by `keel update --no-restart` (see the keel scripts
   README). A clone: only on `main` with no uncommitted changes; otherwise it
   refuses and says why (a safety check, not a setting). Installed, without
   `keel setup` to run it, it refuses too. Another update already running is
   **busy**: nothing is done, the state says `busy` (not a failure), and the
   daemon tries again ten minutes later.
2. **Rebuild:** the new `board/scripts/bootstrap.sh`, with the launchd job's
   settings carried over.
3. **Restart,** only where something under `board/` changed: `launchctl
   kickstart -k` the daemon, then the board if it was running (no new browser
   tab). Otherwise the running daemon takes the new version from
   `<dataDir>/daemon/build.json` without a restart, which would cut off a
   running device command.

**The newest copy wins.** A Mac has one daemon and one board, but a copy of the board
per install record of keel (the checkout's, each worktree's), and every session's
SessionStart runs its own copy's `bootstrap.sh`. A copy older than the one the
daemon was built from (`<dataDir>/daemon/build.json`; the board's
`<dataDir>/web/.keel-board-build.json`) hands the run to that newer copy instead
of building its own version over it (`scripts/newer-build.sh`), so a session that
has not reloaded yet can no longer put the daemon back on an older version. The
newer copy must still be in its folder, at that version; otherwise the older one
builds as before. `keel-board-dev on|off` sets `KEEL_BOARD_ALLOW_OLDER=1`, so the
clone, and on the way back the installed copy, always builds.

`keel board update --no-fetch` is steps 2 and 3 only: what `keel update` runs
once it has fetched a new Keel (the two never call each other back).

**Notices**, as soon as a device is behind, a new release is out or an update
fails:

- a macOS notification, once per state: "Keel on <name> is behind (1.4.2 →
  1.5.0): updating", "a new Keel release on <name> (keel 1.5.0):
  updating", or "…: run `keel update` (<reason>)";
- a banner on every board naming each device behind (its `daemonVersion`
  against `meta/settings.version`, and whether it is a dev build), red on the
  device's own board while it is read-only;
- one line from the board's SessionStart hook (keel's `hooks.json`) on that device;
- `keel doctor`'s `keel-board:version` check (an error when behind on the data
  format, a warning when behind on the release or after a failed update) and
  its `keel-board:release` line (the last release check).

Settings → Devices shows each device's version, amber when it is behind.

## CLI (`keel board`; `bin/keel-board`)

`keel board <sub>` runs `board/bin/keel-board`.

| Command | Purpose |
|---------|---------|
| `keel board start` | Start the daemon (and this Mac's own store, when it is the one in use); builds/installs on first run. |
| `keel board open` | Build and open the board UI in the browser. |
| `keel board close` | Stop the board UI server. |
| `keel board stop` | Stop everything — board UI, daemon, and this Mac's own store. |
| `keel board restart` | `stop`, then `start`: the daemon and the board come back and re-read their config. Run it after a `keel config` change (the daemon reads config once, at start; `start` alone keeps a running daemon). |
| `keel board update [--dry-run] [--no-fetch]` | The same as `keel update`, recorded for the board: fetch the newest release (a clone: only on a clean `main`), rebuild, restart the daemon and the board where `board/` changed. `--no-fetch`: rebuild and restart only. The daemon runs it on its own when the store holds a newer version or its hourly check finds a new release. See [Versioning](#versioning). |
| `keel board status` | Status of all services: daemon, store (where it is, with its offline outbox count), board UI. |
| `keel board store-switch --go --project <id> --credentials <key.json>` | Move this Mac from its own store onto the shared Firestore database: copy what the daemon can't rebuild (it only adds rows the database does not have; nothing replaced or deleted), switch `.env`, restart. Asks once; needs a terminal. See "Moving from this Mac's own store". |
| `keel board daemon` | Run the ingester in the foreground (debug). |
| `keel board set-project <path>` | Retired: projects are added with `keel project add`, in the project's folder. |
| `keel board backup [target] [options]` | **The one uploader.** Targets: nothing = every live worktree; `--unit <id>`; `--worktree <path> [--identifier <id>]` (one worktree, live or about to be deleted); `--completed` (units whose worktree is gone). Options: `--since-hours <n>`, `--force`, `--dry-run`, `--json`, `--reindex` (upload nothing; rebuild the store's backup index from the bucket), `--runs` (upload nothing; print the run history), `--trigger <daily\|manual\|unit\|removal\|completed>` (recorded with the run; inferred from the target when left out). |
| `keel board session [<unit>] [--json]` | The Claude Code process live in a unit's worktree, as the daemon recorded it: `{ unitId, worktreeDir, workflowDir, activeSession, liveSessions, codexSessions, deviceId, device, local }` (`codexSessions`: the Codex ones; `activeSession` and the exit code are Claude Code's only). A card on another device prints `on <name>` (`--json`: the record with `local: false`) and exits 1, since its pid is that device's. Exit 1 for an unknown unit or one with no live session; exit 2 when the store is unreachable or the running daemon predates live-session tracking. No unit lists every unit with a live session. The record can be up to one tick (15s) old, so check the pid before signalling it. |
| `keel board device-id [--json]` | This device's id on the shared board (`KEEL_DEVICE_ID`, else the stored `keel.KEEL_DEVICE_ID`, else the daemon's `device.json`, else generated). `--json`: `{ deviceId, defaultName, source, hardwareMatches }`. See [Several devices](#several-devices). |
| `keel board devices [--json] [--live\|--cache]` | Every device on the board: this device first (marked `*`), then by label. Read from the daemon's cache `<dataDir>/devices.json` (instant, offline; a line says how old it is), from the store with `--live` or when the cache is missing; `--cache` never touches the store (exit 2 when there is no cache yet), for callers that poll. Plain: a table of label, name, id, last seen and flags (`this device`, `master`, `stale`, `forgotten`). `--json`: `{ source: cache\|store, updatedAt, self: <deviceId>, devices: [{ label, name, deviceId, lastSeenAt, self, master, forgotten, stale, sessions (each with `app`, `unitId`, `name`, `sessionId`, `plugins`, `status`, `projectId`…), projectPlugins (absent until its daemon publishes it) }] }` (`name`: yours, else its default name; `stale`: not seen for 5 min, against now; `updatedAt`: the cache's last store read, or now). Exit 2 when the store can't answer (10 s). See [Several devices](#several-devices). |
| `keel board master-address [--project <id\|name>] [--json]` | Where to message a project's master, from the peers data: the row named `<project name>-master` (the legacy `keel-master` only when its row names this project, or names none and this Mac follows only this project or the store's old master project is it), as `{ project, master: { peer, device, address, state, fresh } \| null, self: { peer, address, app }, reachable, why, restartHelps, next }` with `--json` (also printed on exit 1). It is a verdict for the asking session: `reachable` (= `why` is null) needs the master to have a Remote Control address on a current device and the asker to have its own Remote Control address, whichever Mac the master is on (the master answers to it; a Claude Code session that is not found among the sessions has none that is known, so it is not reachable either). Exit 1 and one line of why when not. `restartHelps` is true for a Claude Code session without its own address (or not found) whose master is current (a restart with Remote Control fixes it); a Codex asker is never reachable (`no Remote Control in this app`) and a restart never helps. `self` is the asking session (`$CLAUDE_PID`, or `$CODEX_THREAD_ID` matched on this Mac); its `address` is its Remote Control id (`bridge:session_…`) only, null without Remote Control; `app` is `claude` or `codex` (null when unknown). `next` says in plain lines what the asker does now: send to the address and start a 20-minute timer; else `keel-messaging send master … --wait-reply 20m`, where keel-messaging is on for both sessions (their `plugins`); else ask in the Plannotator Inbox. |
| `keel board peers [--md\|--json]` | Every running Claude Code and Codex session on every device (each device's `sessions`), grouped by device, this one first: device (`A · name`), peer name (`(you)` = the asking session, by `$CLAUDE_PID`), app (Claude Code or Codex; a Codex row's address says `other app`: no name or Remote Control address yet), ticket, the card's title, state (`working`, `idle`, `waiting on you`, or `last seen …` for a device quiet for 5 min), address (`bridge:<Remote Control id>`; on this device the name works too; none = not reachable, with why: `no Remote Control`, `other account` (Remote Control carries messages only between one Claude account's sessions; each daemon publishes a hash of its Mac's account, `lib/claude-account.ts`, compared only when both sides have one), `other app`, `unnamed`), tmux pane, started. A device with no session still gets a row. Reads the store; the daemon's cache when the store can't answer (10 s; a line says how old). `--md`: a Markdown table (what agents show; the Keel rules' "Peers"); `--json`: `{ source, updatedAt, self, rows: [{ device, session, state, address, unreachable, you }] }` (`session` has `app` and `plugins`). |
| `keel board card-owner <unit> [--json]` | Which device a card is on: owner id and name, whether it is this one, whether the owner still has its worktree or a live session, and what `keel start` would do (`none`, `refuse`, `move`). Exit 2 when the store can't answer. |
| `keel board card-move <unit> [--json]` | Move a card to this device, only once its owner no longer has its worktree or a live session; else refuse (exit 1). The only way a card changes device; `keel start` runs it. |
| `keel board backup-enabled` | Exit 0 when cloud (GCS) backup is switched on in Settings, else 1. Checked by `keel worktree remove` and `keel start`. |
| `keel board restore --unit <id> [--overwrite] [--workflow] [--workflow-only] [--workflow-dir <path>] [--overwrite-time-log] [--dry-run] [--json]` | Restore a unit's backed-up transcripts into `~/.claude/projects/<encoded>` (Codex's into `~/.codex/sessions/<day>`, when this Mac has Codex), and merge its time log. Local files win unless `--overwrite`. Reads per-file objects, falling back to a legacy `transcript.tar.zst`. `--workflow` also unpacks the workflow folder; `--workflow-only` unpacks just that (no sessions, no time log); `--workflow-dir` says where it goes instead of working it out; `--overwrite-time-log` replaces the local time log instead of merging. |
| `keel board briefing <context\|find\|add\|evidence\|run\|daily> …` | The master session's read/write path for the [Desk](#desk-desk): read what's known, look up items by thread, add or update items, attach evidence, record runs, (daily-log writing stays, unused). It has no archive or delete: only the board archives. See `docs/briefing.md` ("CLI"). |
| `keel board archive <worktree> [id]` | Familiar alias — forwards to `backup --worktree … --force`. |
| `keel board backfill-archive [--dry-run] [--force]` | Familiar alias — forwards to `backup --completed`. |
| `keel board migrate-archives [--dry-run] [--unit <id>] [--backup-prefix <p>] [--delete-legacy] [--force]` | Convert legacy `transcript.tar.zst` archives to the per-file layout, after server-side copying every affected object to a safety prefix. |

## Board UI

`keel board open` builds and serves the Next.js board (dark theme). Every page shares one header: keel-board with its version, Keel's (the one the board was built from; amber when the daemon runs another, until `keel board open` rebuilds it) and the project, tabs **Board · Desk · Activity Log · Commands**, and on the right the **bell** (Desk items hot or overdue on every project, red when above zero), the **Inbox** button (opens the Plannotator Inbox; badge = open questions plus new messages), the selected project's **master** chip (live, busy, no heartbeat, starting, down, stopped, not started, no master; "on <name>" when it runs on another device, "device offline" once that device is stale), **Check for updates** (below), a **this device: <name>** chip, and links to Processes and Settings. The **Processes** page lists this Mac's keel-board daemon(s), board and this Mac's own store (when it runs one) with what each runs: Keel's version (the daemon's own, the board's build), Next.js, Node and Firenook. A daemon or board built from a clone rather than an installed release (`<data>/daemon/build.json`, `<data>/web/.keel-board-build.json`: the folder it was built from) has a **dev** label, its folder in the tooltip, so a board and a daemon built from different copies show it. Header actions (back up all, kill, Processes) act on this device only, and their tooltips say so. A page's own controls sit in a row under it.

**Check for updates** (the header button) asks `POST /api/update/check` (a POST, not a GET: it runs a command, and only a write is held to the board's own origin by `web/proxy.ts`), which runs `keel update --check --json` on this Mac (it refreshes the marketplaces and installs nothing) and answers `{ ok, upToDate, plugins: [{ name, installed, latest }], raw }`. A small popover says "every Keel plugin is the newest release", or which plugins have a new release; `ok: false` means the check itself failed (another update running, offline), with the reason and the command's output. With a release out, **Update now** posts `/api/update/run`, which streams `keel board update` into a bottom-right log panel, like a backup's (**See logs** is not needed: the panel stays until hidden). The update restarts the board at its end, so the stream stops: the panel then says "Board restarting…" and the page polls `/api/version` (every 500 ms) until the board answers as another process (`instance`: pid and start time, or another build) or comes back after being down, then reloads. The update gets the board's environment without `NODE_ENV`, `PORT`, `KEEL_BOARD_PLUGIN_ROOT` and Next's and npm's own variables (`NODE_ENV=production` would make npm skip the dev dependencies the rebuild needs). The command runs detached with its output in `<dataDir>/update-run.log`, so the restart does not kill it halfway; one runs at a time, and the read-only mode does not block it (an update is what ends it).

**This Mac only.** The board has no login, and its actions run commands, kill processes and remove worktrees, so it answers only this Mac's own pages, in three layers:

1. It listens on `127.0.0.1` only (`next start -H 127.0.0.1`), so other machines can't connect. You can't open it from a phone or another laptop: every device runs its own board on the same store.
2. `web/proxy.ts` (Next.js 16's name for middleware; logic in `web/lib/localguard.ts`) refuses with 403 any request whose `Host` isn't `localhost`, `127.0.0.1` or `[::1]`. That stops a web page whose domain was re-pointed at `127.0.0.1` (DNS rebinding) from reading the board.
3. The same check refuses every write, and every `/api/` call, whose `Origin` isn't the board itself (another site, or another `localhost` port), and a write a browser marks cross-site. That stops other pages in your browser from pressing the board's buttons (CSRF).

Requests without those browser headers (`curl`, the keel-board CLIs) pass, since code already running on this Mac has your access anyway. To check: `lsof -nP -iTCP:4317 -sTCP:LISTEN` shows `127.0.0.1:4317`, and `curl -H 'Host: evil.example' http://127.0.0.1:4317/` returns 403.

The Board's controls:

- **swimlanes** *(on by default)* — split cards into `ticket` / `project` lanes. Each lane shows only that type's phases (the ticket lane is the shorter init + context/research + plan/implement set), and a lane with no cards is hidden.
- **show removed** *(off by default)* — also show, in the [Done column](#done-column), finished work whose git worktree is already gone (dimmed, Restore only).
- **live / connecting…** — realtime subscription status.
- **↻ refresh** — manual re-pull of the project, work-units, and sessions from
  the store (the live subscription still pushes on its own; this is an on-demand
  pull, reused by UI actions such as worktree removal).
- **▤ processes** — the running-processes page (below).
- **⚙ settings** — the settings page (below).
- **kill** — two-step kill switch that stops the daemon and this Mac's own store. They
  restart and re-backfill on the next Claude session, so it's reversible.

Only cards whose worktree is a **current** git worktree on the card's own device
are shown on the board (stale records linger in the store but are filtered out);
finished ones sit in the last column, **Done** (see [Done column](#done-column)).
The columns are derived on the board from every card's phases, so they don't
depend on which device wrote last. With [several devices](#several-devices),
each card carries its device's chip, and another device's card is read-only for
its machine actions.

The board also scrolls **horizontally only within each lane's column row** —
the header stays fixed to the viewport.

### Cards

Each card carries quick links + live state:

- **Linear ↗ / Slack ↗ / PR** — open the ticket/project in Linear (entity `url`),
  the source Slack thread (`slack.project_thread`), and the GitHub PR (latest
  entry in the top-level `prs[]` array, written at PR creation; legacy
  `slack.pr_review_threads[]` is a read fallback). Each shown only when present.
- **⧉ path** — copy the card's worktree directory to the clipboard.
- **Agent logo** — after the status, the agent the ticket runs in: Claude Code's or
  ChatGPT's (Codex) mark, from `app` in its state.yaml (none = Claude Code). Auto-mode
  works for both; a Codex ticket's switch refuses, with the reason, until its session
  has a way to reach the master (keel's `keel auto-ready`).
- **● AUTO / ○ auto** — auto-mode of the unit, read from `auto.on` in its state.yaml
  (on the card as `state.auto`; hover: since when, set by whom). The chip is a switch.
  On this device's card the board writes `auto: { on, since, by: board }` into the
  card's live state.yaml itself (`POST /api/auto`, through the daemon's `dist/auto-cli.js`,
  `src/lib/auto-state.ts`: the `yaml` Document API, comments kept, temp file + rename);
  on another device's card it posts the `auto` command to its daemon, which writes it
  the same way. The card follows once the owner's daemon has read state.yaml again.
  Auto-mode changes no permission settings (keel-board 0.17.0); an older state.yaml's
  `auto.lifted_ask` is dropped at the next change. Setting the value it already has
  changes nothing.
- **`keel board auto on|off|status [--unit <id>] [--json]`** — auto-mode from a
  terminal or the agent's own session (`/keel:auto` calls this). Without `--unit` it acts on the unit whose live state.yaml
  (the copy whose `worktree_dir` is the current git root) belongs to this checkout;
  with `--unit <id>` on that unit's live copy, from the main checkout or any worktree of
  the project. `on` / `off` write `by: you` and print what changed; `status` prints on or off, since when and by whom. `--json`:
  `{ unit, path, on, since, by, changed }` (`status` has `unit, path, on, since, by`). Exit 0 done, 1 no live state.yaml for the unit
  (a unit on another device is changed there, or with `device-run <device> auto <unit>
  on|off`), 2 usage or an error (several units claim this worktree: name one).
- **priority / estimate / waiting** badges; a `⏳ waiting` badge (amber ring) when
  a session is blocked on you (`⏳ waiting: Inbox` when it asked in the Plannotator Inbox).
- **NEEDS YOU** — a diagonal sash across the card's top-right corner when an Inbox
  question, action item or unsent answer waits on you; red when the agent has
  stopped until you answer. Clicking it opens the thread. Below the links, one row
  per Inbox thread: `⛔ Stopped on you · 2 open questions · holds up: next commit
  on #6848`, the thread's subject, and `Inbox ↗`. A thread with only new agent
  messages shows a quiet `✉ 1 new message` row, without the sash. See **Plannotator Inbox**.
- **Glowing animated border** when a session is **active** — a session counts as
  active if it, or one of its subagents, wrote within the last **5 minutes**
  (recency, evaluated client-side against a shared ticking clock, so it
  self-expires — not the daemon's snapshot). Subagents write their own
  transcripts (`<session>/subagents/*.jsonl`); the daemon checks them every 15 s
  for running sessions and publishes the newest write as the session's
  `subagentActivity` (at most once a minute).
- **V1 / V2** — at the right of the card's header, and of its details: the workflow
  version the ticket or unit is in (keel's `WORKFLOW-VERSIONS.md`), read from the
  `state.yaml` the card carries.
- **☰ details** — at the right of the status ribbon: opens the card's details in a
  panel from the right (`web/components/CardDetails.tsx`), over everything, the
  action panels included. It is a modal drawer (UI SDK, below): the board dims
  and can't be clicked or scrolled behind it, focus stays inside and goes back to
  the ☰ when it closes (✕, Escape or a click on the dimmed board), the header
  (ticket, title, links) stays put while the sections scroll, and the open card
  is outlined. It shows what the keel plugin's `/keel-project` pane
  shows, read from the card's `state` (`web/lib/cardDetails.ts`): the phases with
  their time engaged (`phases[].engaged_minutes`, `time_spent`, which the keel
  time-log hook writes into state.yaml, so another device's card has them too),
  under each phase the sessions that worked on it (`phases[].sessions`: the app's
  logo, when it started and ended there or "running", and its id to copy; no logo
  when the app wasn't recorded, before keel 2.46.0; the card's latest session, while
  none is running, also has **⧉ resume**: the command that goes on with it, in its
  worktree and app, through `keel session start`),
  Slack threads, pull requests with their review threads, the Linear ticket, its
  project, related tickets, initiatives and labels, the worktree and workflow
  folder. Then what only the board knows: the session running now (busy or idle,
  and whether a subagent is the one at work) and the earlier ones, the Inbox
  threads, reminders, backup and restore, and Remove (same confirm as the card's).
  Linear and Slack parts follow the project's profile `sources`, as in the pane;
  no Vercel previews yet. An action started in the panel closes it, so its stream
  panel shows; Escape and ✕ close it too, and it closes when the card goes.
- **`⟳ active <when>`** — when the session was last active (`lastActivity`, the
  last timestamped JSONL line); absolute time on hover.
- **`☁ backup`** — back up this unit now (transcript + workflow). Turns indigo
  with a count (`☁ backup 3`) when session files on disk are new or have grown
  since their last upload.
- **`⤓ restore N`** — appears **automatically** whenever the bucket holds session
  files this machine no longer has, which is the pruned-at-30-days case the
  backup exists for. Restoring only fills in what is missing; a local transcript
  is never overwritten. Each streams into its own log panel along the bottom.

The full parsed `state.yaml` is replicated onto each work-unit (a `state` field),
so any field can be surfaced on the board without new daemon plumbing.

### Settings (`/settings`)

The page has two parts. **Global settings**, the same for every project:
Projects, Devices and Briefing's names and half-time senders. **Project
settings**, for the board's selected project (the project switcher, or the
picker at the top of the part): its Master, its worktree removal command, its
GCS archive and daily transcript backup, its Reminders and its Briefing on/off
and schedule. Each project has its own.

**Profile and this Mac**, under Master, shows the project's profile, its
plugin values and this Mac's own values. Each row carries a badge:
- **profile:** shared through the store, newest wins.
- **store:** the shared settings.
- **device:** this Mac only, shown only on its own board.

Editing:
- Every edit runs `keel project profile|override set|unset` in the project's
  root, with arguments and never a shell string. A refusal shows under the row.
- Rules files are picked from the `.md` files of the plugins switched on in the
  project, and each can be viewed read-only.
- Each plugin's `events.worktree-setup` is listed read-only.
- The header says who changed the profile last. **Restore** brings back one of
  the newest 10 versions.
- A project still on a legacy `profile.json` shows its fields read-only, with
  the `keel project profile import` hint.

Where they live (data format 5, `src/lib/projectsettings.ts`): a project's
settings are `meta/settings.projectSettings[<projectId>]` (`gcsArchive`,
`reminders`, `transcriptBackup`, `briefing` with `enabled` and `schedule`, and
`updatedAt`, that project's last save, so saves of two projects on two devices
never undo each other); the global names are the top-level `briefing` block.
The top-level `gcsArchive`, `reminders` and `transcriptBackup` blocks stay as
they were, as the fallback for a project with no entry (and for what has no
project: a session not matched to a card yet, `backup-enabled` outside a followed
folder); the page no longer edits them. Once the store is at data format 5, a
daemon gives each project without an entry a copy of them once (today's values;
a transaction, never over an entry someone saved). Each device keeps a local copy of all of it in its
`board-settings.json` (what the hooks and CLIs read; the daemon keeps it in
step, per project). The worktree removal command is **per project and per
device**: `board-settings.json` `removeCommands[<projectId>]` (else the old
single `removeCommand`), never in the store, since it runs through a shell.

- **Devices** — every device on the board: its chip, an editable name (empty =
  its default name), its short id, "this device", last seen, platform, keel-board
  version (amber when behind the store's; **dev build** marked, see
  [Versioning](#versioning)) and worktree count; an editable short label;
  **Forget** / **Take back** for a device that is gone (a device that runs a
  master cannot be forgotten). Before the backfill it shows the backfill command
  instead. See [Several devices](#several-devices).
- **Default agent** (Project settings) — the agent new work starts in, Claude Code or
  Codex: the project's (`projectSettings[<id>].agent`, every Mac) and, under it, this
  Mac's own choice (`overrides.agent`, never shared). Same as `keel project agent`. It
  counts for what a person types (`keel start`, `keel session start`); the master, the
  board and auto-mode start Claude Code for now.
- **Browser tests** (Project settings, where keel-browser is on) — the test profile (a
  browser profile Keel keeps for tests, signed in to once by hand) the project's tests use, or none. This Mac's own choice, never in the store: the
  page reads and sets it with `keel project browser` (`/api/browser-profiles`).
- **Master** (Project settings) — the selected project's master: the **device** that runs its
  master (None, or a device that is not forgotten and **follows the project**, since a daemon runs a master only for a project it follows; an asleep one is marked; the server refuses any other with a 409), the
  master's **status** (live, busy, starting, stopped, down, none, or "device
  offline"), and a **Stop / Start** switch (off a project with no device).
  Each change is written at once (`POST /api/settings` with
  `{ action: 'masterDevice', projectId, deviceId | null }` or
  `{ action: 'masterStop', projectId, stopped }`: `meta/settings.masters`, merged,
  `stoppedAt` set when stopping and cleared on start; a newly picked device starts with its master stopped); the live subscription
  brings it back. Moving the project the old single master belonged to also writes `masterDeviceId`, so a device still on 0.14 stops supervising it. While `masters` does not exist yet and the old master is on another device with no `masterProjectId`, the write is refused (409: "Waiting for <device> to carry the old master over"): that device's daemon fills `masters` in on its first 0.15 start, the board never guesses the project. It warns when a master's device has been stale over an hour.
  See [One master per project](#one-master-per-project).
- **Tracked project** — re-point the board at another repo. The path is
  validated as a git repo; the daemon re-points and re-backfills on save.
- **Worktree removal command** — the command one of the project's cards' **Remove** runs on
  this device (see [Removing a worktree](#removing-a-worktree)). Per project and
  per device (worktrees need not be in the same place on every device), stored in
  `board-settings.json` `removeCommands` (separate from `project.conf`, so
  bootstrap never clobbers it); empty: `keel worktree remove -D {{path}}`.
- **Archive to Google Cloud Storage** — opt-in (off by default). When enabled,
  Remove first archives the worktree before deleting it (see below). Toggling it
  on runs a **package preflight** (`/api/archive-preflight`) and, if `zstd` (or
  `tar`) is missing, shows a banner with the install command (`brew install
  zstd`). The enable flag, bucket, and optional object prefix are the
  project's, shared by every device (`meta/settings.projectSettings`);
  **credentials never are**: each device keeps its own in its `.env` (see env
  below). Below it, the project's **daily transcript backup**: on/off and the
  time.
- **Edit .env** — an **Edit .env** button in the settings **header** (the `.env`
  is shared by the Desk's Slack links, GCS archive, Firestore, … so it isn't tucked under one
  panel) opens the board's `.env` in your default text editor (`open -t`,
  macOS).
  The file is **never read by the board and never sent over HTTP** — the server
  only hands the path to the editor (it's `chmod 600`, created with a comment
  template if absent). Restart the daemon afterward (board **kill** button →
  restarts next session) for daemon-side consumers to pick up changes; note that
  a shell/launchd-exported value **overrides** the same key in `.env`.

### Processes (`/processes`)

What Keel runs on this Mac, in four parts, refreshed every 5 s:

- **Plugins**: every Keel plugin's installed versions (Claude Code's
  `installed_plugins.json`: each version and the folders it is installed for,
  amber when folders differ) and newest, from the daemon's last release check
  (`version-status.json`; a dev build makes none, so the newest stay unknown),
  the running daemon's and board's Keel version and copy (installed or a
  clone), the last update, and, folded, every other plugin Claude Code has
  installed.
- **Daemon**: running or paused for the Mac's sleep (since when), its pid and
  store, and the sleep watcher (`power-watch`: running, building, restarting or
  off, and why). It comes from `<dataDir>/daemon-status.json`
  (`src/lib/daemon-status.ts`), which the daemon rewrites on every tick and at
  once when a listener stops or recovers or the Mac sleeps or wakes; a file over
  a minute old, or one whose pid is not a running daemon, shows as stale.
- **Listeners**: each collection the daemon follows (live, connecting, paused,
  failed with its error and next try), then the board's own Firestore
  listeners, one set per open board tab (`web/lib/liveRegistry.ts`, filled by
  `/api/store/live`).
- **Processes**: the keel-board processes below, plus the sleep watcher, a
  `keel board update` in progress, whatever the daemon or the board started and
  is still running (a job's `git` or `linear` call, a backup), each under its
  parent, and the Claude sessions the daemon published for this device
  (`devices.json`), with their name and state.

The process table lists the keel-board processes running on the machine — **process name, PID, start
time, and listening port** — so a stray/duplicate instance is visible at a
glance (e.g. an old manually-started `node dist/daemon.js` left running alongside
the launchd-managed one, which makes every notification fire twice). Built from
`ps` joined to `lsof` (pid → listening TCP port); classifies the **daemon**,
this Mac's own **store** (8090), and the **board** (4317). The daemon row shows no port —
it's a file-watcher/ingester and opens no socket. If more than one **keel-board
daemon** appears, a warning banner shows: the newest is badged **kept** and the
older one(s) get a **Kill** button (a stray manual daemon is invariably the
older PID). `POST /api/processes` re-validates the pid against a live `ps` scan
and refuses to kill anything that isn't a running keel-board daemon, so it can't
terminate an arbitrary process. (The launchd-managed daemon respawns if killed,
so the kill only sticks for the stray one.)

### Message board: commands (`/commands`)

One device (the master, an agent, you) can ask another device's keel-board daemon
to do something on that Mac:

```
keel board device-run <device> <command> [<arg>] [--from <who>] [--note <why>] [--wait [<s>]] [--auto] [--app claude|codex] [--json]
keel board commands [--limit <n>] [--json]
```

`<device>` is its label (`A`, `B`), its name, its id, or `self`.

**Commands** (`src/lib/device-commands.ts`), a fixed list that is never a shell
command:

| Command | What it does on that Mac |
|---|---|
| `ping` | answers with its Keel version |
| `start-ticket <KAR-123\|URL>` | `keel start --no-launch` in the checkout, then `keel session start --dir` in the worktree it printed, with the project-manager prompt it printed |
| `new-session <dir>` | `keel session start --dir <dir>`, with no first message. `<dir>` must be the checkout or one of its live worktrees |
| `restart-session <KAR-123>` | `keel session restart <KAR-123>` |
| `backup [<unit>]` | the backup sweep now, as "Back up now" (one unit with an argument) |
| `auto <unit> on\|off` | auto-mode for a ticket or unit: the daemon writes `auto: { on, since, by: <from> }` into the unit's live state.yaml (the worktree copy) itself |
| `sync-plugins` | `keel setup sync` (one project's list with `--project`): applies the shared plugin lists now, as the daemon does by itself. An older daemon refuses it |

`start-ticket <KAR-123> --auto` (`args.auto: true`, a strict boolean, refused on any
other command) starts the ticket in auto-mode: `keel start --auto` runs with
`KEEL_AUTO_BY` set to the command's `from`, and the session opens with Remote Control.
`auto` takes `unit` and a strict boolean `on`. An older daemon refuses
both (unknown argument or command) instead of starting a ticket without auto-mode.
`start-ticket <KAR-123> --app claude|codex` (`args.app`, only on `start-ticket`, only a
known agent) hands `--app` to `keel start`, so the ticket runs in that agent; without it the
project's default applies. An older daemon refuses the unknown argument, never starts the
ticket in the wrong agent. A ticket already started in the other app is refused. `--auto` with `--app codex` works where `keel auto-ready` says the
session can reach the master; keel drops `--rc` for a Codex session itself.

**How a command runs:**
- **Posting:** `device-run` writes `deviceCommands/{uid}` with `to`, `from`
  (device and who), the command, its arguments and a note, as `queued`.
- **Taking it:** each daemon follows its own commands (`to == self`) with one
  listener. It checks each queued command, then takes it in a transaction
  (`queued` → `running`), so the command runs once.
- **Running it:** through the login shell, so the user's PATH and the Keel
  commands are there, with arguments passed as argv.
- **The outcome** is written back onto the same doc: `ok` or `failed`, a
  one-line message, the exit code and the end of the output (at most 8000
  characters).

**Other endings:**
- `refused`: an unknown command, a bad argument, or a folder outside the
  checkout.
- `expired`: still queued after 15 minutes.
- `failed` ("interrupted"): the daemon restarted while it ran.

**Waiting and cleanup:**
- `--wait` follows the doc until the command ends (default 180 s). Exit codes:
  0 ok; 1 failed, refused or expired; 3 still running when the wait ends.
- The device that ran a command deletes it after 30 days.

**Commands carry no free text.** Anyone who holds the Firestore service-account
key can write the store, and so can post commands. So a command can never give
a Claude session its first message: a new session starts with the
project-manager prompt that `keel start` derives, or with none. Any other
argument refuses the command. Keep the key file out of shared folders and
backups.

**The Commands page** lists the newest 200 commands live, from the board's
stream (the `activity` scope):
- when it was asked
- who asked, and from which device
- which device runs it
- the command and its argument
- its status and how long it took
- the outcome; a click shows the note and the output

The master uses commands to start tickets on another Mac
(`plugins/keel-master/instructions.md`). The Keel rules tell every agent to use them
instead of asking a peer session to do such errands.

### An update reloads open tabs

`/api/version` returns the board's build id (`.next/BUILD_ID`) with the
versions. Every tab already polls it every 30 s, and also when the tab comes
back into view. A tab that sees a different build id than the one it loaded
with (an update rebuilt and restarted the board) reloads itself, so no tab is
left showing the old board. While a text field has the focus it waits for the
next poll, so nothing being typed is lost.

### Errors (`/errors`)

This device's keel-board problems, from the daemon's `errors.json` (see [No timed
reads](#store-firestore-cloud)). **Open** problems come first: what failed
(a store listener or a daemon job), the last error, the number of failures since
when, and when the daemon tries again. Below them are the ones **resolved** in
the last 7 days. The header's ⚠ links here and turns red, with the count, while
any problem is open.

### Activity Log (`/activity`)

One history of everything keel-board and the master session do in the background,
newest first, from every device: with two or more devices, a **Device** column
names where each Backup, Master and Plugins row ran (also in the title row of their
dialogs). Each row has a type chip; filter chips narrow it (All · Backup ·
Briefing · Log-in/off (older runs) · Master · Plugins, with counts; `?type=backup|briefing|log|master|plugins`
in the URL). Click a row for its details. It replaces the old Backups page:
`/backups` redirects to `/activity?type=backup`.

| Type | Source | Row shows |
|---|---|---|
| **Backup** | `backup_runs` via `GET /api/backup-runs` (running / interrupted is checked on the server) | trigger (Daily, Back up now, Card backup, Worktree removal, Completed units), status, scope, files and units uploaded, uncompressed → compressed bytes, errors; *See logs* for a run this board started. The dialog lists every upload ([Run history](#transcript-backup--end-of-day)). |
| **Briefing** | `briefing_runs` (each with the `projectId` it was for; a run from before has none and is the old master project's), trigger `schedule` / `button` / `manual` | Scheduled 06:00 (the slot) / Brief me / Manual, status, items added and updated, where Slack was read up to, the master's summary or the error, duration |
| **Log-in / Log-off** | `briefing_runs`, trigger `log-in` / `log-off` | older runs only: log-in and log-off are stashed since 0.14.0, so no new ones appear |
| **Master** | `master_events` | the daemon starting the master or hard-restarting it (why, and how the command exited), and each request sent to it — the daemon's schedule and catch-up requests, the board's Brief me now / Restart master, the stop request — written or *dropped* (one of that kind was already waiting). Each event carries the `projectId` whose master it was |
| **Plugins** (keel 2.55.5) | `master_events`, kind `plugins` | what changed in a project's plugins on that Mac (`added keel-browser`), one row per Mac, whoever applied it (the daemon, the board's Add or Remove, a launcher), or a shared list that failed to apply there and why. The daemon compares `keelPluginsApplied` with `<dataDir>/plugins-applied-seen.json`; its first look only notes the lists. Plugins from GitHub (`externalPlugins`) aren't recorded |

Master rows show for the **selected project** (an event with no `projectId`, from before one master per project, shows under every project); Backup, Briefing and Plugins rows list every project, with a Project column (a Briefing row shows its run's project). Briefing runs and master events are live through the shared store
subscription; backup rows re-read when `backup_runs` changes and every 30 s
(a run whose process died turns *interrupted* without a write). A briefing
run with no end two hours on shows as *interrupted*; a start/restart whose
exit the daemon never saw (it restarted meanwhile) shows *No result* after 15
min — `<dataDir>/master/<projectId>/launch.log` has its output.

### GCS archive on removal

Opt-in archival of a project's conversation for later analysis. Enable it in
Settings **and** provide a dedicated GCS service-account via
the board's `.env` (independent of any Firestore creds). The switch and
the bucket are shared by every device; the credentials are not, so **each
device needs its own** in its own `.env`:

```
GCS_BUCKET=my-ks-flow-archives          # or set the bucket in Settings
GCS_CREDENTIALS=/path/to/sa.json        # OR the client-email/private-key pair:
GCS_CLIENT_EMAIL=svc@project.iam.gserviceaccount.com
GCS_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----\n"
GCS_PROJECT_ID=my-gcp-project           # optional (falls back to the SA's)
```

When enabled, removing a worktree archives it first, then runs your
remove command. It goes through the same uploader as everything else (see
**Transcript backup** below), so it writes:

- one object per session file ← `~/.claude/projects/<encoded-worktree>/` (all
  session JSONL + `subagents/*.jsonl`), under `<identifier>/transcript/`.
- `workflow.tar.zst` ← that unit's own `workflow/<user>/<slug|tickets/id>/`
  folder (`state.yaml` + `resources/`).

Session files are compressed individually with `zstd -19` (~5x on JSONL);
the workflow folder is `tar -cf - … | zstd -19 -T0`. Read one back with
`zstd -dc <file>.jsonl.zst` or, for the workflow,
`zstd -dc workflow.tar.zst | tar -xf -`.

**Abort-on-failure:** if archiving is enabled but fails (missing `zstd`, bad
creds/bucket, network), the removal is **aborted** — the worktree is never
deleted un-archived. Fix the config (or disable archiving) and retry.

**Completed work:** `keel board backfill-archive` (alias for `backup --completed`)
covers units whose worktree has already been removed — their state.yaml is in the
main checkout's `workflow/` tree and their transcript dir survives under
`~/.claude/projects/` after `git worktree remove`. Re-runnable and incremental:
the backup index means it uploads only what is missing, `--force` re-uploads
everything, `--dry-run` previews.

### Transcript backup · end of day

Claude Code prunes `~/.claude/projects/**/*.jsonl` at **30 days**. A session you
park and come back to a month later has therefore lost its transcript, and
`--resume` finds nothing. The GCS archive above only fires on **Remove**, i.e.
only for work you were already finished with — the opposite case. This sweep
covers it.

Once a day (default **23:45** local) the daemon backs up every session transcript
that changed in the last 24h, for every unit reachable through a **live git
worktree** of the tracked project on this device. Each device sweeps only its
own cards, on its own schedule. It runs as a child process, and catches up on
wake or after a restart if a day was missed, so a Mac asleep through the window
does not silently skip a day.

**Run history (board → Activity Log, Backup rows).** Every real sweep — the daily one, the
board's buttons, a worktree removal, a run by hand — is one record in the store
(`backupRuns`): when it
started, what started it, its outcome, how many units it checked and how many
were already current (nothing to upload, no errors), and per unit every object
it uploaded — each with its uncompressed and uploaded (zstd) size, totalled per
run — and every error. It is written as the run starts and completed as
it ends, so a run that died mid-way still shows, as *interrupted*. The
[Activity Log](#activity-log-activity) lists the runs as **Backup** rows;
clicking one opens what it uploaded. The daemon's once-a-day
check reads the newest finished run **of this device** to decide whether
today's sweep has happened, so one device's sweep never stands in for
another's. Each run and each unit's index entry carries its `deviceId`. Status, reindex and dry runs upload nothing and are not recorded.

**The store is required.** The backup index (below) lives in the store too, so a
sweep refuses to run when the store can't be reached rather than re-uploading every
unit it can no longer see as backed up. A local store runs with the daemon. The one
exception is a `--force` run (a worktree removal): it ignores the index anyway,
and failing it would block the worktree's deletion; it goes ahead unrecorded.

**One object per session file, not a tarball:**

```
gs://<bucket>/<prefix>/<identifier>/transcript/<sessionId>.jsonl.zst
gs://<bucket>/<prefix>/<identifier>/transcript/subagents/<id>.jsonl.zst
gs://<bucket>/<prefix>/<identifier>/codex/<YYYY>/<MM>/<DD>/rollout-….jsonl.zst
gs://<bucket>/<prefix>/<identifier>/workflow.tar.zst
gs://<bucket>/<prefix>/<identifier>/time-log.jsonl.zst
```

`time-log.jsonl.zst` is the unit's time log: the keel plugin's
`~/.keel/time/<identifier>.jsonl`, the events its `time-log.sh` hook
records, which `keel time` turns into time spent (see the keel scripts README). It
goes up whenever it changed, on its own: every turn grows it, and it does not
wait for a session file to trigger the unit.

Two copies of one log are **merged, never replaced** (`src/lib/time-log-merge.ts`:
every line once, ordered by `ts`). The sweep uploads the union of the local log
and the bucket's copy, so a fresh local log — a short session on a new machine,
before any restore — cannot overwrite the full history in the bucket. A restore
writes the cloud copy when there is no local log, and otherwise appends the
cloud events the local one lacks (appends, so an event the hook writes at that
moment is not lost). Because every backup uploads the union, the cloud copy
already holds each backed-up local event, so replacing the local log could only
drop events logged since the last backup — the Restore dialog therefore offers no
choice. `--overwrite-time-log` on the CLI remains as an escape hatch for a
corrupted local log.

This layout is the whole point, not an implementation detail. Re-tarring the
transcript *directory* would eventually destroy the thing being protected: once
local pruning has removed an old session, the new tarball is built from a tree
that has **lost** that file and overwrites a good cloud copy with a lesser one —
silently, and precisely for the long-lived units worth keeping. Per-file objects
make that impossible (pruning locally never deletes from the bucket) and make the
sweep incremental: only the file that grew is compressed and uploaded, so nothing
is downloaded or rewritten. Compression is `zstd -19` (~5x on JSONL; measured
391,483 B → 76,921 B on a real session, restored byte-identical).

A unit is keyed by the **identifier out of its own `state.yaml`** — the one whose
`worktree_dir` points back at that worktree. `workflow/` is gitignored, but
`create-worktree` copies the main checkout's into each new worktree, so every
worktree carries every unit's `state.yaml`; taking the first one found made five
unrelated worktrees share one object prefix. Ticket units live at
`workflow/<user>/tickets/<id>/`, project units at `workflow/<user>/<slug>/`, so
the tree is walked rather than globbed at a fixed depth. Keying this way matches
the removal path, so both write under the same per-unit prefix.

**The trigger and the action are different, deliberately.** The trigger is a
session file that differs from the backup index — a lone `state.yaml` touch does
nothing, since `state.yaml` changes are made from inside a session, whose file
changes with them. That matters, because `workflow/` is gitignored: the
`workflow.tar.zst` refreshed then is its only copy off this machine. The
action is to back up **the whole worktree**: every session file not already in
the bucket, plus a refreshed `workflow.tar.zst`.

Scoping the *action* to the change window loses data, and did during development:
`KAR-12770` had 17 local sessions and exactly **one** in the bucket. The other 16
were older than the window, so they were skipped — and a finished session never
changes again, so they would never have been uploaded at all. They would simply
have reached 30 days and been pruned. `--since-hours` therefore narrows only the
trigger (a cheap "did anything happen lately" filter); it never limits which
files go up. The default is no window: visit every unit, upload whatever is
missing.

Transcript and workflow always travel together, so a restore hands back a
conversation and the workflow state that went with it.

**One uploader, several ways to choose targets.** `sweep()` is the only thing
that writes to the bucket; the daily run, both manual buttons, the worktree
removal hook, and the completed-work backfill all differ only in which targets
they hand it. The removal hook used to write a whole-directory
`transcript.tar.zst` through a second code path — which the board's Restore could
not read, leaving 35 archived units unrestorable — and the backfill wrote a third
variant. Both are gone; `keel board archive` and `keel board backfill-archive` remain
as aliases. Legacy tarballs already in the bucket stay usable: restore falls back
to unpacking one when a unit has no per-file objects.

**Restore.** The board shows local transcripts first. When the bucket holds
sessions this machine no longer does, the card grows an amber `⤓ restore N`
badge; clicking it fills in **only the missing** sessions — a transcript on disk
may be the live one Claude Code is appending to, so local always wins unless you
pass `--overwrite` on the CLI. Restore returns the **conversation, not the
worktree**: if the worktree is gone, the encoded transcript path matches no live
directory and `--resume` will not list the session until that worktree exists
again.

Clicking the badge opens a confirmation dialog with one opt-in:

- **Also restore the workflow folder** (`--workflow`) — unpacks `workflow.tar.zst`
  into the unit's folder under the live worktree's `workflow/`, or the main
  checkout's when the worktree is gone. The folder's path comes from a
  `state.yaml` already naming the unit, else from the archived `state.yaml`'s
  type and the only `workflow/<user>/` folder there. Missing files only; files
  on disk are kept unless `--overwrite`. Some removal-time archives hold the
  worktree's **whole** `workflow/` tree (the hook fell back to it for units whose
  `state.yaml` had no `worktree_dir`; it now finds the unit's folder by
  identifier, else the main checkout's copy, else archives no workflow). Restore
  takes just the unit's own folder out of such an archive and puts it back at
  the same path.

The time log is always merged (see above).

Outside the board, the same switch drives two of keel's terminal tools:
`keel board backup-enabled` exits 0 when `gcsArchive.enabled` is on, and then
`keel worktree remove` backs a worktree up before removing it (skipped when the
board's Remove already did — it sets `KEEL_BOARD_BACKED_UP=1`), and `keel start`
offers to restore a reopened ticket's missing sessions and workflow files: the
workflow folder before it writes `state.yaml` (`--workflow-only --workflow-dir`),
so the backed-up one is refreshed rather than shadowed, and the sessions and time
log once the worktree exists (one `Restore?` answer covers both).

Restored files keep their original mtime (from the object's source stamp, or
the tarball), so the next sweep sees them as already backed up rather than
re-uploading them. Old-format units (`transcript.tar.zst` only) get the same
time-log and workflow handling as per-file ones.

Done tickets are the ones old enough to have been pruned. Their cards in the
**Done** column carry the same `☁ backup` / `⤓ restore N` pair, and a Done card
whose worktree is gone (behind **show removed**) carries the restore alone — the
sweep only backs up live worktrees. The restore CLI resolves where a
unit's transcripts belong exactly as the status does (live worktree, then the
completed-unit record, then the location stamped on its objects, then the backup
index), so a badge the board shows is one the restore can act on.

**Manual triggers.** The header `☁` backs up everything changed in the last 24h
without waiting for the schedule (useful before shutting down, or before leaving
a session for a month). Each card's `☁` backs up that one unit.

Both stream their output into a log panel along the bottom, as the worktree Remove
action does — a backup spends real time in zstd and in the upload, and a button
with no feedback is indistinguishable from a broken one (a no-op click looked
exactly like a failure during development).

**Action streams** (`web/components/StreamPanel.tsx`). Every long-running action
is a *stream* under a key it chooses — `backup:all`, `backup:<id>`,
`restore:<id>`, `remove:<id>` (`web/lib/backupStreams.ts` holds the backup
ones) — with its own panel, side by side along the bottom (the first at the
right edge, each newer one to its left; when they don't fit, the row scrolls
sideways and a new panel is scrolled into view), so two actions at once each
keep their own output and outcome. The provider sits in the root layout
(`web/app/providers.tsx`), so a stream outlives a page change: start a backup on
the board, open the Activity Log, and it is still streaming there. A panel's ✕ only
hides it; `<SeeLogs streamKey=…>`, rendered beside the button that started the
action, brings it back (pulsing while it runs). *clear* forgets a finished
stream. Each button is disabled by its own stream (`useStreams().anyRunning`),
not by one board-wide flag. A backup stream also answers to its run's id — the
CLI prints `run <uid> started` — so the Activity Log's Backup row for that run shows
See logs too. Routes emit the `{ type: 'stdout' | 'stderr' | 'exit' }` line
protocol via `web/lib/streamproc.ts`.

**Settings** (per project: `projectSettings[<projectId>].transcriptBackup`, else the top-level block; alongside `gcsArchive`):

```json
"transcriptBackup": { "enabled": true, "hour": 23, "minute": 45, "sinceHours": 0 }
```

Defaults to on — the feature is already gated behind the opt-in
`gcsArchive.enabled`, so if archiving is configured, transcripts get kept.


<a id="codexs-session-files"></a>
**Codex's session files** go up and come back with the same runs, buttons and questions as Claude Code's.
- **Which ones:** the `rollout-*.jsonl` files (`~/.codex/sessions` and `archived_sessions`) of the sessions that began in the unit's worktree, from their first line, and of their subagents. A file already in the unit's bucket folder counts too, so a session restored from a Mac with other paths is still backed up when it goes on.
- **Copied whole, never changed.** Codex goes on with a file that is only put back in `sessions/<YYYY>/<MM>/<DD>/`; its database needs nothing (checked with Codex 0.179.0, and by `npm run test:codex` in keel). It can miss in Codex's session list on a Mac where Codex never ran; `codex resume <id>` works there.
- **Files on the Mac win,** archived ones and ones Codex compressed (`.jsonl.zst`, a setting it has off) included. Without Codex on the Mac (`~/.codex`), its files count as not missing and stay in the bucket.
- **Why:** no sign was found that Codex deletes old sessions itself. This is for a lost Mac, a ticket that moves to another one, and a session deleted by hand.
- **A folder of its own** (`codex/`), and a field of its own in the index (`codexSessions`), because a keel-board from before 0.48.0 would restore everything under `transcript/` into Claude Code's folder. It ignores this one.
- **Limits:** a restored session has no name in Codex's list until Keel names it again at your next message; and a file whose first line can't be read (a new format) isn't matched to a unit, so it isn't uploaded.

### What "changed" means, and losing the index

Change detection is per file, never by counting: `size` and `floor(mtimeMs)` are
compared against what was last uploaded. Appending to a JSONL moves both, so a
live session is always caught. (A rewrite that preserved byte length *and* mtime
would slip through; nothing in Claude Code does that, and hashing every session
each sweep would cost far more than it buys.)

Those numbers are the **local** file's. Nothing reads a modified time back from
GCS — an object's `updated` is when it was uploaded and its `size` is the
*compressed* size, so neither can be compared with a file on disk.

Bookkeeping therefore lives in three places, most convenient first:

1. **The backup index** in the store (`backupUnits`): one doc per unit, the size/mtime/object of each
   session file it uploaded, its workflow and its time log. It used to be
   `archive-index.json` in the board's data folder; the first sweep after the move
   imports that file and renames it `archive-index.json.imported`.
2. **`<identifier>/manifest.json`** in the bucket, written by the sweep that
   uploaded the data: the same record, but travelling *with* the unit rather than
   in one machine-wide file, and readable straight from the GCS console.
3. **Custom object metadata** — `srcSize`, `srcMtimeMs`, `srcWorktree`,
   `srcTranscriptDir` — stamped on each session object, so even a unit with no
   manifest can be reconstructed from a listing.

So no, losing the index is not fatal: `keel board backup --reindex` rebuilds it in
the store from the bucket. It prefers a manifest, falls back to object metadata, and resolves
"where do these transcripts belong" from a live worktree, else the completed-unit
record in the main checkout's `workflow/` tree, else the stamped location. On the
first real bucket that recovered **40 of 40 units, 0 skipped** — including units
whose worktree had already been removed. Objects predating the stamping carry no
source size/mtime, so they re-upload once, which is the safe direction.

### Migrating legacy archives

Units archived by the old removal hook hold a single `<id>/transcript.tar.zst`.
Restore can read those, so nothing is broken, but they cannot be updated
incrementally and carry no manifest or source stamps.

```bash
keel board migrate-archives --dry-run          # the plan; inspects no contents
keel board migrate-archives                    # safety-copy, then convert
keel board migrate-archives --unit KAR-1234    # one unit
keel board migrate-archives --delete-legacy    # also drop the old tarball
```

**Every object under a unit's prefix is server-side copied to
`_legacy-backup/<timestamp>/…` before anything is written** — no download, no
egress, and the original bytes stay addressable if a conversion goes wrong. Pass
`--backup-prefix` to choose where, `--skip-backup` to opt out (don't).

Conversion only ADDS objects; the tarball survives unless `--delete-legacy`, so a
half-finished unit is simply finished by re-running. Units that already have
per-file objects are skipped unless `--force`.

`tar` preserves each file's mtime, so a converted object's source stamp matches
what a local sweep would compute — the result is indistinguishable from a normal
upload and will not re-upload on the next run. The unit's transcript dir comes
from a live worktree, else the completed-unit record in the main checkout's
`workflow/` tree; without either, the manifest is written without one and a
restore will need the worktree recreated first.

Delete the `_legacy-backup/` prefix once you are satisfied.

### Done column

Finished work — Linear status done / merged / closed / canceled, or Linear's
`completed`/`canceled` state type — leaves its phase column for the last column
of its lane, **Done**, whatever phase it reached. It is the same card as
everywhere else: status ribbon, links, Inbox threads and the **NEEDS YOU** sash,
backup/restore, reminders and **Remove**. Newest activity first.

By default the column holds only Done work **whose git worktree still exists**
— cleanup candidates. Tick **show removed** in the header to add Done work whose
worktree is already gone: those cards are dimmed and offer only Restore, since
there is no worktree left to act on. A [forgotten device](#several-devices)'s
cards join them here, whatever their phase.

A Done ticket with a live worktree is still read from Linear every 3 minutes, so
reopening it moves its card back to its phase column.

### Removing a worktree

Every card with a live worktree on this device has a **Remove** button
(another device's card has none: remove it on that device). On a card outside the
Done column the confirmation adds a red warning that the ticket is still open
and unpushed commits go with the branch if your command deletes it.

0. **Confirm.** A dialog names the worktree, says whether it is backed up first, and shows the exact command it will
   run (placeholders filled in). Esc, the backdrop or Cancel back out.
1. **Live-session gate.** Before doing anything it checks (via `lsof`, by working
   directory) whether any live process sits in the worktree — an open shell or a
   Claude Code session (`node`, classified via `ps`). If so, it asks you to
   confirm; **Kill sessions & remove** then SIGTERM→SIGKILLs those processes
   (this ends the Claude session and its terminal) before continuing. If a
   process can't be killed, the remove is aborted.
2. **Archives to GCS (if enabled).** With the GCS archive enabled (see above),
   the transcript + workflow archives are built and uploaded first; a failure
   here **aborts** the removal so nothing is deleted un-archived.
3. **Runs your command.** The configured removal command (see Settings) runs via
   `zsh`, with `~/.zprofile` and `~/.zshrc` sourced first and the command itself
   `eval`'d — so your PATH, aliases, and shell functions resolve just like in a
   terminal. Placeholders `{{path}}` / `{{identifier}}` / `{{title}}` are
   substituted (also exposed as `$KEEL_WORKTREE` / `$KEEL_IDENTIFIER` / `$KEEL_TITLE`),
   and `{{path}}` is that card's worktree.
4. **Streams output.** stdout/stderr stream live into that worktree's own
   log panel along the bottom (hide it, and See logs beside Remove brings it back); on
   success the board refreshes and the card goes (or, with **show removed** on,
   dims), on failure the error stays in the panel.

> The removal command is arbitrary shell authored by you and run on localhost —
> a single-user trust boundary. If no command is set, Remove prompts you to set
> one in Settings.

## Plannotator Inbox

Agents can ask in the [Plannotator Inbox](https://docs.plannotator.ai/open-source/inbox) instead of the terminal, so a session waiting there looks idle in its window. The daemon reads the Inbox's files and puts each card's open threads on the card (the **NEEDS YOU** sash and thread rows, under **Cards**), makes the card wait on you, and sends a notice. Read-only: the daemon never writes to the Inbox or calls it, except the health check.

- **Where.** `$PLANNOTATOR_DATA_DIR`, else `~/.plannotator`, else `$XDG_DATA_HOME/plannotator` (the Inbox's own order), then `inbox/projects/<key>/`. Only the project whose `root` is this board's repository is read. `src/lib/inbox.ts` holds the reader, with tests in `src/lib/inbox.spec.ts` (`npm test` in `src/`).
- **Format.** `project.json`, `messages.jsonl` and `questions.jsonl` (questions **and** action items) are append-only logs of `{v, seq, at, kind, id, record}` lines, each a full snapshot: per `kind:id` the highest `seq` wins. The format is the Inbox's own, not a published one (plannotator 0.28.x, `packages/shared/inbox/store.ts`); it only adds fields. A line with `v` other than 1 is skipped and logged once, any line that doesn't parse is skipped, and annotations and Board cards are not read.
- **Changes.** Each file is read from where the last read stopped. A crash's half-written line waits until the Inbox ends it. Deleting a thread rewrites the files (new inode, shorter), so that project is read again from the start; deleting a project removes its folder, and its threads leave the cards.
- **What waits on you.** A question's state is worked out the way the Inbox does it (`inboxQuestionState`): replaced, closed by archiving (questions asked before the archive line) or Mark read, else **open** (no answer), **picked** (answered in the Inbox, not sent) or sent. An open question, an open action item, or a picked answer (it still has to be sent) waits on you. An answer whose reply line never landed counts as picked.
- **Which card.** By session id only (Claude Code's or Codex's): a question shows on the card whose `sessionIds` hold its `asked_by_agent_id`, an unseen message the card whose sessions hold its `author.session`. A thread another session replied into shows each card only its own part. A message's `base_path` (the folder it was sent from) is not used, since any session can name any folder; the Inbox project's `root` is the main checkout, so it can't place a thread either.
- **No guard on Inbox calls.** keel-board does not police what a session does in the Inbox: any session can send with any `project_path` and archive (`resolve_message`) any thread. A `PreToolUse` command hook (`scripts/inbox-guard.mjs`) that refused a send naming another checkout, and an archive of a thread the session never wrote in, was removed on 2026-10-31 because it could not work: the `plannotator_inbox` tool Claude Code sessions use is registered by the plannotator mod in-process (`$.tool.register`) and answered in its `tool.call` hook without `next(e)` (plannotator's `apps/hook/hooks/mod/register.ts`: "No other hook or core runs for it"), so Claude Code never reaches its pre-tool step, where plugin `PreToolUse` hooks run. Checked on 2.1.316: the hook was listed in `/hooks`, yet a probe line at the top of the script never ran across three calls, before and after `/reload-plugins`. The same mechanism skips the permission flow for a mod's own tool (anthropics/claude-code#104217). A working guard would need a keel-board mod that answers `tool.call` for that tool before plannotator does (untested: depends on the order mods run in), or an ownership check in plannotator itself.
- **Limits.** The session id is what keeps a card honest, and it's reliable for messages sent through Claude Code's in-process `plannotator_inbox` tool, which stamps the real session id and takes no `agent_session` argument. The Inbox's stdio server (`plannotator inbox mcp`, which fills `agent_session` only when the caller leaves it out and trusts `PLANNOTATOR_SESSION_TAG`) and its HTTP API (with the token from `inbox.json`) accept any session id. Plannotator can't be changed, so an agent that goes around the tool can still post as another session.
- **Waiting.** A card with something waiting gets `waiting: { tool: 'Inbox', since }` (the oldest waiting question), unless it already waits on something older.
- **Notice.** When a question or action item newly waits, one notice per card: title the ticket, subtitle *Claude asked you in the Inbox* (*Stopped on you — …* when the agent stopped), body the question (`+N more`). What was already open when the daemon starts is not announced. Same switches as the rest: the reminders master switch and the card's Pause.
- **Links.** `<url>#thread=<root id>&msg=<message id>` (the first waiting message), where `url` comes from `inbox.json` read every tick, since the Inbox's port changes when it restarts. The daemon reads `url`, `port` and `serverSession` only, never the token. `GET /api/inbox/health` decides `inboxRunning`; when the Inbox is closed the links say so (`plannotator inbox` starts it).
- **Another Mac's card.** Each Inbox listens only on its own Mac, so another device's card had no Inbox link. With Plannotator's linked machines, two Inboxes are linked once over Tailscale (`plannotator inbox link`; `keel doctor` guides it), and each window shows both Macs' threads; a `#thread=<id>` link to the other Mac's thread opens there too.
  - **What each daemon publishes:** its Inbox's id and the ids linked with it, as `devices/{id}.inboxId` and `inboxLinks`. It reads them from `inbox/machines.json`: the ids only, never a link's token.
  - **After a reboot** the Inbox takes its own Tailscale mappings back (Plannotator 0.29.3 or newer). If it still says "Another tailscale serve mapping already uses port …": `tailscale serve --https=<port> off`, then `plannotator inbox restart`.
- **The chips:** an "Inbox ↗" chip, beside Slack and PR whenever the card has Inbox threads, opens the first thread that waits on you, else the newest. "⏳ waiting: Inbox" opens that thread too. Both follow the same rule as the sash, below.
  - **The card:** when the viewing device's `inboxLinks` holds the owner's `inboxId`, the sash and the thread rows open the viewing device's own Inbox at that thread ("Inbox ↗ · B"). Otherwise they stay plain rows that say to open the Inbox on the owner, or to link the two Inboxes.

## Notifications

Three of the board's hooks (in keel's `hooks.json`) fire a `terminal-notifier` notification the moment a session in the tracked project blocks: the two blocking tools (`AskUserQuestion`, `ExitPlanMode`) and the two blocking hook events (`PermissionRequest`, `Elicitation`). These are daemon-independent and throttled per session.

**Codex sessions** get the same notices, with Codex's name in them: keel's one Codex hook (`keel hook event`) runs these scripts with `KEEL_APP=codex` for a permission request, a question asked with one of Codex's own tools (`request_user_input`, `request_user_input_async`), a turn that ends in plan mode, a turn's end and the session's end. A question written in the chat gives no notice, and Codex has no event for an MCP server asking for input. The daemon matches a Codex session to its card by its folder; the card shows the wait too, from keel's own record of it ("Codex sessions on the card"). A Codex session's start also runs `scripts/bootstrap.sh`, with `KEEL_BOARD_IF_DOWN=1`: a daemon that is loaded is left alone, and only the version line is shown.

**Rich content & layout.** A notice's **title** is the short work-unit identifier (ticket → **`KAR-1234`**; project → its slug; else **`keel-board`**), its **subtitle** is the status phrase (*Claude is waiting on you*, *needs permission to continue*, …), and the **message body** carries the long ticket/project title. macOS truncates the title and subtitle to a single line but **wraps the body**, so the descriptive text lives there to avoid `…`-truncation (there is no terminal-notifier wrap flag — this layout is the wrap). Hooks resolve the unit from their cwd via `scripts/notify-context.mjs` (a zero-dep node reader that picks the workflow `state.yaml` whose `worktree_dir` matches the repo); the daemon matches the session to a unit by worktree.

**Delivery.** `terminal-notifier` is invoked **without `-sender`** — that masquerade hangs forever for terminals that aren't registered macOS notification clients (e.g. Ghostty), and there's no reliable way to brand a notice as an arbitrary terminal from an out-of-band process. `-closeLabel "OK"` relabels the close button; the system-added action button can't be removed (harmless — it has no action). Notices appear under terminal-notifier's own identity.

**Make them persist.** macOS notifications auto-dismiss (~5s banner) unless the app's style is **Alerts** — a per-app System Settings choice, not an API. To keep notices until you dismiss them: **System Settings → Notifications → terminal-notifier → Alert style: Alerts**. The Reminders settings panel has an **Open Notification Settings** button (`/api/open-notification-settings`) that deep-links there.

**Silent but everything looks fine? Check Focus first.** If `events.jsonl` is still appending, the daemon is alive, and units match — yet no notices appear — it's almost always macOS **Focus / Do Not Disturb** suppressing the banner, not keel-board. Tell-tale: a manual `terminal-notifier … -group X` prints `* Removing previously sent notification…` (proof it *posted* to Notification Center) but no banner shows. Fix per-Focus (not the Notifications pane): **System Settings → Focus → \<active Focus\> → Allowed Notifications** → add terminal-notifier to "Allow Notifications From" (or ensure it's not silenced), or turn the Focus off. Don't debug the daemon until a manual terminal-notifier banner is confirmed visible.

## Reminders

Enabled by default; toggle + tune in `/settings`. **Enable reminders** is the master switch — turning it off silences **everything**: stop-nudges and per-card custom reminders. Reminder records live in the DB (`reminders` collection); the board's server writes them and the daemon (its `reminders` job on the one clock — every 30s, no OS scheduling) fires the notifications. "Remind on OS wake" is detected by a timer-gap on the daemon's tick, so no per-reminder OS jobs.

- **Stop-nudge (auto).** When a session stops (end of turn → idle), the `Stop` hook records the event and the **daemon owns all notices** (the hook fires none): the first notice waits until the session has been **quiet for the debounce window** (default **60s**), then it repeats every **N min** (default 5) until the session **resumes**, **ends** (`SessionEnd`), or hits the **cap** (default 12 nudges). "Quiet" spans the session transcript, its worktree siblings, **and its teammates' subagent transcripts** (`<session>/subagents/*.jsonl`) — so a notice never misfires at a main-turn boundary while background teammates are still working. The gate is *time-since-last-activity* (not a stop-timestamp comparison), which sidesteps the `Stop` event's whole-second timestamp vs the transcript's millisecond timestamps. The daemon only nudges a session that **matches a tracked ticket/project** — an ad-hoc / main-checkout session (no work-unit) is silent rather than firing a generic notice — and it **drops the nudge once the work-unit is complete** (its terminal phase `implementation` COMPLETED, or a closed Linear status: Done / Canceled / Merged / Duplicate). Across a **daemon restart** the `events.jsonl` read offset is persisted (in `checkpoints.json`), so already-consumed Stops aren't replayed/duplicated; instead, startup **reconstructs** the nudge for any session still waiting (its last lifecycle event is a `Stop`, within maxAge — resumed/ended sessions stay quiet). To avoid an N-notice burst, those first post-restart notices are consolidated into **one grouped notice** (*"N sessions waiting on you"* with the identifiers in the body; a lone session gets its normal rich notice), after which each session resumes individual nudges. Each card shows an **▶ active / ⏸ paused** control — **Pause** mutes **all** of that card's notices (the stop-nudge **and** its per-card custom reminders, even a lapsed one) and hides the red overdue glow; it **auto-returns to Active** when the session resumes.
- **Per-card custom reminder (manual).** The **⏰** control on a card sets a reminder — relative (`30m` / `2h` / `1d`) or an absolute datetime — with an optional note. It fires at due time, then **re-nags once a day** (and on OS-wake / daemon-start) until you stop it — **clear** it (✕), **reschedule** it (edit the due date — that's the snooze), or turn the master switch off. 

Settings (per project): **Enable reminders**, **idle debounce (sec)**, **stop-nudge interval (min)**, **max nudges (cap)** — `meta/settings.projectSettings[<projectId>].reminders` (a session follows its card's project), mirrored into each device's `board-settings.json` (read by the hooks and the daemon; changes apply without a restart).

**Every device notifies.** A reminder's "already notified today" is kept per device in `<dataDir>/reminders-fired.json` (`{uid: {firedAt, dueAt}}`), not in the shared reminder doc, so one device firing it doesn't silence the others; a changed due time re-arms it. Stop-nudges come from the session's own device only, since its hooks write the events. The panel also has the **Open Notification Settings** button (Alerts setup, above).

### Overdue glow

Any card with a reminder whose due time has **passed** gets a **red travelling-border glow** — the same animated ring as an active session, in red (`.overdue-glow` in `globals.css`). When a session card is **both** active and overdue, the **indigo active glow wins** (an in-progress session is the more useful signal). A **paused** session card shows **no** red glow (pause silences its visual cue too). It's a live, clock-driven UI cue (self-updates on the shared `useNow` tick) and applies to session **work-unit cards** (their per-card custom reminders). Clearing or rescheduling the reminder removes the glow.

**Requires `terminal-notifier`** (same as the other notifications). When reminders are enabled, `/settings` preflights it (`/api/reminders-preflight`) and offers an **Install** button (`brew install terminal-notifier`); the daemon also logs a one-line warning at startup if it's missing. Without it, every notification is a silent no-op.

> Notifications only fire for sessions **in the tracked project**. The data dir (`<dataDir>` in this file) is one per Mac, `~/.keel/plugins/keel/data/board`, the same for hooks, daemon and board however Keel was loaded. In that layout `.env` and `board-settings.json` are beside it in `../config/`, `device.json` is in `~/.keel/config/`, and `<dataDir>/master/` is `~/.keel/plugins/keel-master/data/`. Set **`KEEL_BOARD_DATA`** to use another folder, with everything in it. `src/lib/keel-home.mjs` and `scripts/keel-home.sh` know these paths.

## Desk (`/desk`)

One page for what needs you. It replaces the Briefing, Daily log and Notes pages (`/briefing`, `/daily` and `/notes` redirect to `/desk`). Every entry is a Briefing item. It shows on every project, filtered to the selected one.

- **Slack or Typed:** a card with a Slack `source` is tagged **Slack** (the master's pass, or a Slack link you paste); one without is tagged **Typed** (made on the board with **+ Add**, id `typed:<uuid>`, `createdBy: 'you'`). A typed item has text and an optional due time; with no due time it is an FYI (Worth knowing, never past warm). Typed items can be edited; Slack items stay as the master wrote them. There are no personal items.
- **+ Add a Slack link** works only where Settings → Briefing is on and the project's profile names `slack` in its sources. The server reads the message with `conversations.history` (or `conversations.replies` for a thread link; `/api/desk/slack`, names through `/api/desk/slack/names`, cached in `slack_names`). It needs the history read scope of the link's channel type. A thread that already has a card gets the link as evidence, not a second card.
- **Which projects use Slack:** each daemon writes its followed projects' profile `sources` into `projects/<id>.sources` (through keel's `project-context`, refreshed every 5 minutes); the board reads them. They depend on what each Mac has installed, so only the project's master device changes a row that has them.
- **Notes are gone:** no Notes page, no Settings → Notes, no note reminders. Old notes stay in the store. `scripts/one-off/notes-to-desk.ts --project <id> [--dry-run]` (run once by hand, outside Claude's sandbox, after both Macs run 0.14.0) turns non-personal, non-Trash notes into items (Slack notes → Slack items, one per thread; plain notes → typed; archived → archived, resolution done) and gives existing items without a `projectId` the named project. It only adds. Personal notes and Trash stay hidden.
- **No Daily log:** log-in and log-off are stashed in keel-master, so no new daily logs are written. Existing ones stay in the store untouched.

The master's Slack pass, below, is the Briefing part of Desk.

### Briefing (the Slack pass)

A master Claude session (the `keel-master` plugin, started by `keel master start`) reads Slack every six hours and puts what needs you on the board with a due time. The full design and the contract between the parts is `docs/briefing.md`. **Off by default**: turn it on under `/settings` → **Briefing**; it then runs for each project whose profile names at least one source (each run reads only the sources it has a step for: Slack today). Settings → Briefing is one set (times, names) for the whole board.

- **What it reads:** your DMs (group DMs too), your @mentions, your name written anywhere (Settings → Briefing → names), and your own messages (to spot promises and replies). No channel is read in full.
- **Items:** an *ask* (someone wants something from you), a *promise* (you said you'd do something), or *FYI* (a mention or DM that asks nothing). Each stores the exact message link and, for a thread reply, the thread's first message link. Items from one thread show as one card.
- **Due times:** a deadline in the message as is; a promise as said ("by EOD" 19:00, "tomorrow" 12:00 the next working day); DM +4h; mention +24h; FYI +24h. Something arriving on a weekend starts its clock Monday 09:00, and a due time landing on a weekend moves to Monday at the same time (never a deadline from the message or one you set). Senders on the half-time list get half the time. Change any due time on the card; every change is kept, and pushing one later counts as "pushed N×".
- **Escalation:** calm (under 50% of the time used), warm (50–80%), hot (80–100%, one notice), overdue (full red, one notice, then a reminder at each scheduled run). FYI never passes warm. Several notices owed at once become one summary. The reminders switch mutes them, and pausing a card mutes items linked to its ticket. The daemon keeps what it sent in its own `<dataDir>/master/notices.json` and never writes an item, so it can't undo an archive or a due change.
- **Only you archive.** Nothing closes on its own, a reply doesn't close an ask, and the master can only attach "looks done" evidence. Archive asks Done / Not mine / Won't do and an optional note.
- **The page:** (Desk) Next up, then Overdue, Hot, Quick replies, Due today, Later, and Worth knowing (folded); nearest due first in each, except Overdue, which shows the most recently due first (Next up is its top card). The sidebar has the selected project's **master card** (on every project, not only one), the session roll call and today's counts. The card shows the project's master (status, where it runs, session, start, and where Briefing applies the last and next run) with **Brief me now** (only where Briefing applies to the project: Briefing on and at least one profile source; disabled while no master runs), **Restart master**, a **Stop / Start** switch (**Stop** asks to confirm and writes `stopped: true`; **Start** while stopped writes `stopped: false`, and while the master is down asks the daemon to launch it right away, Briefing on or off) and Open in Claude. A project with no master shows "No master — pick a device in Settings → Masters". One viewer window per project, opened by `keel master start --project <id>` when none is open, always shows it and reattaches after every restart.
- **The master:** one per project, on the device chosen in Settings → **Masters** (see [One master per project](#one-master-per-project)); only that device's daemon runs the project's Briefing schedule (where Briefing applies: on, and the project names a source) and starts it on Start (never on its own; a master gone is marked stopped). It is woken by request files in that project's `<dataDir>/master/<projectId>/requests/` (daemon at each slot, the board's buttons); its mod submits them as turns when it's idle. A board on another device sends Brief me / Restart as a `masterRequests` doc that the master device's daemon turns into a request file (requests older than 15 min are dropped), and reads the master's status from `devices/<master>.masters[projectId]`. While the master device is asleep or offline, Brief me is disabled ("master device <name> is offline"). The daemon starts it when it's down (unless it is stopped) and hard-restarts it when a request sits unanswered for 15 min with no heartbeat for 5 (the launch commands' output goes to `<dataDir>/master/<projectId>/launch.log`). A master counts as running while its process lives (found by pid, or by session id before the pid is recorded) or, for its first 3 minutes, while it is still starting: nothing starts a second one beside it. It restarts itself with a handoff (`/keel-master:restart`) past 70% context. **Master handoffs move with the master:** every device's daemon uploads the `*.md` files of each followed project's `<dataDir>/master/<projectId>/handoffs/` to the store (`masterHandoffs/<projectId>__<file>`; files over 512 KB and ones modified in the last 30 s are skipped; the newest 10 per project are kept, older docs deleted), and the project's master device's daemon writes the stored ones it lacks into its own folder (same name and mtime; a local file is never overwritten or deleted), when it becomes the master device and on each listener change. Firestore only (`src/lib/master-handoffs.ts`, no schema version change). Each start, restart and request is kept in the store (`master_events`) and listed in the [Activity Log](#activity-log-activity) with the briefing runs (and older log-in and log-off runs). The Desk's master card shows the selected project's own last run. See `plugins/keel-master/README.md`.

## Children get no token the daemon loaded

The daemon and the board's server load `<dataDir>/.env` and the Keel store
(Keychain tokens, `~/.keel/config`) into their own environment. Their children
used to inherit all of it, the sessions that device commands, the master and
the board's actions open included, and a session's commands can read its
environment. `src/lib/child-env.ts` (twin: `web/lib/child-env.ts`, kept
identical by a test) records every name `lib/envfile.ts` and `lib/ksconfig.ts`
set (never one the real environment already had), and every spawn passes
`childEnv()`: the daemon's jobs and device commands (`stepEnv`), the master,
update, the board's actions and plugin jobs (`jobEnv`, on top of its own
filter). The daemon's own environment is unchanged. A child script that needs
a token loads it itself (`loadDataEnv`, the Keel CLIs' Keychain lookup); a
system tool (git, ps, lsof, tar, zstd, open) keeps the plain environment.

A token kept only in keel-board's own `.env` is therefore no longer passed to
sessions or plugin jobs (only the `linear` CLI of the Linear ribbon still gets
`LINEAR_API_KEY`, since it cannot read this `.env`): move it to the Keychain with
`keel config import-legacy --keel-board-env <dataDir>/.env`.

## Development

```bash
claude plugin validate ./plugins/keel        # the board has no plugin of its own
plugins/keel/init-dev                        # load this clone's keel
cd plugins/keel/board/src && npm test        # daemon tests (node:test + tsx): lib/**/*.spec.ts
cd plugins/keel/board/web && npm test        # web tests: test/**/*.spec.ts
```

Tests are excluded from the daemon build (`tsconfig.json`).

### Board UI: Tailwind 4 and UI SDK

The board is Next.js 16, React 19 and Tailwind CSS 4 (CSS-first: `app/globals.css`
imports `tailwindcss`; there is no `tailwind.config.ts`). Dialogs, drawers and
other popups use [UI SDK](https://ui-sdk.dev/) (`@ui-sdk/react` and `@ui-sdk/core`,
Vercel Labs, Apache-2.0), pinned to an exact beta version since its APIs may
still change. Its docs ship in the package: read
`web/node_modules/@ui-sdk/react/docs/llms.txt` and the component's page under
`docs/components/` before using a part. Only its behaviour stylesheet is loaded
(`@ui-sdk/core/layer.css`, first in `globals.css`); the look is our Tailwind
classes. Its popups render in the browser's top layer, so a dialog opened from
inside the details drawer must be a UI SDK one too
(`web/components/ui/ModalDialog.tsx`, used by Remove's and Restore's confirms):
a fixed overlay portalled to `<body>` would sit behind the drawer, on its inert page.

### Dev mode: test a change on the real board (`bin/keel-board-dev`)

To see a change working before releasing it, run the daemon and board from your
clone on this Mac's real data folder and store, then go back to the installed copy:

```bash
~/git/keel/plugins/keel/board/bin/keel-board-dev on       # stop the installed daemon + board, start both from the clone
~/git/keel/plugins/keel/board/bin/keel-board-dev on       # again after an edit: rebuilds what changed, restarts
~/git/keel/plugins/keel/board/bin/keel-board-dev status   # on or off, and which folder the daemon and board were built from
~/git/keel/plugins/keel/board/bin/keel-board-dev off      # stop the clone's, start Keel's own copy's (else the installed copy's) again
```

With the sandbox on, `keel setup claude-settings --yes` excludes it (by its full
path: one entry per clone in the Keel registry), so Claude can run it
too; it needs launchctl and builds the board.

`on` writes `<dataDir>/dev-mode.json` (`{ root, since }`). While it is there:

- **The installed copy leaves the board alone.** Every session's SessionStart
  (`scripts/bootstrap.sh`) builds and reloads nothing, and the installed
  `keel board start|restart|open|install-daemon` hand over to the clone; its
  `update` is skipped (exit 0, so `keel update` doesn't call it a failure).
  Other commands (status, backup, device-run, …) run as usual, on the dev build
  in `<dataDir>/daemon`. A marker whose folder is gone is ignored.
- **The daemon is a dev build** (`src/lib/build-info.ts`, even on a clean `main`):
  no self-update, no release check or release announce, and it never raises the
  store's version.
- **The board shows an amber DEV chip and hides "Check for updates"**;
  `/api/update/check` and `/api/update/run` answer 409.

Everything else is real: the shared store, the other Mac, and every action
(Remove, backup, device commands). So is the data the dev build writes: a dev
build never raises the store's data format, so when the clone's `SCHEMA_VERSION`
is above the installed copy's, `on` says so and asks for a typed `yes` (it
refuses without a terminal). Stop the other Mac's board first unless the change
is additive (see "Store changes" in the repo's CLAUDE.md). The installed copy carries the guard only from
keel-board 0.20.0 on; with an older one, `on` warns that a new session may
rebuild over the dev copy (check with `status`).

Releasing a change tested this way: `keel-board-dev off`, commit with keel's
version raised (its `plugin.json` files, `board/`'s too, and marketplace.json), push, then `keel board update` (or
let the daemon update itself).

**Try mode is deprecated** and stashed (`stash/bin/keel-board-try`, off PATH; `KEEL_TRY=1`): it still works,
on a fresh local store and only in a folder with no Keel install, but dev mode is
the way to test. It prints a deprecation line on every run.

See `docs/IMPLEMENTATION_PLAN.md` for the full design.
