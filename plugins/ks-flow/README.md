# ks-flow

A per-project Kanban board over your Claude Code sessions, plus macOS notifications the moment a session blocks waiting for you.

`ks-flow` watches the append-only JSONL transcripts Claude Code writes for every session, joins them to the ks workflow `state.yaml` files, and renders a live board. **Columns are the workflow phases defined per project** (from `state.yaml`), not hard-coded statuses. Cards are work-units (tickets/projects); each sits in the column of its current phase, and the Claude sessions working it contribute live activity + a "waiting on you" badge.

It is **read-only** with respect to Claude Code: it observes and notifies, never launches or resumes a session.

## Scope: one project, not the whole machine

At enable time the plugin asks for a **project path** (the main worktree / repo root). It tracks **only** sessions whose working directory belongs to that project or any of its git worktrees — keyed off the project's shared git-common-dir. Every other session on the machine is ignored. The plugin installs at **user scope** so its hooks fire in any session, but both the daemon and the hook scripts apply a runtime project filter.

## Architecture

```
project_path ─► PROJECT_COMMON_DIR (git rev-parse --git-common-dir)
                │
~/.claude/projects/<in-project dirs>/<sessionId>.jsonl ──► ingester daemon (launchd, always-on)
                                                            │ filter by common-dir, derive, batch upsert
                                                            ▼
plugin hooks (user scope)                              this Mac's own store: PocketBase (default) or Firestore
  PreToolUse[AskUserQuestion|ExitPlanMode]                 {workUnits,sessions,…}: this device's rows only
  PermissionRequest, Elicitation                           │ real-time (SSE / onSnapshot)
  │ filter on .cwd → terminal-notifier + events.jsonl      ▼
  ▼                                                  Next.js board (ks-flow open), 127.0.0.1, never published
(notification, daemon-independent)                   COLUMNS = phase model the board derives from every card

<main_worktree>/workflow/<user>/**/state.yaml ─► daemon ─► WorkUnitDoc (deviceId = this device)

ingester daemon ── door (127.0.0.1:4327; published on the tailnet at 8460) ◄── the linked Macs' daemons
   └─ the last copy of each linked Mac: <dataDir>/peers/<id>/   (read by the board and the CLIs)
```

- **Writer** = the ingester daemon (the only writer of cards and sessions; with [several devices](#several-devices), each daemon writes only its own).
- **Door** = the daemon's second listener, which the linked Macs call (see [Several devices](#several-devices)). Nothing else in ks-flow is reachable from another Mac.
- **Hook scripts** = notify + append local events (never touch the DB).
- **Reader** = the Next.js board (subscribes in real time, never writes).

Ingestion bookkeeping (byte offsets, inode) stays in a local `checkpoints.json` in `${CLAUDE_PLUGIN_DATA}` — per-line churn that must not incur cloud writes. Only derived session/work-unit documents go to the DB.

**Log rotation.** The daemon rolls both its logs **daily**, keeping the **last 30 days**: the hook-appended `events.jsonl` → `events.<YYYY-MM-DD>.jsonl` and the daemon's own `daemon.log` → `daemon.<YYYY-MM-DD>.log` (all in `${CLAUDE_PLUGIN_DATA}`). The roll happens at the first tick past midnight (60s granularity) — `events.jsonl` is drained to EOF first so no event is lost, then its read offset resets; a same-day restart **appends** to the day's `daemon.log`, and a leftover file from a day the daemon was down is rolled out at startup. Older rolls past 30 are pruned.

**One clock.** Every periodic job in the daemon runs off a single 15s clock (`src/lib/schedule.ts`, the same shape as the ks mod's). Each tick runs the jobs whose interval has passed since their last run (kept in memory). A job still running from an earlier tick is skipped rather than stacked, and after sleep each overdue job runs once on the first tick. The link layer adds a 1s look at `link-request.json` and `peer-outbox/` (files only).

| Job | Every | Gate |
|---|---|---|
| `stateYaml` | 15s (1 tick) | re-parse only `state.yaml` files whose mtime changed |
| `reminders` | 30s (2 ticks) | stop-nudges + due custom reminders; a gap > 2 min means the Mac woke |
| `worktrees` | 60s (4 ticks) | `git worktree list` vs the known set; on a change, recompute + kick `stateYaml` |
| `liveSessions` | 15s (1 tick) | re-read `~/.claude/sessions/*.json`; recompute only when the set of live processes changed |
| `backup` | 60s (4 ticks) | enabled → not tried today → no sweep running → not swept today → past the time (or > 24h) |
| `backupStatus` | 60s (4 ticks) | writes `backup-status.json` from the listeners; the bucket is listed only after a change |
| `rotateLogs` | 60s (4 ticks) | today's date differs from the open log's |
| `linear` | 3 min (12 ticks) | every ticket with a live worktree, Done ones included; one `linear issue batch-get` call |
| `inbox` | 15s (1 tick) | Plannotator Inbox: read only what its project logs appended; `inbox.json` each tick, a health check every minute; recompute only on a change (see **Plannotator Inbox**) |
| `devices` | 60s (4 ticks) | this Mac's record, its label, `device.json` and `devices.json`, the version and release checks, the release announcement |
| `commands` | 1 h | the clean-up read of this Mac's own commands (new ones arrive at once through the door) |
| `door` | 5 min | the door's address and its `tailscale serve` mapping, only when a link needs them (see [Ports and the door's security](#ports-and-the-doors-security)) |
| `person` | 15s (1 tick) | the master Mac's four person-level topics from its store; emptied on any other Mac |
| `takeover` | 15s (1 tick) | while a take-over of the notes and Briefing waits: one more try. Otherwise: apply or move the notes that waited for an old master (see [Notes that waited for the old master](#one-master)) |
| `briefingNotices` | 60s (4 ticks) | stage notices for Briefing items (the master Mac's items, read from its door on another Mac) |
| `briefingSchedule`, `master` | 60s (4 ticks) | the Briefing schedule's requests and the master's supervisor, on the master Mac only |
| `masterStatus` | 15s (1 tick) | the master's status into this Mac's record, when it changed (master Mac only) |
| `memory` | 15s (1 tick) | shared memory sync, once an index change has been quiet for 2 min or another Mac pushed |

**Live Linear fields.** A card's title, status, priority, estimate and Linear URL start as the `state.yaml` snapshot taken when the ticket was started. The `linear` job reads the current values for every ticket on the board in one call (the ks plugin's `linear issue batch-get`, one GraphQL query per team) and lays them over the snapshot in the daemon's memory, so the card, its column and its Done check follow Linear without anything rewriting `state.yaml`. A failed call keeps the last values and logs one line. Once Linear says a ticket is finished (by status name, or by Linear's `completed`/`canceled` state type, so custom names like "Shipped" count), the card moves to the **Done** column. It is still polled while its worktree exists, so a reopened ticket moves back to its phase column.

Each card's header is a **status ribbon** in the colour Linear uses for that state (before the first sync, Linear's default colour for the status). Its **↻ refreshes the whole card** now: the board appends a `RefreshCard` event to `events.jsonl`, and the daemon runs the per-card form (`runFor`) of every clock job that has one, in table order — `worktrees` (the one `git worktree list`), `liveSessions` (re-read the running Claude processes), `stateYaml` (re-parse this card's `state.yaml` copies, ignoring the mtime gate), `linear` (`batch-get` for this ticket alone), `inbox` (the same read as the tick: one read covers every card) — then catches up the card's session transcripts and rewrites it with `cardRefreshedAt` (and `cardRefreshError` naming any step that failed). The board re-reads the backup status at the same time. `reminders`, the `backup` sweep and `rotateLogs` have no per-card form: they notify, upload or roll logs rather than read card data. The spinner stops when `cardRefreshedAt` moves; a failed step, or no answer in 60s, shows `!` with the reason in its tooltip.

Event-driven work stays off the clock: the chokidar watchers, the session-upsert (1s) and device-recompute (0.7s) debounces, and PocketBase's respawn. At start-up, backfill scans `state.yaml` and a reminder pass runs after the stop-nudges are re-armed; the clock's first tick follows 15s later.

**Live sessions (pid per card).** Claude Code writes `~/.claude/sessions/<pid>.json` (pid, session id, cwd, process start time, tmux pane) when a session starts and deletes it on a clean exit. The daemon reads that folder on each add/unlink and on the `liveSessions` tick, which catches a crash's leftover file. A file counts only while its pid is alive **and** `ps lstart` matches its recorded start time, since macOS reuses pids. Each live interactive process whose `cwd` is inside a card's worktree goes on that card as `liveSessions[]` (newest first). The newest one is also stored as `activeSession`: `{ pid, sessionId, cwd, procStart, startedAt, tmuxPane, name }`. Only fields that never change for the process are kept, so busy/idle flips don't rewrite the card. `ks-flow session <unit> --json` reads them back. The ks plugin's `claude-ks-restart` uses it to find the session to replace.

### Work-unit sourcing & I/O

A ticket's `state.yaml` lives in its worktree while in progress; on completion the workflow is copied back to the main checkout and the worktree is deleted. The same unit can therefore appear in both places, so the daemon dedups per unit by **source precedence**: a **worktree copy always overrides the main-checkout copy**, and the main copy wins only once no worktree carries that unit (i.e. after cleanup).

Both the start-up backfill and the 15s rescan are gated to avoid needless work:
- **Read gate** — `state.yaml` is re-parsed only when its `mtime` changed (completed tickets' files in the main checkout accumulate forever but never change, so they're stat-ed, not re-parsed).
- **Write gate** — a work-unit/device doc is upserted only when its content actually changed (signature compare, excluding `updatedAt`), so a single edit doesn't re-write the whole set.

Both gates are in-memory, so a daemon restart does one cold pass, then steady-state stays cheap.

## Setup

ks-flow depends on the ks plugin (`"dependencies": ["ks"]`) and is set up with
it: in the KarmaSuite checkout, `claude plugin install --scope local ks-suite@karmasuite` then `/ks:setup` (installed), or
`plugins/ks/init-dev` (a clone). `./init` here hands over to `ks-setup apply`.

Prerequisites (`ks-setup doctor` checks them): `node` ≥ 18.17, `npm`, `git`,
`jq`; `terminal-notifier` (notifications), `zstd` (backups), `tmux` and Ghostty
or Terminal.app (the master); the KarmaSuite checkout as `KS_PROJECT_ROOT_PATH`;
the Slack and Linear tokens in the Keychain (`ks-config secret …`).

The daemon, the store and the board are self-bootstrapping — no build step.
On a session start `bootstrap.sh` builds the daemon into the data dir,
registers the always-on launchd agent, and, for a clone, records the plugin's
folder in `~/.config/ks/plugins.json` (an installed copy is found live from
Claude Code's own plugin files, as `ks-root` does). It tracks `project_path`, else
`KS_PROJECT_ROOT_PATH`, else the one project already set up. PocketBase is only
downloaded and started when it is the store. `ks-setup store` picks this Mac's
store (`pocketbase`, or `firestore --project <id> --credentials <key.json>`) until
a store is chosen for all Macs; after that the store is chosen in Settings →
Store and each Mac is moved with `ks-flow store-switch --go` ([The store
switch](#the-store-switch)), and `ks-setup store` changes nothing.
The board's Remove runs `remove_worktree -D {{path}}` from the project root
unless Settings names another command.

### Brand-new setup

For a new person on a new Mac, from nothing. Each step is safe to re-run.

1. **Tools.** `brew install node jq tmux terminal-notifier zstd` (and `git`,
   Claude Code). Clone the KarmaSuite repo; it is `KS_PROJECT_ROOT_PATH` below.
2. **Plugins, per project.** In the KarmaSuite checkout:

   ```bash
   cd <your KarmaSuite checkout>
   claude plugin marketplace add <path or URL of the ks repo>
   claude plugin install --scope local ks-suite@karmasuite     # ks + ks-flow
   ```

   `ks-master` is not installed, on the master device either: its launcher loads it
   from the marketplace's copy of the repo, so any device can be the master.

   Nothing is enabled user-wide: the switch lives in the checkout's gitignored
   `.claude/settings.local.json`.
3. **`/ks:setup`** in a Claude session in that checkout. It runs `ks-setup
   doctor` and `ks-setup apply` (config folder, `~/.local/bin` shims and the
   PATH line, the project path) and hands you the steps it won't run itself.
4. **Tokens**, typed by you with hidden input, never in chat (`!` runs a
   command from the Claude prompt; in a terminal, leave it out):

   ```bash
   ! ks-config secret linear.LINEAR_API_KEY
   ! ks-config secret slack.SLACK_TOKEN          # Briefing, Notes
   ! ks-config secret grain.GRAIN_API_TOKEN      # optional
   ```

   With the sandbox on, `/ks:setup` first asks you to run
   `! ks-setup claude-settings --self` (only `ks-setup` leaves the sandbox), then,
   once you agree, runs `ks-setup claude-settings --yes` itself: the other KS
   commands' sandbox entries (`ks-flow`'s too, as it is enabled), the Keychain
   deny rules and the statusline env.
5. **Store.** PocketBase (local, this Mac's own rows) needs nothing, also with
   several Macs: they are linked, not joined by a database. Firestore is the
   other store, a place to keep this Mac's rows. If you want it, get the
   `ks-flow-store@ks-flow` service-account key file from whoever runs the GCP
   project and copy it onto the Mac yourself (AirDrop, a password manager): it
   is a secret file, never sent through chat or committed to git. Keep it
   outside every repo, then:

   ```bash
   ! ks-setup store firestore --project ks-flow --credentials <path to key.json>
   ```

   Once a store is chosen for all Macs, this command changes nothing. Put the
   key's path in `FIRESTORE_CREDENTIALS` in the Mac's ks-flow `.env`
   (Settings → **Edit .env**), then run `ks-flow store-switch --go` in a terminal
   on the Mac ([The store switch](#the-store-switch)).
6. **Cloud backup** (optional): the GCS credentials go in the data dir's
   `.env` (Settings → **Edit .env**; see [GCS archive on removal](#gcs-archive-on-removal)).
7. **Start.** `ks-flow start`, then `ks-flow open`. `ks-setup doctor` and
   `ks-flow status` should be clean.
8. **Another Mac already runs ks-flow?** Then link the two: see
   [Several devices](#several-devices), "Adding a device".

**From a clone** (developing the plugins): `git clone <ks repo>`, then
`plugins/ks/init-dev` in place of steps 2–3. It loads the clone as the
`karmasuite` directory marketplace in your KarmaSuite checkout (plugins read in
place; edits apply on `/reload-plugins`), installs the CLI dependencies, and
runs `ks-setup apply` and `ks-setup claude-settings`. Steps 4–8 are the same.

### Configuration (`/plugin configure`; all optional)

| Key | Default | Notes |
|-----|---------|-------|
| `project_path` | `KS_PROJECT_ROOT_PATH` | Main worktree / repo root to track. Empty: the ks config's project path. |
| `workflow_user` | auto | The `workflow/<username>/` segment. |
| `db_provider` | auto | Blank ⇒ `pocketbase` (local default) unless a cloud Firestore project is set ⇒ `firestore`. Force with `pocketbase`/`firestore`. A line in the data folder's `.env` wins over the environment and over this plugin setting (see below). Once a store is chosen for all Macs, only `ks-flow store-switch` rewrites the `.env` lines that name the store; before that, `ks-setup store` does (it sets the plain line and, when the file has one, the plugin-option line). |
| `pocketbase_port` | 8090 | Localhost port for the bundled PocketBase server (`pocketbase` provider). |
| `firestore_mode` | `emulator` | `emulator` (local, no GCP) or `cloud`. Only used when `db_provider=firestore`. |
| `gcp_project_id` | — | Required when `cloud`. |
| `firestore_credentials` | — | Path to the Admin SDK service-account key JSON (daemon, board server, CLIs). Raw env: `FIRESTORE_CREDENTIALS`. A line in the data folder's `.env` wins for it too (see below); a move never rewrites it. Falls back to Application Default Credentials. |
| `firestore_root` | `ksFlowDevices` | The collection that holds each Mac's part of a Firestore database (`<root>/<device id>/…`). Letters, digits, `-` and `_` only. Not in `userConfig`: set it with a line `CLAUDE_PLUGIN_OPTION_firestore_root=<name>` (or `FIRESTORE_ROOT=<name>`) in the data folder's `.env`, which wins (see below). A Mac that starts with a new root has no part there yet, so its first-start copy runs again. |
| `idle_minutes` | 30 | Idle threshold. |
| `notify_throttle_sec` | 20 | Repeat-notification suppression window. |
| `board_port` | 4317 | Next.js board port. |
| `door_port` | 4327 | Local port of this Mac's door (`127.0.0.1`). Fixed on purpose, see [Ports](#ports-and-the-doors-security). Not in `userConfig`: set it with a line `CLAUDE_PLUGIN_OPTION_door_port=<port>` in the data folder's `.env`, then `ks-flow restart`. |
| `door_tailnet_port` | 8460 | The HTTPS port `tailscale serve` publishes the door on, inside the tailnet. Fixed on purpose. Set like `door_port`, with `CLAUDE_PLUGIN_OPTION_door_tailnet_port=<port>`. A link keeps the address it was made with, so link again after changing it. |

**Which names a line in `.env` wins for.** One place names a Mac's store: the data folder's `.env`. For the store names, a line in `.env` wins over the environment, and over the plugin's own setting. The names are `DB_PROVIDER`, `FIRESTORE_MODE`, `FIREBASE_PROJECT_ID`, `FIRESTORE_ROOT` and `FIRESTORE_CREDENTIALS` (the key file), each with its `CLAUDE_PLUGIN_OPTION_…` form (`db_provider`, `firestore_mode`, `gcp_project_id`, `firestore_root`, `firestore_credentials`). A plain name and its plugin-option form are one pair: when `.env` has a line of either form, the environment's values of that pair are not used. With no line of a pair in `.env`, an environment value (or the plugin's setting) is still used, as before. Every other key is as before: a real environment value wins over `.env`.

**One rule reads a line, in four readers:** the daemon and the CLIs (`src/lib/envfile.ts`), the board (its twin `web/lib/envfile.ts`), the block `store-env` in `scripts/bootstrap.sh` (which writes the launchd plist; its `envval`), and the shell tools, the doctor among them (`plugins/ks/scripts/lib/ks-config.sh`). One table of cases, `src/lib/env-cases.json`, tests all four. The rule:

- The first line of a key counts; a later line of it does not.
- A line that starts with `export ` is ignored.
- The value is trimmed, quotes are taken off, and a trailing ` # comment` of an unquoted value is dropped.
- For the provider (`DB_PROVIDER`, `CLAUDE_PLUGIN_OPTION_db_provider`) the value is lower-cased, and anything but `pocketbase` or `firestore` is refused with one sentence that names the file and the line: "Line N of <path> (DB_PROVIDER=<value>) names no store ks-flow knows: write DB_PROVIDER=pocketbase or DB_PROVIDER=firestore there, then run ks-flow restart."
- An empty provider line (nothing after `=`, only spaces, only a comment, or empty quotes) is no line: it does not make the pair win over the environment, and a later line of the same key does not count either. The other store names keep an empty value as a value: an empty `FIRESTORE_ROOT=` is a line, and it makes its pair win.

So a long-lived session with old values in its environment cannot turn a Mac back to a store it left.

**The running store is what `.env` names.** The daemon and `ks-flow store-switch` take the store this Mac runs on from the config the process loads, in which `.env` wins for the store names (`runningPlace` in `src/lib/store-switch.ts`); one place names it, for the CLI as for the daemon. `device.json`'s `store` is for display only (the board, the doctor): it says which store the daemon started on, with `held` when the daemon holds, and nothing decides by it.

### What a store holds: this Mac's own rows

Each Mac has its own store: PocketBase (the default) or Firestore. Both do the same; they differ only in where the rows are kept. A store holds that Mac's own rows: its cards (`workUnits`), sessions, backup index and runs, master events, the commands it was asked to run (`deviceCommands`) and its own `devices/<id>` record. On the master Mac it also holds the notes, reminders, Briefing items and runs and daily logs. What one Mac knows about another comes through the link (see [Several devices](#several-devices)), never through the store. Three rules keep it so:

1. **Own rows only.** A Mac reads and writes only its own rows. A row with no `deviceId` counts as its own (a PocketBase store has such rows). On Firestore each Mac also has its own part of the database (below), so two Macs never share a document path.
2. **What belongs to you, not to a Mac, is the master Mac's.** Reminders (custom ones, pauses and notes), Briefing items and runs, and daily logs are read from and written to the store only on the master Mac. Another Mac reads them from the master through the link and sends its changes there.
3. **The store is not a channel.** Nothing passes through it to another Mac: no listener on another Mac's rows, no command, no request, no version number.

The Slack name cache (`slack_names`) is a cache: each Mac keeps its own.

The store is one choice for the whole system. It is chosen in Settings → Store, and a person moves each Mac to it with `ks-flow store-switch --go` (see [The store switch](#the-store-switch)); no daemon moves a Mac.

### Local-only (no cloud) — the default

Out of the box the plugin uses **PocketBase**: `bootstrap.sh` downloads a single local PocketBase binary into `${CLAUDE_PLUGIN_DATA}/pocketbase/`, and the daemon starts it (and applies the bundled schema migrations) automatically. No GCP, no emulator, no credentials. The board reads from it live over SSE.

To use Firestore locally instead, set `db_provider=firestore` and run the emulator:

```bash
firebase emulators:start --only firestore
```

### Store: Firestore (cloud)

Firestore is the other store a Mac can use: GCP project `ks-flow`, its `(default)` database (shared with ks-works' `slack_user_tokens`).

**Each Mac works in its own part of the database:** `ksFlowDevices/<device id>/…`. The root's name is the setting `firestore_root` (see Configuration). The collections keep their names under it, for example `ksFlowDevices/<id>/workUnits/<unitId>`, `ksFlowDevices/<id>/meta/settings` and `ksFlowDevices/<id>/reminders/<uid>`. They are `devices`, `meta/settings` (a copy of the five shared settings blocks), `meta/port` (the record that this part is filled: the first-start copy is done, or a move filled it), `meta/left` (only in a store this Mac left, see [The store switch](#the-store-switch)), `workUnits`, `sessions`, `reminders`, `backupUnits`, `backupRuns`, `briefingItems`, `briefingRuns`, `dailyLogs`, `masterEvents`, `deviceCommands` (the [message board](#message-board-commands-commands), each Mac's own rows) and the `slack_names` cache. Two Macs in one database are two stores that happen to live in one place.

**The old layout** is what ks-flow 0.9 wrote: the same collections at the database root, shared by every Mac. 0.10 reads it for the first-start copy, `ks-flow port-store export`, a take-over of the notes from it ([One master](#one-master), case 2), the mark and its retry, `port-store mark`, the check for 0.9 after the copy (at every start: one row, `devices/<this Mac>`) and `port-store recopy`, and writes it only for the mark, `unmark` and `mark`, and for a write that 0.9 had queued. **Several Macs do not need Firestore or a Google Cloud project:** they are [linked](#several-devices).

**Every read and write uses the Admin SDK.** That covers the daemon, the CLIs and the board's own Next.js server. The browser never talks to Firestore: the board server streams it the live collections over Server-Sent Events (`/api/store/live?scope=board,briefing,activity`), one stream per tab for all three: a browser keeps at most 6 connections per site, so a stream per page part would starve every other request once two tabs are open. On PocketBase a tab also has one stream to the board's server (`/api/peers/live`, the linked Macs), next to the browser's own connection to PocketBase. So there is no Firebase Auth, no browser API key, and no client access at all.

#### The first-start copy

At its first start on Firestore a Mac has no part yet: its part has no `meta/port`. Its daemon copies its own data from the old layout into its part, then works there. Nothing is changed or deleted in the old layout. (A Mac moved there by `ks-flow store-switch --go` needs no copy: the move writes `meta/port` itself, with `from: 'switch'`.)

- **It waits first,** until the store answers and this Mac's offline outbox is empty. A write that 0.9 queued is sent to the old layout first, so the copy reads it.
- **Who is the master Mac** is decided once: the choice already in `board-settings.json`, else the old `meta/settings.masterDeviceId`, else this Mac. A Mac that finds none is the master. This also covers a new Mac, or a wiped data folder, on a database that already has a master.
- **Who takes what:**

  | Case | What the Mac takes |
  |---|---|
  | The master Mac | its own rows (cards, sessions, backup index and runs, master events, its commands), its device record, the Slack names, the rows that name no Mac, the notes, reminders, Briefing items and runs, daily logs, and the five shared settings blocks |
  | Another Mac | its own rows, its device record and the Slack names. The notes and the shared settings come over the links |
  | A new Mac on a database that already has a master | the Slack names only. It is not the master |
  | An empty database (a new Firestore project) | nothing. `meta/port` is written with zero counts and this Mac is the master |
  | A database from before devices (no `meta/settings`, no row names a Mac) | every row. This Mac is the master. Two Macs that start at once on such a database both become the master and both take the rows: such a database was one Mac's |

- **Sessions that are not in the project** (`inProject` false) are not copied: nothing reads them, and the old layout keeps them. `meta/port.left.sessions` counts them.
- **A copy cut off** anywhere (sleep, crash, offline) leaves no `meta/port`, so the next start runs it again and writes the same rows: a row that is already there and equal is left alone, and one that differs and is newer is kept.
- **Read back, then marked.** Every copied row is read back from the part. Only then `meta/port` (`{ from: 'flat', at, counts, … }`) is written, last.
- **Nothing writes into the part until the copy is done,** not only the daemon: the write gate holds every process of this Mac but the daemon (a manual backup then would upload everything again). What the gate does depends on `<dataDir>/store-copy.json`:

  | `store-copy.json` | On Firestore | On PocketBase |
  |---|---|---|
  | says `copying` | writes are held | writes are held |
  | says `done` | writes go through | writes go through |
  | does not exist (the daemon has not reached the copy yet, or never ran) | the process reads the part's `meta/port` once: there, writes go through for the rest of that process; missing or unreadable, writes are held (it looks again after 10 seconds) | writes go through |

  The board answers 409 to every write: "ks-flow is copying its data into this Mac's own part of the store. Try again in a minute. If this stays, start ks-flow (ks-flow start)." A held write in a CLI **fails**: it throws "not written (…)" with that sentence, on both stores. It is never dropped. `ks-flow backup` and the writing `ks-flow briefing` commands check the gate before they do anything, and stop with that sentence. The daemon's own writes are not held by this file, and neither is a running `ks-flow store-switch`, which opens its stores itself. A store move's lock holds every process before any of this, the daemon included ([The store switch](#the-store-switch)). The same file also holds a daemon that started on a store this Mac left, and one that finds this Mac ran 0.9 after its copy (below); each of those two writes its own sentence into it. The Errors page shows `store:copy` while the copy waits, and the daemon tries again every 30 seconds. There is no time limit on `copying`: a limit would let a CLI write while no daemon runs.

#### The mark and the way back

When a daemon that is not a dev build has finished its copy, it **marks** the old layout: it raises the old `meta/settings.schemaVersion` to 2 and `version` to its own. A Mac still on 0.9 reads it as a newer data format: it stops writing there, its board goes read-only, and it updates itself. Without the mark, a 0.9 Mac that kept writing notes into the old layout after the master had copied would write them where nothing reads any more. The writes to the old layout are only these: the mark, `unmark`, `mark` (below), and a write that 0.9 had queued before the update (it goes to the old layout as it is).

- It raises only upward, and only when the old `meta/settings` exists: a database from before devices has none, so it gets no mark.
- **The mark records what it replaced.** The first mark writes the two old numbers (`markedFrom`: the data format and the version) into the old `meta/settings`, and never overwrites them. Each Mac that marks keeps the same in its own `meta/port.markedFrom`.
- Each Mac marks once (`meta/port.markedAt`), so a restart does not undo an `unmark`. A part that a dev build copied is marked by the first release build that starts on it.
- **A build from a branch** (a clone that is not on `main`, or has uncommitted changes) **copies but never marks**: the old layout stays as 0.9 left it, and the whole way back stays open. A Mac that then goes back to 0.9 is the case under [Back to 0.9 after the copy](#back-to-09-after-the-copy-recopy); to keep a trial out of it, see [Updating from 0.9](#updating-from-09).
- A part that a store move filled never marks: the old layout was not that Mac's old home.
- **The way back:** `ks-flow port-store unmark` (it needs a terminal or `--yes`). It puts **both** numbers back (the data format and the version, from `markedFrom`: this Mac's, else the old layout's own). So a 0.9 Mac writes to the old layout again, as it did before the copy, and does not start its update because of this database. It also writes `unmarkedAt` and `unmarkedBy` into the old `meta/settings`. **No Mac marks an old layout that carries `unmarkedAt`**, on any build, at any start, also a Mac that copies for the first time: a person said no. If no mark was recorded, `unmark` sets the data format to 1 and leaves the version as it is, says so, and a 0.9 Mac may still start its update.
- **Marking again, by hand:** `ks-flow port-store mark [--yes]` makes the mark once more and clears `unmarkedAt`. It needs this Mac's copy to be done, and it refuses on PocketBase, on a part that a store move filled, and when the old layout has no `meta/settings`.
- What a 0.9 Mac writes to the old layout after `unmark` reaches no 0.10 Mac: each works in its own part.

#### Back to 0.9 after the copy (`recopy`)

The first-start copy runs once per Mac. A Mac that runs ks-flow 0.9 again after its copy (a trial of a branch build, then back to 0.9) writes into the old layout, and what it writes there (notes, reminders, Briefing, the backup index) never reaches its part. A daemon on 0.10 notices.

- **How it knows.** At every start on Firestore, once the part's `meta/port` is found and before the mark or any other write, the daemon reads the old layout's `devices/<this Mac>.lastSeenAt` (0.9's daemon wrote it every minute; nothing else does). When it is more than two minutes after `meta/port.recopiedAt` (else `meta/port.at`), this Mac ran 0.9 after its copy. Nothing is checked on PocketBase, for a part that a store move filled (`from: 'switch'`: the old layout was not that Mac's home), or when the old layout has no row for this Mac. An old layout that carries `unmarkedAt` is checked like any other: `unmark` is how a Mac goes back to 0.9.
- **What the daemon does then.** It writes nothing and does not mark. It holds the copy gate with its own sentence ("This Mac ran ks-flow 0.9 after its data was copied on <date>. What 0.9 wrote since is not in this Mac's part of the store. Run: ks-flow port-store recopy"): the board answers 409 with it and a CLI fails with "not written (…)" and it. It raises the problem `store:recopy` (with a macOS notice), shows the sentence in Settings → Store, makes `ks-flow:store` an error in the doctor, and looks again every minute. Its door, links and jobs stay closed (it is not past its start). In the start order the check comes after the left-store check and before the first-start copy and the mark.
- **`ks-flow port-store recopy [--yes]`** is the way out. Run `ks-flow stop` first: it refuses while ks-flow runs. It runs the first-start copy again, from the old layout into the part, with the old layout's rows winning (the `exact` mode: the part ends up with the rows the old layout holds for this Mac, and with the master's person-level rows when this Mac is the master). It shows per collection what it would add, replace and remove, and asks you to type `yes`; with `--yes` it asks only when rows would be removed, and without a terminal it goes on only when it would remove nothing. Rows the trial wrote into the part that the old layout does not hold, and the rows it replaces, are kept first in `port/removed-<time>.json`. Then it writes `meta/port.recopiedAt`, never writes the old layout, and says to start ks-flow. It does not start it: run `ks-flow start`. The next start passes the check and marks as usual. It refuses on PocketBase.
- **The hold opens by itself.** Whichever daemon run finds nothing to hold for opens `store-copy.json` again when it still carries this hold (or a left-store hold), on both store kinds. A `copying` that belongs to a first-start copy is not opened by it, and neither is one a move holds (the move holds a lock, not this file).

#### Listeners, not timed reads

**No timed reads: listeners only.** Nothing reads Firestore on a timer. The daemon keeps one snapshot listener per collection a job needs (`src/lib/live-sources.ts`), each a plain query on this Mac's own part:

- its own `devices/<id>` row (a name the board wrote into it), its own `backupRuns` (the newest 100) and `backupUnits`;
- on the master Mac, `reminders` and the open `briefingItems` (what its own reminder and Briefing notices need);
- on the master Mac, only while it has at least one link, the recent `briefingItems`, `briefingRuns` and `dailyLogs` (they only fill topics the linked Macs follow).

Nothing of another Mac is listened to: that Mac tells this one through the link. While the master Mac takes the notes over, it keeps none of the master-only listeners. Commands are not read on a timer either: one arrives through the door (`command.post`); the daemon reads its own `deviceCommands` rows at start, when `device-run` on this Mac tells it to (a `Commands` event in `events.jsonl`) and once an hour for the 30-day clean-up. Its jobs read their latest copies from memory. A listener costs one read per doc when it attaches and one per changed doc after that, so an idle store costs nothing.

The daemon has **one timer, every 15 s**: it first attaches again any listener that stopped (an error ends a Firestore listener for good; the wait doubles from 15 s up to 15 min), then runs every job that is due (each job's interval is a multiple of 15 s). The link layer adds a 1 s look at `link-request.json` and `peer-outbox/`: files only, never the store. The board's polled routes read only files that the daemon keeps current:

- `backup-status.json` holds each card's backup chip and Restore, the last sweep and the Activity Log's Backup rows. The bucket is listed again only after a backup changes the index or a run.
- `devices.json` holds this Mac and the linked Macs (with their sessions), for `ks-flow devices` and `ks-flow peers` offline and for the master chip on another Mac.
- `errors.json` drives the ⚠ icon.

The board's live data comes from its SSE stream's listeners. On PocketBase (a local server) the daemon reads the store directly. The linked Macs' last copies are files (`<dataDir>/peers/`), which the board watches on `GET /api/peers/live`; on Firestore that feed rides on the same `/api/store/live` stream as a `peers` scope, so a tab opens one stream to the board's server. On PocketBase a tab opens one stream to the board's server too (`/api/peers/live`, the linked Macs), next to the browser's own connection to PocketBase.

**Problems: the Errors page (`/errors`).** Each Mac's daemon records what fails in `<dataDir>/errors.json`:
- a listener that stopped, with its error and the time of the next attempt
- a job that throws
- a problem of the link, store, clock or master layers (the keys are listed under [Errors](#errors-errors))
- the fix: an entry resolves when the listener delivers again or the job next succeeds; resolved entries stay 7 days

When something fails:
- **macOS notice:** sent once when a problem opens (for a job, from its third failure in a row) and once when it works again.
- **Header:** a ⚠ icon links to the page; it turns red, with the count, while any problem is open.
- **Doctor:** `ks-setup doctor` reports them as `ks-flow:errors`.

**The live security rules deny everything** (`firestore.rules`: `allow read, write: if false` on every document). No browser or app can read or write the database; the Admin SDK ignores rules, so ks-flow and ks-works (which shares the `(default)` database and also uses only the Admin SDK) are unaffected. `firebase deploy --only firestore:rules --project ks-flow` replaces the whole database's ruleset: only ever deploy this deny-all file, never a rule that allows anything.

**Writes are whole documents**, like PocketBase's `data` column: a cleared field (a note's due time) is gone, not merged back. The exception is `devices/<id>` (the daemon and the board each merge only their own fields).

**Config:** one source, `$CLAUDE_PLUGIN_DATA/.env`. The daemon, the board server and `bootstrap.sh` all read it:

```
DB_PROVIDER=firestore
FIRESTORE_MODE=cloud
FIREBASE_PROJECT_ID=ks-flow
FIRESTORE_CREDENTIALS=/Users/<you>/Documents/tkns/GCP/ks-flow/ks-flow-store.json
```

Once a store is chosen for all Macs (Settings → Store), only `ks-flow store-switch` rewrites the store lines (`DB_PROVIDER`, `FIRESTORE_MODE`, `FIREBASE_PROJECT_ID`, each with its `CLAUDE_PLUGIN_OPTION_…` form), and `ks-setup store` changes nothing. A line in this `.env` wins for the store names, the key's path included (see [Configuration](#configuration-plugin-configure-all-optional)). The key's path stays this Mac's own line, and a move never rewrites it.

**Credentials:** a dedicated service account, `ks-flow-store@ks-flow`, with `roles/datastore.user`. Its key is referenced by path. The private key is never copied into the launchd plist.

**Moving from PocketBase:** Settings → Store, then `ks-flow store-switch --go` in a terminal on each Mac. It does the export, the `.env` change, the import and the restart, with a lock, guards and an undo ([The store switch](#the-store-switch)). `ks-flow migrate-store`, the older one-off copy, is retired: it prints "ks-flow migrate-store is retired." and "Choose the store on the board (Settings → Store), then run: ks-flow store-switch --go", and exits 2. A move by hand, for a Mac that was set up again or whose rows come from a bundle, is `ks-flow port-store` ([By hand](#moving-data-between-stores-ks-flow-port-store)); on Firestore it needs ks-flow started once on the new store first, so that the Mac's part has its `meta/port`.

**Rollback:** after a `--go`, `ks-flow store-switch --back` on that Mac (a move the other way; the shared choice follows). After a move by hand, which wrote no `meta/left`, remove the `.env` lines (or set `DB_PROVIDER=pocketbase`) and restart: PocketBase still holds the data as of the move. By hand after a `--go` is not a way back: the store the Mac left carries `meta/left`, and a daemon that starts on it holds (`store:left`).

**Offline mode** (Firestore; it is about this Mac's own store being unreachable, not about another Mac). firebase-admin keeps no local copy, so ks-flow keeps its own.

- **Writes:** every write gets 8 s. On a network failure, or that timeout, it goes to `<dataDir>/outbox/` instead, one JSON file per write (named `<epoch-ms>-<pid>-<seq>.json`, so it sorts FIFO), and the caller carries on. Each entry carries the full path, so it names the part it is for (an entry without the root is from 0.9 and is applied to the old layout as it is), and the store it was written for (`store`: provider, project, mode and part; never a key). While the outbox holds anything, new writes queue behind it too, so an old write can never overwrite a newer one. A store move never writes through the outbox, and it refuses to start while the outbox holds anything.
- **Sync:** only the daemon syncs. Every 5 s while anything is queued, backing off from 30 s to 5 min while offline. It folds each document's entries into one whole-doc write, applies them in batches, and deletes each file once it lands.
  - A write Firestore refuses for any other reason (bad data) moves to `outbox/failed/` and is logged. So does a queued note or Briefing write when this Mac is no longer the master at that moment, and an entry that names another store than the one this Mac runs on (one log line per flush): a Mac that moved to another store never sends an old write into the new one. An entry with no `store` (written before entries had one) is sent only when no store move holds its lock and no move started after the entry was written (`store-switch.json`'s `at`); otherwise it goes to `failed/` too.
  - A write that timed out is given 70 s to settle before anything is synced, because firebase-admin may still deliver it late.
- **Reads:** the board server keeps the last snapshot of each live scope in `<dataDir>/cache/<scope>.json`. A board opened offline shows that, with the queued writes laid over it, so a note made offline shows at once. Notes and Briefing reads on the server fall back to the same view.
  - The header shows **offline · N changes waiting to sync** until everything is synced.
- **Status:** `ks-flow status` prints the store's reachability, this device's id, whether this Mac's part of the store is copied, and the outbox count.

The backup sweep still needs the store (and GCS), and the master's Briefing needs Slack, so neither runs offline.

## Several devices

One board can span several Macs. Each Mac runs its own daemon and board, with its own store, and shows its own cards plus the cards of the Macs linked with it. You link two Macs once, with a code. After that each daemon follows the other's **door** over Tailscale and keeps its last copy on disk. A Mac that sleeps shows its last copy. Nothing counts devices: three or five work the same way as two, as long as each pair is linked. A Mac with no link is the normal single-Mac setup and needs no Tailscale.

The words, used the same way everywhere: a **Mac** is what you use (a **device** is the same thing in code terms: device id, device record). A **link** joins two Macs. The **door** is a daemon's second listener, which the linked Macs call. The **master Mac** holds the notes, reminders and Briefing. **This Mac's part of the store** is its own rows (on Firestore, its own part of the database). **The old layout** is what ks-flow 0.9 wrote to Firestore: the same collections at the database root, shared by every Mac.

What has not been tried on real hardware is listed in [Not tried yet](#not-tried-yet).

### How the Macs talk: doors, links, the last copy

- **The door.** Each daemon has a second listener, the door, on `127.0.0.1` (port 4327). `tailscale serve` publishes it inside your tailnet over HTTPS (tailnet port 8460), so another Mac reaches it at `https://<mac>.<tailnet>.ts.net:8460`. The board is another listener and is never published.
- **A link** joins two Macs. You make it once, with a code (below). Each Mac then keeps the other's id, name, address and a token in `<dataDir>/links.json` (readable by you only). Nothing is relayed: with three Macs, each pair is linked.
- **Following.** Each daemon opens the door of every linked Mac: first a snapshot, then every change as it happens. When the stream breaks (the other Mac sleeps, leaves the tailnet, restarts), the daemon connects again after a wait that grows from 3 seconds to 5 minutes. A Mac that calls this Mac's door is awake, so the wait ends at once. A stream that is silent for a minute is taken as dead and opened again.
- **What a Mac shares** (its **topics**): its own record (name, label, versions and data format, worktrees, running sessions, Inbox ids, master status, shared-memory head, announced releases, the store it runs on), its cards and sessions, its commands, backup index and runs (the newest 50), its master events (the newest 200) and its copy of the shared settings. The master Mac also shares the reminders, notes, Briefing items (open ones, and archived ones of the last 60 days), Briefing runs (the newest 100) and daily logs (the last 60 days). A Mac that is not the master, or that has no link, shares none of these four.
- **The last copy.** What a daemon gets is kept in `<dataDir>/peers/<id>/`, so the boards and the CLIs show a Mac that is away as it was.
- **Calls.** A change to something another Mac owns is a call to its door. The door answers only a fixed table of operations:

  | Operation | What it does | Refused when |
  |---|---|---|
  | `ping` | answers with the ks-flow version and name | never |
  | `command.post` | takes one command of the fixed list and hands it to this Mac's command queue, with a digest of the command and its arguments, which runs it only while its row still matches that digest (see [Message board](#message-board-commands-commands)); the sender is taken from the link | the command is unknown or not for this Mac, or its time is more than a minute ahead of this Mac's clock (`bad_request`) |
  | `master.request` | Brief me, Restart, Start master: the master Mac only, once per request | this Mac is not the master (`not_master`) |
  | `person.write` | sets or deletes one reminder or note, or sets one Briefing item (never deletes one): the master Mac only | not the master (`not_master`, which the sender does not take as final: see [One master](#one-master)); taking over (503 `busy`); a bad document (`bad_request`) |
  | `person.get` | returns one reminder, note or Briefing item: the master Mac only | not the master |
  | `person.export` | returns every reminder, note, Briefing item and run and daily log this Mac holds, in pages (at most 200 rows and 512 KB a page); a read, answered whether or not this Mac is the master now; every page says `complete` (whether this Mac's own set is whole: see [One master](#one-master)); used when another Mac becomes the master | never |
  | `device.rename`, `device.label` | sets this Mac's name or label (a label another Mac holds is refused: `taken`) | `bad_request`, `taken` |
  | `card.release` | forgets a card that another Mac takes over | the card still has a live worktree or session here (`in_use`) |

  Each is safe to repeat: a call that waits can arrive twice. An operation the other Mac does not know answers `unknown_op` ("it runs an older ks-flow"). A change from a Mac on an older data format answers `needs_update`; `ping`, `person.get` and `person.export` change nothing and are never refused for that.

### Who owns what

| Data | Lives on | From another Mac |
|---|---|---|
| A card, its sessions, its backup rows, its commands | the card's Mac: only the owner writes a card | read through the link; a change is a call to the owner |
| Reminders (a card's custom reminder and pause flag too), notes, Briefing items and runs, daily logs | the master Mac | read through the link; a change is a call to the master Mac |
| Master events (starts, restarts and requests of the master session) | the Mac the master ran on | read through the link |
| Shared settings, the master Mac and the store choice | every Mac keeps a copy with its save time | exchanged when two Macs connect and on every save; the newer save wins |
| The backup index | each Mac, for its own units | the bucket is the truth; the index can be rebuilt (`ks-flow backup --reindex`, which writes rows only for units this Mac owns or that no linked Mac owns) |
| Version, data format, announced releases | each Mac's record | read through the link; a Mac on an older data format has its changes refused (`needs update`) |

### What waits while a Mac is away

A Mac is away when it does not answer: asleep, off, off Tailscale, its daemon stopped (Tailscale's own 502 to 504 count too), or taking over the notes and Briefing (503 `busy`). A call for it goes into `<dataDir>/peer-outbox/<id>/`, one file per call, and is sent in order when that Mac is back.

- **Waits 15 minutes, then is dropped:** a command (`device-run` says so and exits 4) and a master request (Brief me, Restart, Start master).
- **Waits until it is delivered:** a note, reminder or Briefing change made on a Mac that is not the master while the master's Mac is away, and a card release. A note also stays when the Mac it waits for says it is not the master any more: it is not refused (see [One master](#one-master)).
- **Does not wait; answers 409:** a name or label change of another Mac (Settings → Devices). Make it while that Mac is awake.
- A waiting change is laid over the last copy on the board, so you see it at once.
- A refused call (the other Mac says no) moves to `peer-outbox/failed/` and is not sent again. `not_master` is the one answer that does not refuse a note. Unlinking a Mac deletes the calls waiting for it, except waiting notes, reminders and Briefing changes: they stay and go to the master.
- A Mac that changes nothing while it sleeps needs nothing from the others: its last copy is its state.

### Linking and unlinking

Linking is typed by a person, in a terminal: `ks-flow link` and `unlink` refuse without one (exit 2), unless `--yes` (a person agreed first). The daemon must run: it holds the open offers and is the only writer of `links.json`, and the CLI waits 15 seconds for its answer. Both Macs need Tailscale, signed in to the same account. Linking does not compare versions: a Mac on an older data format has its changes refused ("needs update") until it updates.

```
ks-flow link --offer          # on one Mac: prints a code (works once, for 10 minutes)
ks-flow link <code>           # on the other Mac
ks-flow link --list [--json]  # the links, with their state; this Mac's door
ks-flow unlink <device> [--forget] [--yes]
```

- **The code** carries the first Mac's address and a secret. The second Mac sends its own address and the token the first is to use, and gets the token it is to use in return. A used or expired code is refused, five wrong codes withdraw an open offer, and a new offer replaces an open one.
- **Unlink** asks `y/N` first (not with `--yes`), in both forms. Without `--forget` the Mac's copy on this board and the calls waiting for it are deleted, but not a waiting note, reminder or Briefing change: it stays and goes to the master. With `--forget` its last copy stays on the board, marked forgotten. The other Mac keeps its side of the link until you unlink there too: `ks-flow link --list` and `ks-setup doctor` (`ks-flow:links`) say "unlinked there" while one side has gone.
- **Forget** (Settings → Devices) is the same as `unlink --forget`: the board writes the same request file (`link-request.json`).
- **A link keeps the address it was made with.** If the other Mac's door moves (a new Tailscale name, a changed `door_tailnet_port`), link again.

### Ports and the door's security

- **Ports.** The door listens on local port **4327** and is published on tailnet port **8460**. Both are fixed on purpose: Tailscale keeps a `serve` mapping across a reboot, and with a fixed target the kept mapping is still the right one, so there is nothing stale to clear. To change one, put a line in the data folder's `.env` (Settings → **Edit .env**) and run `ks-flow restart`: `CLAUDE_PLUGIN_OPTION_door_port=<port>` or `CLAUDE_PLUGIN_OPTION_door_tailnet_port=<port>`. After a tailnet port change, link again. `KS_DOOR_ADDRESS` replaces the published address (tests, another network); no `tailscale` command is run then, and the address must be `https://` (`http://` only for `127.0.0.1`, `localhost` or `[::1]`).
- **Tailscale is touched only for a link.** The daemon makes the `tailscale serve` mapping when this Mac has at least one link, an offer is open, or you run `link --offer` or `link <code>`. A Mac with no link gets none, and the Tailscale program is not even looked for. After the last unlink, or an offer that ran out, the daemon turns the mapping off, and only a mapping that points at this door's own local port. A mapping already pointing at the door is kept. One that points at a local port nothing listens on is turned off before the door is published. A tailnet port that carries someone else's live mapping is refused, and `door.json` says so. Without Tailscale the door still listens, the links already made stay, and `link --offer` says what is missing.
- **A door that cannot open** (its port is taken): `door.json` says why, `ks-flow link --offer` answers with the reason at once, and `ks-setup doctor` (`ks-flow:door`) warns while a Mac is linked. It is the problem `door:open` (Errors page, with a macOS notice) only on a Mac that has a link, or after someone asked to link; a Mac that never links gets one log line. The daemon tries again every 5 minutes.
- **Who may call what.** `hello` (which ks-flow answers: its id, name, version, data format and the time of its clock, nothing else): whoever reaches the door. `pair`: whoever holds a code this Mac offered in the last ten minutes. Everything else: only a linked Mac, with its id and the token this Mac gave it (compared in constant time).
- **Browsers are refused.** A request with an `Origin` header (a web page) is refused. So is a request whose `Host` is not one of the door's own names (`127.0.0.1`, `localhost`, `[::1]`, the host of its published address): that stops DNS rebinding. A request body is at most 2 MiB.
- **What a call may do** is the fixed table above. The door never runs a shell command and never reads a file by itself, and no operation takes free text to run. A command is one of `ping`, `start-ticket`, `new-session`, `restart-session`, `backup`, checked again before it runs. So a linked Mac can start a ticket or a session on this one: link only Macs that are yours.
- **Every call carries the caller's data format** (`x-ks-schema`). A change from a caller whose format is older, or not known yet, is refused with `needs_update`.
- **No call follows a redirect**, and an address is `https://` (a loopback `http://` or `KS_DOOR_ADDRESS` excepted), since a plain `http://` address would send the tokens in the clear. Everything a daemon receives from another Mac is cleaned before it is kept: device ids and topic names become folder and file names, so only plain characters are accepted.
- **Reach.** `tailscale serve` (not `funnel`) publishes inside your tailnet, so only Macs signed in to it can connect. The door does not check Tailscale's own login header on top of the token yet.
- **Tokens** stay in `links.json` (mode 0600). `link-result.json` (it holds the code of an offer) is 0600 and deleted by the CLI once read. `ks-flow link --list`, `ks-setup doctor` and the board never print a token.
- **The board** listens on `127.0.0.1` only and is never published; `web/proxy.ts` still refuses a foreign `Host` and any write from another origin. Never widen either listener, never widen the door or its table, and never add an operation that runs free text or reads a file.

### Files in the data folder

All writes are a temporary file plus a rename (the move's lock: a temporary file plus a hard link). The CLIs read these files; they call a door only to send something (`device-run`, `card-move`).

| Path | Written by | Holds |
|---|---|---|
| `links.json` (0600) | daemon | the links: device id, name, address, the two tokens, when linked |
| `door.json` | daemon | the door's local and tailnet port, its address (or null), whether it is published, why not |
| `peers/<id>/state.json` | daemon | a linked Mac: name, address, online, last error, unlinked there, last seen, its hello; `forgotten: true` for a forgotten one |
| `peers/<id>/<topic>.json` | daemon | its last copy of one topic (`device`, `cards`, `sessions`, `commands`, `backupUnits`, `backupRuns`, `masterEvents`, `settings`; from the master Mac also `reminders`, `briefingItems`, `briefingRuns`, `dailyLogs`) |
| `peer-outbox/<id>/*.json` | daemon, CLI, board | the calls waiting for a Mac that is away; `peer-outbox/failed/` holds the ones it refused |
| `link-request.json`, `link-result.json` | CLI, board (Forget), daemon | a CLI or the board asks the daemon to offer, accept or unlink; the daemon answers |
| `store-copy.json` | daemon (`ks-flow store-switch`'s undo only opens a hold an older build's move left) | `copying` or `done`: while `copying`, nothing but the daemon writes into this Mac's part of the store (the first-start copy, a daemon on a store it left, a daemon that finds this Mac ran 0.9 after its copy). A hold of the last two also holds the sentence to answer (`sentence`) and its mark: `left` (when it left, and for which store) or `recopy` (when the part was copied, and 0.9's last heartbeat). Whichever daemon run finds nothing to hold for opens it again. A store move no longer writes it: it has its lock |
| `store-move.lock` (0600) | `ks-flow store-switch` | exists while a store move runs or stopped half way: its process, when it started, the store from and to. Every process but the move is held while it is there, and the daemon holds with `store:moving`. Removed only when the move ended (done, undone or cleaned up). See [The store switch](#the-store-switch) |
| `store-switch.json` (0600) | `ks-flow store-switch` | the journal of the last move (`v: 2`): `moving`, `done`, `failed` or `undone`, the process, when it started, the store from and to, the bundle folder, the PocketBase servers it started, the reason it failed, and each act (`lockTaken`, `stopped`, `exported`, `envRewritten`, `importStarted`, `importDone`, `targetPortWritten`, `targetLeftRemoved`, `sourceLeftWritten`, `choiceWritten`, `started`), each written before it is done and again after. It never holds a key or its path. An older build's record is read as a journal |
| `.env.before-switch` (0600) | `ks-flow store-switch` | the `.env` as it was before the last move |
| `outbox/`, `outbox/failed/` | daemon, the CLIs, the board | Firestore's offline writes, one file each; an entry names its store, and one of another store goes to `failed/` (see [Offline mode](#store-firestore-cloud)) |
| `port/` | `port-store`, `ks-flow store-switch`, the daemon | folders (0700): `port/<time>/` from `port-store export`; `port/switch-<time>/` from a move (the last three are kept); `port/removed-<time>.json` (0600), `{ removed, replaced }`: the rows an exact import removed and the target's earlier version of each row it replaced, written before any write (by a move, a take-over from a linked old master whose set is complete, and `port-store recopy`; the daemon writes it for the take-over). Nothing reads these |
| `events.jsonl` | hooks, CLIs, board | what the daemon tails: the hooks' lines and the board's and CLIs' events (`RefreshCard`, `Commands` with the command's `uid` and digest) |
| `master-takeover.json` | daemon | how a take-over of the notes and Briefing stands: `taking`, `done` or `none`, and from which Mac; `rowsDone` (the rows are in, only waiting notes are left), `merged` (the old master's set was not complete, so its rows were added, not imported exactly) and `incomplete` (this Mac's own set is not whole: see [One master](#one-master)) |
| `board-settings.json` | board, daemon, `port-store import --write`, `ks-flow store-switch --back` | this Mac's copy of the shared settings (with the master Mac and the store choice) and the settings that stay local |
| `device.json`, `devices.json`, `errors.json`, `version-status.json` | daemon | for the CLIs, the board and the doctor: this Mac's label, name and the store it runs on (display only), the cache of all Macs, the open problems, the version standing |

### What a device is

- **Its id** is generated once, on the daemon's first start, and stored in `~/.config/ks/ks.env` as `KS_DEVICE_ID` (ks-config `ks.KS_DEVICE_ID`, one value for the whole machine). Every later start, the board and the CLIs read it back instead of generating it again.
- **Generated** as `HMAC-SHA256(key "ks-flow-device", the machine's hardware id)`, first 16 hex characters. The hardware id is the logic board's `IOPlatformUUID` on macOS (`/usr/sbin/ioreg`, called by absolute path because launchd's PATH has no `/usr/sbin`; `/etc/machine-id` on Linux). It is never logged, stored or sent: only the hash leaves the machine. A machine with no hardware id falls back to a hash of its host name, which is not stored, and the daemon logs a warning.
- **Kept** across OS updates, major upgrades, an erase-and-reinstall (the hardware gives the same id again) and a logic-board replacement (the stored id is kept; doctor warns that it no longer matches the hardware).
- **Never copy it to another Mac.** A config copied with Migration Assistant, synced dotfiles or a copy of `~/.config/ks` brings the first Mac's id along, and two Macs with one id overwrite each other's cards. The daemon's log and `ks-setup doctor` (`ks-flow:device-id`) warn when the stored id is not this Mac's own. On the copy: `ks-config unset ks.KS_DEVICE_ID`, then `ks-flow restart`.
- **`KS_DEVICE_ID`** in the environment (or the data dir's `.env`) overrides the stored id, for test daemons side by side. To keep an old id on new hardware, `ks-config set ks.KS_DEVICE_ID <id>` before the first start.
- The daemon also writes `<dataDir>/device.json` for the CLIs and the board: `{ deviceId, defaultName, label, name, deviceCount, store }` (`label`: its label below, or null; `name`: your name for it, or null; `deviceCount`: this Mac and the linked ones, not forgotten; `store`: the store the daemon runs on, for display only, with `held: 'left'` or `held: 'recopy'` while it holds for a store it left or for 0.9 after the copy). It is rewritten on the heartbeat whenever one of them changes. `ks-flow device-id --json` prints the id, where it came from and whether it matches the hardware; `ks-setup doctor` shows it (`ks-flow:device`).
- **Its name** starts as the Mac's ComputerName (else the host name). Rename it in Settings → **Devices**; the new name shows everywhere at once. Another Mac's name is a `device.rename` call, so it can be changed only while that Mac is awake.
- **Its label** is a short tag (`A`, `B`, … `A2`), shown before its name on every chip (`B · Mac mini`, `A · This device`), so Claude sessions can be named `<label>:<unit>` (`B:KAR-123`) and peers listed per Mac. A label is 1–3 characters, `A`–`Z`/`0`–`9`, a letter first, unique among the Macs not forgotten. The daemon gives its device one on the heartbeat when it has none: the lowest free of `A`..`Z`, then `A2`..`Z2`, `A3`…. When two Macs hold one label (two new Macs picking at once), the master Mac keeps it, else the smaller id, and the other picks again a minute later. A valid label nobody else holds is never changed by a daemon: set your own in Settings → **Devices** (uppercased as you type; a label another Mac holds is refused with `taken`; empty = a free one is assigned). A forgotten device taken back onto a label someone else holds gives it up and gets a free one. `ks-flow devices` lists them all.
- **Its running sessions** (`sessions`), for `ks-flow peers`: one entry per live `~/.claude/sessions/<pid>.json` (pid alive): the peer name, session id, Remote Control's id (`bridgeSessionId`: message it as `bridge:<id>`), pid, the card it works on (matched by folder, as the card's live sessions are) with the card's title, the folder's **name** (never the path), tmux pane, start time, Claude's own busy/idle and whether it waits on you. No prompt, no transcript. Its daemon checks every 15 s and writes them only when something changed. (`liveSessionNames`, the names-only list before it, is only cleared: the daemon sets it to null.)
- **The local devices cache**, `<dataDir>/devices.json`: on each heartbeat's read of the devices the daemon writes `{ updatedAt, self, devices: [the rows of ks-flow devices --json] }` (write-then-rename; `updatedAt` is the last write). `ks-flow devices` reads it (instant, works offline; `stale` is worked out against now) and says how old it is; `--live`, or a missing cache, builds the list from this Mac's own record and the link files instead.
- **Its record**, `devices/<id>` in its own store and the `device` topic the door publishes, is written by its own daemon every 60 s: name, platform, ks-flow version (`daemonVersion`: its `plugin.json` version), data format and dev build, last seen, the project path, its current worktrees, its Plannotator Inbox address and id (`inboxId`) and the Inboxes linked with it (`inboxLinks`), when it last read Linear, the store it runs on and whether that is the store chosen for all Macs, and, on the master Mac, the master's status (written when it changes, and at least every ~30 s while the master is alive, since its heartbeat moves). It also holds its label when it has none and its live sessions when they change, and `releases` (the newest KS versions this Mac has pushed, see [Versioning](#versioning)). The board writes only its own name and label into its own row (Settings → Devices); another Mac's name and label are a `device.rename` / `device.label` call to that Mac, which answers 409 from the board while it is away.

### Each card belongs to one device

A ticket is worked in one session on one Mac. A card's `deviceId` is the Mac whose daemon wrote it, and **a daemon never writes a card another Mac owns**: there is no takeover. The skip is logged once per card.

Each Mac acts only on its own cards. On another Mac's card:

- **Remove**, **☁ backup** and the ribbon's **↻** are hidden.
- **Restore** is hidden on a live card, and allowed on a removed one from any Mac (it restores onto this Mac).
- **⧉ path** stays, with "path on <name>".
- The **NEEDS YOU** sash stays, but its Inbox links are off ("open the Inbox on <name>"): that Inbox runs on the other Mac's own `localhost`.
- Reminders and pause stay: they are saved on the master Mac (a call that waits while the master's Mac is away). The Linear / Slack / PR links stay.

A card shows its Mac's chip (bottom-left of the footer) while the board has two or more Macs that aren't forgotten; the chip's colour comes from a 12-colour palette, picked by a hash of the id, so it is the same on every board. Each daemon reads Linear only for its own tickets, and backs up only its own cards.

**Moving a ticket between Macs.** `ks-start-ticket` checks the card's owner first (`ks-flow card-owner`, decided from this Mac's store and the linked Macs' `cards` and `device` copies):

- A card that is in no linked Mac's copy and not in this Mac's part has no owner: the ticket starts.
- On another Mac that still has its worktree or a live session, it refuses: `KAR-123 is on <name>: remove it there first`. An owner that is away is judged by its last copy: a card it shows as live is refused.
- When the owner no longer works it (removed there, or the Mac forgotten), it moves the card: `moving KAR-123 from <A> to <B>` (`ks-flow card-move`). `card-move` asks the old owner to give the card up (`card.release`; it refuses while a worktree or session is live there, and the call waits if that Mac is away: it forgets the card when it is back). This Mac's daemon then writes the card. Nothing is written into the old owner's store from here. A forgotten Mac is not asked: its cards were let go. This is the only way a card changes Mac.
- `card-move` exits 1 when the old owner refuses or this Mac is not linked with it. `ks-start-ticket` then refuses like the first case, and says that the Macs must be linked (`ks-flow link --offer`) or the ticket removed there.
- With this Mac's store unreachable, or an older ks-flow, it goes on as before.

### Away and forgotten devices

A linked Mac that does not answer is **away**: asleep, off, or off Tailscale. `ks-flow link --list` shows it online while the daemon heard from it in the last 2 minutes. On the board its chip dims ("<name>: away since 2 h ago") after 5 minutes of silence; its cards keep their place from its last copy, but lose the active glow, show "sessions unknown" for the live-session count, and their Linear status stays frozen until it is back, since only the owner reads it. What waits for it, and what does not, is under [What waits while a Mac is away](#what-waits-while-a-mac-is-away).

**Forget** (Settings → Devices, or `ks-flow unlink <device> --forget`) is for a Mac that is gone: sold, replaced, or given a new id. It is unlinking while keeping the last copy, and it is offered for any linked Mac that is not this one and not the master; the Mac need not be away. Its cards stay on the board, tagged to it, as removed cards (behind **show removed**, in Done), with Restore and archiving like any removed card, never vanishing silently. Its chip shows the name in grey, struck through. `ks-start-ticket` can then move any of its tickets to the Mac you're on. There is no "take back": link the Mac again.

**Adopting a Mac that is gone.** A Mac that was on the same Firestore database and is gone for good keeps its rows in the old layout. They are not on this board: another Mac's cards come only through a link. To take them over, on a Mac that reads the database:

1. `ks-flow port-store export`. On Firestore, without `--own`, it reads the old layout. The lines it prints and its `manifest.json` list every Mac with its device id and name.
2. `ks-flow stop`, then `ks-flow port-store import <bundle> --as <its device id> --force` (the dry run first, then with `--write`), then `ks-flow start`.

The rows get this Mac's id. If the gone Mac was the master, the import also takes its notes and Briefing and makes this Mac the master. It takes what the gone Mac had in the old layout: what it wrote into its own part after its first-start copy is not there.

### One master

The master session runs on one Mac, chosen with the **Master** choice in Settings → Devices (`masterDeviceId` in the shared settings, with the time of the choice, `masterAt`: the newest choice wins; only this Mac or a linked Mac can be picked). A choice with no `masterAt` never beats one that has it, and between two with none the device id that sorts first wins, so linked Macs end on the same one. A Mac that knows no master takes itself. Only the master Mac's daemon runs the Briefing schedule and starts and supervises the master. A board on any other Mac sends Brief me and Restart as a `master.request` call to the master Mac's door; its daemon turns it into a request file. The master's status is in the master Mac's record. The master chip says "on <name>".

The master Mac is also where the notes, reminders, Briefing items and runs and daily logs live. Another Mac reads them through the link; a change it makes waits while the master's Mac is away. `ks-flow briefing …` refuses (exit 2) on a Mac that is not the master, naming the master Mac and saying to run it there, and on the master Mac while it is taking over (below).

- **A master Mac that is neither this Mac nor linked.** The shared settings name a master that is not this Mac and not linked with it (not even forgotten): reminders do not fire, and every note or Briefing change is refused. There is no automatic take-over: two masters would be worse. It shows in four places, each ending with the same sentence, "Choose this Mac as the master in Settings → Devices, or link the two Macs (ks-flow link --offer).": the problem `master:unreachable` on the Errors page, a line in Settings → Devices, `ks-setup doctor` (`ks-flow:master`), and the refusal itself.
- **Becoming the master.** When the shared settings name this Mac as the master (a newer `masterAt`), it needs the notes, reminders and Briefing rows. Three cases:
  1. **The old master is linked and answers.** Its door's `person.export` hands out every row, in pages, and this Mac imports them as the exact set (below) when every page says `complete: true`, else it adds what it lacks and removes nothing (below). Until that has finished, and until the notes that waited for the old master are written (below), this Mac does not publish the four topics, fires no reminder or Briefing notice, the Briefing schedule waits, and `ks-flow briefing` refuses. The board says "Taking over the notes and Briefing from <name>…" (on Settings → Devices, the Briefing page and the Notes page), and answers a note or Briefing change made on this Mac with 409 and that sentence. A change that arrives from another Mac meanwhile is answered 503 `busy`: it is not lost and not accepted, it stays in its sender's queue and is sent again. While the old master does not answer, the take-over waits and tries again every 15 seconds (the problem `master:takeover` says so). To give up, unlink the old master (`ks-flow unlink`). On Firestore this Mac then tries the old layout first (case 2); where that does not apply (PocketBase, or it took those rows before), it starts with what it has (case 3).
  2. **The old master is not linked, the store is Firestore, and this Mac never took the person-level rows.** It takes them from the old layout, as the first-start copy does on a master. This merges: a newer row is kept, nothing is removed.
  3. **Neither.** It starts with what it has, and says so once (the log, and a line in Settings → Devices).
- **Notes that waited for the old master.** A note, reminder or Briefing change made on a Mac that is not the master, while the master is away, waits in that Mac's queue for the master. When the master changes, nothing is lost:
  1. **This Mac becomes the master.** The take-over writes this Mac's own waiting notes into its own store, oldest first, after the old master's rows are in (never before, since the exact set would remove them) and before the take-over is `done`. The board's note writes stay closed until then, so a note edited right after is never overwritten by an older waiting one. A waiting note that cannot be written leaves the take-over `taking`, with the error, and it tries again on its 15 s tick; it does not import the rows again (`rowsDone` in `master-takeover.json`), since a second exact import would remove the notes already written. The notes leave the queue as they are written.
  2. **Another Mac becomes the master.** A Mac that is not the master moves its waiting notes from the old master's queue to the new master's, keeping the time they were made, so the order stays. It does this only when the new master is linked; otherwise they stay where they are.
  3. **The old master answers `not_master`.** For a note this is never final. The call stays in the queue, and the sender looks again at who the master is: it moves the call, writes it (when it is the master itself), or keeps it and tries again after the retry delay. The board does the same: a note that gets `not_master` is queued, and the page answers `queued: true` instead of an error.

  Unlinking a Mac keeps waiting notes (see [What waits while a Mac is away](#what-waits-while-a-mac-is-away)). When another Mac is the master, a waiting `master.request` for any other Mac is dropped too (it expires in 15 minutes anyway). A call that can never be written (a bad document) goes to `peer-outbox/failed/`.
- **The old master keeps its rows** (it only stops publishing them) and still answers `person.export`, so choosing it as the master again runs the same steps the other way.
- **The incoming set wins** (`exact`), in three places: a take-over from a linked old master whose set is complete (the four person-level collections), a store move that copies this Mac's rows in (`ks-flow store-switch --go` or `--back`), and `ks-flow port-store recopy`. Never from a person's `port-store import`, and never from the first-start copy. This Mac ends up with exactly the incoming rows: a row that differs is replaced, and a row of this Mac that is not in the incoming set is removed. Reminders, notes and Briefing runs carry no save time, so "the newer row" cannot be decided; without this, a note you edited or deleted on the new master would come back stale when you switch back. Guards:
  - Nothing is written until the whole incoming set is in hand (every page; the whole bundle, checked against its manifest).
  - An incoming collection that is **empty** removes nothing (a Mac that lost its data must not empty the last copy).
  - Before the first write, the rows it will remove and the earlier version of every row it will replace are kept in `port/removed-<time>.json`; when that file cannot be written, nothing is written.
  - The take-over from the old layout and `port-store import` never do this, they merge.
- **When the old master's set is not complete: `add`.** Each `person.export` page says `complete`: `true` unless this Mac's own take-over is still `taking` without its rows, or this Mac is marked `incomplete` (below). A Mac whose own take-over was left before its rows were in (the master changed again while it was `taking`) does not hold a whole set, and an exact import from it would remove rows on the new master. So when a page says `complete: false`, or the old master sends no `complete` (an older ks-flow), the new master imports in the mode `add`: only rows it lacks are written, nothing is replaced, nothing is removed. `master-takeover.json` says `merged: true`, and the log says so once. A Mac whose own take-over was left before its rows were in is marked `incomplete` in that file; the mark stays through later states, it passes on only `add` take-overs, and an exact take-over that ends `done` clears it. **The accepted cost, twice:** if you delete every note on the new master and then switch the master back, the old master's notes come back; and a note deleted on a Mac marked `incomplete` can come back on the next master.
- On a switch, the old Mac's daemon stops supervising within a minute and the new one starts the master. The old master session is **left running** (only its supervision stops); close it yourself (its tmux session `ks-master`) once the new one is up.
- While the master Mac is asleep or away, Brief me is disabled ("master device <name> is offline"). After an hour, Settings asks you to pick another master Mac. The master never moves on its own.
- The master Mac needs `ks-master` loaded by its launcher, `tmux`, Ghostty or Terminal.app, and the Slack token.

Reminders and Briefing notices fire **on every Mac**: each reads the reminders and open Briefing items from the master's door and keeps its own "already notified" state (reminders in `<dataDir>/reminders-fired.json`, Briefing notices in `<dataDir>/master/notices.json`). A Mac that is not linked with the master has no note or Briefing notices. Stop-nudges and blocked-session notices come from the session's own Mac.

### The store switch

One store is chosen for every linked Mac and every project: PocketBase by default, or Firestore. A person **chooses** it once, and then **moves** each Mac to it with one command, in a terminal on that Mac. No daemon moves a Mac by itself (see [Why a Mac never moves by itself](#why-a-mac-never-moves-by-itself)).

**Do not run `ks-flow store-switch --go` on real data before it has been tried on a Mac whose data can be lost.** It was built and tested only against throwaway folders and in-memory stores; its real stop and start, a real Firestore and a real PocketBase server have never run (see [Not tried yet](#not-tried-yet)).

**The choice.** Choose it on any Mac's board, in Settings → **Store**: **PocketBase (on each Mac)** or **Firestore (Google Cloud)** with its project id (6 to 30 lower-case letters, digits and hyphens, starting with a letter), then **Use this store**. A dialog asks once: "Every Mac will be asked to move to <store>. Each Mac moves when you run one command on it: ks-flow store-switch --go". Saving moves no Mac. The choice is saved with the shared settings, so it travels over the links, and the newer save wins (a time that cannot be read is not taken, and nothing is taken from a Mac whose clock is more than five minutes from this one's: see [A wrong clock](#a-wrong-clock)). It never holds a key or the path of one. A Mac with no choice in its settings runs on what its `.env` names, and keeps the choice of a linked Mac when one arrives.

**A Mac whose store is not the choice says so, and does nothing by itself.**

- Its record says `other` for its store, and Settings → Store shows one line per Mac: "on PocketBase", "on <Y>; the choice is <X>. Run on that Mac: ks-flow store-switch --go", or "not known yet" while its record has not said. For this Mac it also shows the last move ("last move: to <store>, moved on <day>", "last move to <store> failed and was undone: <why>", "was undone"), a move that stopped half way with the command to clean it up (`ks-flow store-switch --back`), and, while a move's lock is there, "a store move from <A> to <B> (started <day>)" with the move's sentence and nothing else offered.
- Its daemon holds one quiet problem, `store:choice` (the Errors page; no macOS notice). It resolves when the Mac is on the choice.
- `ks-setup doctor` has `ks-flow:store`: a warning while this Mac is not on the choice, with the command to run.

**`ks-flow store-switch --go [--carry-this-store]`** moves this Mac to the choice. It needs a person at a terminal: without one it stops at once ("A store move must be run by a person in a terminal on this Mac. Nothing was changed."), and **there is no `--yes`** for `--go` or `--back` (it answers "--yes is gone: a store move asks its questions in a terminal, and a person answers them.", exit 2), so a tool's time limit cannot run a move. It does everything in the foreground and prints each step as it runs:

1. **Checking that this Mac can move.**
2. **Looking at the store it moves to:** every collection the move reads, each within 10 seconds. Then a `y/N` question: "Move this Mac from <A> to <B>? ks-flow stops while it moves."
3. **Taking the move's lock, then stopping ks-flow** (daemon and board), checking that both stopped and that the outbox is still empty. From here on nothing but this process writes anywhere on this Mac ([The move's lock and journal](#the-moves-lock-and-journal)).
4. **Copying this Mac's own rows** out of the store it leaves into `<dataDir>/port/switch-<time>/` (mode 0700). On the master Mac the notes, reminders and Briefing go too; on another Mac only its own rows. Then the counts question (below).
5. **Changing the store lines in `.env`:** `.env` is kept as `.env.before-switch`, and only the store lines of `.env` change (`DB_PROVIDER`, and for Firestore `FIRESTORE_MODE` and `FIREBASE_PROJECT_ID`, with the `CLAUDE_PLUGIN_OPTION_…` lines of the same meaning; every line of such a key, so no reader finds an old one). Every other line, comment and blank stays as it was; the file ends with a newline. The write goes through a temporary file, an fsync and a rename; an `.env` that is a link is refused.
6. **Copying the rows into the new store** (the incoming set wins: see [One master](#one-master)), straight into it and never through the outbox, then reading them back. Then it writes the new store's `meta/port` (`from: 'switch'`, with the store it came from in `fromStore`), removes the new store's `meta/left` if it has one, and writes `meta/left` into the store it left. That note is the one thing a move writes into the old store. (`--back` also writes the shared choice here.)
7. **Starting ks-flow** on the new store. The journal says `done`, then the lock goes.

After a move the old store is left as it was, apart from that note. The Slack names merge. A dev build moves like a release build.

**What it checks before anything changes** (steps 1 and 2; if one fails it says what and what to do, and ks-flow is not stopped):

- no other move runs, and none stopped half way. A lock whose process lives: "A store move is already running on this Mac (started <time>). Nothing was changed. Wait until it ends." A lock whose process is gone, or a journal still `moving`: `--go` first asks whether to put this Mac back (see [Cut off](#the-moves-lock-and-journal)), cleans up, and says "The earlier move was cleaned up. Run --go again to move.";
- a store is chosen, and this Mac is not on it already ("Nothing to do.", exit 0);
- `.env` is a plain file, and its store lines name the store this Mac runs on (if not, it prints the lines to put in `.env`);
- for Firestore: the project in the choice, and a key this Mac already has in its ks-flow `.env` (`FIRESTORE_CREDENTIALS` naming a key file that exists, or the key itself, or the emulator). Without it: copy the key file onto the Mac yourself (AirDrop, a password manager: never through chat or git), put its path in `FIRESTORE_CREDENTIALS` in the `.env` (Settings → **Edit .env**), then run `--go` again. The key is never part of the choice;
- nothing waits in the Firestore outbox;
- the store this Mac leaves can be read and does not carry `meta/left` (see the guards below);
- the store it moves to answers a read of every collection the move reads, and its `meta/port` and `meta/left`. A wrong project id, a key without access, or a PocketBase whose migrations are older than the move needs (it lacks `device_commands`) stops here. A target that a move filled from this very store, while this store carries no `meta/left`, is the left-store case too (see the guards).

**When a step fails.** A failure in step 1 or 2 changes nothing and does not stop ks-flow. From step 3 on, the undo runs and the move says "The move to <store> failed at step N: <why>": the store lines are put back, the notes it wrote are taken out, the journal says `failed` with the reason, the lock goes, ks-flow starts on the old store. A start that fails is said, with the command to start it. The new store may hold some of this Mac's rows; nothing reads them there until this Mac moves there again. Rows an exact import replaced or removed are kept in `port/removed-<time>.json`, which the message names. When ks-flow does not start on the new store, it is stopped and the move is undone the same way.

**The guards, in plain words.**

- **A store this Mac left.** A store with `meta/left` is not a store to move from or to work in: its rows are old. `--go` refuses to copy out of it, says when this Mac left it, and prints the store lines to put back. The deliberate way is `--go --carry-this-store`: it shows what would be added, replaced and removed in the new store, and asks you to type `yes`. (On a store that carries no `meta/left` it changes nothing.) That one answer covers both this guard and the counts question.
- **A data folder restored from a copy.** The target's `meta/port.fromStore` is read too: a target that was filled by a move from this very source, while this source carries no `meta/left` (a data folder restored from a copy made before that move), is the left-store case: refused the same way, and `--carry-this-store` goes on. Not when the target carries `meta/left` itself, nor when this store's own `meta/port` says a move filled it after that one.
- **The counts question.** After the copy and before anything changes, `--go` plans the import without writing. If, in a collection that is not empty on the incoming side, the move would remove more rows than it adds or replaces, or it would replace a row that is newer in the target than the incoming one, it shows the numbers per collection and asks you to type `yes`. Rows an exact import removes or replaces are first written to `port/removed-<time>.json` (`{ removed, replaced }`); when that file cannot be written, nothing is changed and the move is undone. Before the import it plans again, and stops (and undoes) if the new store changed meanwhile.

**A daemon that starts on a store it left.** This happens when the `.env` store lines went back by accident (a stale editor buffer, a hand edit). At its start the daemon looks for `meta/left` in the store it runs on. When it is there, the daemon:

- writes nothing into that store, and holds the copy gate with its own sentence: the board answers 409 with it, and a CLI fails with "not written (…)" and the same sentence;
- writes `device.json`'s `store` first (the store it started on, `held: 'left'`), raises the problem `store:left` (Errors page, with a macOS notice), shows the sentence in Settings → Store, and makes `ks-flow:store` an error in the doctor;
- keeps its door, links and jobs closed (it is not past its start), so the other Macs see this one as away;
- looks again every minute.

There are two ways out: put the store lines of the store this Mac moved to back in `.env` and run `ks-flow restart`, or run `ks-flow store-switch --go --carry-this-store`. A daemon that finds the store clear (the lines were put back and ks-flow restarted, or the note is gone) opens the hold in `store-copy.json` again, whichever run wrote it, and goes on.

**`ks-flow store-switch --back`** undoes the last move. After a finished move it is a move the other way, to the store this Mac came from, with the same steps and guards, and it sets the shared choice to that store with a new time, before ks-flow is started, so every other Mac is asked to move back too. It needs this Mac to run on that move's target; otherwise it says there is nothing to take back and points at `--go`; and when the last move failed or was undone it says there is no move to take back. For a move that stopped half way (the lock, or a journal that says `moving`) it is the clean-up above. It needs a terminal, like `--go`.

**`ks-flow store-switch --status [--json]`** needs no terminal. It prints the choice, the store this Mac runs on, a move that runs or stopped half way, the last move, whether the store carries `meta/left`, and what to run next. It reads files and the store once (5 seconds), and never starts a server: on PocketBase it reads only while ks-flow runs.

**In the store: `meta/port` and `meta/left`.** Each store carries its own record. `meta/port` says when and from where it was filled (`from`: `flat`, the first-start copy; `switch`, a move, with `fromStore`; `recopiedAt` after a `recopy`). `meta/left` says this Mac left it: when, and for which store. Both exist on both kinds of store (PocketBase keeps them as rows of its `meta` collection). A move writes `meta/left` into the store it leaves and removes it from the store it moves into; its undo puts them back as they were.

**Which `.env` lines name the store.** The data folder's `.env` is the one place that names it, for `DB_PROVIDER`, `FIRESTORE_MODE`, `FIREBASE_PROJECT_ID`, `FIRESTORE_ROOT` and `FIRESTORE_CREDENTIALS` (and their `CLAUDE_PLUGIN_OPTION_…` forms): a line in `.env` wins over the environment and over the plugin's own setting, in the daemon, the CLIs, the board and `bootstrap.sh`, and the running store is what `.env` names. A move rewrites only the first three. See [Configuration](#configuration-plugin-configure-all-optional).

**Moving to PocketBase when its program is not on the Mac.** ks-flow downloads the PocketBase program only while PocketBase is its store, so a Mac on Firestore may not have it. `--go` then stops at the probe and says where to get it (github.com/pocketbase/pocketbase/releases, the version `bootstrap.sh` names) and where to put it (`<dataDir>/pocketbase/pocketbase`). The move downloads nothing. When it needs PocketBase and none answers, it refreshes the PocketBase migrations from the plugin (a server with older migrations would lack a collection the move writes, and the move would back out every time), starts the server on the usual port itself for the move, and stops it again before ks-flow starts. A server that answers (ks-flow's own, while it runs) is used as it is. A server a killed move left running is stopped by the undo.

**Moving between two Firestore projects.** The move opens a second connection for the other project. A normal daemon runs on one project, as before.

**What is kept:** `.env.before-switch`; `store-switch.json`; the last three `port/switch-<time>/` bundles (older ones are deleted after a move succeeds); `port/removed-<time>.json`. Neither store is deleted.

**Known limits, said plainly.**

- A Firestore write that timed out can still land after the undo looked at that store. The store then carries a `meta/left` the undo did not see, and a daemon started on it holds with `store:left`. It is safe, and confusing: the two ways out above apply.
- After a finished move the lock goes after ks-flow was started, so the new daemon can wait up to 30 seconds before it goes on.
- A lock whose process id was reused by another `store-switch` process counts as a move that runs: `--go` and `--back` then refuse, and the person deletes `<dataDir>/store-move.lock` by hand.
- An outbox entry written before entries named their store is sent only when no lock exists and no move started after it was written (see [Offline mode](#store-firestore-cloud)); otherwise it goes to `outbox/failed/`.
- A note deleted on a Mac marked `incomplete` (see [One master](#one-master)) can come back on the next master.

#### The move's lock and journal

- **The lock** is `<dataDir>/store-move.lock`, created at the start of step 3 with an exclusive create (a temporary file and a hard link, so it never exists without its content) and removed only when the move ended: done, undone, or cleaned up by `--back`. While it exists: the daemon, at the very start (before PocketBase is started or any store opened), writes nothing, opens no door, raises the problem `store:moving` (with a macOS notice), shows it in Settings → Store, makes `ks-flow:store` an error in the doctor, and looks again every 30 seconds; the board answers 409 and every CLI refuses to write ("not written (…)"), on both store kinds; a second `--go` or `--back` refuses; and `bootstrap.sh` leaves a PocketBase store alone (it does not refresh the migrations, download the program, append to `.env` or run `superuser upsert`, and says one line on stderr). The sentence is always: "A store move is running, or stopped half way, on this Mac. If no move is running, run: ks-flow store-switch --back" (the daemon's problem adds when the move started and whether its process still runs: information only, it holds either way). A move no longer writes `store-copy.json`. The few milliseconds between bootstrap's check of the lock and its append to `.env`, when a move takes the lock in between, are accepted: the worst outcome is that the two PocketBase admin lines are lost, and the next bootstrap makes them again.
- **The journal** is `store-switch.json` (`v: 2`). Each act is written before it is done and again after, each write fsynced. The acts are `lockTaken`, `stopped`, `exported`, `envRewritten`, `importStarted`, `importDone`, `targetPortWritten`, `targetLeftRemoved`, `sourceLeftWritten`, `choiceWritten` (only `--back`) and `started`, with what an undo needs for each (the store lines as text, the notes it replaced; never the key file).
- **One undo.** The move's own failure, a signal and `--back` all call the same undo, which reverses exactly what the journal lists, in reverse order, and looks at how things are before it changes anything, so it is right when an act was recorded and never happened, and when it runs twice. It puts the store lines back, restores or removes the notes the journal names (`meta/port` of the target as it was before, `meta/left` of the target if the move removed one, `meta/left` of the store left, the shared choice for `--back`), stops a PocketBase server the move started, removes the lock, and starts ks-flow on the store this Mac left. Rows the move wrote into the new store stay there: no `.env` names it after the undo, and the next move fills it exactly.
- **Cut off.** Ctrl-C, SIGTERM and SIGHUP (also at a question) run that undo ("Stopped by <signal>: undoing what the move did."; exit 130, 143 and 129); before the lock they change nothing. An act in hand ends first (up to 15 seconds), so a write on its way does not land after the undo looked. Once `started` is recorded as done, a signal undoes nothing. A kill that no handler sees (SIGKILL, a power cut) leaves the lock with a process that is gone: the daemon holds, the board and the CLIs refuse, and **the one way on is `--back`**. A new `--go` runs the same clean-up first and tells you to run `--go` again. `--back` asks `y/N` ("A move from <A> to <B> stopped half way (started <time>). Put this Mac back on <A>?"), puts the store lines back to the store this Mac left, restores or removes the notes the journal names, removes the lock and starts ks-flow. That is always right, because while the lock existed nothing but the move wrote anywhere: the old store still holds the newest rows. When an undo cannot put something back (a store does not answer, `.env` cannot be written), the lock stays, the journal stays `moving`, it says what to do, and running `--back` again tries again.

#### Why a Mac never moves by itself

An earlier version moved every linked Mac by itself the moment a choice arrived: its daemon exported, rewrote `.env`, restarted and imported. It was taken out, for these reasons: a Mac that came up on a store it had left (the `.env` store lines went back) followed the choice again and replaced the live store's rows with the old ones; the store's name lives in three places (the plist, the daemon's environment, `.env`), and they fought; one mistyped project id sent every linked Mac that had a key into a restart; and none of the restart path could be tried before a real Mac. So a person moves each Mac with one command, in the foreground. That is how it stays: one command per Mac.

### Adding a device

On the new Mac:

1. [Brand-new setup](#brand-new-setup) steps 1–4: tools, plugins, `/ks:setup`, and **its own tokens** (`! ks-config secret …`): the Keychain doesn't travel.
2. **Its own store.** PocketBase needs nothing. If this Mac uses Firestore, it needs its own copy of the key file, copied over by you (never through chat or git). Without a store chosen for all Macs: `! ks-setup store firestore --project ks-flow --credentials <key.json>`. With one: put the key's path in the Mac's `.env`, then run `ks-flow store-switch --go` on it (see [The store switch](#the-store-switch)).
3. **Its own GCS credentials** in its `.env`, if cloud backup is on. The switch and the bucket are shared (they reach the new Mac through the link).
4. **Check no device id came along**, if `~/.config/ks` was copied (Migration Assistant, synced dotfiles): `ks-config get ks.KS_DEVICE_ID` must print nothing before the first start. If it prints an id, `ks-config unset ks.KS_DEVICE_ID`. The daemon then generates this Mac's own on its first start.
5. `ks-flow start`, then `ks-flow open`. On Firestore, a new Mac on a database that already has a master takes only the Slack names from the old layout; the rest comes over the links.
6. **Tailscale on both Macs**, signed in to the same account, and the same ks-flow version on both (`ks-setup update`).
7. **Link** (typed by you): `ks-flow link --offer` on one Mac, `ks-flow link <code>` on the other, then `ks-flow link --list` on either. The Mac appears in Settings → Devices on both boards.
8. **Name it** in Settings → Devices.
9. **Remote Control in the project**, on every Mac: `/ks:setup` suggests it from the second Mac and, once you agree, runs `ks-setup remote-control --yes`. Claude sessions in the KarmaSuite checkout then start with Remote Control, so agents on different Macs see each other in `/peers` and can message each other.
10. **Master:** leave it where it is, or pick this Mac (it needs `ks-master` loaded by its launcher and the Slack token). See [One master](#one-master) for what moves.
11. `ks-setup doctor` shows `this device: <name> (<id>)`, and `ks-flow:door`, `ks-flow:links` and `ks-flow:master` say how the door, the links and the master are.
12. **Shared memory**, if the other Macs use it: `ks-setup memory init <repo URL>` and `ks-setup memory link` (below).

### Updating from 0.9

Before 0.10, Macs shared one Firestore database as their channel. Now they are linked, and each Mac has its own store. The update needs no one-time move of the data and no copy tool. The order, for two Macs (call them A, the one that has used the board most, and B):

1. **Try the link from a branch first, if you can.** A build from a branch (a clone that is not on `main`, or has uncommitted changes) copies a Mac's data into its own part but never marks the old layout. A Mac still on 0.9 on the same database keeps working while you try, and the whole way back stays open. A PocketBase Mac has nothing to copy. **To try the branch, put `FIRESTORE_ROOT=ksFlowTrial` in the data folder's `.env`, and remove the line before going back to 0.9 or updating for real.** The branch then works in its own part (`ksFlowTrial/<id>`), and the real start finds `ksFlowDevices/<id>` empty and copies fresh. Without it, the branch copies into the Mac's real part, and a Mac that then goes back to 0.9 writes to the old layout, where the part never sees it: the real update catches that (the daemon holds with `store:recopy`) and the way out is `ks-flow port-store recopy` ([Back to 0.9 after the copy](#back-to-09-after-the-copy-recopy)).
2. **Before updating,** have Tailscale installed and signed in to one account on both Macs. `ks-setup doctor` shows its `tailscale` check only once two Macs are on the board, so on a single Mac it prints nothing about Tailscale between the update and the first link.
3. **Update both Macs close together** (`ks-setup update`; a daemon also updates itself once it hears of the release). A release build marks the old layout after its first copy (see [The mark](#the-mark-and-the-way-back)), so a Mac still on 0.9 stops writing there and updates itself.
4. **What the first start does** on each Mac. A PocketBase Mac: nothing is copied, its rows stay. A Firestore Mac: the first-start copy (above). The board answers 409 "ks-flow is copying its data…" for a minute, and the Errors page shows `store:copy` while the copy waits.
5. **Link the Macs** (Tailscale, then `ks-flow link --offer` on one and `ks-flow link <code>` on the other). Until they are linked, each board shows only its own Mac's cards, a command for the other Mac is refused, and a Mac that is not the master gets no note or Briefing notices (they are read from the master's door).
6. **Check:** `ks-flow link --list` shows the other Mac online; Settings → Devices lists both and shows which Mac is the master; `ks-setup doctor` has no warning for `ks-flow:door`, `ks-flow:links` or `ks-flow:master`; each board shows both Macs' cards; the notes and Briefing show on both boards.
7. **The store, if you want another one.** The update changes no Mac's store. To use the other kind, choose it in Settings → Store, then run `ks-flow store-switch --go` in a terminal on each Mac, one at a time. Each move stops ks-flow on that Mac while it runs, and a person types its answers ([The store switch](#the-store-switch)). **Do not run it on real data before it has been tried on a Mac whose data can be lost.** Until a Mac is moved, it says so (Settings → Store, `store:choice`, `ks-setup doctor`), and keeps working on its own store.
8. **A Mac that is gone:** adopt its rows ([Adopting a Mac that is gone](#away-and-forgotten-devices)).

**What can happen on the way.**

- Two Macs whose clocks differ by more than five minutes: each takes nothing time-stamped from the other (settings, master choice, store choice) and shows `clock:<device id>` on its Errors page ([A wrong clock](#a-wrong-clock)).
- A daemon that comes up on a store it left (the `.env` store lines went back): it writes nothing, and says so (`store:left`; [The store switch](#the-store-switch)).
- A Mac that ran 0.9 again after its copy: its daemon writes nothing and says so (`store:recopy`); run `ks-flow stop`, then `ks-flow port-store recopy` ([Back to 0.9 after the copy](#back-to-09-after-the-copy-recopy)).
- A store move that was cut off: the lock holds everything on that Mac until `ks-flow store-switch --back` (`store:moving`; [The store switch](#the-store-switch)).
- A command that had reached a Mac's daemon but had not run when that daemon restarted is refused; post it again. So is one whose row was changed after it was handed over ([Message board](#message-board-commands-commands)).

**The way back, at each point:**

- Before the update, nothing has changed.
- After a copy that did not mark (a branch build), the old layout is untouched: 0.9 works on it as before.
- After the mark: `ks-flow port-store unmark`. It puts both old numbers back and no Mac marks again, so a Mac on 0.9 writes to the old layout again and does not start its update. What the 0.10 Macs wrote into their own parts since then is not in the old layout. `ks-flow port-store mark` marks again.
- After linking: `ks-flow unlink <device>` on both Macs.
- After a move of the store: `ks-flow store-switch --back` on that Mac, in a terminal (a move the other way; it also sets the shared choice back, so the other Macs are asked to move back). A move that was cut off is cleaned up with the same command (it puts the store lines back and removes the lock); one that failed was undone by itself. The old store is left as it was, apart from the note `meta/left`.

### A wrong clock

Three times that a linked Mac sets with its own clock decide which copy wins: when the shared settings were saved (`sharedUpdatedAt`), when the master Mac was chosen (`masterAt`), and when the store was chosen (the choice's `at`). Two rules keep a wrong clock from winning, and they work together:

- **Each time is read as a time, and judged by itself.** A time must be a time with a zone, not text. One that cannot be read is not taken: that Mac's other times are still judged on their own (an unreadable `masterAt` does not stop its store choice). This Mac's own value that cannot be read counts as none. The log says so once.
- **The two clocks are compared when the Macs connect.** The door's `hello` carries the door's time. Each time this Mac's daemon connects to a linked Mac's door, it compares that time with its own clock (against the middle of the call). More than five minutes apart, in either direction, opens the problem `clock:<device id>` on this Mac. While it is open, nothing time-stamped from that Mac is taken here: not its shared settings, its master choice or its store choice. It is not told whose clock is wrong, and each of the two Macs compares on its own side. A later connection within the limit closes it, and that Mac's choices count again. An older door that sends no time opens nothing.

- **What you see:** one problem on the Errors page for each such Mac, "Clocks of two Macs", with a macOS notice and the sentence "This Mac's clock and <name>'s differ by more than five minutes. Check the date and time on both." It is closed quietly when the daemon starts, and opens again at the first hello if the clocks still differ.
- **What you do:** check the date and time on both Macs (macOS: set automatically), then let the daemons connect again (`ks-flow restart` does it). Then save the choice again on the Mac that was wrong (the setting, the master or the store), so that it carries a right time: a time set while a clock ran ahead stays in the settings and would beat a later, real choice.

### Moving data between stores (`ks-flow port-store`)

On Firestore the first start copies what a Mac owns from the old layout (above), and a [move](#the-store-switch) (`ks-flow store-switch --go`) copies a Mac's rows when the store changes. `ks-flow port-store` is for what is left: moving a Mac's rows from one kind of store to the other by hand (a move does the same with the same code), adopting a Mac that is gone ([above](#away-and-forgotten-devices)), the mark, and coming back from 0.9 (`recopy`). It has been tested on fixture stores (the memory store and a throwaway PocketBase); **it has not been run on real data yet.**

```
ks-flow port-store export [--own] [--out <dir>] [--orphans <deviceId>]
ks-flow port-store import <bundle> [--write] [--force] [--as <deviceId>]
ks-flow port-store unmark [--yes]
ks-flow port-store mark [--yes]
ks-flow port-store recopy [--yes]
```

- **`export`** reads a store and writes a **bundle**, a folder (default `<dataDir>/port/<timestamp>/`). It changes nothing in the store it reads, and the daemon may stay running. On PocketBase it reads this Mac's store. On Firestore, without `--own` it reads **the old layout** (every Mac's rows that 0.9 wrote) and says so; with `--own` it reads this Mac's part (and, on the master Mac, the notes, reminders and Briefing).
- **`import`** takes this Mac's part of a bundle and writes it into the store that `<dataDir>/.env` names (on Firestore: this Mac's part). It is a **dry run** unless you add `--write`. Run the dry run first and read it: one line per kind of row with how many would be added, how many are already there and how many are kept.
- **`unmark`** is for Firestore only: it puts the old layout's data format and version back to what the mark replaced, and no Mac marks it again (see [The mark](#the-mark-and-the-way-back)). It needs a terminal or `--yes`.
- **`mark`** is for Firestore only: it makes the mark by hand again after an `unmark`. It needs a terminal or `--yes`.
- **`recopy`** is for Firestore only: it copies the old layout into this Mac's part again, after this Mac ran 0.9 following its first copy. It needs ks-flow stopped, and a terminal or `--yes`; see [Back to 0.9 after the copy](#back-to-09-after-the-copy-recopy).

**The bundle is private.** It holds your notes and Briefing texts, so the folder is made with mode 0700 and its files with 0600. It holds no token. Carry it to the other Mac yourself (AirDrop, a USB stick) and delete it when you are done. It is yours alone: do not share it or commit it.

| File | Holds |
|---|---|
| `manifest.json` | When and where it was exported (`from`: the store's kind, project and folder or URL), whether it is `--own`, the master Mac, the counts per file and the rows that had no Mac. Written last: a folder without it is not a bundle. |
| `device-<deviceId>.json` | One Mac's record (name, label) and its rows: cards, sessions, backup index and runs, master events and the commands it was asked to run. |
| `person.json` | Reminders and notes, Briefing items and runs, daily logs. Not written by `--own` on a Mac that is not the master. |
| `settings.json` | The five shared settings blocks, when they were saved, and the master Mac. |
| `slack_names.json` | The Slack id to name cache. |

Rows are sorted, so two exports of the same store are the same bytes (only `exportedAt` differs). Rows with no `deviceId` go into the file of `--orphans <deviceId>` (default: the Mac that exports), and the manifest counts them apart. Commands that are still waiting for a Mac that is away are not in the store, so they are not exported.

**By hand, from one store to the other.** The way to move a Mac is `ks-flow store-switch --go`. By hand is for a Mac that was set up again, a Mac that is gone, or rows that travel in a bundle: on the Mac, `ks-flow port-store export --own` while the old store runs; `ks-flow stop`; point `.env` at the new store; on Firestore, start ks-flow once on it, wait until its first-start copy is done (the part has its `meta/port`) and `ks-flow stop` again, since an import refuses a part the copy has not filled; `ks-flow port-store import <bundle>` (read the dry run), then the same with `--write`; `ks-flow start`. The way back is the old `.env` lines: the old store was only read, and a move by hand writes no `meta/left`.

**What import does.** It takes `device-<this Mac's id>.json` (`--as <deviceId>` takes another Mac's file, for a Mac whose id changed or that is gone: its rows get this Mac's id), `person.json` only when the Mac whose file it takes is the bundle's master, and `slack_names.json` always. It puts each row in with the store's own writes, so PocketBase and Firestore both work, and stamps it with this Mac's id (a row that had none gets one). `settings.json` goes into `board-settings.json` only when it was saved later than the file, and the master Mac is taken only when the file has no `masterAt` (also when it names a master) or an older one.

**Three import modes.** `merge` is the default and the only one a person's `import` reaches: rows are added by id, a row in the store that is newer, or that cannot be compared, is kept, and nothing is removed. The first-start copy merges too. `exact` makes the store hold exactly the incoming rows (see "The incoming set wins" under [One master](#one-master)). It is used in three places only: a store move (`ks-flow store-switch --go` and `--back`), a take-over from a linked old master whose set is complete (the four person-level collections), and `port-store recopy`. `add` writes only the rows the store lacks: a differing row is kept whatever its time says, and nothing is removed. It is used in one place only, a take-over from a linked old master whose set is not complete. `port-store import` and the first-start copy cannot reach `exact` or `add`.

**What it refuses**, each with a sentence:

- the target is the store the bundle came from (compared by the store's kind and project, or PocketBase's URL, folder and Mac; on Firestore also the root: a bundle from the old layout can go into this Mac's part of the same project);
- the daemon is running (`--write` only; `ks-flow stop` first; the check is the launchd agent `com.ksflow.ingester` being loaded, or something answering on the door port; a dry run only says so);
- the store already holds rows of what it would write, unless `--force`: then rows are merged by id and a row in the store that is newer (`updatedAt`), or that cannot be compared, is kept;
- the bundle has no file for this Mac (it lists the files it has);
- this Mac's part is not filled yet, so the copy gate holds writes: "this device may not write to the store now: <the gate's sentence> The import writes this Mac's part, which the copy has not finished filling. Start ks-flow (ks-flow start), wait until the copy is done, stop it (ks-flow stop), then import again." (A write block that an older daemon left in its status file gets its own sentence: start ks-flow once so it refreshes its status, stop it, then import again.)

A second run with the same bundle changes nothing and says so. After a write it reads the rows back and says whether every one is in the store. PocketBase belongs to the daemon: with the daemon stopped, import starts the same server on its own port for the run and stops it. If its program is missing, `ks-flow start` downloads it (then `ks-flow stop`, and import with `--force`: the daemon will have rebuilt some cards from disk).

### Shared memory

Claude Code keeps its auto memory per Mac (`~/.claude/projects/<path>/memory/`),
and its docs offer no remote or synced memory. Its `autoMemoryDirectory` setting
can move a project's memory anywhere, so with several Macs it can live in one
**private git repo**, cloned on every Mac at `~/git/claude-memory`, one folder
per project. Optional: off until `ks.KS_MEMORY_DIR` is set.

- **Set up** (`/ks:setup` suggests it from the second device): create an empty
  private repo once, then on each Mac `ks-setup memory init <repo URL>` (clones
  it, seeds an empty one, sets `ks.KS_MEMORY_DIR`) and `ks-setup memory link
  [<project folder>…]` (default: the KarmaSuite checkout).
- **Linking a project:**
  - Moves this Mac's memories into `<clone>/<project>/`, never overwriting the
    repo's, and merges `MEMORY.md`.
  - Keeps the old folder as `memory.linked-<date>`.
  - Sets `"autoMemoryDirectory": "~/git/claude-memory/<project>"` in the
    project's `.claude/settings.local.json`; `ks-setup` carries it into existing
    worktrees, and `create-worktree` copies it into new ones.
  - Writes the setting in the `~/` form, so it is the same on every Mac whatever
    the user name. `ks-setup memory status` lists what is and isn't linked.
- **Sync, by the daemon** (`src/lib/memory-sync.ts`). No periodic fetch:
  - **Push:** a watcher on the whole clone reacts to any file in it (a memory, a
    project's `MEMORY.md`, the README), never to git's own `.git/` or Finder's
    `.DS_Store`. Each change (re)starts a 2-min quiet window. Once it passes, the 15 s clock's `memory` job commits everything,
    pulls (rebase) and pushes, and publishes the new HEAD as
    `memoryHead` in this device's record (which linked Macs see). A burst of saves (a memory file, then the index,
    often several) is one commit.
  - **Pull:** another device's `memoryHead` that this clone lacks, seen by the
    link the daemon already follows, makes the next tick pull.
  - **When it starts:** the daemon syncs once at start, for changes made while
    it was down.
  - **When it waits:** a push from outside ks-flow arrives at the next sync. The
    sync's own pull and commit touch files too; the window they start finds a
    clean tree and stops at `git status`, with no network.
- **Home paths:** every Mac reads the same files, and the home folder differs per
  Mac. Before each commit the sync rewrites `/Users/<name>/…` to `~/…` in the
  changed memories; `memory link` does it for the ones it moves in, and the KS
  rules ask agents to write `~/…` in the first place.
- **Conflicts:** memories are one fact per file, and `MEMORY.md` merges with
  git's union driver (`.gitattributes`), so index lines added on two Macs at
  once both stay. A real conflict (one memory changed on both Macs) aborts the
  rebase, and the sync retries every 2 min. It reaches the Errors page after the
  3rd failure: resolve it in the clone (`git pull --rebase`).
- **git runs through the login shell**, as the message board's commands do, so
  your SSH agent, Keychain or `gh` credentials work under launchd.
- **Sandbox:** `ks-setup claude-settings` adds the clone to
  `sandbox.filesystem.allowWrite`, so an agent can delete a stale memory there.
- **Cloud sessions** (claude.ai/code, routines) start on a fresh machine and
  keep nothing. To give them the memory, the environment's setup script can
  clone the repo and set `autoMemoryDirectory`; they don't push back unless it
  is set up to.

### Versioning

Macs may run different ks-flow versions for a while. No number is kept in a shared document: each Mac's own record carries its version (`daemonVersion`: ks-flow's `.claude-plugin/plugin.json` version, which bootstrap leaves in `<dataDir>/daemon/build.json`) and its data format (`schemaVersion`, an integer raised only by a change that older code would break: `SCHEMA_VERSION` in `src/lib/versioning.ts`; it is 2 now). A linked Mac publishes both in its `device` topic, and in its hello when two Macs connect.

**Compared with what.** Every daemon compares its own code with the newest `daemonVersion` and `schemaVersion` among the linked Macs (not this one, not a forgotten Mac, not a dev build). With no linked Mac nothing is behind. A **dev build** is a clone that isn't on `main`, or has uncommitted changes to tracked files (git in the plugin's folder). It never counts as the newest and never updates itself. Its board shows **dev build** next to the device chip, and Settings → Devices marks it.

**Behind on the data format** (this code's schema is older than a linked Mac's): the newer Mac answers every change this one sends with `needs update` (every call that changes something; `ping`, a read of the master's rows and `person.export` still work). Nothing is dropped on this Mac's own store, and nothing makes its board read-only: its store is its own. Being behind starts the update (below). After the update, the daemon rebuilds its cards and sessions from local files, as on any start.

**Behind only on `version`:** it keeps working, with a banner.

**The only number in a shared place** is the old layout's `meta/settings` on Firestore, raised once by the mark (see [The mark and the way back](#the-mark-and-the-way-back)). No daemon reads it to learn what another Mac runs.

**New release.** A linked Mac only says another Mac runs something newer, so the daemon also looks for a new KS release itself: at most once an hour it runs ks's `ks-setup update --check` (again right after an update, ten minutes later when another update is running, never from a dev build or while an update runs). The answer is kept in `<dataDir>/release-check.json` and shown as `release` in `version-status.json`; when it says a newer ks, ks-flow, ks-master, ks-browser or ks-suite is out, the daemon starts the same update. It also checks at once when an installed version changed since its last check (a `ks-setup update` run by hand).

**Release announcements** (`src/lib/release-announce.ts`). A push reaches the other Macs in a minute or two instead of at their hourly check. A daemon running from a clone that is on `main`, clean and level with its upstream (pushed) checks once a minute; when HEAD has changed, it writes the clone's `.claude-plugin/marketplace.json` versions as they are into its own record (`releases`, in its `device` topic). Anything unpushed is never announced. Every daemon reads the linked Macs' `releases` and keeps the newest version of each plugin (only upward). When one names a plugin newer than the one installed here, the daemon runs its release check at once, and an available release starts the update (a new target is not held by the hourly limit).

**Auto-update, always on** (no setting). A Mac behind on either, or with a new release, starts `ks-flow update` as a detached process (its own session, so the daemon restart can't kill it), output in `<dataDir>/update.log`, the outcome in `<dataDir>/update-state.json`. Each update records its target (the newest linked Mac's version, or the new release): a target it already tried is retried at most once an hour, so a release that can't be fetched yet doesn't loop, while a newer target (e.g. a release out minutes after the last update) starts at once. The banner says "updating" only while an update runs; otherwise it says how to start one. A dev build never updates itself. `ks-flow update` (also by hand; `--dry-run` prints the plan):

1. **New code**, fetched by ks's `ks-setup update` (see the ks scripts README): installed, it updates every KS plugin in the KarmaSuite checkout and each of its worktrees; a clone, `git pull --ff-only`, only on `main` with no uncommitted changes; otherwise it refuses and says why (a safety check, not a setting). An older ks without `ks-setup update` gets the old steps (`claude plugin update` for ks-flow and ks in the checkout). Another update already running is **busy**: nothing is done, the state says `busy` (not a failure), and the daemon tries again ten minutes later.
2. **Rebuild:** the new folder's `scripts/bootstrap.sh`, with the launchd job's settings carried over.
3. **Restart:** `launchctl kickstart -k` the daemon, then the board if it was running (no new browser tab).

`ks-flow update --no-fetch` is steps 2 and 3 only: what `ks-setup update` runs once it has fetched a new ks-flow (the two never call each other back).

**Notices**, as soon as a Mac is behind, a new release is out or an update fails:

- a macOS notification, once per state: "ks-flow on <name> is behind (1.4.2 → 1.5.0): updating", "a new KS release on <name> (ks 1.1.0, ks-flow 0.3.0): updating", or "…: run `ks-flow update` (<reason>)";
- a banner on every board naming each Mac behind (its `daemonVersion` and `schemaVersion` against the newest among the Macs that are not forgotten and not dev builds, and whether it is a dev build);
- one line from the ks-flow SessionStart hook on that Mac;
- `ks-setup doctor`'s `ks-flow:version` check (an error when behind on the data format, a warning when behind on the release or after a failed update) and its `ks-flow:release` line (the last release check); `ks-flow:links` also lists a linked Mac that needs an update.

Settings → Devices shows each Mac's version, amber when it is behind the newest.

### Not tried yet

What was built and tested, and what no one has run on real hardware.

**What the tests are, exactly** (913 in `src/`, 72 in `web/`, measured on 2026-11-30):

- **No test starts `daemon.ts`.** Some tests read its text: that the automatic store switch is gone from it, that its start checks come in the order lock, left store, 0.9 after the copy, first copy, and that the lock is looked at before PocketBase starts. The daemon's own loops (its start sequence, the 15 s clock, the listeners, the jobs, its holds and their problems, notices and closed door) are run by no test. For a daemon on a store it left, only `leftCheck` is tested, and for one that ran 0.9 after its copy, only `recopyCheck`; going on after the hold, raising `store:left`, `store:recopy`, `store:moving` and `store:choice`, and raising `clock:<device id>` are in `daemon.ts`, which no test runs.
- **The link layer** runs in tests as two `PeerNet`s in one process, with the daemon's own table of operations (`buildOps`) behind them, on loopback addresses. The board was tested against a fake door, and against the real table behind a real door on one Mac. The board's tests call its route handlers and library functions: no page is rendered by any test.
- **Nothing reaches Firestore or its emulator.** The Firestore code runs against the memory store, which stands in for it. A real PocketBase is used by tests only when its program is on the Mac (otherwise they skip).
- **The store move** runs in tests over two memory stores, with the stop and the start of ks-flow, `.env`, the prompts and the clock injected. It is killed at every journal act in one process (the lock a dead process leaves is imitated by forgetting it). A real child process runs it too, with its stores in files and a stop and a start that only write a line into a log: it is sent SIGINT and SIGTERM at the counts question, SIGINT at the first question and after `started`, and SIGKILL at four acts, and `--back` is then run from another process; two `--go` in two processes race for the lock. No test sends SIGHUP (it has the same handler). Each of these runs against throwaway folders.
- **Run by no test:** the real dependencies in `src/store-switch.ts` (opening the stores, `ks-flow stop`, `ks-flow start`, asking launchd), `bin/ks-flow` itself (a test reads its text), the board's pages, and `bootstrap.sh` as a whole: only its two marked blocks (`store-env` and `pb-setup`) are run, under a bare environment, and its syntax is checked with `bash -n`.

**Not tried on real hardware** (everything below was tested with throwaway folders only):

- **Two real Macs** linked over a real tailnet.
- **Tailscale itself.** The `tailscale serve` commands are written from Tailscale's documentation and from what `ks-flow inbox-check` already does. Untried: that a kept mapping across a reboot is still the right one, whether `serve` passes the original `Host` or the local one (both are allowed), and a check of Tailscale's own login header on top of the token (not built).
- **The first-start copy on a real Firestore database.**
- **The mark, `unmark` and `mark` on a real database,** with a real 0.9 Mac on it, and **`port-store recopy`** after a real trial of 0.9.
- **Normal running inside a Mac's part of a real Firestore:** the listeners, the offline outbox, the board's reads, a day of the daemon's jobs.
- **A real store move:** the real stop and start (`ks-flow stop` and `ks-flow start` through launchd), `bootstrap.sh` rendering the plist from the new `.env` and standing back while the lock exists, the PocketBase server that a move starts when none answers, a real Firestore (the probe's time limit, the import, `meta/left`), and a move between two Firestore projects. **Do not run `ks-flow store-switch --go` on real data before it has been tried on a Mac whose data can be lost.**
- **A daemon that starts on a store it left, on a store move's lock, or after 0.9 ran,** on a real Mac: its hold, its problem and its notice.
- **`clock:<device id>` between two Macs:** two clocks that really differ.
- **A take-over of the notes and Briefing between two real Macs,** a switch back, and the notes that waited for an old master.
- **The message board between two Macs:** a command handed over through a real door, and a daemon restart with one waiting.
- **`port-store` on real data,** adoption of a gone Mac included.

## CLI (`bin/ks-flow`, on PATH while enabled)

| Command | Purpose |
|---------|---------|
| `ks-flow start` | Start the daemon (+ PocketBase when it is the store) and the board (no browser tab); builds/installs on first run. |
| `ks-flow open` | Build and open the board UI in the browser. |
| `ks-flow close` | Stop the board UI server. |
| `ks-flow stop` | Stop everything — board UI, daemon, and PocketBase. |
| `ks-flow restart` | `stop`, then `start`: the daemon and the board come back and re-read their config. Run it after a `ks-config` change (the daemon reads config once, at start; `start` alone keeps a running daemon). |
| `ks-flow update [--dry-run] [--no-fetch]` | Update this Mac's ks-flow to the newest release (the fetch is ks's `ks-setup update`: every KS plugin, in the KarmaSuite checkout and its worktrees; a clone: `git pull --ff-only` on a clean `main` only), rebuild, restart the daemon and the board. `--no-fetch`: rebuild and restart only. The daemon runs it on its own when a linked Mac runs a newer version or data format, or its hourly check finds a new release. See [Versioning](#versioning). |
| `ks-flow status` | Status of all services: daemon, store (PocketBase, or Firestore with whether this Mac's part is copied and its offline outbox count), board UI. |
| `ks-flow migrate-store` | Retired. It prints "ks-flow migrate-store is retired." and "Choose the store on the board (Settings → Store), then run: ks-flow store-switch --go", and exits 2. See [The store switch](#the-store-switch). |
| `ks-flow install-daemon` | The old name of `start`. |
| `ks-flow port-store export [--own] [--out <dir>] [--orphans <deviceId>]` | Copy a store's rows into a private bundle folder. On Firestore, without `--own` it reads the old layout (every Mac's rows that 0.9 wrote); with `--own` this Mac's part. Changes nothing in the store. See [Moving data between stores](#moving-data-between-stores-ks-flow-port-store). |
| `ks-flow port-store import <bundle> [--write] [--force] [--as <deviceId>]` | Copy this Mac's rows from a bundle into the store `.env` names (on Firestore: this Mac's part). A dry run unless `--write`; needs the daemon stopped. Refuses the store the bundle came from. `--as` takes another Mac's file (a Mac that is gone). Merges by id; never the exact mode. |
| `ks-flow port-store unmark [--yes]` | Firestore only: put the old layout's data format and version back to what the mark replaced, and write `unmarkedAt`, so a Mac on ks-flow 0.9 writes there again and no Mac marks it again. Needs a terminal or `--yes`. See [The mark and the way back](#the-mark-and-the-way-back). |
| `ks-flow port-store mark [--yes]` | Firestore only: mark the old layout again by hand after an `unmark` (clears `unmarkedAt`). Needs this Mac's copy to be done, and a terminal or `--yes`. |
| `ks-flow port-store recopy [--yes]` | Firestore only: this Mac ran ks-flow 0.9 after its first copy, so copy the old layout into its part again (the old layout's rows win; the rows it replaces or removes are kept first in `port/removed-<time>.json`). Needs ks-flow stopped, and a terminal or `--yes` (without a terminal only when it would remove nothing); asks you to type `yes`. Does not start ks-flow. See [Back to 0.9 after the copy](#back-to-09-after-the-copy-recopy). |
| `ks-flow store-switch --go [--carry-this-store]` | Move this Mac to the store chosen for all Macs (Settings → Store), in the foreground, in a terminal (there is no `--yes`), in seven steps: it checks, probes the new store, takes the move's lock and stops ks-flow, copies this Mac's rows out, changes only the store lines of `.env`, copies the rows in, and starts ks-flow. Ctrl-C undoes it. A move that was cut off is cleaned up first. `--carry-this-store` carries the rows of a store this Mac left. **Do not run it on real data before it was tried on a Mac whose data can be lost.** See [The store switch](#the-store-switch). |
| `ks-flow store-switch --back` | Undo the last move (a move the other way; the shared choice follows), or clean up a move that was cut off (it removes the lock). Needs a terminal. |
| `ks-flow store-switch --status [--json]` | The store chosen for all Macs, the store this Mac runs on, a move that runs or stopped half way, the last move, whether the store carries `meta/left`, and what to run next. Needs no terminal. Reads files and the store once. |
| `ks-flow daemon` | Run the ingester in the foreground (debug). |
| `ks-flow set-project <path>` | Re-point the tracked project (rewrites `project.conf`, re-backfills). |
| `ks-flow backup [target] [options]` | **The one uploader.** Targets: nothing = every live worktree; `--unit <id>`; `--worktree <path> [--identifier <id>]` (one worktree, live or about to be deleted); `--completed` (units whose worktree is gone). Options: `--since-hours <n>`, `--force`, `--dry-run`, `--json`, `--reindex` (upload nothing; rebuild the store's backup index from the bucket), `--runs` (upload nothing; print the run history), `--trigger <daily\|manual\|unit\|removal\|completed>` (recorded with the run; inferred from the target when left out). Every mode that uploads or writes the index checks the copy gate first and stops with its sentence ("not written (…)") while this Mac's part is being filled or held. |
| `ks-flow session [<unit>] [--json]` | The Claude Code process live in a unit's worktree, as the daemon recorded it: `{ unitId, worktreeDir, workflowDir, activeSession, liveSessions, deviceId, device, local }`. A card on another device prints `on <name>` (`--json`: the record with `local: false`) and exits 1, since its pid and tmux pane are that device's. Exit 1 for an unknown unit or one with no live session; exit 2 when the store is unreachable or the running daemon predates live-session tracking. No unit lists every unit with a live session. The record can be up to one tick (15s) old, so check the pid before signalling it. |
| `ks-flow device-id [--json]` | This device's id on the board (`KS_DEVICE_ID`, else the stored `ks.KS_DEVICE_ID`, else the daemon's `device.json`, else generated). `--json`: `{ deviceId, defaultName, source, hardwareMatches }`. See [Several devices](#several-devices). |
| `ks-flow devices [--json] [--live]` | This Mac and the linked ones: this Mac first (marked `*`), then by label. Read from the daemon's cache `<dataDir>/devices.json` (instant, offline; a line says how old it is); with `--live`, or when the cache is missing, built from this Mac's own record and the link files (no other store is read). Plain: a table of label, name, id, last seen and flags (`this device`, `master`, `stale`, `forgotten`). `--json`: `{ source: cache\|store, updatedAt, self: <deviceId>, devices: [{ label, name, deviceId, lastSeenAt, self, master, forgotten, stale, sessions }] }` (`name`: yours, else its default name; `stale`: not seen for 5 min, against now; `updatedAt`: the cache's last write, or now). It never exits 2: when this Mac's own store does not answer it falls back to the cache and the link files, so `--live` exits 0 too. See [Several devices](#several-devices). |
| `ks-flow peers [--md\|--json]` | Every running Claude session on this Mac and the linked Macs (each device's `sessions`, the other Macs' from their last copy), grouped by device, this one first: device (`A · name`), peer name (`(you)` = the asking session, by `$CLAUDE_PID`), ticket, the card's title, state (`working`, `idle`, `waiting on you`, or `last seen …` for a device quiet for 5 min), address (`bridge:<Remote Control id>`; on this device the name works too; none = not reachable), tmux pane, started. A device with no session still gets a row. This Mac's row comes from its own store, from the daemon's cache when the store can't answer (10 s; a line says how old); exit 2 when it can't answer and the daemon has written no cache yet. `--md`: a Markdown table (what agents show; the KS rules' "Peers"); `--json`: `{ source, updatedAt, self, rows: [{ device, session, state, address, you }] }`. |
| `ks-flow card-owner <unit> [--json]` | Which device a card is on, decided from this Mac's store and the linked Macs' last copies: owner id and name, whether it is this one, whether the owner still has its worktree or a live session, and what `ks-start-ticket` would do (`decision`: `none`, `refuse`, `move`; `message` says it). Exit 2 when the store can't answer. |
| `ks-flow card-move <unit> [--json]` | Move a card to this device, only once its owner no longer has its worktree or a live session: it asks the old owner to give the card up (`card.release`; queued while that Mac is away). Exit 1 when the owner refuses (still in use there) or is not linked with this Mac; exit 2 when it can't be moved (the store does not answer). A forgotten owner is not asked. The only way a card changes device; `ks-start-ticket` runs it and refuses on exit 1. |
| `ks-flow link --offer` | On one Mac: print a link code (works once, for 10 minutes) and publish this Mac's door if it is not yet. Needs a terminal or `--yes` (exit 2 without). The daemon must run: exit 1 when it does not answer in 15 s, or when it says no (for a door that cannot open it says why at once). See [Linking and unlinking](#linking-and-unlinking). |
| `ks-flow link <code>` | On the other Mac: link with the Mac that made the code. Same terminal rule and exit codes as `--offer`. |
| `ks-flow link --list [--json]` | This Mac's door (address, or why it has none) and each link: online, away since, unlinked there, calls waiting. Reads files only. |
| `ks-flow unlink <device> [--forget] [--yes]` | Remove a link (`<device>`: label, name or id prefix of 6+ characters). Asks `y/N` first, unless `--yes` (an answer other than yes: "Nothing was changed", exit 1). Without `--forget` the copy and the calls waiting for it are deleted (waiting notes stay); with it the last copy stays on the board, marked forgotten. Exit 2 for no terminal (without `--yes`) or no such linked device. |
| `ks-flow device-run <device> <command> [<arg>] [--from <who>] [--note <why>] [--wait [<s>]] [--json]` | Post a command for a device's daemon (see [Message board](#message-board-commands-commands)). `<device>` is a label (`A`), a name, an id (6+ characters) or `self` (this Mac: needs this Mac's daemon to read the event that names the command). Exit 0 ok or posted; 1 failed, refused or expired; 2 usage, or not posted; 3 `--wait` ran out; 4 the device is away and the command is queued (15 min). |
| `ks-flow commands [--limit <n>] [--json]` | The newest commands: this Mac's own and every linked Mac's (their last copy). Exit 2 when this Mac's store can't be read. It never exits 4: only `device-run` does. |
| `ks-flow backup-enabled` | Exit 0 when cloud (GCS) backup is switched on in Settings, else 1. Checked by `remove_worktree` and `ks-start-ticket`. |
| `ks-flow restore --unit <id> [--overwrite] [--workflow] [--workflow-only] [--workflow-dir <path>] [--overwrite-time-log] [--dry-run] [--json]` | Restore a unit's backed-up transcripts into `~/.claude/projects/<encoded>`, and merge its time log. Local files win unless `--overwrite`. Reads per-file objects, falling back to a legacy `transcript.tar.zst`. `--workflow` also unpacks the workflow folder; `--workflow-only` unpacks just that (no sessions, no time log); `--workflow-dir` says where it goes instead of working it out; `--overwrite-time-log` replaces the local time log instead of merging. |
| `ks-flow briefing <context\|find\|add\|evidence\|run\|daily> …` | The master session's read/write path for the [Briefing](#briefing-briefing), on the master Mac only (it refuses, exit 2, on another Mac and on the master Mac while it takes the Briefing over: the sentence names the master Mac or says to try again in a minute): read what's known, look up items by thread, add or update items, attach evidence, record runs, write the daily log. Its writing commands check the copy gate first and stop with its sentence while this Mac's part is held. It has no archive or delete: only the board archives. See `docs/briefing.md` ("CLI"). |
| `ks-flow inbox-check [--dry-run]` | This Mac's Plannotator Inbox: running, published on the tailnet, linked. Removes leftover Tailscale mappings (only on the Inbox's or a link door's port, pointing at a local port nothing listens on) and restarts the Inbox published when it is not. `--dry-run` only looks. |
| `ks-flow archive <worktree> [id]` | Familiar alias — forwards to `backup --worktree … --force`. |
| `ks-flow backfill-archive [--dry-run] [--force]` | Familiar alias — forwards to `backup --completed`. |
| `ks-flow migrate-archives [--dry-run] [--unit <id>] [--backup-prefix <p>] [--delete-legacy] [--force]` | Convert legacy `transcript.tar.zst` archives to the per-file layout, after server-side copying every affected object to a safety prefix. |

## Board UI

`ks-flow open` builds and serves the Next.js board (dark theme). Every page shares one header: ks-flow with the board's version (the ks-flow it was built from; amber when the daemon runs another, until `ks-flow open` rebuilds it) and the project, tabs **Board · Briefing · Daily log · Notes · Activity Log** (Notes only when enabled), and on the right the **bell** (Briefing items hot or overdue, red when above zero), the **Inbox** button (opens the Plannotator Inbox; badge = open questions plus new messages), the **master** chip (live, busy, no heartbeat, starting, down, not started; "on <name>" when the master runs on another device, "device offline" once that device is stale), a **this device: <name>** chip, and links to Processes and Settings. The **Processes** page lists this Mac's ks-flow daemon(s), board and PocketBase with what each runs: ks-flow's version (the daemon's own, the board's build), Next.js, Node and PocketBase. Header actions (back up all, kill, Processes) act on this device only, and their tooltips say so. A page's own controls sit in a row under it.

**This Mac only.** The board has no login, and its actions run commands, kill processes and remove worktrees, so it answers only this Mac's own pages, in three layers:

1. It listens on `127.0.0.1` only (`next start -H 127.0.0.1`), so other machines can't connect. You can't open it from a phone or another laptop: every Mac runs its own board, which shows the linked Macs' cards through the links. The door the linked Macs call is a separate listener (see [Several devices](#ports-and-the-doors-security)); the board is never published.
2. `web/proxy.ts` (Next.js 16's name for middleware; logic in `web/lib/localguard.ts`) refuses with 403 any request whose `Host` isn't `localhost`, `127.0.0.1` or `[::1]`. That stops a web page whose domain was re-pointed at `127.0.0.1` (DNS rebinding) from reading the board.
3. The same check refuses every write, and every `/api/` call, whose `Origin` isn't the board itself (another site, or another `localhost` port), and a write a browser marks cross-site. That stops other pages in your browser from pressing the board's buttons (CSRF).

Requests without those browser headers (`curl`, the ks-flow CLIs) pass, since code already running on this Mac has your access anyway. To check: `lsof -nP -iTCP:4317 -sTCP:LISTEN` shows `127.0.0.1:4317`, and `curl -H 'Host: evil.example' http://127.0.0.1:4317/` returns 403.

The Board's controls:

- **swimlanes** *(on by default)* — split cards into `ticket` / `project` lanes. Each lane shows only that type's phases (the ticket lane is the shorter init + context/research + plan/implement set), and a lane with no cards is hidden.
- **show removed** *(off by default)* — also show, in the [Done column](#done-column), finished work whose git worktree is already gone (dimmed, Restore only).
- **live / connecting…** — realtime subscription status.
- **↻ refresh** — manual re-pull of the project, work-units, and sessions from
  the store (the live subscription still pushes on its own; this is an on-demand
  pull, reused by UI actions such as worktree removal).
- **📝 notes** — the [Notes](#notes-notes) page (saved notes & reminders). Only shown when Notes is enabled in Settings.
- **▤ processes** — the running-processes page (below).
- **⚙ settings** — the settings page (below).
- **kill** — two-step kill switch that stops the daemon + PocketBase. They
  restart and re-backfill on the next Claude session, so it's reversible.

Only cards whose worktree is a **current** git worktree on the card's own device
are shown on the board (stale records linger in the store but are filtered out);
finished ones sit in the last column, **Done** (see [Done column](#done-column)).
The columns are derived on the board from every card's phases, so they don't
depend on which device wrote last. With [several devices](#several-devices),
each card carries its Mac's chip, and another Mac's card has no machine actions
here (remove, backup).

The board also scrolls **horizontally only within each lane's column row** —
the header stays fixed to the viewport.

### Cards

Each card carries quick links + live state:

- **Linear ↗ / Slack ↗ / PR** — open the ticket/project in Linear (entity `url`),
  the source Slack thread (`slack.project_thread`), and the GitHub PR (latest
  entry in the top-level `prs[]` array, written at PR creation; legacy
  `slack.pr_review_threads[]` is a read fallback). Each shown only when present.
- **⧉ path** — copy the card's worktree directory to the clipboard.
- **priority / estimate / waiting** badges; a `⏳ waiting` badge (amber ring) when
  a session is blocked on you (`⏳ waiting: Inbox` when it asked in the Plannotator Inbox).
- **NEEDS YOU** — a diagonal sash across the card's top-right corner when an Inbox
  question, action item or unsent answer waits on you; red when the agent has
  stopped until you answer. Clicking it opens the thread. Below the links, one row
  per Inbox thread: `⛔ Stopped on you · 2 open questions · holds up: next commit
  on #6848`, the thread's subject, and `Inbox ↗`. A thread with only new agent
  messages shows a quiet `✉ 1 new message` row, without the sash. See **Plannotator Inbox**.
- **Glowing animated border** when a session is **active** — a session counts as
  active if it wrote within the last **5 minutes** (recency, evaluated client-side
  against a shared ticking clock, so it self-expires — not the daemon's snapshot).
- **`⟳ active <when>`** — when the session was last active (`lastActivity`, the
  last timestamped JSONL line); absolute time on hover.
- **`☁ backup`** — back up this unit now (transcript + workflow). Turns indigo
  with a count (`☁ backup 3`) when session files on disk are new or have grown
  since their last upload.
- **`⤓ restore N`** — appears **automatically** whenever the bucket holds session
  files this machine no longer has, which is the pruned-at-30-days case the
  backup exists for. Restoring only fills in what is missing; a local transcript
  is never overwritten. Each streams into its own bottom-right log panel.

The full parsed `state.yaml` is replicated onto each work-unit (a `state` field),
so any field can be surfaced on the board without new daemon plumbing.

### Settings (`/settings`)

Most settings are **shared by every linked Mac**: Briefing, Notes,
Reminders, the GCS archive (enable flag, bucket, prefix) and the transcript
backup, with the master Mac and the store choice. Each Mac keeps its copy in its
`board-settings.json` (what the hooks and CLIs read; the daemon keeps it in
step), and publishes it as its `settings` topic. Linked Macs exchange them
when they connect and on every save: the newer save wins. The tracked project
and the worktree removal command stay local to the Mac. The daemon also keeps
the five blocks in its own part of the store (`meta/settings`) and refills an
empty `board-settings.json` from there at start, so a lost data folder does not
start from defaults.

- **Devices** — this device and every Mac linked with it. At the top: this
  Mac's door (its address, or why other Macs cannot reach it yet; on a Mac with
  no link a plain line, "No Mac is linked. To link one: …", not a warning) and
  the two steps to link another Mac (`ks-flow link --offer`, then `ks-flow link
  <code>`; both Macs need Tailscale on one account). Each device shows its chip, an
  editable name (empty = its default name) and label, its short id, "this
  device", its link state (online; away since …; unlinked there; needs update;
  this Mac needs update), last seen, platform, ks-flow version (amber when
  behind the newest; **dev build** marked, see [Versioning](#versioning)), its
  address and worktree count; a **Master** choice (where the master session
  runs; only a linked Mac can be picked), with a warning when the master device
  has been away over an hour; **Forget** (unlink and keep the last copy) for any
  linked device that is not this one and not the master. A name or label of
  another Mac is sent to it, so it can be changed only while that Mac is awake
  (409 otherwise). Linking itself is never done here: it is typed in a
  terminal. Two more lines can appear: when the shared settings name a master
  Mac that is neither this Mac nor linked, the sentence ending "Choose this Mac
  as the master in Settings → Devices, or link the two Macs"; and, on a Mac that
  has just become the master, "Taking over the notes and Briefing from <name>…"
  (or, when the old master could not be reached, that this Mac starts with what
  it has). See [Several devices](#several-devices).
- **Store** — the one store chosen for every linked Mac and every project:
  **PocketBase (on each Mac)** or **Firestore (Google Cloud)** with its project
  id, **Use this store** (a dialog asks first; saving moves no Mac), and one
  line per Mac saying how it stands: "on <store>", "on <Y>; the choice is
  <X>. Run on that Mac: ks-flow store-switch --go", or "not known yet" while
  that Mac's record has not said. For this Mac it also shows its last move, what
  its daemon says when it started on a store it left or after 0.9 ran, and, while
  a move's lock is there, "a store move from <A> to <B>" with the move's
  sentence and nothing else offered. See [The store switch](#the-store-switch).
- **Tracked project** — re-point the board at another repo. The path is
  validated as a git repo; the daemon re-points and re-backfills on save.
- **Worktree removal command** — the command a card's **Remove** runs (see
  [Removing a worktree](#removing-a-worktree)). Local to this device, stored in
  `board-settings.json` (separate from `project.conf`, so bootstrap never
  clobbers it).
- **Archive to Google Cloud Storage** — opt-in (off by default). When enabled,
  Remove first archives the worktree before deleting it (see below). Toggling it
  on runs a **package preflight** (`/api/archive-preflight`) and, if `zstd` (or
  `tar`) is missing, shows a banner with the install command (`brew install
  zstd`). The enable flag, bucket, and optional object prefix are shared
  (the shared settings above); **credentials never are**: each device keeps its own in
  its `.env` (see env below).
- **Notes** — opt-in (off by default). Master **Enable Notes** toggle plus
  per-source toggles (**Slack** needs `SLACK_TOKEN`, **Linear** needs
  `LINEAR_API_KEY` in `.env` — both shown live as detected / missing). See
  [Notes](#notes-notes).
- **Edit .env** — an **Edit .env** button in the settings **header** (the `.env`
  is shared by Notes, GCS archive, Firestore, … so it isn't tucked under one
  panel) opens `$CLAUDE_PLUGIN_DATA/.env` in your default text editor (`open -t`,
  macOS).
  The file is **never read by the board and never sent over HTTP** — the server
  only hands the path to the editor (it's `chmod 600`, created with a comment
  template if absent). Restart the daemon afterward (board **kill** button →
  restarts next session) for daemon-side consumers to pick up changes; note that
  a shell/launchd-exported value **overrides** the same key in `.env`, except for the store names (`DB_PROVIDER` and the others under [Configuration](#configuration-plugin-configure-all-optional)), where the line in `.env` wins.

### Processes (`/processes`)

Lists the ks-flow processes running on the machine — **process name, PID, start
time, and listening port** — so a stray/duplicate instance is visible at a
glance (e.g. an old manually-started `node dist/daemon.js` left running alongside
the launchd-managed one, which makes every notification fire twice). Built from
`ps` joined to `lsof` (pid → listening TCP port); classifies the **daemon**,
**PocketBase** (8090), and the **board** (4317). The daemon row shows no port —
it's a file-watcher/ingester and opens no socket. If more than one **ks-flow
daemon** appears, a warning banner shows: the newest is badged **kept** and the
older one(s) get a **Kill** button (a stray manual daemon is invariably the
older PID). `POST /api/processes` re-validates the pid against a live `ps` scan
and refuses to kill anything that isn't a running ks-flow daemon, so it can't
terminate an arbitrary process. (The launchd-managed daemon respawns if killed,
so the kill only sticks for the stray one.)

### Message board: commands (`/commands`)

One Mac (the master, an agent, you) can ask another Mac's ks-flow daemon
to do something on that Mac. It works with either store, over the [link](#several-devices):

```
ks-flow device-run <device> <command> [<arg>] [--from <who>] [--note <why>] [--wait [<s>]] [--json]
ks-flow commands [--limit <n>] [--json]
```

`<device>` is its label (`A`, `B`), its name, its id (6 or more characters), or `self` (this Mac).

**Commands** (`src/lib/device-commands.ts`), a fixed list that is never a shell
command:

| Command | What it does on that Mac |
|---|---|
| `ping` | answers with its ks-flow version |
| `start-ticket <KAR-123\|URL>` | `ks-start-ticket --no-launch` in the checkout, then `claude-ks-start` in the worktree it printed, with the project-manager prompt it printed |
| `new-session <dir>` | `claude-ks-start <dir>`, with no first message. `<dir>` must be the checkout or one of its live worktrees |
| `restart-session <KAR-123>` | `claude-ks-restart <KAR-123>` |
| `backup [<unit>]` | the backup sweep now, as "Back up now" (one unit with an argument) |

**How a command runs:**
- **Posting:** `device-run` calls the target's door (`command.post`). The target
  checks the shape and `to == self`, takes the sender from the link, writes
  `deviceCommands/{uid}` into **its own store** (once per uid), as `queued`, and
  hands it to its command queue: that hands the command over (below). A command
  for this Mac itself goes into this Mac's store directly, and a `Commands`
  event in `events.jsonl`, `{ kind: 'Commands', uid, digest, ts }`, names its uid
  and the digest of the command: that hands it over, and makes the daemon read
  it at once (no timer reads the store). It needs this Mac's daemon to read that
  event. An event with no uid, or no digest, hands nothing over. If the event
  cannot be written (the data folder is not writable), the row is refused as
  not handed over.
- **A command runs only when it was handed over,** never because a row sits in
  the store. The daemon runs a queued command only if its uid came through its
  door, or in a local `Commands` event that names it. A hand-over is the uid
  **with a digest** (sha256) of the command and its arguments as they were handed
  over, and the command runs only while its row still has that digest.
  - A queued row that nobody handed over (found at start, or at the hourly
    clean-up) is marked `refused`: "not handed to this daemon: a command must
    come through the link or from ks-flow device-run on this Mac". It is
    refused ten seconds after its `createdAt`, so the event of a command that
    was written a moment ago has time to arrive.
  - A queued row whose command or arguments no longer match the digest it was
    handed over with (on PocketBase a row stays editable by any local process
    until it runs) is marked `refused`: "changed after it was handed over: post
    it again".
  - Events written while the daemon was down are read when it starts, from where
    it stopped.
  - The hand-overs are kept in memory only. A command that came through the door
    and had not run when the daemon restarted is refused at the next start, and
    its asker posts it again.
  - A `createdAt` more than a minute ahead of this Mac's clock counts as expired
    (a time in the future would never run out), and the door refuses such a
    command (`bad_request`, "check the clocks").
- **Taking it:** the daemon takes each queued command (`queued` → `running`), so
  the command runs once. On Firestore this is a transaction; on PocketBase it is
  a read, then an update (one daemon runs a Mac's commands, so nothing races it).
- **Running it:** through the login shell, so the user's PATH, tmux and the KS
  commands are there, with arguments passed as argv.
- **The outcome** is written back onto the same doc: `ok` or `failed`, a
  one-line message, the exit code and the end of the output (at most 8000
  characters). The asking Mac sees it in the target's `commands` topic (its last
  copy).

**Other endings:**
- `refused`: an unknown command, a bad argument, a folder outside the
  checkout, a row that nobody handed over, or one changed after it was handed
  over (above).
- `expired`: still queued after 15 minutes, or its time is more than a minute
  ahead of this Mac's clock.
- `failed` ("interrupted"): the daemon restarted while it ran.

**A device that is away:** the call waits in `<dataDir>/peer-outbox/<id>/` on
the asking Mac for 15 minutes and goes out when the device is back; after that it
is dropped. `device-run` says "<name> is away: … is queued" and exits 4 (it does
not wait). The Commands page shows it as queued.

**Waiting and cleanup:**
- `--wait` follows the command in the target's last copy until it ends (default
  180 s). Exit codes: 0 ok; 1 failed, refused or expired; 2 usage, or it could
  not be posted; 3 still queued or running when the wait ends; 4 the device is
  away and the command is queued.
- The device that ran a command deletes it after 30 days.

**Commands carry no free text.** Whoever holds a link token can post a command
to this Mac's door, and whoever can write this Mac's store (on Firestore: whoever
holds the service-account key) can post one into it. So a command can never give
a Claude session its first message: a new session starts with the
project-manager prompt that `ks-start-ticket` derives, or with none. Any other
argument refuses the command. Keep the key file out of shared folders and
backups.

**PocketBase's command table is open to this Mac.** Its rules are public, so any process on this Mac can read and write the table without a key (the browser reads it directly too). What protects it is the hand-over rule above: a row that nobody handed to the daemon is never run, and neither is one edited after it was handed over (the digest), so a process that writes or edits a row cannot start a session. Locking the table would need a board route and handling of the PocketBase superuser's credentials; it is not done. The Firestore store is protected the same way: a row written there with the key is refused as not handed over.

**The Commands page** works on both stores. It lists the newest 200 commands,
live: the commands sent to this Mac (from its own store) and every linked Mac's
(their `commands` topic); a command this Mac posted to a Mac that is away shows
as queued until it is delivered. For each:
- when it was asked
- who asked, and from which device
- which device runs it
- the command and its argument
- its status and how long it took
- the outcome; a click shows the note and the output

The master uses commands to start tickets on another Mac
(`plugins/ks-master/instructions.md`). The KS rules tell every agent to use them
instead of asking a peer session to do such errands.

### An update reloads open tabs

`/api/version` returns the board's build id (`.next/BUILD_ID`) with the
versions. Every tab already polls it every 30 s, and also when the tab comes
back into view. A tab that sees a different build id than the one it loaded
with (an update rebuilt and restarted the board) reloads itself, so no tab is
left showing the old board. While a text field has the focus it waits for the
next poll, so nothing being typed is lost.

### Errors (`/errors`)

This Mac's ks-flow problems, from the daemon's `errors.json` (see [Listeners,
not timed reads](#listeners-not-timed-reads)). **Open** problems come first: what
failed, the last error, the number of failures since when, and when the daemon
tries again. Below them are the ones **resolved** in the last 7 days. The
header's ⚠ links here and turns red, with the count, while any problem is open.

The problems a person can meet:

| Key | Title | What it says and what to do |
|---|---|---|
| `listener:<name>` | the listener's name | a store listener stopped; the daemon attaches it again (wait 15 s, then up to 15 min) |
| `job:<name>` | the job's name | a clock job throws; it resolves when the job next succeeds |
| `store:copy` | Store copy | "this device's data is being copied from the old shared layout into its own part of the store; nothing else is written until it is done (<why it waits>)". Resolves when the copy is done; the daemon tries again every 30 s |
| `store:choice` | Store choice | "The store chosen for all Macs is <X>. This Mac is on <Y>. To move it, run: ks-flow store-switch --go". Quiet: no macOS notice. Run it on this Mac in a terminal. Resolves when this Mac is on the choice |
| `store:moving` | Store move | "A store move is running, or stopped half way, on this Mac. If no move is running, run: ks-flow store-switch --back", with when the move started and whether its process still runs (information only: the daemon holds either way). `store-move.lock` is there: the daemon writes nothing and opens no door, the board and the CLIs are held. Has a macOS notice; the daemon looks again every 30 s and goes on when the lock is gone. If no move runs, `ks-flow store-switch --back` in a terminal ([The move's lock and journal](#the-moves-lock-and-journal)) |
| `store:left` | Store left | "This Mac started on a store it left on <date>. Nothing is written. Put the store lines back in <.env> (they are: …), or run: ks-flow store-switch --go --carry-this-store". Its door, links and jobs stay closed. Put the store lines of the store it moved to back in `.env` and run `ks-flow restart`, or run the command. Has a macOS notice; the daemon looks again every minute |
| `store:recopy` | Store recopy | "This Mac ran ks-flow 0.9 after its data was copied on <date>. What 0.9 wrote since is not in this Mac's part of the store. Run: ks-flow port-store recopy" (`ks-flow stop` first: [Back to 0.9 after the copy](#back-to-09-after-the-copy-recopy)). Its door, links and jobs stay closed. Has a macOS notice; the daemon looks again every minute |
| `clock:<device id>` | Clocks of two Macs | "This Mac's clock and <name>'s differ by more than five minutes. Check the date and time on both." Nothing time-stamped from that Mac is taken here meanwhile ([A wrong clock](#a-wrong-clock)). Resolves at the next connection within the limit |
| `master:unreachable` | Master device | "The master device (<id>) is not linked with this Mac, so reminders do not fire and notes and Briefing changes are refused. Choose this Mac as the master in Settings → Devices, or link the two Macs (ks-flow link --offer)." |
| `master:takeover` | Master take-over | "This Mac is the master device now, but <name> has not handed over the notes and Briefing yet (<why>). It tries again when <name> is back. When <name> is gone for good, unlink it (ks-flow unlink <id>): this Mac then starts with what it has." The why can also be a waiting note that could not be written |
| `door:open` | Door | the door cannot open (its port is taken); links with other Macs wait until it opens; tried again every 5 minutes. Only on a Mac that has a link, or after someone asked to link: a Mac that never links gets one log line and `door.json` says why |

A problem that belongs to something this version no longer has is closed at start.

### Activity Log (`/activity`)

One history of everything ks-flow and the master session do in the background,
newest first, from this Mac and the linked Macs: with two or more devices, a **Device** column
names where each Backup and Master row ran (also in the title row of their
dialogs). Each row has a type chip; filter chips narrow it (All · Backup ·
Briefing · Log-in/off · Master, with counts; `?type=backup|briefing|log|master`
in the URL). Click a row for its details. It replaces the old Backups page:
`/backups` redirects to `/activity?type=backup`.

| Type | Source | Row shows |
|---|---|---|
| **Backup** | `backup_runs` via `GET /api/backup-runs` (running / interrupted is checked on the server) | trigger (Daily, Back up now, Card backup, Worktree removal, Completed units), status, scope, files and units uploaded, uncompressed → compressed bytes, errors; *See logs* for a run this board started. The dialog lists every upload ([Run history](#transcript-backup--end-of-day)). |
| **Briefing** | `briefing_runs`, trigger `schedule` / `button` / `manual` | Scheduled 06:00 (the slot) / Brief me / Manual, status, items added and updated, where Slack was read up to, the master's summary or the error, duration |
| **Log-in / Log-off** | `briefing_runs`, trigger `log-in` / `log-off` | the same, plus a link to that day's `/daily?date=…` |
| **Master** | `master_events` | the daemon starting the master or hard-restarting it (why, and how the command exited), and each request sent to it — the daemon's schedule requests, the board's Brief me now / Restart master — written or *dropped* (one of that kind was already waiting) |

Briefing runs and master events are live (this Mac's store, and the master
device's through the link); backup rows re-read when `backup_runs` changes and every 30 s
(a run whose process died turns *interrupted* without a write). A briefing
run with no end two hours on shows as *interrupted*; a start/restart whose
exit the daemon never saw (it restarted meanwhile) shows *No result* after 15
min — `<dataDir>/master/launch.log` has its output.

### GCS archive on removal

Opt-in archival of a project's conversation for later analysis. Enable it in
Settings **and** provide a dedicated GCS service-account via
`$CLAUDE_PLUGIN_DATA/.env` (independent of any Firestore creds). The switch and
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

**Completed work:** `ks-flow backfill-archive` (alias for `backup --completed`)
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
(PocketBase `backup_runs`, or Firestore `backupRuns`): when it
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
sweep refuses to run when PocketBase is down rather than re-uploading every
unit it can no longer see as backed up. PocketBase runs with the daemon. The one
exception is a `--force` run (a worktree removal): it ignores the index anyway,
and failing it would block the worktree's deletion; it goes ahead unrecorded.

**One object per session file, not a tarball:**

```
gs://<bucket>/<prefix>/<identifier>/transcript/<sessionId>.jsonl.zst
gs://<bucket>/<prefix>/<identifier>/transcript/subagents/<id>.jsonl.zst
gs://<bucket>/<prefix>/<identifier>/workflow.tar.zst
gs://<bucket>/<prefix>/<identifier>/time-log.jsonl.zst
```

`time-log.jsonl.zst` is the unit's time log: the ks plugin's
`~/.claude/ks-time/<identifier>.jsonl`, the events its `time-log.sh` hook
records, which `ks-time` turns into time spent (see the ks scripts README). It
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
variant. Both are gone; `ks-flow archive` and `ks-flow backfill-archive` remain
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

Outside the board, the same switch drives two terminal tools in the ks plugin:
`ks-flow backup-enabled` exits 0 when `gcsArchive.enabled` is on, and then
`remove_worktree` backs a worktree up before removing it (skipped when the
board's Remove already did — it sets `KS_FLOW_BACKED_UP=1`), and `ks-start-ticket`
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

Both stream their output into a bottom-right log panel, as the worktree Remove
action does — a backup spends real time in zstd and in the upload, and a button
with no feedback is indistinguishable from a broken one (a no-op click looked
exactly like a failure during development).

**Action streams** (`web/components/StreamPanel.tsx`). Every long-running action
is a *stream* under a key it chooses — `backup:all`, `backup:<id>`,
`restore:<id>`, `remove:<id>` (`web/lib/backupStreams.ts` holds the backup
ones) — with its own panel, stacked bottom-right, so two actions at once each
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

**Settings** (`board-settings.json`, alongside `gcsArchive`):

```json
"transcriptBackup": { "enabled": true, "hour": 23, "minute": 45, "sinceHours": 0 }
```

Defaults to on — the feature is already gated behind the opt-in
`gcsArchive.enabled`, so if archiving is configured, transcripts get kept.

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

1. **The backup index** in the store (PocketBase `backup_units`, or Firestore
   `backupUnits`): one doc per unit, the size/mtime/object of each
   session file it uploaded, its workflow and its time log. It used to be
   `archive-index.json` in the plugin data dir; the first sweep after the move
   imports that file and renames it `archive-index.json.imported`.
2. **`<identifier>/manifest.json`** in the bucket, written by the sweep that
   uploaded the data: the same record, but travelling *with* the unit rather than
   in one machine-wide file, and readable straight from the GCS console.
3. **Custom object metadata** — `srcSize`, `srcMtimeMs`, `srcWorktree`,
   `srcTranscriptDir` — stamped on each session object, so even a unit with no
   manifest can be reconstructed from a listing.

So no, losing the index is not fatal: `ks-flow backup --reindex` rebuilds it in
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
ks-flow migrate-archives --dry-run          # the plan; inspects no contents
ks-flow migrate-archives                    # safety-copy, then convert
ks-flow migrate-archives --unit KAR-1234    # one unit
ks-flow migrate-archives --delete-legacy    # also drop the old tarball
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
   substituted (also exposed as `$KS_WORKTREE` / `$KS_IDENTIFIER` / `$KS_TITLE`),
   and `{{path}}` is that card's worktree.
4. **Streams output.** stdout/stderr stream live into that worktree's own
   bottom-right panel (hide it, and See logs beside Remove brings it back); on
   success the board refreshes and the card goes (or, with **show removed** on,
   dims), on failure the error stays in the panel.

> The removal command is arbitrary shell authored by you and run on localhost —
> a single-user trust boundary. If no command is set, Remove prompts you to set
> one in Settings.

## Plannotator Inbox

Agents can ask in the [Plannotator Inbox](https://docs.plannotator.ai/open-source/inbox) instead of the terminal, so a session waiting there looks idle in its tmux pane. The daemon reads the Inbox's files and puts each card's open threads on the card (the **NEEDS YOU** sash and thread rows, under **Cards**), makes the card wait on you, and sends a notice. Read-only: the daemon never writes to the Inbox or calls it, except the health check.

- **Where.** `$PLANNOTATOR_DATA_DIR`, else `~/.plannotator`, else `$XDG_DATA_HOME/plannotator` (the Inbox's own order), then `inbox/projects/<key>/`. Only the project whose `root` is this board's repository is read. `src/lib/inbox.ts` holds the reader, with tests in `src/lib/inbox.test.ts` (`npm test` in `src/`).
- **Format.** `project.json`, `messages.jsonl` and `questions.jsonl` (questions **and** action items) are append-only logs of `{v, seq, at, kind, id, record}` lines, each a full snapshot: per `kind:id` the highest `seq` wins. The format is the Inbox's own, not a published one (plannotator 0.28.x, `packages/shared/inbox/store.ts`); it only adds fields. A line with `v` other than 1 is skipped and logged once, any line that doesn't parse is skipped, and annotations and Board cards are not read.
- **Changes.** Each file is read from where the last read stopped. A crash's half-written line waits until the Inbox ends it. Deleting a thread rewrites the files (new inode, shorter), so that project is read again from the start; deleting a project removes its folder, and its threads leave the cards.
- **What waits on you.** A question's state is worked out the way the Inbox does it (`inboxQuestionState`): replaced, closed by archiving (questions asked before the archive line) or Mark read, else **open** (no answer), **picked** (answered in the Inbox, not sent) or sent. An open question, an open action item, or a picked answer (it still has to be sent) waits on you. An answer whose reply line never landed counts as picked.
- **Which card.** By Claude session id only: a question shows on the card whose `sessionIds` hold its `asked_by_agent_id`, an unseen message the card whose sessions hold its `author.session`. A thread another session replied into shows each card only its own part. A message's `base_path` (the folder it was sent from) is not used, since any session can name any folder; the Inbox project's `root` is the main checkout, so it can't place a thread either.
- **No guard on Inbox calls.** ks-flow does not police what a session does in the Inbox: any session can send with any `project_path` and archive (`resolve_message`) any thread. A `PreToolUse` command hook (`scripts/inbox-guard.mjs`) that refused a send naming another checkout, and an archive of a thread the session never wrote in, was removed on 2026-10-31 because it could not work: the `plannotator_inbox` tool Claude Code sessions use is registered by the plannotator mod in-process (`$.tool.register`) and answered in its `tool.call` hook without `next(e)` (plannotator's `apps/hook/hooks/mod/register.ts`: "No other hook or core runs for it"), so Claude Code never reaches its pre-tool step, where plugin `PreToolUse` hooks run. Checked on 2.1.316: the hook was listed in `/hooks`, yet a probe line at the top of the script never ran across three calls, before and after `/reload-plugins`. The same mechanism skips the permission flow for a mod's own tool (anthropics/claude-code#104217). A working guard would need a ks-flow mod that answers `tool.call` for that tool before plannotator does (untested: depends on the order mods run in), or an ownership check in plannotator itself.
- **Limits.** The session id is what keeps a card honest, and it's reliable for messages sent through Claude Code's in-process `plannotator_inbox` tool, which stamps the real session id and takes no `agent_session` argument. The Inbox's stdio server (`plannotator inbox mcp`, which fills `agent_session` only when the caller leaves it out and trusts `PLANNOTATOR_SESSION_TAG`) and its HTTP API (with the token from `inbox.json`) accept any session id. Plannotator can't be changed, so an agent that goes around the tool can still post as another session.
- **Waiting.** A card with something waiting gets `waiting: { tool: 'Inbox', since }` (the oldest waiting question), unless it already waits on something older.
- **Notice.** When a question or action item newly waits, one notice per card: title the ticket, subtitle *Claude asked you in the Inbox* (*Stopped on you — …* when the agent stopped), body the question (`+N more`). What was already open when the daemon starts is not announced. Same switches as the rest: the reminders master switch and the card's Pause.
- **Links.** `<url>#thread=<root id>&msg=<message id>` (the first waiting message), where `url` comes from `inbox.json` read every tick, since the Inbox's port changes when it restarts. The daemon reads `url`, `port` and `serverSession` only, never the token. `GET /api/inbox/health` decides `inboxRunning`; when the Inbox is closed the links say so (`plannotator inbox` starts it).
- **Another Mac's card.** Each Inbox listens only on its own Mac, so another device's card had no Inbox link. With Plannotator's linked machines, two Inboxes are linked once over Tailscale (`plannotator inbox link`; `ks-setup doctor` guides it), and each window shows both Macs' threads; a `#thread=<id>` link to the other Mac's thread opens there too.
  - **What each daemon publishes:** its Inbox's id and the ids linked with it, as `inboxId` and `inboxLinks` in its record (`devices/{id}`, and so in the `device` topic the linked Macs follow). It reads them from `inbox/machines.json`: the ids only, never a link's token.
  - **After a reboot: `ks-flow inbox-check`.** A stopgap until Plannotator fixes this. Tailscale keeps its `serve` mappings across a reboot, and the restarted Inbox then refuses to publish over its own leftover mapping, or to reuse its link door's: "Another tailscale serve mapping already uses port …". `ks-flow inbox-check` checks, in order:
  1. Plannotator is installed.
  2. Tailscale is running.
  3. The Inbox runs.
  4. There are no leftover mappings: a mapping on the Inbox's port or a link-door port (8443–8450) that points at a loopback port nothing listens on. Only those are removed.
  5. The Inbox has a tailnet address.
  6. The linked Macs are online.

  It removes leftovers and starts or restarts the Inbox (published) as needed, up to two rounds, which is what a reboot can take. `--dry-run` only reports. The person runs it, since restarting the Inbox is theirs to do (Plannotator's own rule for agents).
- **The chips:** an "Inbox ↗" chip, beside Slack and PR whenever the card has Inbox threads, opens the first thread that waits on you, else the newest. "⏳ waiting: Inbox" opens that thread too. Both follow the same rule as the sash, below.
  - **The card:** when the viewing device's `inboxLinks` holds the owner's `inboxId`, the sash and the thread rows open the viewing device's own Inbox at that thread ("Inbox ↗ · B"). Otherwise they stay plain rows that say to open the Inbox on the owner, or to link the two Inboxes.

## Notifications

Three hooks fire a `terminal-notifier` notification the moment a session in the tracked project blocks: the two blocking tools (`AskUserQuestion`, `ExitPlanMode`) and the two blocking hook events (`PermissionRequest`, `Elicitation`). These are daemon-independent and throttled per session.

**Rich content & layout.** A notice's **title** is the short work-unit identifier (ticket → **`KAR-1234`**; project → its slug; else **`ks-flow`**), its **subtitle** is the status phrase (*Claude is waiting on you*, *needs permission to continue*, …), and the **message body** carries the long ticket/project title. macOS truncates the title and subtitle to a single line but **wraps the body**, so the descriptive text lives there to avoid `…`-truncation (there is no terminal-notifier wrap flag — this layout is the wrap). Hooks resolve the unit from their cwd via `scripts/notify-context.mjs` (a zero-dep node reader that picks the workflow `state.yaml` whose `worktree_dir` matches the repo); the daemon matches the session to a unit by worktree.

**Delivery.** `terminal-notifier` is invoked **without `-sender`** — that masquerade hangs forever for terminals that aren't registered macOS notification clients (e.g. Ghostty), and there's no reliable way to brand a notice as an arbitrary terminal from an out-of-band process. `-closeLabel "OK"` relabels the close button; the system-added action button can't be removed (harmless — it has no action). Notices appear under terminal-notifier's own identity.

**Make them persist.** macOS notifications auto-dismiss (~5s banner) unless the app's style is **Alerts** — a per-app System Settings choice, not an API. To keep notices until you dismiss them: **System Settings → Notifications → terminal-notifier → Alert style: Alerts**. The Reminders settings panel has an **Open Notification Settings** button (`/api/open-notification-settings`) that deep-links there.

**Silent but everything looks fine? Check Focus first.** If `events.jsonl` is still appending, the daemon is alive, and units match — yet no notices appear — it's almost always macOS **Focus / Do Not Disturb** suppressing the banner, not ks-flow. Tell-tale: a manual `terminal-notifier … -group X` prints `* Removing previously sent notification…` (proof it *posted* to Notification Center) but no banner shows. Fix per-Focus (not the Notifications pane): **System Settings → Focus → \<active Focus\> → Allowed Notifications** → add terminal-notifier to "Allow Notifications From" (or ensure it's not silenced), or turn the Focus off. Don't debug the daemon until a manual terminal-notifier banner is confirmed visible.

## Reminders

Enabled by default; toggle + tune in `/settings`. **Enable reminders** is the master switch — turning it off silences **everything**: stop-nudges, per-card custom reminders, and Notes-page reminders. Reminder records live in the DB (`reminders` collection) of the master Mac; the board's server writes them (on another Mac as a call to the master's door, which waits while it is away) and the daemon (its `reminders` job on the one clock — every 30s, no OS scheduling) fires the notifications. "Remind on OS wake" is detected by a timer-gap on the daemon's tick, so no per-reminder OS jobs.

- **Stop-nudge (auto).** When a session stops (end of turn → idle), the `Stop` hook records the event and the **daemon owns all notices** (the hook fires none): the first notice waits until the session has been **quiet for the debounce window** (default **60s**), then it repeats every **N min** (default 5) until the session **resumes**, **ends** (`SessionEnd`), or hits the **cap** (default 12 nudges). "Quiet" spans the session transcript, its worktree siblings, **and its teammates' subagent transcripts** (`<session>/subagents/*.jsonl`) — so a notice never misfires at a main-turn boundary while background teammates are still working. The gate is *time-since-last-activity* (not a stop-timestamp comparison), which sidesteps the `Stop` event's whole-second timestamp vs the transcript's millisecond timestamps. The daemon only nudges a session that **matches a tracked ticket/project** — an ad-hoc / main-checkout session (no work-unit) is silent rather than firing a generic notice — and it **drops the nudge once the work-unit is complete** (its terminal phase `implementation` COMPLETED, or a closed Linear status: Done / Canceled / Merged / Duplicate). Across a **daemon restart** the `events.jsonl` read offset is persisted (in `checkpoints.json`), so already-consumed Stops aren't replayed/duplicated; instead, startup **reconstructs** the nudge for any session still waiting (its last lifecycle event is a `Stop`, within maxAge — resumed/ended sessions stay quiet). To avoid an N-notice burst, those first post-restart notices are consolidated into **one grouped notice** (*"N sessions waiting on you"* with the identifiers in the body; a lone session gets its normal rich notice), after which each session resumes individual nudges. Each card shows an **▶ active / ⏸ paused** control — **Pause** mutes **all** of that card's notices (the stop-nudge **and** its per-card custom reminders, even a lapsed one) and hides the red overdue glow; it **auto-returns to Active** when the session resumes.
- **Per-card custom reminder (manual).** The **⏰** control on a card sets a reminder — relative (`30m` / `2h` / `1d`) or an absolute datetime — with an optional note. It fires at due time, then **re-nags once a day** (and on OS-wake / daemon-start) until you stop it — **clear** it (✕), **reschedule** it (edit the due date — that's the snooze), or turn the master switch off. Notes-page reminders share this exact path (see **Notes** below).

Settings: **Enable reminders**, **idle debounce (sec)**, **stop-nudge interval (min)**, **max nudges (cap)** — shared by the linked devices and mirrored into each device's `board-settings.json` (read by the hooks and the daemon; changes apply without a restart).

**Every device notifies.** A reminder's "already notified today" is kept per device in `<dataDir>/reminders-fired.json` (`{uid: {firedAt, dueAt}}`), not in the shared reminder doc, so one device firing it doesn't silence the others; a changed due time re-arms it. Stop-nudges come from the session's own device only, since its hooks write the events. The panel also has the **Open Notification Settings** button (Alerts setup, above).

### Overdue glow

Any card with a reminder whose due time has **passed** gets a **red travelling-border glow** — the same animated ring as an active session, in red (`.overdue-glow` in `globals.css`). When a session card is **both** active and overdue, the **indigo active glow wins** (an in-progress session is the more useful signal). A **paused** session card shows **no** red glow (pause silences its visual cue too). It's a live, clock-driven UI cue (self-updates on the shared `useNow` tick) and applies to **both** session **work-unit cards** (their per-card custom reminders) and **Notes-page cards**. Clearing or rescheduling the reminder removes the glow.

**Requires `terminal-notifier`** (same as the other notifications). When reminders are enabled, `/settings` preflights it (`/api/reminders-preflight`) and offers an **Install** button (`brew install terminal-notifier`); the daemon also logs a one-line warning at startup if it's missing. Without it, every notification is a silent no-op.

> Notifications only fire for sessions **in the tracked project**. The data dir is derived from the project's **git-common-dir** (`~/.claude/plugins/data/ks-flow/<encoded-common-dir>/`), so hooks, daemon, and board always resolve the **same** dir regardless of how the plugin was loaded (inline `--plugin-dir` / `--local-plugin` vs marketplace). Set **`KS_FLOW_DATA`** to override the location. The single source of truth is `src/lib/datadir.mjs` (a zero-dep node module the bash entities call as a CLI and the TS daemon imports).

## Notes (`/notes`)

An opt-in page for **saved notes & reminders**. **Off by default** — enable it under `/settings` → **Notes**; a **📝** link then appears in the board header. Note rows live in the `reminders` collection (`kind:'note'`) of the master Mac's store; the board's server reads/writes them (`/api/notes`), the daemon fires them. On a Mac that is not the master the page shows the master's notes from the link, and a change waits while the master's Mac is away (shown laid over the last copy). While the master Mac takes the notes over from the old master, the page shows "Taking over the notes and Briefing from <name>…" and a change answers 409. Every note can carry an **optional reminder** that fires at its due time and **re-nags once a day until cleared** — the same scheduler path as a per-card custom reminder. Past-due cards get a **red glowing border** (see [overdue glow](#overdue-glow)).

**Adding** — the **+ Add note** button in the header opens a small menu:
- **Any note** — free text. A modal takes the text, a **work type**, and an optional reminder.
- **Slack note** — shown only when `SLACK_TOKEN` is set. The modal takes a **Slack message permalink**; the server parses `channel` + `ts` and fetches the message **text + date** via `conversations.history` (or `conversations.replies` for a thread link) — `/api/notes/slack/resolve`. Needs the channel **history** read scope the link's channel type requires (`channels|groups|im|mpim:history`) — the same read scope the ks slack-cli uses. Slack notes show the official **Slack icon** top-left + an *open in Slack* link. **Mentions are humanized + colored at render time**: `<@U123>` / `<#C123>` / `<#C1|general>` / `<https://x|label>` render as `@Alice` / `#general` / `label`, with **user mentions in indigo, channel mentions in sky, broadcasts (@here/@channel) in amber, and links as indigo anchors** — the **stored text stays raw**, this is display-only. User **and channel** IDs without an inline name resolve **cache-first** from the DB (`slack_names` collection, PocketBase and Firestore — a workspace-global id→name cache covering both); only misses hit Slack (`users.info` for `U…`, `conversations.info` for `C…` — needs `users:read` / `channels:read`) and are written back (`/api/notes/slack/names`). **Why paste, not auto-list?** Slack **retired the saved-for-later / `stars.list` read APIs in 2023** — *"there are no direct APIs for Save it for Later"* ([changelog](https://docs.slack.dev/changelog/2023-07-its-later-already-for-stars-and-reminders/)) — so saved messages can't be enumerated, but a *single* message is still fetchable by its permalink.

**Layout** — the board splits by **work type**: **Professional** on the left, **Personal** on the right (each note picks one in the add modal; Professional is the default). Each column is **reverse-chronological** — newest-added (`createdAt`) first.

**Editing** — free-text (non-Slack) notes show a **✎** button → inline textarea → **save** (`PATCH {uid, text}`) / **cancel**. Slack notes are **read-only** (the body is the fetched message), so they have no ✎.

**Each card has three lifecycle actions** — don't confuse them with the reminder's **clear**, which only removes the ⏰ due time and leaves the note on the board:
- **✓ Done → Archive** — sets `done` (kept in the DB, hidden from the board, daemon skips it so it stops nagging). The header **✓ Archive** (with a count) lists completed notes; each can be **Reopened** (un-`done`, back to the board). Semantic: *finished this.*
- **✕ Delete → Trash** (soft) — asks for confirmation, then sets `cleared` (also hidden + daemon-skipped). The header **🗑 Trash** (with a count) lists soft-deleted notes; each can be **Restored** (un-`cleared`) or **Deleted forever** (the only hard `DELETE`). Semantic: *mistake / didn't matter.* So an accidental ✕ is always recoverable.

`done` and `cleared` are **independent flags** — Archive and Trash are separate drawers; GET filters are `?archive=1` (`done && !cleared`), `?trash=1` (`cleared`), and active (`!done && !cleared`).

**Notification titles** — a fired note reminder is titled by its work type + source: **Professional Slack note** / **Personal Slack note** / **Professional note** / **Personal note** (the daemon builds the subtitle from `workType` + whether `section === 'slack'`).

> Gating (`/api/notes/config`): the page + **Any note** show on the Notes **toggle**; the **Slack note** option also needs `SLACK_TOKEN` present (a `LINEAR_API_KEY` slot is wired for a future Linear source). Only a boolean (`tokenPresent` / `keyPresent`) is reported to the UI — the token never leaves the server. Set tokens with the **Edit .env** button in the settings header (see [Settings](#settings-settings)).

## Briefing (`/briefing`)

A master Claude session (the `ks-master` plugin, started by `claude-ks-master`) reads Slack every six hours and puts what needs you on the board with a due time. The full design and the contract between the parts is `docs/briefing.md`. **Off by default**: turn it on under `/settings` → **Briefing**.

- **What it reads:** your DMs (group DMs too), your @mentions, your name written anywhere (Settings → Briefing → names), and your own messages (to spot promises and replies). No channel is read in full.
- **Items:** an *ask* (someone wants something from you), a *promise* (you said you'd do something), or *FYI* (a mention or DM that asks nothing). Each stores the exact message link and, for a thread reply, the thread's first message link. Items from one thread show as one card.
- **Due times:** a deadline in the message as is; a promise as said ("by EOD" 19:00, "tomorrow" 12:00 the next working day); DM +4h; mention +24h; FYI +24h. Something arriving on a weekend starts its clock Monday 09:00, and a due time landing on a weekend moves to Monday at the same time (never a deadline from the message or one you set). Senders on the half-time list get half the time. Change any due time on the card; every change is kept, and pushing one later counts as "pushed N×".
- **Escalation:** calm (under 50% of the time used), warm (50–80%), hot (80–100%, one notice), overdue (full red, one notice, then a reminder at each scheduled run). FYI never passes warm. Several notices owed at once become one summary. The reminders switch mutes them, and pausing a card mutes items linked to its ticket. The daemon keeps what it sent in its own `<dataDir>/master/notices.json` and never writes an item, so it can't undo an archive or a due change.
- **Only you archive.** Nothing closes on its own, a reply doesn't close an ask, and the master can only attach "looks done" evidence. Archive asks Done / Not mine / Won't do and an optional note.
- **The page:** Next up, then Overdue, Hot, Quick replies, Due today, Later, and Worth knowing (folded); nearest due first in each, except Overdue, which shows the most recently due first (Next up is its top card). The sidebar has the master (Brief me now and Restart master while one runs, both disabled or refused while none does; **Start master** while none does, which the daemon launches right away even with the Briefing off; Open in Claude; one viewer window, opened by `claude-ks-master` when none is open, always shows it and reattaches after every restart), the session roll call and today's counts. **Daily log** (`/daily`) shows what `/ks-master:log-off` wrote: archived, slipped, promises due tomorrow, where each session stopped, engaged time.
- **The master:** one per board, on the Mac chosen in Settings → **Devices** (see [One master](#one-master)); only that Mac's daemon runs the Briefing schedule and supervises it. It is woken by request files in that device's `<dataDir>/master/requests/` (daemon at each slot, the board's buttons); its mod submits them as turns when it's idle. A board on another device sends Brief me / Restart as a `master.request` call to the master Mac's door, whose daemon turns it into a request file (a request that waits more than 15 min for a Mac that is away is dropped), and reads the master's status from the master's record. The Briefing's items, runs and daily logs live on the master Mac; another Mac reads them through the link, and `ks-flow briefing` refuses on a Mac that is not the master and while the master takes the Briefing over from the old master. While the master Mac is asleep or offline, Brief me is disabled ("master device <name> is offline"). The daemon starts it when it's down and hard-restarts it when a request sits unanswered for 15 min with no heartbeat for 5 (the launch commands' output goes to `<dataDir>/master/launch.log`). A master counts as running while its process lives (found by pid, or by session id before the pid is recorded) or, for its first 3 minutes, while it is still starting: nothing starts a second one beside it. It restarts itself with a handoff (`/ks-master:restart`) after log-off or past 70% context. Each start, restart and request is kept in the store (`master_events`) and listed in the [Activity Log](#activity-log-activity) with the briefing, log-in and log-off runs. See `plugins/ks-master/README.md`.

## Development

```bash
claude plugin validate ./plugins/ks-flow
claude --plugin-dir ./plugins/ks-flow      # load locally
cd plugins/ks-flow/src && npm test         # daemon tests (node:test + tsx): lib/**/*.test.ts
```

Tests are excluded from the daemon build (`tsconfig.json`).

See `docs/IMPLEMENTATION_PLAN.md` for the full design.
