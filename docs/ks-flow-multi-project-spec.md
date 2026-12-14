# ks-flow follows several projects: spec (step 3)

Status: **design, not built.** Written 2026-11-30 by the designer session from
three read-only surveys of the branch `multi-project` at `9b58ce4` (the daemon
and store, the board, the backup and the `ks` plugin's ks-flow fallbacks).
Decisions it rests on: `docs/multi-project-design.md` section 3 and decisions
4, 5, 8, 12 (reversed) and 13. Line numbers are from `9b58ce4`.

## 0. In one paragraph

One daemon per Mac follows every project added on that Mac with
`ks-project add` (board switch on). Every store row that belongs to a project
carries its `projectId`; a card's id becomes `<projectId>~<unit>`; the bucket
gets one folder per project. The board gets a project switcher in the header
and otherwise looks as it does today. Existing data (all of it KarmaSuite's)
is moved once by one command a person types, `ks-flow migrate-projects --go`.
The data format goes to `schemaVersion` 2, so a Mac on old code goes read-only
and updates itself, as `main` already does.

## 1. What exists today (survey facts)

- **One project per Mac, chosen once.** `bootstrap.sh:56-82` takes
  `KS_PROJECT_ROOT_PATH` (or the `project_path` option), writes
  `<dataDir>/project.conf` (`projectPath`, `commonDir`, `projectId` = the
  first 16 hex of sha256 of the common dir, `worktreePaths`). The data folder
  is per repo: `~/.claude/plugins/data/ks-flow/<common dir with / and . → ->`
  (`datadir.mjs:32-43`). The launchd job (`com.ksflow.ingester`), the board
  port and the PocketBase port are single values.
- **`daemon.ts` holds the project in module constants**: `conf`, `projectId`,
  `PROJECT_COMMON_DIR`, `projectPath` (`:165-171`), `knownWorktrees` (`:1023`),
  the Inbox reader's path set (`:1034`), the workflow roots (`:1415`, `:1956-1983`),
  `listWorktrees(projectPath)` (`:1913`), `unitStatuses(projectPath, …)`
  (`:2397`), `commandContext` (`:2788-2791`). `isInProject` compares against
  one common dir (`:1145`).
- **Firestore ignores `projectId`** (`providers/firestore.ts:6-8`): flat
  collections, doc ids are the bare unit (`workUnits/<unitId>`,
  `backupUnits/<safeId(unit)>`). Two projects with a `KAR-12` would be one row.
  PocketBase has a real `projectKey` column (the sha hash) and filters on it,
  but `work_units` and `sessions` are unique on the bare key.
- **Collections and what they are about:**

  | About a project | About the person or the Mac |
  |---|---|
  | `workUnits`, `sessions`, `reminders` (kinds `custom`, `pause`), `backupUnits`, `backupRuns` | `reminders` (kind `note`), `briefingItems`, `briefingRuns`, `dailyLogs`, `masterEvents`, `masterRequests`, `devices`, `meta/settings`, `slack_names` |

  `deviceCommands` can be either (a `start-ticket` is about a project; a
  `ping` is not).
- **`state.yaml` with `unit:`** reads as `type: 'project'`, named by its folder
  (`stateyaml.ts:94-137`). There is no `unit` lane; `derivePhaseModel` knows
  `ticket` and `project` only (`phasemodel.ts:35-56`, board `phasemodel.ts:37-58`).
- **The board** gets every row of every collection over one SSE stream
  (`web/app/api/store/live/route.ts:77-154`) and filters nothing on Firestore.
  The header shows `basename(projectPath)` (`AppHeader.tsx:256-260`); Settings
  has "Tracked project" (`settings/page.tsx:766`), whose POST
  (`api/project/route.ts:75-178`) rewrites `project.conf` and reruns bootstrap.
  The card key everywhere is `unitId` (`Column.tsx:45`, reminders, pause,
  card-refresh, backup streams). No `localStorage` is used anywhere.
- **The bucket**: `<prefix>/<safeId(unit)>/{transcript/…, workflow.tar.zst,
  time-log.jsonl.zst, manifest.json}` (`transcript-archive.ts:99-116`);
  status and restore take the first path segment under the prefix as the unit
  (`:957-990`). The backup index API already passes a `projectId` around
  (`archive-index.ts:45-67`) that Firestore ignores.
- **Time logs**: `~/.claude/ks-time/<unit>.jsonl`, written by `ks`'s
  `time-log.sh:80`, read by `ks-time` and ks-flow's backup. The events carry
  no folder, so an existing file cannot be told apart by project afterwards.
- **The `ks` plugin's stand-ins until this step** (all marked
  `TODO(multi-project)`): `flowServes` compares the folder with the
  `KS_PROJECT_ROOT_PATH` checkout (`lib/worktree.ts:141-163`);
  `ksp_flow_tracks` does the same in shell (`lib/project.sh:229-235`);
  `ks_device_label` falls back to the KarmaSuite data folder
  (`lib/peer-name.sh:22-42`); `ks-project add` prints two notes
  (`ks-project.ts:137-151`). The ks → ks-flow calls (`card-owner`,
  `card-move`, `restore`, `archive`, `backup-enabled`) pass a unit and rely on
  the cwd to pick the data folder.
- **Migrations so far** are person-run one-offs: the device backfill (a
  create-if-absent claim on `meta/settings`, `device-backfill.ts:96-172`) and
  the store move (`store-switch`, only adds). Nothing checks that a migration
  finished before writing.

## 2. Decisions (designer, 2026-11-30; owner questions in section 10)

| # | Point | Decided |
|---|---|---|
| D1 | Which projects a Mac follows | The `ks` registry (`~/.config/ks/projects.json`), read through `ks-project list --json`, never parsed by ks-flow itself. A project is followed when its board switch is on and its root exists on this Mac. Re-read when the file changes (a file watch, checked on the 15 s clock; no store read). |
| D2 | The project's id in the store | The registry id (`karmasuite-k3f9x2`). The shared `projects/<id>` row holds `name`, `colour`, `remotes[]`, `createdAt`, `createdBy`. When a Mac's registry id differs from a store row with a shared remote (both Macs ran the legacy import, each with its own random id), the Mac takes the store's id: the daemon runs `ks-project reid <old> <new>` (new, in `ks`) before its first write for that project, and logs it. No row is written under the local id first. |
| D3 | Card id | `uid = <projectId>~<unit>`. `unitId` stays the bare unit (what people read, what Linear knows). New field `projectId`. `~` never occurs in a project id (`ID_RE`, `project.ts:74`) and never in a unit, so the split is exact. |
| D4 | Rows that get `projectId` | `workUnits`, `sessions`, `reminders` of kind `custom` and `pause`, `backupUnits` (uid `<projectId>~<safeId(unit)>`), `backupRuns` (one run row per project per sweep), `deviceCommands` (as `args.project`, when the command is about one). `briefingItems` too, from 2026-12-01 (Desk, keel-board 0.14.0, data format 3: every item carries `projectId`; the page shows the selected project's; `reminders` of kind `note` are not written any more, old ones stay in the store). Not: daily logs, Briefing runs, master events and requests, devices, settings, Slack names (decision 5: they are about the person; daily logs, runs and master events go with the master project, section 6). |
| D5 | Data folder | One per Mac: `~/.claude/plugins/data/ks-flow/mac/`. On update, `bootstrap.sh` renames the existing per-repo folder (the one the launchd plist's `CLAUDE_PLUGIN_DATA` names) to it, as it already moves the legacy folder (`:92-105`); other per-repo folders are left and the doctor names them. `project.conf` goes; no `projects/<id>/` subfolder (nothing per project needs one: checkpoints are keyed by session file, the status files carry the project in their rows). This differs from section 3's table on purpose. |
| D6 | How hooks and the CLI know the project | The daemon writes `<dataDir>/tracked.json`: `{ "<commonDir>": {id, name, root, backup} }` for every followed project. The ks-flow hooks (`_common.sh`) and `bin/ks-flow` read it (one git call, one `jq`), instead of comparing with `project.conf`. A CLI call about a unit takes the project from the cwd through this file, or from `--project <id or name>`. |
| D7 | Device record | `projects: { <id>: {path, commonDir, worktreePaths} }`. `worktreePaths` stays at the top as the union of all projects' (the liveness test needs only the folder, and an old board keeps working). `projectPath` and `commonDir` at the top go. |
| D8 | Bucket | `<prefix>/<projectId>/<safeId(unit)>/…`, same files inside. Status and restore list under `<prefix>/<projectId>/`. `_legacy-backup/` at the bucket root is not touched. |
| D9 | Time logs | `~/.claude/ks-time/<projectId>/<unit>.jsonl`. Not renamed in bulk (section 1: a file cannot be told apart by project). `time-log.sh` moves the old `<unit>.jsonl` into the project's folder the first time it writes for that unit, when the new file does not exist yet; `ks-time` and ks-flow's backup read the old name when the new one is missing. The bucket's `time-log.jsonl.zst` moves with D8. |
| D10 | Units on the board (owner, section 10) | `stateyaml.ts` reads `unit:` as `type: 'unit'` with `unit.identifier`, `unit.name`, `unit.url`. Units sit in the Tickets lane, same columns (the ticket phase set 1, 2, 9, 10); no lane of their own. A unit is Done when every phase in its `state.yaml` is complete (the slice reads `unit-state.schema.json` for the exact status values). Its ribbon is one plain neutral grey with no label, and keeps the ↻ button; nothing else from Linear on the card. |
| D11 | The Linear ribbon and job | Shown and fetched only for cards of a project whose profile has a `linear` source (`ks-project profile --json` per project, read with the list). One `linear issue batch-get` call per project (Linear tokens may differ per workspace later). |
| D12 | The board | Section 6. Every page keeps its look; the data is filtered on the client by the selected project (the stream keeps sending everything: the rows are small and the switcher then flips with no reload). |
| D13 | Device commands | `args.project` (a registry id) is allowed on `start-ticket`, `new-session`, `restart-session`, `backup`. Needed only when the target Mac follows more than one project; otherwise the one project is used. `new-session <dir>` checks the folder against every followed project's root and worktrees, and needs no project. `ks-flow device-run … --project <id or name>`. |
| D14 | Peer names | Unchanged while a Mac follows one project. With two or more: `<label>:<project name>/<unit>` (`B:karmasuite/KAR-123`), for sessions started after the change; running sessions keep their name. |
| D15 | Task-list id | New worktrees only: `<projectId>-<branch>`. Existing worktrees keep theirs (changing it would hide their task lists). |
| D16 | Shared memory folder | Not changed in this step. `ks-setup memory link` refuses when two projects would share a folder name and says how to name one (`--as <folder>`). Renaming existing folders would break every worktree's `autoMemoryDirectory`. |
| D17 | The master | Unchanged (decision 5). Its launchers take the master folder from the per-Mac data folder (`<dataDir>/master`) instead of `datadir.mjs --cwd $PROJECT`; the master still lives in the `KS_PROJECT_ROOT_PATH` checkout until step 5 moves its home. |
| D18 | Adding and removing projects | Only `ks-project add` (a person, a terminal) adds. The board shows the command to copy. Removing on the board: see question Q2. |

## 3. The data format: `schemaVersion` 2

`SCHEMA_VERSION` goes to 2 (`versioning.ts:29`). What a version-2 store
promises: every project row named in D4 carries `projectId`; card and
backup-index ids are `<projectId>~…`; the bucket has the D8 layout; there is a
`projects/<id>` row for every `projectId` used.

A Mac's daemon on version-2 code meets one of three stores:

| Store | What the daemon does |
|---|---|
| No `meta/settings` (a new board) | creates it at `schemaVersion` 2 when it creates it today; nothing to move. **Rule for every place that creates `meta/settings`** (the daemon on PocketBase, `daemon.ts:539-547`; the device backfill, `device-backfill.ts`; `store-switch`'s `createSettings`): `schemaVersion` 2 when the store holds no `workUnits`, `sessions`, `backupUnits` or `backupRuns` row, else 1 (old data there still needs the move). `store-switch` copies the source store's `schemaVersion` instead (and refuses mixed versions, section 4). |
| `schemaVersion` 2 | normal |
| `schemaVersion` 1 | **waits**: it writes nothing (the same path as "behind": `version-status.json` says read-only, reason `needs-project-move`), the board shows a red banner "Your data needs the one-time project move: run `ks-flow migrate-projects` in a terminal on one Mac", the doctor says the same (`ks-flow:schema`), one macOS notice. It never raises `schemaVersion` itself (`raisePatch` is not allowed past 1 → 2; only the move raises it). |

A daemon on version-1 code meeting a version-2 store does what `main` does:
read-only, then updates itself (`ks-flow update`).

## 4. The one-time move of existing data

Said plainly, for the owner: **all existing data is kept and moved, once, by
one command.** Every card, session, reminder, pause, backup record, backup
run and bucket object is today KarmaSuite's, and after the move it is
KarmaSuite's under the new names. Notes, Briefing, daily logs, Activity and
Commands history are not touched (they are about you, not a project). Nothing
is deleted that was not first copied.

**The command.** `ks-flow migrate-projects [--project <id>] [--go]`, typed by a
person in a terminal on one Mac (like `store-switch`: it asks once, no
`--yes`). Without `--go` it only reports.

1. **Report** (always first): the store, the bucket, the project the rows will
   be given (`--project`, else the one project this Mac follows; refuses when
   it follows none or several and no `--project` was given), every device
   record with its `projectPath` (so the person sees no Mac follows another
   project), and the counts per collection and bucket objects to move.
2. **Claim**, after the yes: a create-if-absent `meta/settings.projectMove =
   {by, startedAt, state: 'running'}` in a transaction. Another run finds it
   and stops, unless it is its own device's `running` claim (resume), as the
   backfill does.
3. **Raise `schemaVersion` to 2 first.** Old-code Macs see it through their
   `meta/settings` listener and stop writing (their outbox drops writes when
   read-only). The command then waits 90 s, so a write an old Mac had already
   sent lands before the copy. The new-code daemons are waiting (section 3).
4. **Create `projects/<id>`** if absent (name and remotes from the registry,
   colour from section 6's palette).
5. **Rows**, in batches of at most 500, written **directly** (one batch per
   call, as `store-switch` does; never the outbox, which drops every write
   while the Mac is read-only). A new-format row that already exists is never
   overwritten (the old row is then only deleted). Daemons on new code keep
   waiting while `meta/settings.projectMove.state` is `running`, not only
   while `schemaVersion` is below 2 (`needsProjectMove` reads both):
   - `workUnits/<unit>` → `workUnits/<id>~<unit>` with `projectId` and `uid`;
     the old doc is deleted only after the new one is written.
   - `backupUnits/<safeId>` → `backupUnits/<id>~<safeId>`, same rule.
   - `sessions`, `reminders` of kind `custom` and `pause`, `backupRuns`: merge
     `projectId`.
   - Only rows without a `projectId` are touched, so a second run picks up
     what an old Mac wrote late and changes nothing else.
6. **Bucket**: every object under `<prefix>/<unit>/` is copied server-side to
   `<prefix>/<id>/<unit>/` (`copyObject`, `archive-core.ts:306`), then the
   original is deleted. Per object, so a run that stops halfway is finished
   by a second run. Objects already under `<prefix>/<id>/` are skipped.
   Top-level names that are a project id in `projects` are never treated as
   units.
7. **Done**: `projectMove.state = 'done'`, `doneAt`. The waiting daemons see
   `schemaVersion` 2 and start writing. The command prints what it moved and
   says the other Mac updates itself.

**PocketBase** (one Mac): the same command on the local store. `projectKey`
(the sha hash) is rewritten to the registry id on every table that has it,
`work_units.key` becomes the uid, and `schemaVersion` goes to 2 in `meta`.
A PocketBase migration file adds what the schema needs (the slice lists it).
`store-switch --go` refuses when the PocketBase store and the Firestore store
are on different `schemaVersion`s, and says which command to run first.

**Per-Mac steps, automatic, on that Mac's update** (nothing shared, each can
be repeated):

- the data folder rename (D5), by `bootstrap.sh`;
- `devices/<id>.projects` written by the daemon on start;
- time logs move lazily (D9);
- the registry id realigned to the store's (D2).

**With two Macs, the order is:** update both (in any order; each waits or is
read-only on its own), run the command once on either, done. Between the
first update and the command, the board is read-only on the updated Mac.
Expected downtime: the 90 s wait plus the copy (a few hundred rows and a few
thousand bucket objects).

**What can go wrong, and what then:**

| Case | Result |
|---|---|
| The command stops halfway (network, laptop closed) | `projectMove.state` stays `running`; run it again on the same Mac and it resumes; nothing old was deleted before its copy existed |
| Run on the other Mac while the first is running | stops: "a move is running on <device label>" |
| An old Mac wrote a v1 row after the copy | the doctor counts rows without `projectId` (`ks-flow:schema`); run the command again, it moves only those |
| A Mac follows a second project before the move | the report shows it; `--project` names KarmaSuite; rows are KarmaSuite's either way, since nothing else ever wrote rows |

## 5. The daemon

- **`ProjectContext`** `{id, name, roots: [{root, commonDir}], worktreePaths,
  workflowUser, backup, linear}` per followed project (`src/lib/projects.ts`,
  new; `roots` because the registry allows two clones of one project on one
  Mac, `project.ts:29`; only roots that exist on disk). Built
  from `ks-project list --json` and `ks-project profile --json` (run with the
  root as cwd), rebuilt when `projects.json` changes. `ks-project` is found
  with `ks-root ks`, as other ks commands are.
- **Every constant in section 1's list becomes per context.** The jobs loop
  over the contexts: the state.yaml scan, worktree listing, session-dir
  watchers (the union), the Inbox reader (the union of roots), the Linear job
  (D11), the backup sweep (contexts with `backup` on), the backup status.
- **`isInProject(cwd)` returns the project id or null** (the context whose
  common dir matches, with today's worktree-prefix fallback per context).
  Sessions get `projectId`; `inProject` stays for the board's query.
- **In-memory maps keyed by `unitId`** (`lastUnitSig`, `lastJoined`,
  `cardRefresh`, `owners`, `foreignBefore`, `pausedUnitIds`, the dedup `best`
  map, `linearLive`, `boardTickets`) are keyed by uid. `RefreshCard` events
  carry the uid.
- **`card-owner` / `card-move`** (`card-owner.ts`) read `workUnits/<uid>`; the
  CLI builds the uid from the cwd's project (D6) or `--project`.
- **A project dropped from the list** (removed, or its board switch turned
  off): the daemon stops following it; its cards stay in the store (they show
  as removed on the board, as a removed worktree's do), as section 1a of the
  design says.
- **Device commands**: `commandContext` gets the contexts; `start-ticket`
  runs `ks-start-ticket` in the chosen project's root (D13).
- **Notices** name the project when the Mac follows more than one
  ("karmasuite · KAR-123 needs you").
- **Errors** of a per-project job carry the project in their key
  (`job:backup:<id>`), so the board's Errors page can filter (section 6).

## 6. The board

- **Switcher.** In the header where the project name is today
  (`AppHeader.tsx:256-260`, after the version): a button with the selected
  project's colour dot and name and a ▾. Its menu lists every row of
  `projects` (name, colour dot, the number of cards that need you), the ones
  no Mac follows anymore dimmed at the end. When a project you are not looking
  at needs you, the button shows a small count badge.
- **Which project shows.** `?project=<id>` in the address (notices and links
  open the right project), else the last one chosen in this browser
  (`localStorage` key `ksflow.project`, read in try/catch), else the first
  project this Mac follows, by name. With one project the switcher is a plain
  label, as today.
- **"Needs you" per project**: cards with an Inbox ask (`inbox.needsYou`),
  waiting on you (`waiting.active`) or an overdue reminder (the same three
  signals a card shows today, `SessionCard.tsx:507-526`).
- **What follows the switcher** (decided 2026-12-01): Board (cards, sessions,
  reminders, pauses), the bell's per-card counts, Commands whose command is
  about a project, and Notes (a note made now gets the selected project; one
  with no project, every old note, is the master project's).
  Commands and Errors also show the rows that have no project. **Activity does
  not filter**: it shows every row with a Project column (a backup run's own
  project; Briefing, Log-in / Log-off and Master rows are the master
  project's). **The master project**: one master session per board lives in
  one project's checkout, so Briefing, Daily log and the master's controls
  (Brief me, Restart master) belong to it. `meta/settings.masterProjectId`
  names it (Settings → Devices, "Master project"); unset, it is the followed
  project whose root is this Mac's `KEEL_PROJECT_ROOT_PATH`, else the first
  followed one. On another project those two pages show "Briefing belongs to
  <master project>" with a button that switches to it, and the controls are
  hidden. Processes (keel-board's own processes, per Mac) and Settings ignore
  it; Settings keeps the switcher usable.
- **Keys**: the card key becomes `uid` everywhere (`idField` in the store
  route, `Column.tsx`, lane sets, reminders, pause, card-refresh, the backup
  and restore streams `backup:<uid>`…). Routes that take a unit take the uid,
  or the unit plus `projectId`.
- **Phase model and lanes** are computed from the selected project's cards
  only; lanes `ticket`, `unit`, `project` (D10).
- **Settings**: "Tracked project" becomes "Projects": one row per project
  this Mac follows (name, colour, folder, board and backup switches as
  read-only text) and the `ks-project add` line to copy. Name and colour are
  editable (they are the shared `projects/<id>` row). The "Set project" form
  and `POST /api/project` go.
- **PocketBase**: the hooks stop filtering by `projectKey = cfg.projectId` and
  filter on the client like Firestore.
- **Colours**: a fixed palette of eight that reads in light and dark; a new
  project takes the first colour no project uses.

## 7. The `ks` plugin

- `flowServes(cwd, what)`: the comparison with `KS_PROJECT_ROOT_PATH` goes; it
  is "the folder is a listed project, its switch is on, and ks-flow is set up
  on this Mac". `ksp_flow_tracks` goes; `keel worktree remove` keeps `ksp_switch
  backup`.
- `ks_device_label` reads the per-Mac data folder; the fallback goes.
- `ks-project add`: when ks-flow is set up, it asks ks-flow for a project in
  the store with a matching remote (`ks-flow projects find --remote … --json`,
  new) and joins that id; the "same id on your other Macs" note and the
  "ks-flow does not read this list yet" note go. New: `ks-project reid` (D2)
  and `ks-project set <id> board|backup on|off` (for Q2).
- `time-log.sh`, `ks-time`: D9. Task-list id: D15. Peer names: D14.
  `ks-setup memory link`: D16.
- The KS rules (`rules/ks-rules.md`, "Peers"): `device-run … --project`.
- Doctor: `ks-flow:schema` (needs the move; v1 rows left), `ks-flow:datadir`
  (old per-repo folders left), `ks-flow:projects` (a listed project with the
  board on that the daemon does not follow, e.g. its root is gone).

## 8. Slices

Sonnet, high effort, unless said. After each slice the designer reruns every
suite and reads `git diff --numstat` for every file the slice touched (no test
reads the shell scripts).

| Slice | What | Notes |
|---|---|---|
| P1 | Model: types (`uid`, `projectId`, `ProjectDoc`, `DeviceDoc.projects`), `src/lib/projects.ts` (contexts from `ks-project`, `tracked.json`), `stateyaml.ts` `unit` type, both `phasemodel.ts` with the `unit` lane, `SCHEMA_VERSION` 2 and the `needs-project-move` standing, the `projects` collection in both providers | tests for each |
| P2 | Daemon and data folder: D5, D6, D7, section 5, `bin/ks-flow`, `bootstrap.sh`, hooks `_common.sh`, device commands D13, CLI `--project`, `ks-flow projects find` | **Opus**: threading contexts through `daemon.ts` is the largest single edit, and much of it has no tests |
| P3 | Backup: D8, D9's reader side, index uids, status and restore per project, one run row per project | |
| P4 | `ks-flow migrate-projects` (Firestore, PocketBase, bucket), `store-switch` refusal | tests with stand-ins, as `store-switch` has; never run on a real store from a session |
| P5 | Board: section 6 | |
| P6 | `ks` plugin: section 7, version bumps (ks-flow 0.11.0, ks minor) | |

Then one check round by an independent session (code only), fixes, and the
owner's word on the commit. The first real run of the move is the owner's,
on their two Macs, after a backup of the Firestore collections and the
bucket (the report step prints the two commands for that).

### 8.1 As built: P1 (2026-11-30)

Built by a Sonnet slice; suites rerun by the designer: `src` 392 pass (361
before), type check clean; `web` 7 pass, type check clean. `git diff
--numstat` read: no unexpected deletions.

- Types (both twins): `uid`, `projectId`, `source` on `WorkUnitDoc` (type
  `'unit'` added), `projectId` on sessions and backup docs,
  `DeviceDoc.projects`, the new `ProjectDoc`. All optional until P2 writes
  them. The old `meta/project` shape was also called `ProjectDoc`: renamed
  `LegacyProjectDoc` (mechanical, 8 files).
- `src/lib/projects.ts` (13 tests): `cardUid`/`splitUid`, `ProjectContext`,
  `contextsFromList` (pure; drops a root that is not a git repo),
  `loadContexts` (runner injected; finds `ks-project` through
  `ksPluginRoot('ks')`, `KS_SCRIPTS_DIR` overrides), `tracked.json`
  read/write, eight colours and `pickColour`.
- `stateyaml.ts`: `unit:` → `type: 'unit'`, `source` set on unit cards. The
  unit's `url` lands in `linearUrl` like a ticket's: **P5 must not label it
  Linear** on a unit card.
- Both `phasemodel.ts`: a unit seeds the ticket template (0, 1, 2, 9, 10).
- `versioning.ts`: `SCHEMA_VERSION` 2, `PROJECT_MOVE_SCHEMA` 2; `raisePatch`
  never raises 1 → 2; `Standing.needsProjectMove`; `VersionStatus` gets
  `needsProjectMove?` and `readOnlyWhy?`; read-only, `readOnlyReason`,
  `behindMessage` (no update launched for it) and the board's red notice
  (`self-project-move`) and 409 text (`web/lib/readonly.ts`) say the move.
- `DeviceStore.getProjects()` / `createProjectIfAbsent()` for both providers
  (PocketBase skips the legacy `meta/project` row in the same table).

**Left for P2:** `daemon.ts:284` and `:2867` log "behind on the data format"
whenever read-only (wrong for the move); the `meta/settings` creation rule
(section 3) at the daemon's PocketBase create and in the backfill.
**Left for P4:** the same rule in `store-switch`. **Left for P6:**
`bootstrap.sh:120` and the `ks-setup` doctor read `schemaBehind` only.

### 8.2 As built: P2 (2026-11-30)

Built by an Opus slice; rerun by the designer: `src` 419 pass, type check
clean; `web` 7 pass, type check clean; `bash -n` clean on `bin/ks-flow`,
`bootstrap.sh`, `_common.sh`. `bin/ks-flow`: 22 cases before and after (only
`projects` added to one label); its removed lines read by hand (the old
data-folder chain, `start`'s project lookup, `set-project`'s body; header
lines rewritten, not lost). `bootstrap.sh`'s removed lines read by hand. **The
daemon itself has not run**: its new code is type-checked and its pure parts
tested.

- Data folder `mac/` (D5): `datadir.mjs`, `pick-datadir.ts`, `bin/ks-flow`;
  bootstrap renames the plist's folder, else the one per-repo folder with a
  `project.conf`, else the old `ks-flow-karmasuite`/`-inline` folder, after
  stopping the daemon; several per-repo folders and none named: none moved.
  **Bootstrap no longer exits when no project is configured**: wherever
  ks-flow is switched on, its daemon runs, with zero projects if none is
  listed (D1).
- Contexts reload on a registry mtime/size change (a `projects` job on the
  15 s clock). Everything card-side keyed by uid (`lib/card-dedup.ts`).
  Linear per project with a `linear` source, run in its checkout.
  `tracked.json` rewritten on change; hooks read it; events carry
  `projectId`. `projects/<id>` created or realigned (`ks-project reid`);
  a project whose reid failed stays listed but is never written until its row
  is confirmed. `projects` listener on Firestore. Device record `projects{}`
  plus union `worktreePaths`; top-level `projectPath`/`commonDir` no longer
  written. Notices name the project with 2+; error keys `job:<name>:<id>`.
- `initialSchemaVersion` / `PROJECT_ROW_COLLECTIONS` (`versioning.ts`) at the
  daemon's PocketBase create and in the backfill.
- Device commands: `args.project`, `pickProject`; `device-run --project`.
- CLIs `card-owner`, `card-move`, `session`: `--project`, else the cwd's
  project via `tracked.json`, **else the only followed project** (designer
  accepts: refusing there would break a call from outside a checkout with
  one project); with 2+ and no project, refuse. `projects find`. `peers`
  Project column with 2+.
- PocketBase: `ANY_PROJECT = ''` skips the `projectKey` filter (person-level
  reads).
- The daily backup runs once per backup-enabled project:
  `transcript-backup.js --project <id>` from that project's root (P3 makes
  the CLI honour it).

### 8.3 As built: P3 (2026-11-30)

Sonnet slice; rerun by the designer: `src` 448 pass, type check clean,
`bash -n bin/ks-flow` clean, its cases unchanged but for `--project` options
inside `archive` and `backup-enabled`.

- Bucket `<prefix>/<projectId>/<safeId(unit)>/…`: `projectRoot` (throws on a
  non-project id, so nothing can address the flat layout by accident),
  `unitPrefix(gcs, projectId, unit)`, pure `parseObjectName` (null for an old
  flat object and for `_legacy-backup/…`), `unitsInObjects`. Status, listing,
  reindex and restore per project (fixes P2's two-projects note).
- Index uid `<projectId>~<safeId>` (`indexUid`), `projectId` on the row;
  `loadArchiveIndex` keeps one project's rows. Runs filtered per project;
  rows without `projectId` show for every project until the move.
- Time logs: read `<KS_TIME_DIR>/<projectId>/<unit>.jsonl`, else the old
  name; restore and merge write the new path. `ksTimeDir()` read at call
  time.
- `lib/backup-project.ts`: `--project` (id or name) > the project holding
  `--worktree` > the cwd's > the only followed one > refuse. A `--worktree`
  outside every project is refused (never filed under a guess). A
  `--project` this Mac doesn't follow is accepted when the store has its row.
- `readProjectConf` deleted from `src/` entirely.
- Untested (need GCS or a store): `sweep` and the CLIs' `main()`; the pure
  parts have 29 tests.
- Notes for P6: when `time-log.sh` moves an old log into the project folder,
  keep its mtime (the backup index compares size and mtime); never move it
  over an existing new file.

### 8.4 As built: P5 (2026-11-30)

Sonnet slice; rerun by the designer: `web` type check clean, 37 tests pass
(7 before), `next build` succeeds. The index was checked clean after the
slice's own `git rm --cached` slip (undone; the route deletion is an unstaged
` D`). `api/projects/stop/route.ts` read by hand: the id is checked against
the id pattern and `tracked.json` and passed as an environment variable, never
put into the command line. **Nothing of it has run in a browser.**

- Config: `BoardConfig.tracked[]` (from `tracked.json`) instead of one
  `projectId`/`projectPath`; no `project.conf` read anywhere in `web/`; the
  fallback data folder is `ks-flow/mac`. Hooks no longer bail without a
  project; no "no project configured" pages.
- Stream: a `projects` source; `workUnits` keyed by `uid`; PocketBase
  branches filter on the client.
- `lib/projects.ts` (copies of the id pattern, `cardUid`, colours, the
  `tracked.json` parser, `selectProject`, the filters), `projectStorage.ts`,
  `trackedFile.ts`, `needsYou.ts`, `selectedProject.tsx`; components
  `ProjectSwitcher.tsx`, `ProjectsSettings.tsx`; routes `api/projects` (GET
  this Mac's projects; POST name/colour, row must exist) and
  `api/projects/stop`. `api/project` deleted.
- Keys by uid; card-refresh sends `uid`; reminders and pause require the
  card's `projectId`; notes write `projectId: ''`.
- Units in the Tickets lane, grey ribbon with no label and the ↻, link shown
  as "Link ↗". **Done = every phase COMPLETED or SKIPPED with at least one
  COMPLETED** (designer accepts: otherwise a skipped phase blocks Done).
- Activity, Commands, Errors filtered as section 6; the header's Inbox count
  follows the selected project.
- Cards without a `projectId` show nowhere (only before the move, while the
  board is read-only anyway).
- Left: `api/pick-folder` now unused by the UI (kept); no UI tests for the
  switcher and Settings → Projects.

### 8.5 As built: P4, the move (2026-11-30)

Opus slice; rerun by the designer: `src` 484 pass, type check clean,
`bin/ks-flow` 23 cases (22 + `migrate-projects`), no stray reformatted files
in the tree. The slice checked its own safety tests by turning the order
round (delete before copy): 8 tests failed, then it put the order back.

- `src/lib/project-move.ts` (everything injected; adapters for Firestore and
  the in-memory store, and for PocketBase), `src/migrate-projects.ts`, 28
  tests. `--count-v1 --json` for the doctor.
- **Order with `--go`:** one transaction claims `projectMove` and raises
  `schemaVersion` to 2 together; wait 90 s from `schemaRaisedAt` (a resume
  waits the rest); `projects/<id>`; everything read again; `workUnits` then
  `backupUnits` written (skipped where the new doc exists), re-listed, old
  docs deleted only when every new one is there; `projectId` merged into
  sessions, reminders, runs; bucket object by object (copy, check size,
  delete); `state: done`.
- Writes go through `directFirestoreDocDb` (no outbox, no write gate),
  used only by this command.
- `needsProjectMove` is also true while `projectMove.state` is `running`; the
  daemon already passes the whole settings doc, so it needed no edit.
- `statObject` added to `archive-core.ts`.
- `store-switch`: `meta/settings` takes the source's `schemaVersion` (else
  `initialSchemaVersion`); refuses mixed formats before asking.
- Designer accepts these departures: a row is "without a project" when its
  `projectId` has no `projects` row (old reminders carry the old sha hash);
  sessions with `inProject: false` are not tagged; a bucket object whose new
  name exists **with a different size** is neither copied nor deleted, and is
  listed for a person (a newer upload is never replaced); a run after `done`
  is allowed when rows or objects are left; backup-index `gs://` links are
  rewritten; a store project sharing a remote under another id makes it
  refuse and name the `--project`; PocketBase person-level rows keep the old
  hash (not touched, as section 4 says).
- **Untested:** `main()` (argument parsing, real stores, `ks-project`
  lookup), the real Firestore transaction (Firestore deep-merges nested
  fields; the code always writes the whole `projectMove` with `doneAt: null`),
  real Cloud Storage calls.

### 8.6 As built: P6, the `ks` plugin (2026-11-30)

Sonnet slice. **Final rerun by the designer after all six slices:** ks-flow
`src` 484 pass, type check clean; `web` 37 pass, type check clean, `next
build` succeeds; `plugins/ks/scripts` 180 tests, 179 pass (the one failure is
the old shim test, as before); `bash -n` clean on every touched shell script
plus `ks-setup`, `ks-config.sh`, `bootstrap.sh`, `_common.sh`, `bin/ks-flow`.
The slice also ran `claude plugin test plugins/ks` (56 pass) and `claude
plugin validate plugins/ks`.

- `flowServes` and the new `ksp_flow_follows` / `ksp_project_id` /
  `ksp_flow_data_dir`: listed project, switch on, id in `tracked.json`.
  `ksp_flow_tracks` gone; `keel worktree remove` converted.
- `peer-name.sh`: label from the per-Mac folder only; `[label:]project/unit`
  with 2+ projects in `tracked.json` (the name made peer-name safe).
- `ks-project add` asks `ks-flow projects find` and joins a found id (and its
  name when no `--name`); `reid` (moves `<KS_TIME_DIR>/<old>/` too, merging,
  never overwriting; a merge needs at least one remote) and `set`.
- `time-log.sh` writes `<dir>/<projectId>/<unit>.jsonl`, moving the old file
  in with `mv -n`; `ks-time` and the `ks` pane read new then old.
- Task-list id: `create-worktree` writes `<projectId>-<branch>` for new
  worktrees; `ks-claude` exports the checkout's own settings id when present,
  else the bare branch as before (designer accepts: the new rule there would
  change existing ids). Two projects' main checkouts on `main` still share a
  list; not verified that the settings `env` overrides an exported value.
- `ks-setup memory link`: refuses a folder-name clash, `--as <folder>`.
- Doctor: `ks-flow:schema` (count call bounded to 20 s), `ks-flow:datadir`,
  `ks-flow:projects`; `ks-flow:data`, `ks-setup version` and `store` no longer
  need `KS_PROJECT_ROOT_PATH`. `project-context` outputs `id`.
  `bootstrap.sh`'s version line names the move.
- `ks-rules.md` Peers: `--project`.
- Versions: ks 1.6.0, ks-flow 0.11.0 (plugin files and marketplace). ks-suite
  not raised (it was raised only when its dependency list changed).
- Left for the docs pass: the root `CLAUDE.md` still names `ksp_flow_tracks`
  and describes one tracked project.

### 8.7 Review round 24 (the checking session `ks-7c`, 2026-11-30)

Frozen copy at 20:03:53 IST; suites reproduced (src 484, web 37, ks 179/180).
Two Opus reviewers plus the checker's own reading. Nothing found deletes
before its copy exists. Line numbers are of that copy. V = verified in code,
R = reviewer only.

**High**
- **H1 (V)** A stale move claim locks every board for good: `claimPatch`
  (`project-move.ts:427`) refuses any running claim by another device
  (`:497-500`); if that Mac dies or its device id changes mid-move, nothing
  clears it. Fix: `--take-over <deviceId>`, asks, shows that device's last
  heartbeat, refuses while fresh, rewrites `by` in the same transaction
  keeping `startedAt`/`schemaRaisedAt`.
- **H2 (V)** After a D2 realign, existing sessions are never written again:
  `checkpoints.json` keeps the local id (`daemon.ts:1229-1236`),
  `forgetOutsiders` (`checkpoints.ts:48-60`) clears only "no project"
  decisions, `fileProject` (`daemon.ts:1244-1248`) keeps returning the old id.
  Same for a project that leaves and comes back under another id. Fix: on any
  context change forget decisions whose project is not followed now.
- **H3 (V)** On PocketBase nothing makes the daemon read-only, so it writes
  during the move: `storeWriteBlock` is used only by the outbox and the
  Firestore provider; `mayWriteProject` (`daemon.ts:2168-2171`) is true below
  version 2. Races on the unique key; the move skips a copy where the daemon
  wrote `<pid>~KAR-1` first and deletes the old record unread
  (`project-move.ts:604, :615`); meta read-modify-write races. Fix: PocketBase
  writes honour `storeWriteBlock`.

**Medium**
- **M1 (V)** Old-format writes queued in an outbox replay after the move
  (entries carry no format). Fix: stamp entries with `SCHEMA_VERSION`; park
  entries below the store's format in `outbox/failed/`.
- **M2 (R)** A new-code daemon starts writable until its first
  `meta/settings` read (`versioning.ts:456-476`). Fix: start read-only when
  the last status came from other code, until the first read.
- **M3 (R)** Bucket move without generation preconditions, while the backup
  sweep keeps uploading (`project-move.ts:640-648`, `archive-core.ts:306-309,
  :323-325`, sweep `daemon.ts:2824-2866`): a newer upload can be overwritten
  or a newer source deleted. Fix: copy with `ifGenerationMatch: 0` (412 →
  re-stat), delete with the listed generation, no sweep while
  `needsProjectMove`.
- **M4 (R)** "Already there" by size alone (`:307-310, :640-645`). Fix:
  compare crc32c or md5.
- **M5 (R)** A "keep both" conflict can hide the newer object (links point at
  the destination, listing only under `<pid>/`, conflicts not counted).
  Fix: compare `updated`; source newer → copy over the destination with a
  generation precondition, then delete; count conflicts for the doctor.
- **M6 (R)** With no bucket prefix the whole bucket is listed and moved
  (`migrate-projects.ts:134`, `project-move.ts:164, :174-184`). Fix: move only
  unit tails; report the rest.
- **M7 (V)** `devices/<id>.projects` never loses a project on Firestore
  (`set … {merge: true}` deep-merges maps, `firestore.ts:169, :174`); the
  in-memory DocDb replaces one level, so tests pass. Same for the top-level
  `projectPath`/`commonDir`. Fix: a delete-field op (or whole-field write);
  DocDb deep-merges like Firestore.
- **M8 (R)** `dropProject` (`daemon.ts:2145-2161`) leaves `sessionDocs`,
  `accs`, `stopState`, `linearLive`, `cardRefresh`, `lastUnitSig`.
- **M9 (R)** PocketBase from before devices: the legacy `meta/project` row is
  stored in `projects` under key = the first context's id
  (`daemon.ts:1497-1520`); `createProjectIfAbsent` then returns false on the
  unique key and the project never gets a real row (board POST 404). Fix:
  a non-project key for the legacy row, or fill a row with no name/colour.
- **M10 (V)** A session still running the old bootstrap (SessionStart runs on
  `/clear` and compaction too) undoes the rename: it recreates the per-repo
  folder and points launchd at it (empty outbox, reminders, master). Fix: a
  symlink at the old path pointing at `mac/`.

**Low**
- L1 reid leaves running sessions' time-log cache on the old id
  (`time-log.sh:73-82`). L2 an old flat time log is claimed by whichever
  project has a unit of that name (name clash only). L3 bootstrap does not
  stop a board started by `ks-flow open` before the rename. L4 several
  per-repo folders, none named: `mac/` starts empty and silent. L5
  `reloadContexts` runs N+1 synchronous login shells (`projects.ts:183-188`).
  L6 (older) `run-command` puts `{{path}}`, `{{identifier}}`, `{{title}}`
  unquoted into an eval'd command (`run-command/route.ts:115-118`): shell from
  a ticket title. L7 tagging merges recreate a doc deleted since the plan
  (`:626`, PocketBase `:824-829`). L8 the rename checks ids only, so a late
  rewrite of an old doc is lost on delete. L9 a transaction inside the 15 s
  `timed` can report "stopped" while it commits. L10 one undeletable object
  stops every run; a 404 on delete after a copy throws (`:648`). L11 batches
  capped by count, not bytes. L12 PocketBase `backup_units` unique on
  (projectKey, uid) but keyed by uid (`:723-735, :749-756`). L13 index links
  rewritten before the bucket step.

**Not read by the round:** docs; the board's per-project filtering and the
switcher's rendering; archive-index / backup-project beyond the move;
`ingestEvents` for a dropped project; stop-nudge and reminder paths; the
move's crash tests; store-switch and the backfill's `initialSchemaVersion`;
`ks-project reid` during a move; `next build`.

**Designer's triage:** fix H1–H3, M1–M10, and the Lows except L2 (a name
clash of two projects' units on one Mac; the old flat file predates projects
and is KarmaSuite's in practice). Three fix slices: F1 the move (Opus), F2
the daemon and store (Opus: `daemon.ts` and store merge semantics), F3
bootstrap, the `ks` side and the board route (Sonnet).

### 8.8 As built: the round 24 fixes (2026-11-30)

Three slices (F1 Opus, F2 Opus, F3 Sonnet). **Designer's final rerun:** ks-flow
`src` 535 pass, type check clean; `web` 41 pass, type check clean, `next build`
succeeds; `plugins/ks/scripts` 184 tests, 183 pass (the old shim test);
`bash -n` clean on every changed shell script; `bin/ks-flow` 23 cases; nothing
staged.

- **H1** `migrate-projects --go --take-over <deviceId>`: shows that device's
  `lastSeenAt`, refuses under 10 minutes, asks once, one transaction keeps
  `startedAt`/`schemaRaisedAt`/`projectId`, then resumes. A device with no
  heartbeat on record can be taken over.
- **H2** `forgetUnfollowed` + `decideFileProject` (`checkpoints.ts`); on any
  context change those files are read again (`ingestFiles`).
- **H3** PocketBase provider writes go through `storeWriteBlock`
  (`lib/db/write-gate.ts`); `mayWriteProject` false whenever read-only; the
  move writes PocketBase through its own `directPocketBase` and Firestore
  through `firestoreMoveStore` / `directFirestoreDocDb` (no gate).
- **M1** outbox entries carry `schemaVersion` (none = 1); below the store's
  format → `outbox/failed/`; nothing flushed before the store's format is
  known. **The board's own outbox (`web/lib/outbox.ts`) is stamped too** (F2
  went outside its files for this: without it every board write queued
  offline would have been parked after the move); a test checks the two
  constants match.
- **M2** no project-row writes before the first `meta/settings` read of the
  run, always (`mayWriteProjectRows`).
- **M3** generation preconditions on copy and delete (`archive-core.ts`);
  the backup sweep and the `backup` command do nothing while read-only or
  before the first settings read. **M4** crc32c (else md5) and size. **M5**
  source newer → copied over the destination at its generation; else both
  kept, counted as `conflicts`. **M6** only unit files move; the rest is
  reported and left.
- **M7** merge ops take a `replace` list (whole-field writes, missing field =
  deleted; Firestore `FieldValue.delete()` in the same batch);
  `lib/db/merge.ts`; the in-memory store and PocketBase merge deep like
  Firestore (no test depended on the old one-level replace).
  `devices/<self>.projects` and `master` written whole; `projectPath` /
  `commonDir` deleted.
- **M8** `dropProject` clears every per-project map; `ingestEvents` ignores
  an unfollowed project's events.
- **M9** the legacy row lives under `legacy-meta-project`; a project row with
  no name/colour is filled (daemon and move).
- **M10, L3, L4** bootstrap: a symlink at the old folder path to `mac/`;
  symlinks never renamed or reported; a board on the board port stopped
  before the rename; several folders and none named → an error naming them,
  no `mac/` created (doctor error too). Bootstrap ran against a throwaway
  home with stand-in tools.
- **L1** `reid` rewrites the time-log session cache; `time-log.sh` re-resolves
  a cached id no longer in the registry. **L5** `loadContextsAsync`, one
  reload at a time. **L6** the remove command's placeholders become quoted
  environment variables (`web/lib/removeCommand.ts`; a test runs a hostile
  title through a real `zsh` eval). **L7–L13** as asked.
- **Designer accepts these departures:** moved docs carry `movedFrom: {move,
  version}`, so a doc changed after its copy can be copied again (only a doc
  with this move's own mark is ever overwritten; while one is left the move
  stays `running` and exits 1); PocketBase "versions" are a hash of the
  record; a delete failing for a non-HTTP reason is listed and skipped; a
  copy whose checksum differs afterwards is a conflict; the move reaches
  `done` with bucket stragglers listed (`bucketLeft`).
- **Also fixed by the designer** (older bug, found by F3's run): bootstrap's
  `envval` stopped the script under `set -e` when `.env` was missing.
- **Untested:** the daemon's new wiring as a running process; real
  firebase-admin and Cloud Storage preconditions; `directPocketBase`; the
  move's `main()`; an old bootstrap actually running through the symlink.

### 8.9 Try mode (owner's request, 2026-11-30)

The owner wants to try the branch on a personal project first, while the
released ks-flow keeps running for KarmaSuite on the same Mac (shared
Firestore with the other Mac). Loading the branch's ks-flow anywhere ran
bootstrap, which would boot out the live job and pull the live data folder
into the new one, even with `KS_FLOW_DATA` set. So: a try mode.

- `KS_TRY=1`, set only by `plugins/ks-flow/bin/ks-flow-try start <project>`:
  data folder `~/.claude/plugins/data/ks-flow/try`, launchd job
  `com.ksflow.ingester.try`, board 4318, PocketBase 8091, PocketBase only
  (Firestore refused; a try run on the live `mac/` folder refused), KS config
  `~/.config/ks-try` (a copy of `~/.config/ks/*.env` without
  `KS_PROJECT_ROOT_PATH`, `KS_MEMORY_DIR` or `projects.json`; tokens shared
  through the Keychain), Claude started with `--plugin-dir` for this clone's
  `ks` and `ks-flow`.
- Never touches the live setup: no folder move, symlink, stale-folder scan or
  board kill; `bin/ks-flow`, the board's `kill` and `processes` routes match
  only the try label, folder and ports (the old `pkill -f "pocketbase
  serve"` matched every PocketBase).
- Off in the daemon (`src/lib/trymode.ts`, one `GATES` object): memory sync,
  master supervision and requests, self-update, release checks and
  announcements, the GCS sweep unless the try board's own settings name a
  bucket. Off in `ensure-setup.sh`: shim upgrade, legacy import, registry
  root write outside the try config; `ks-project add` skips the live store
  lookup.
- Board: a TRY chip in the header.
- `ks-flow-try open | stop | status | clean`: `stop` prints the `ks-project
  add --id …` line to re-add each project in normal mode; `clean` asks, then
  deletes exactly the three try places.
- Found while checking: an empty value in the environment never wins over
  the KS config store in any of the four readers, so the stripped config copy
  is what keeps `KS_MEMORY_DIR` and `KS_PROJECT_ROOT_PATH` off.
- Designer's rerun: `src` 558 (557 pass, 1 skipped: needs a pty), type check
  clean; `web` 45 pass, build ok; `ks` 189, 188 pass (the old shim test);
  `bash -n` clean. Danger paths read by hand (bootstrap's try branches,
  `remove_exact`). Never run: the launcher, launchd, a real PocketBase,
  `claude --plugin-dir`.
- What is lost after try mode: the try board's store, settings and project
  list. Kept: everything in the project (worktrees, branches, workflow
  files), session history, time logs (real `~/.claude/ks-time`).

### 8.10 Unit ids: `<PREFIX>-<n>` (owner, chat, 2026-11-30)

The owner: "When there is no ticketing system, we should still have some id
to track and reference a task. So let's use repo name and take first 3
letters when there is only 1 word and 1st 2 letters and next 1 letter when
there are hyphenated / pascal-cased 2 words, 1st letter from every word when
there are three words and use them as long as there are no conflicts. In case
of conflicts, we can just ask the user to assign a var up to 4 chars. Then
<var>-1, <var>-2 ... will be the task / ticket ids." Confirmed in the chat:
four or more words → the first letters of the first four ("OK"); KarmaSuite
keeps Linear's `KAR-123` for tickets, and its ticket-less units get a separate
prefix ("separate prefix is good idea").

- **Prefix**, uppercase: 1 word → first 3 letters (the whole word if
  shorter); 2 words → first 2 letters of the first + first letter of the
  second; 3 words → first letters; 4+ → first letters of the first four.
  Words split on `-`, `_`, `.`, spaces and lower→upper case changes. Repo name
  from the project's first remote (its last path segment, so every Mac
  agrees), else the folder name. A person-chosen prefix: 1–4 letters or
  digits, starting with a letter.
- **Conflict**: another project's prefix (this Mac's list and the board's
  shared `projects` rows), or a ticket key of the project itself (the
  profile's `ticketPrefixes`, plus the keys of `workflow/*/tickets/<KEY>-<n>`
  folders). KarmaSuite: `KAR` clashes → a person picks one.
- **Where it is set**: `ks-project add` computes it; on a conflict it asks
  (a terminal; `--prefix` gives it). `ks-project prefix <PREFIX>` sets or
  changes it later. Stored in the registry (`unitPrefix`) and on
  `projects/<id>.unitPrefix`; a Mac joining a project takes the store's.
  `ks-start` never asks: with no prefix it computes one and keeps it when
  there is no conflict; on a conflict it stops and says to run `ks-project
  prefix <up to 4 chars>` once.
- **Numbers**: handed out by the store (`projects/<id>.nextUnit`, in a
  transaction, never below the highest number seen locally); when the store
  can't be reached, the highest number in the project's unit folders and
  branches plus one.
- **The id is the unit's folder, worktree and branch name** (as a ticket
  key is); the title stays the title. Existing slug-named units keep their
  names.

**As built (Sonnet slice plus one follow-up; designer's rerun: ks-flow `src`
574, 573 pass + 1 skipped, type check clean; `web` 46 pass, build ok; `ks`
221, 220 pass, the old shim test).**
- `ks`: `lib/unit-prefix.ts` (the rule, conflicts, `PREFIX_RE`),
  `lib/unit-prefix-io.ts`, registry `unitPrefix`, `ks-project add --prefix`,
  `ks-project prefix <P>`, `ks-start` ids `<PREFIX>-<n>`. **Casing as tickets:**
  identifier `AGW-1` (card, time-log file), folder/worktree/branch `agw-1`.
  Profile `ticketPrefixes`; `ks-karmasuite` lists `KAR` (0.1.1).
- `ks-flow`: `ProjectDoc.unitPrefix`/`nextUnit`; `DeviceStore.setUnitPrefix`
  (transaction, refuses another project's prefix) and `nextUnitNumber`;
  `ks-flow projects list | set-prefix | next-unit` (exit 1 refused, 2 store
  can't answer). The daemon copies a registry-only prefix onto a row that has
  none (`lib/unit-prefix-sync.ts`; a refusal → error `job:unit-prefix:<id>`);
  the move carries it into the rows it creates. Settings → Projects shows it.
- `ks-project prefix` asks no confirmation. Untested: the terminal branch of
  `ks-project add`, real store transactions, the daemon wiring.

### 8.11 Before the merge (2026-11-30)

A side agent pointed out that try mode never runs the risky parts (the data
folder rename, the shared Firestore, `ks-flow migrate-projects`); they first
run on real data after the merge. The designer offered a rehearsal of the
move on a copy of the real data (Firestore export in the emulator, the bucket
copied to a scratch prefix); **the owner declined ("no need")**. What stays:
finish the try on `agent-works`; one more independent check (round 25) of
everything since round 24 (its fixes, try mode, unit ids, the board fixes,
the full-height virtualized columns); back up Firestore and the bucket with
the two commands `migrate-projects` prints; update both Macs, see the move
banner on both, run the move once.

### 8.12 Review round 25 (`ks-7c`, 2026-11-30)

Frozen copy 23:34:08 IST (`fc92f9a` + uncommitted), diffed against the round
24 copy; suites reproduced (src 573+1 skipped, web 49, ks 220/221). Round 24
found closed: H2, M1, M3–M9, M10 in substance; H3 partly (L1 below).

**High**
- **H1** The `--take-over` liveness check can never refuse: it reads the
  daemon's `devices/<by>.lastSeenAt`, but every new-code daemon is read-only
  (heartbeat dropped) from the moment it sees schema 1, and the heartbeat says
  nothing about the separate `migrate-projects` process. Two movers can then
  write at once; the first's late relink merges stale `sessions` maps. Fix: the
  mover beats `projectMove.beatAt` (transaction, `by === self`); take-over
  refuses unless `beatAt` is stale, checked inside the transaction; the mover
  re-checks ownership before each batch, object and relink.
- **H2** Try mode can rewrite the LIVE launchd job when an installed ks-flow
  loads in the try session (`ks-flow-try start ~/karmasuite/karmasuite`: the
  local install blocks `--plugin-dir`; main's bootstrap honours `KS_FLOW_DATA`
  and uses label `com.ksflow.ingester`). `start` only warned, and only for
  user scope. Checked on the owner's Mac: the live plist is untouched and the
  installs are local to KarmaSuite folders, so `agent-works` was safe. Fix:
  refuse when an installed `ks`/`ks-flow` would load there.
- **H3** Sessions started from inside try mode (`ks-start` → `ks-claude`,
  the board's new-session/restart, `claude-ks --dir`) carry the try env but not
  the clone's plugins: an installed copy loads with it (→ H2), or ks-flow is
  absent. Fix: under `KS_TRY=1`, `ks-claude` always passes both
  `--plugin-dir`s and runs H2's refusal.

**Medium**
- **M1** A fallback unit number can be handed out again (offline → local
  highest+1, counter never raised; local branches only). Fix: the transaction
  skips numbers whose card exists; the daemon raises `nextUnit` to the highest
  number it sees; the fallback also reads remote branches.
- **M2** A re-run of the move after `done` keeps the old `schemaRaisedAt`, so
  no settle wait; step 5's create and relink's update act on earlier reads.
  Fix: a fresh `settleFrom` on a new claim; Firestore preconditions.
- **M3** Round 24's M2 only partly closed: new code publishes "writable"
  before its first settings read (`startupStatus`), which the board's 409,
  its outbox and the CLIs read; `recomputeDevice` writes without a
  settings-read check. Fix: start read-only (`settings-unread`) until the
  first read; gate `recomputeDevice`.

**Low** L1 the board server's PocketBase writes have no gate
(`serverdb.ts`); L2 `objectKind` says `ours` for an old unit folder named like
a project id; L3 twin rows counted in `leftToMove`, so every run re-claims;
L4 a session kept by `dropProject` stays under the old id until re-read;
L5 try ports from the env unchecked (8090 would let try `stop` kill the live
PocketBase); L6 `lsof` without `-sTCP:LISTEN` in stop/close (older); L7 the
live `stop` and kill route match every PocketBase, the try one included;
L8 CLIs can resolve Firestore in try mode (`config.ts:59`); L9 the daemon's
Firestore refusal exits 0 under KeepAlive (respawn loop); L10 the re-add line
has no `--prefix`; L11 a prefix change on one Mac doesn't reach others;
L12 PocketBase `nextUnitNumber` read-modify-write; L13 restore by unit id is
case-sensitive; L14 a portal dialog in a virtualized column clears the focus
pin, so an SSE re-sort can unmount the card with its dialog; L15 one global
`workflow_user` option for every project (fine while unset).

**Not covered by the round:** `next build`; `ks-setup` under `KS_TRY`;
`migrate-projects` under `KS_TRY`; the `ks` module's auto `/reload-plugins`
in a try session; `ks-project prefix`; `store-switch` merging counters; every
board write route's `readOnlyResponse()`; the backup / Briefing CLI gates;
real firebase-admin / GCS behaviour.

**Triage:** fix all three High, all three Medium, and every Low but L15
(noted). Three slices: G1 the move (Opus), G2 try-mode safety (Sonnet), G3
daemon, store, board and `ks-start` (Opus: versioning and store transactions).

### 8.13 As built: the round 25 fixes (2026-12-01)

G1 (Opus), G2 (Sonnet), G3 (Opus), plus the designer's port guard in
`bootstrap.sh`. **Designer's rerun:** ks-flow `src` 607 (606 + 1 skipped),
type check clean; `web` 56, type check clean, build ok; `ks` 233 (232 + the
old shim test), type check clean; `bash -n` clean; `bin/ks-flow` 23 cases.

- **H1** The mover beats `projectMove.beatAt` every 30 s in a transaction
  checking `by` and a per-process `run` id; take-over decided inside its
  transaction (beat ≥ 3 min old, or a pre-beat claim with `startedAt` ≥ 10
  min); the mover re-checks ownership before each batch, object and relink,
  and stops if lost. A second run on the same Mac resumes and the first
  stops. A take-over can still land between a check and its batch; that
  batch's writes are conditional (M2).
- **M2** A claim over a `done` move sets a fresh `settleFrom` and waits 90 s;
  new docs are `create`s; re-copies are guarded replaces; relink updates use
  `lastUpdateTime` preconditions (PocketBase: record hash).
- **L2** old-layout files under a folder named like a project: reported and
  counted (`mixed`), never moved. **L3** twin rows left out, counted
  (`twins`), not in `leftToMove`.
- **H2/H3** `plugins/ks/scripts/lib/try-guard.sh` (`ktg_check`), used by
  `ks-flow-try start`/`restart` and by `ks-claude` under `KS_TRY=1`: refuses
  any folder where an installed `ks`/`ks-flow`/`ks-suite` would load (user or
  managed scope; a local/project install for the folder, a parent, its main
  checkout or any of its worktrees; `enabledPlugins` in the folder's or the
  user's settings). Under `KS_TRY=1`, `ks-claude` always passes both
  `--plugin-dir`s (never a cache path).
- **L5** try ports refused when 4317, 8090, equal or not numbers
  (`ks-flow-try`, `bin/ks-flow`, `bootstrap.sh`; `trymode.ts` falls back to
  the defaults). **L6** `lsof -sTCP:LISTEN`. **L7** each PocketBase matched by
  its port and data folder, live and try alike. **L8** `loadConfig` forces
  PocketBase in try mode. **L10** the re-add line carries `--prefix`.
- **M1** `nextUnitNumber` skips numbers whose card exists (inside the
  transaction; `DocDb.transact` can read other docs); `raiseNextUnit`; the
  daemon raises `nextUnit` from every card and unit folder it sees; `ks-start`
  also counts remote branches and the store's cards (`ks-flow projects
  units`).
- **M3** new code starts read-only (`settings-unread`) until its first
  settings read (a read finding none counts; on PocketBase it opens the
  create); device-record, peer, memory, master and heartbeat writes wait;
  the board shows an amber "starting" notice.
- **L1** the board server's PocketBase writes 409 when read-only;
  `mergeSettingsDoc` / `mergeProjectDoc` write only the fields asked, over a
  fresh read (also `devicesdb.ts`). **L4** re-tagged at once. **L9** the daemon
  idles (no store, hourly log) until `.env` changes — the plist's KeepAlive is
  unconditional. **L11** the store's prefix wins (`ks-project prefix
  --from-store`). **L12** a lock file around PocketBase's counter. **L13**
  restore by unit id ignores case. **L14** the focus pin set from the card's
  own `onFocus`, never cleared by a blur.
- **Untested:** the daemon's new wiring as a running process; real Firestore
  transactions and preconditions; `main()` of the move; the `VirtualCards`
  component in a browser; `ks-project prefix --from-store` itself.

### 8.14 Review round 26 (`ks-7c`, 2026-12-01)

Frozen copy 00:05:09 IST; suites reproduced. **No High.** Closed: H2, H3
(same-process sessions), M1 (but for the inherent offline window, accepted:
a number taken offline can collide if another Mac asks before the offline
Mac's card reaches the store), M3 (reported paths), L1–L4, L9.

**Medium**
- **M1** Take-over compares two Macs' clocks (`project-move.ts:779-781`): a
  mover whose clock runs 4 min slow is taken over while alive. Fix:
  clock-free (read the beat, wait on the taker's own clock, take over only if
  unchanged) or server timestamps.
- **M2** No fencing between the ownership check and the write; a failed beat
  is ignored. A commit sent before a sleep can land after a take-over and
  `done` (a stale doc back; a deleted object copied back). Fix: each chunk as
  a transaction that checks the claim (or a precondition on `meta/settings`
  in every batch); self-fence when the last good beat is too old.
- **M3** Sessions the try setup opens in a **new window** lose try mode
  (`claude-ks --dir` → a tmux window gets the server's environment;
  `claude-ks-start` → Launch Services' env; the try board's start-ticket /
  new-session go through them). The new session then runs the clone's
  `ks-claude` without `KS_TRY`, against the live `~/.config/ks`. **It happened
  in the owner's try:** the live `~/.config/ks/plugins.json` got `ks` →
  the worktree clone (17:42:58Z) and the live `projects.json` was created
  with KarmaSuite. Checked: `ks-root ks` still resolves to `~/git/ks` (the
  directory marketplace wins), the next KarmaSuite session's
  `ks_register_root` writes the right folder back, and the new code would
  import the same KarmaSuite entry. Fix: carry the try variables into new
  windows; the try daemon refuses commands that open sessions unless it can.
- **M4** A re-run after `done` deletes a late old-format write without
  copying it (`:1184`, `:1199-1200`): backup index entries lost. Fix: re-copy
  under a guard when the new doc is unchanged since its copy, else a
  conflict; never delete it unread.
- **M5** PocketBase `meta/settings` read-modify-writes (the move, the board's
  `pbMergeData`, the daemon's `raiseVersion`) race: a claim can be wiped.
  Fix: the same lock file around every PocketBase read-modify-write of
  `meta/settings`.
- **M6** `settings-unread` after an offline or slow start: Firestore waits
  only on the listener (backoff up to 15 min); meanwhile the board 409s and
  the outbox **drops** writes, so "offline writes wait in the outbox" no
  longer holds; the banner says "a few seconds". Fix: a timed `getSettings()`
  fallback; queue, not drop, under `settings-unread`; banner text.

**Low** L1 PocketBase `versionTick(null, true)` clears `settings-unread`
before the create succeeds; L2 `file-lock.ts` stale take-over race between
two waiters; L3 `try-guard.sh` fails open when `jq` is missing; L4 a
`replace` through `update()` reads a dotted top-level key as a path.

**Triage:** fix M1–M6 and L1–L4. Slices: H the move (M1, M2, M4, its M5
part, L4; Opus), I try windows (M3, L3; Sonnet), J daemon, board and store
(M5 board/daemon, M6, L1, L2; Opus).

### 8.15 As built: the round 26 fixes (2026-12-01)

H (Opus), I (Sonnet), J (Opus). **Designer's rerun:** ks-flow `src` 629
(628 + 1 skipped) on two runs in a row, type check clean; `web` 61, type
check clean, build ok; `ks` 246 (245 + the old shim test), type check
clean; `bash -n` clean on every touched script; `bin/ks-flow` 23 cases.

- **M1** clock-free take-over: a `beat` counter raised by the claim, every
  beat, resume and take-over; `--take-over` waits 3 min (10 for a pre-beat
  claim) on its own clock and takes the claim only if beat, beatAt, by, run,
  state, project and startedAt are all unchanged, inside its transaction.
- **M2** fencing: on Firestore every row batch (and the project create) is a
  transaction that reads `meta/settings` and the batch's docs, checks the
  claim and each op's condition, and writes only what passes (the op-by-op
  fallback is gone); on PocketBase every write takes the meta-settings lock,
  reads and checks the claim. Self-fence after 2 min without a landed beat.
  Beat failures printed. **Remaining window:** a bucket copy or delete already
  in flight when a take-over lands; it would have to hang over a minute and
  still meet its generation preconditions.
- **M4** `movedFrom.copy` (a hash of the copy as written): an old doc changed
  since its copy is re-copied while the new doc is unchanged, else both are
  kept and counted (`rowConflicts`; they neither hold the move open nor
  re-claim). An old doc whose new doc has no `movedFrom` (written by new code)
  is still deleted, as section 4 says. Copies from round-25 code count as
  conflicts.
- **M5** one lock file, `<dataDir>/locks/meta-settings.lock`, around every
  PocketBase read-modify-write of `meta/settings`: the move, the daemon
  (`mergeSettings`, `raiseVersion`, `createSettings`) and the board
  (`web/lib/fileLock.ts`, a copy of `src/lib/db/file-lock.ts` that a test
  keeps identical). The board's project-row merge also takes `next-unit.lock`.
- **M3 (round 26)** the try variables travel into every new window or pane
  (`ktg_try_env_args` in `try-guard.sh`; `claude-ks`, `lib/terminal.sh`,
  `claude-ks-restart`, the daemon's command steps via `Step.env`); missing
  variables refuse; the try board's start-ticket / new-session /
  restart-session refuse without them. A Terminal.app escaping bug fixed.
- **M6** Firestore: a direct timed read of `meta/settings` when the listener
  has not delivered within 20 s or is in backoff, retried every 15 s. Under
  `settings-unread` the daemon's and the board's outboxes **queue** (reason
  `held`) instead of dropping; on Firestore these board routes queue: pause,
  reminders, notes, notes/slack/resolve, briefing archive/due/request,
  settings, projects, devices; still 409: run-command, transcript backup and
  restore (and every PocketBase write, which has no outbox). Banner text
  fixed.
- **L1** PocketBase clears `settings-unread` only with the settings it
  created; a failed create stays read-only and retries. **L2** the lock's
  stale take-over is race-free (`link()` claim of the stale inode, a token
  per holder; 6 processes × 8 rounds). **L3** try guard fails closed without
  `jq` or with an unreadable install file. **L4** replace is a whole-doc
  `set`; updates use `FieldPath`.
- **Untested:** real firebase-admin transactions, real PocketBase, the
  daemon's new wiring as a running process, `main()` of the move, the
  board in a browser, `claude-ks-restart --apply` inside a real tmux server.

### 8.16 Review round 27 (`ks-7c`, 2026-12-01)

Frozen copy 00:32:36 IST; suites reproduced. **Closed:** M1, M2 (Firestore),
M3, M4, M6 of round 26; no new hole in the clock-free take-over, the
Firestore fencing, the try windows or the start-up queueing. Notes: the
bucket window is reached by a Mac sleeping between the ownership check and
the request, not only by a hang (generation preconditions still bound it);
a late old-format write is still deleted when new code has rewritten the new
doc since its copy (section 4's rule: the new doc is the fresher; the M4
guard covers untouched copies only); a try window's shell after Claude exits
is a plain live shell.

**One Medium left (M5 partly):** the PocketBase lock is a time lease the
holder never re-checks (stale by mtime before the pid test; lease lengths
differ; the board's PocketBase client has no timeout; a Mac sleep makes every
held lock stale), so a slow holder can write a stale read over a fresh one.
PocketBase only (one Mac); the owner's two Macs are on Firestore. Fix slice
K: stale only when the holder is dead (mtime only without a pid); a
`stillMine()` check before every final write; the board's client timeout;
one shared constants block; every other PocketBase `meta/settings` writer
takes the lock; and the try windows' env prefix also unsets what
`ks-flow-try` unsets.

**No more check rounds** (owner, chat, 2026-12-01): "do not send for
verification after this. I feel like you are fixing things in a loop." After
slice K the designer reruns the suites, and the next step is the real run.

**As built: K.** A lock is stale only when its holder is dead (`kill(pid,0)`
→ ESRCH; age only without a readable pid); `withFileLock` hands `fn` a
`stillMine()` checked right before every final write of `meta/settings` (the
daemon's merge/raise/create, the next-unit counter, the board's merges, the
move's claim, beats, project create and row writes); one shared constants
block (30 s request timeout, 60 s merge budget), the web copy kept identical
by a test; the board's PocketBase client times out. Writers of PocketBase
`meta/settings`: the daemon's three paths, the board's two merges, the move;
the backfill and retag scripts refuse PocketBase; `store-switch` only reads
it. The try windows' env prefix also `env -u`s the 15 variables `ks-flow-try`
unsets. Left: the daemon-built command prefix (`tryCarry`) has no `env -u`
(the try daemon's own env never has them, and `loadConfig` forces PocketBase
in try mode); the board's other PocketBase client (`web/lib/pocketbase.ts`)
has no timeout; a reused pid looks alive. **Designer's final rerun:** `src`
634 (633 + 1 skipped), type check clean; `web` 65, build ok; `ks` 248 (247 +
the old shim test); `bash -n` clean; nothing staged.

## 9. Not in this step

The Inbox work (step 4), the install clean-up (step 2), the master's home
folder (step 5), renaming shared-memory folders (D16), a merge command for two
projects registered separately in the store (only needed if D2's automatic
realign ever fails), and a per-workspace Linear token.

## 10. Questions for the owner (sent in the Inbox)

**Answers (Inbox, 2026-11-30):** Q1 the typed command (as recommended). Q2
"Stop showing on this Mac" in Settings → Projects (as recommended). Q3 the
owner: "The workflow phases are independent of linear phases, right? The same
phases should be used for these cards as well. It's just that they won't have
the linear status ribbon or any linear-related stuff on their card." Read back
to the owner, waiting for the yes: units in the Tickets lane, same columns, no
ribbon and nothing Linear on the card, ↻ moves to a small button in the card's
top corner, Done when the last phase is complete. The owner corrected the
second point: "we can still show the ribbon, but not any colouring or any
status. The refresh button can still exist there. It's just that these cards
will have a different ribbon colour with no status label." **So D10 is now:**
units sit in the Tickets lane, in the same columns (the ticket phase set);
their card keeps the ribbon, in one plain neutral grey with no label (no
Linear status, no source name), with the ↻ button on it; nothing else from
Linear on the card; Done when the last phase is complete. There is no `unit`
lane; the board's lane code treats `unit` as `ticket`.

- **Q1. The move: one typed command, or by itself?** Recommended: the typed
  command (section 4), as every data move so far has been. The other choice:
  the first Mac to update runs it by itself and says so in a notice.
- **Q2. Removing a project on the board.** Recommended: Settings → Projects
  has "Stop showing on this Mac", which turns the project's board switch off
  (`ks-project set <id> board off`); its cards stay in the store and come back
  if you turn it on again. The other choices: only in the terminal; or also
  delete the project's cards from the store.
- **Q3. Units on the board.** Recommended: their own lane under Tickets. The
  other choice: in the Tickets lane, with a "Unit" label on the card.

Decided without asking, and told to the owner: the switcher sits where the
project name is today; the default name is the registry's (the folder name),
editable in Settings; colours are picked automatically and editable; peer
names get the project only when a Mac follows two or more (D14).
