# Briefing — design and build contract

A master Claude session reads Slack every six hours and puts everything that
needs the user on the keel-board board (the **Desk** page) with a due time. The
user can also type items on the board. Each item escalates
(calm → warm → hot → overdue) as its time runs out, and **only the person
archives** — nothing closes or archives on its own. Goals: accountability
(nothing owed is lost, "I'll do it" is tracked as a promise) and efficiency
(one ordered list, no repeats, quick asks batched).

Since 0.14.0 Briefing, the Daily log and Notes are one board page, **Desk**
(`/desk`; see "Board" and the 2026-12-01 decisions at the end). Where this file
still says Briefing page, Daily log or Notes, read Desk.

The design started as two claude.ai artifacts (a plan and a canvas of
screens: Briefing page, item dialogs, log-off review), since deleted; the user
keeps exported copies. This file is the source of truth for the build; where it
and those designs differ, this file wins.

## Parts and who owns which files

| Part | Owns | Depends on |
|---|---|---|
| A · store + CLI | `pocketbase/pb_migrations/1700000005_briefing.js`, `src/lib/db/types.ts` (briefing types + store interface), every provider in `src/lib/db/providers/`, `src/lib/briefing/*` (escalation, grouping, CLI), `src/briefing-cli.ts`, the `briefing` verb in `bin/keel-board`, the `briefing` block in `src/lib/boardsettings.ts`, `web/lib/briefing-escalation.ts` (verbatim copy) | this contract |
| B · daemon | `src/daemon.ts` (new jobs only), `src/lib/briefing/notices.ts`, `src/lib/master.ts` | A |
| C · board | everything under `web/` except `web/lib/briefing-escalation.ts` | this contract (A's module by its API below) |
| D · master | `plugins/keel-master/**`, `plugins/keel/scripts/claude-keel-master`, the `--master` mode of `plugins/keel/scripts/claude-keel-restart`, the `keel-master` entry in `.claude-plugin/marketplace.json` | this contract |

## Data

Store convention (as `reminders`, `backup_runs`): each record has `uid`,
`projectKey`, the full doc in `data` (json), and a few fields mirrored out so
reads filter server-side. Rules public (`""`) — PocketBase binds 127.0.0.1.

| Collection | uid | Mirrored fields | Indexes |
|---|---|---|---|
| `briefing_items` | `itemUid(key)` (below) | `key`, `groupKey`, `status`, `dueAt`, `archivedAt` (`''` while open) | unique (projectKey, uid); (projectKey, status); (projectKey, groupKey); (projectKey, archivedAt) |
| `briefing_runs` | uuid | `startedAt` | unique (uid); (projectKey, startedAt) |
| `daily_logs` | `YYYY-MM-DD` (local date) | `date` | unique (projectKey, uid) |
| `master_events` | uuid | `at` | unique (uid); (projectKey, at) |

The store's data format is 3 since 0.14.0 (`SCHEMA_VERSION`): a typed item has
no `source`, and an older board reads `item.source.*`, so an older device goes
read-only until it updates. Collection and table names did not change. It is 4
since 0.15.0: a master belongs to a project (`meta/settings.masters`, see "The
master"), and an older device that does not know it goes read-only too.

Each daemon also writes its followed projects' `sources` into
`projects/<id>.sources` (through keel's `project-context`: the profile's sources
the project can use, linear, slack and grain only while their plugin is installed
and switched on in the project; rewritten only when they change, refreshed every
5 minutes). The board reads `slack` from there: a Slack link in `+ Add` works for
a project only when Settings → Briefing is on **and** it has `slack`.

**What a run reads** is per project: Settings → Briefing → **Read from**
(`projectSettings[<id>].briefing.sources`, `slack` and `grain` checkboxes;
never saved: Slack) cut to the project's `sources` (`briefingReads`,
`src/lib/briefing/sources.ts`, twin in `web/lib/desk.ts`). `briefing context`
prints the result as `settings.sources`; the master reads each with its own
subagent. **Briefing applies to a project** when Briefing is on and that list is
not empty (Brief me, scheduled runs); a project with nothing to read can still
have a master, which then does not run Briefing. Read from is a new key in the
project's settings: an older device's save of the project's entry leaves it in
the store (Firestore merges nested maps), and an older device reads only
`enabled` and `schedule`.

**References** (keel-board 0.29): every Desk card has one, `<unit prefix>-D<n>`
(`KS-D7`), and every item one, `<card>.<i>` (`KS-D7.2`), stored on the item as
`groupRef` and `ref`. They are given **as the item is written**, on any Mac:
`briefing add` and the board's `+ Add` and pasted Slack link
(`web/lib/deskRefs.ts`) write the item, then give it its references in one
transaction that reads its whole card by `groupKey` (archived items too;
`claimDeskRefs`): the item joins the card's number when one has it, else the card
takes `projects/<id>.nextDesk`; its index is one past the card's highest
(`refsInCard`, `src/lib/briefing/refs.ts`, twin in `web/lib/desk.ts`). So two
writers adding to one card at once never get the same reference (keel 2.57.1).
Only when no number can be had then (offline, writes queued, PocketBase from the
board, no unit prefix) is the item written without one. Then the daemon of the Mac
that wrote it fills it in as its outbox flushes those writes to the store (the
flush reports the paths it wrote), and once per daemon start each Mac fills in the
open items still without one (job `deskRefsAtStart`, which then does nothing; it
also numbers the open items from before 0.29, so an old card may get a higher
number than one made meanwhile). No timer. `src/lib/briefing/refs-job.ts`: each
item is claimed by the same transaction, which writes only when the item has none,
and those two fields only (the one item write that is not whole-doc), so two Macs
never number one item and a Mac that loses the race uses up no number;
what this Mac gave is remembered in
`<dataDir>/master/<projectId>/desk-refs.json`, so an item whose reference a racing
whole-doc write dropped gets the same one back at the next start. Given once, never changed; items archived before 0.29
have none. `keel board desk show <ref> [--json]` prints a card or an item from
any folder (`src/lib/briefing/show.ts`); the Keel rules tell agents to run it for
a pasted reference. The Desk shows each as a copy chip: the card's on a card of
several items, else the item's card.

**Grain items** (`source.kind: 'grain'`): one per action item of a call the user
was on, key `grain:<recording id>:<offset ms>`, group `grain:<recording id>` (one
card per call). The source fills the Slack fields (see `SlackRef`), so a board
from before `kind` shows them, tagged Slack, until it updates; no data format
change.

Firestore: `projects/<id>/briefingItems`, `briefingRuns`, `dailyLogs`, `masterEvents`.

```ts
export type BriefingKind = 'ask' | 'promise' | 'fyi';
export type BriefingStage = 'calm' | 'warm' | 'hot' | 'overdue';
export type DueRule = 'message' | 'promise' | 'dm' | 'mention' | 'fyi' | 'manual';
export type Resolution = 'done' | 'not-mine' | 'wont-do';

/** Where the item came from: a Slack message, or (`kind: 'grain'`) an action
 * item of a Grain call. Both links are always stored so items can be grouped
 * and found by either. A Grain item: `channel` = recording id, `channelName` =
 * the call's title, `ts` = the action item's offset into the call (ms),
 * `threadTs` null, `messageUrl` and `threadUrl` = the call, `sentAt` = its end. */
export interface SlackRef {
  kind?: 'slack' | 'grain';   // absent: Slack
  channel: string;            // C…/D…/G… id
  channelName: string | null; // "#ai", "DM", "group DM"
  ts: string;                 // this message's ts
  threadTs: string | null;    // the thread root's ts when this message is a reply; null for a root message
  messageUrl: string;         // permalink to THIS exact message
  threadUrl: string | null;   // permalink to the thread's ROOT message; null when this message is the root
  from: { id: string; name: string };
  text: string;               // the exact message text
  sentAt: string;             // ISO
}

export interface DueChange {
  at: string;                 // ISO, when the change was made
  from: string | null;        // previous dueAt (null on first set)
  to: string;
  by: 'master' | 'you';
  reason?: string;
}

export interface BriefingItemDoc {
  uid: string;
  projectId: string;          // the project the item belongs to (Desk shows each project's own)
  key: string;                // `slack:<channel>:<ts>` — one item per Slack message; `grain:<recording>:<offset ms>` per action item of a call; `typed:<uuid>` for a typed item
  groupKey: string;           // `slack:<channel>:<threadTs ?? ts>` — every item in one thread shares it → one card; `grain:<recording>` — one card per call; a typed item is its own group
  kind: BriefingKind;
  title: string;              // one line, what is asked or promised
  why: string;                // one line: why it is on the list / why this due time
  source?: SlackRef;          // present = a Slack item (card tag "Slack"); absent = typed on the board (tag "Typed")
  receivedAt: string;         // ISO (= source.sentAt; the creation time for a typed item)
  clockStart: string;         // ISO: receivedAt, or the next Monday 09:00 when received on a weekend
  dueAt: string;              // ISO
  dueRule: DueRule;
  dueSetByYou: boolean;       // true once the person sets a due time; the master never changes it after
  dueHistory: DueChange[];
  pushedCount: number;        // times the person moved dueAt later
  fyiCap: boolean;            // true for kind 'fyi': the stage never passes 'warm'
  quick: boolean;             // a small ask (≈ under 5 min): eligible for the Quick replies batch
  unit: string | null;        // KAR-… when linked to a ticket
  links: { label: string; url: string }[];  // PR, ticket, doc …
  evidence: { at: string; text: string; url?: string }[];  // "looks done" hints; never closes anything
  linkedTo: string | null;    // uid of an archived item this one follows up
  status: 'open' | 'archived';
  archivedAt: string | null;
  resolution: Resolution | null;
  archiveNote: string | null;
  // (no `notified`: the daemon keeps the notices it sent in <dataDir>/master/<projectId>/notices.json)
  createdBy: 'master' | 'you';  // a typed item: 'you', dueRule 'manual'
  runId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BriefingRunDoc {
  uid: string;
  projectId?: string | null;  // the project whose master made the pass; absent on runs from before 0.15:
                              // those count as the old master project's (settings.masterProjectId, else the automatic pick)
  trigger: 'schedule' | 'button' | 'catchup' | 'log-in' | 'log-off' | 'manual';
  slot: string | null;        // '06:00' for a scheduled run
  startedAt: string;
  endedAt: string | null;
  status: 'running' | 'ok' | 'failed';
  slackCursor: string | null; // ISO: Slack read up to here; the next run starts from it
  added: number;
  updated: number;
  summary: string | null;
  error: string | null;
}

export interface DailyLogDoc {
  uid: string;                // 'YYYY-MM-DD'
  date: string;
  logInAt: string | null;
  logOffAt: string | null;
  logIn: Record<string, unknown> | null;   // what /keel-master:log-in reported (plan, counts, sessions)
  logOff: Record<string, unknown> | null;  // what /keel-master:log-off reported (archived, slipped, sessions, time)
  sessions: { unit: string; sessionId: string | null; phase: string | null; state: string; lastDid: string; suggestion?: string }[];
  updatedAt: string;
}

/** Something done to or for a project's master in the background — the Activity
 * Log's Master rows. request files and daemon-state.json keep only what is
 * pending and the last action; this is the history. */
export interface MasterEventDoc {
  uid: string;                // uuid
  projectId?: string | null;  // the project whose master it was (absent before 0.15.0)
  at: string;                 // ISO
  kind: 'start' | 'restart' | 'request';
  trigger?: 'schedule' | 'button' | 'restart' | 'catchup' | 'stop';  // a request's
  slot?: string | null;       // a schedule request's slot
  reason: string;             // the supervisor's why, or what asked ('06:00 slot', 'Brief me now (board)')
  by: 'daemon' | 'board';
  result?: 'ok' | 'failed' | 'dropped';  // absent while a start/restart command still runs
  detail?: string;            // request id / file, the command's exit, an error
}
```

Writers of `master_events` (best-effort: a failed write is logged and never
stops the action):

- **daemon** (`src/lib/master-events.ts`): each start it runs for a Start press,
  written as the command launches with no `result`, then updated when it exits (`ok` on exit 0, else `failed` with how it
  ended; `failed` at once when it could not be launched). Each schedule request:
  `ok` with the request id, or `dropped` when one was already pending. Also the
  `stop` request written when a master is stopped, the `catchup` request at
  Start, and the session ended after a stop that did not take (`trigger: 'stop'`).
  Every event carries the `projectId` of its master.
- **board** (`POST /api/briefing/request`): each Brief me now / Restart master
  press — `ok` (the file name), `dropped`, or `failed` (the write error).

**Typed items.** Created on the board with `+ Add` (text, optional due time):
no `source`, `createdBy: 'you'`, `dueRule: 'manual'`, key and uid
`typed:<uuid>` (through `itemUid`). A typed item without a due time is
`kind: 'fyi'` (`fyiCap`): it sits in Worth knowing and never passes warm. Typed
items can be edited (text, due); Slack items stay as the master wrote them.
There are no personal items.

`itemUid(key)`: `key` with every character outside `[A-Za-z0-9_-]` replaced by
`_` (`slack:C123:1730392.45` → `slack_C123_1730392_45`).

### Grouping (one card per thread)

- Items with the same `groupKey` render as **one card** on the board: the card
  lists each item (its own kind, text, due chip, Archive). The card takes the
  **worst** stage of its open items and sorts by its earliest open `dueAt`
  (the Overdue section reverses that: most recently due first).
- Archiving stays per item. The card also has "Archive all…" (one dialog,
  one resolution and note applied to each open item).
- Before adding, the master looks up existing items by `groupKey`, `messageUrl`
  and `threadUrl` (`keel board briefing find`). A new message in a thread that
  already has an open item is added as a new item in the same group, never
  merged into the old one. A message on a thread whose items are all archived
  gets `linkedTo` = the newest archived item's uid.

## Escalation (pure module — `src/lib/briefing/escalation.ts`)

No imports. The board keeps a verbatim copy at `web/lib/briefing-escalation.ts`
(a test asserts the two files are identical below the first comment line).

```ts
export const STAGE_AT = { warm: 0.5, hot: 0.8 } as const;
export function stageOf(item: Pick<BriefingItemDoc,'clockStart'|'dueAt'|'fyiCap'>, now: Date): BriefingStage;
  // elapsed = (now - clockStart) / (dueAt - clockStart); ≥1 → overdue, ≥0.8 hot, ≥0.5 warm, else calm.
  // fyiCap: never above 'warm'. dueAt ≤ clockStart: overdue once now ≥ dueAt, else hot.
export function clockStartFor(receivedAt: Date): Date;  // Sat/Sun (local) → next Monday 09:00 local; else receivedAt
export function shiftOffWeekend(d: Date): Date;          // Sat/Sun → Monday, same local time; else d
export function dueFor(input: {
  rule: DueRule; receivedAt: Date;
  messageDeadline?: Date;     // rule 'message': used as is, never shifted
  promise?: 'eod' | 'tomorrow' | 'none' | Date; // rule 'promise'
  halfTime?: boolean;         // sender on the half-time list: window halved
}): { clockStart: Date; dueAt: Date };
  // dm +4h, mention +24h, fyi +24h, promise: eod = 19:00 that working day,
  // tomorrow = next working day 12:00, none = +24h, a Date as said;
  // all from clockStart, then shiftOffWeekend (except 'message' and an explicit promise Date).
export type BoardSection = 'overdue' | 'hot' | 'quick' | 'today' | 'later' | 'fyi';
export function sectionOf(stage: BriefingStage, item: Pick<BriefingItemDoc,'kind'|'quick'|'dueAt'>, now: Date): BoardSection;
  // fyi kind → 'fyi'; overdue → 'overdue'; hot → 'hot'; quick → 'quick';
  // dueAt before local midnight → 'today'; else 'later'.
export const SECTION_ORDER: BoardSection[] = ['overdue','hot','quick','today','later','fyi'];
export function groupItems<T extends { groupKey: string; dueAt: string; status: string }>(items: T[]): { groupKey: string; items: T[] }[];
  // open items only, grouped by groupKey, items by dueAt asc, groups by earliest dueAt.
export function groupStage(stages: BriefingStage[]): BriefingStage; // worst
```

Local time = the machine's timezone. Holidays: later, via Google Calendar.

## CLI — `keel board briefing …` (the master's only write path)

Node entry `src/briefing-cli.ts` → `dist/briefing-cli.js`; `bin/keel-board briefing "$@"`.
All output JSON with `--json` (default for `context` and `find`). Writes go
through the daemon-side store (`src/lib/db`). The CLI works per project: `add`
stamps `projectId` from the current folder's project and refuses outside a
listed project; `context` and `find` read only that project's items;
`evidence` works on any item, typed ones included.
**There is no archive, delete or un-archive command** — the board alone does that.

| Command | Does |
|---|---|
| `context [--json]` | `{ now, cursor, lastRun, settings: {names, halfTime, schedule, sources}, open: BriefingItemDoc[], knownKeys: string[] (every item's key, archived too), archivedRecent: BriefingItemDoc[] (last 14 days), board: { units: [{identifier, title, phase, linearStatus, waiting, inbox, pr, worktreeDir, liveSessions}], inboxOpen } }` |
| `find --group <groupKey> \| --thread <threadUrl\|messageUrl\|ts> \| --key <key>` | matching items, open and archived |
| `add <file.json \| ->` | upsert one item or an array. Input omits `uid`, `groupKey`, `dueHistory`, `pushedCount`, `notified` (refused; not part of an item), `status`, timestamps — the CLI derives them (`groupKey` from `source`, `clockStart`/`dueAt` from `dueFor` when `dueAt` is absent). On an existing key: updates `title`, `why`, `links`, `evidence`, `quick`, `unit`; changes `dueAt` only when `dueSetByYou` is false (recorded in `dueHistory`, `by: 'master'`); never touches an archived item (prints `{skipped: 'archived'}`). |
| `evidence <uid> --text <t> [--url <u>]` | append one evidence line |
| `run start --trigger <t> [--slot 06:00]` | creates a running `BriefingRunDoc` stamped with the folder's project (refused outside a listed project), prints it (uid, previous cursor). The cursor — here and in `context` — comes only from that project's runs (the collection is flat; an untagged run counts as the old master project's) |
| `run finish <runUid> --cursor <iso> \| --keep-cursor --added <n> --updated <n> [--summary <s>] [--failed <error>]` | completes the run, moves the cursor; `--keep-cursor` (a back-fill: an older window, or one source) completes it ok and leaves the cursor where it was |
| `daily set <YYYY-MM-DD> --part log-in\|log-off <file.json>` | writes that part of the daily log (+ `sessions`, `logInAt`/`logOffAt`). Unused since 0.14.0 (log-in and log-off are stashed); kept so a stashed skill still works if it returns |
| `daily get [<YYYY-MM-DD>]` | one daily log (same) |

Board settings (`board-settings.json`, mirrored from `meta/settings`): per
project, `projectSettings[<projectId>].briefing` `{ enabled: boolean, schedule:
['00:00','06:00','12:00','18:00'] }` (data format 5; a project with no entry
reads the top-level block); global, the top-level `briefing` block's `names:
['<your name>']` and `halfTime: string[] /* Slack user ids */`. The person's own Slack id is
not a setting: the master reads it each pass (`slack user me --json`).

## The master

- **Plugin `plugins/keel-master/`**, loaded only by `keel master start`
  (`keel session start --local-plugin keel-master …`): skills `briefing`, `restart`,
  `stop`, `delegate`, `start` (`/keel-master:…`; `log-in` and `log-off` are stashed in
  `stash/skills/` since 0.3.0), the wake-up mod `hooks/register.ts`, the master
  instructions it sends as hidden `prompt.submit` context.
- **One master per project** (since 0.15.0). Every project can have its own
  master, on any device of the board; at most one device runs a project's.
  `meta/settings.masters` is `{ [projectId]: { deviceId, stopped, stoppedAt } }`
  (`deviceId: null` or no entry: no master), written by Settings → Masters and
  the Stop / Start switches. The first 0.15 daemon fills it in once, from the
  retired `masterDeviceId` and `masterProjectId` (a merge write, only while
  `masters` is absent; with the project on automatic, only the old master device
  picks it, since it knows `KEEL_PROJECT_ROOT_PATH`). Those two fields stay in
  the store and are no longer read, apart from the fill-in and a masterRequests
  doc that names no project. A device runs a project's master only if it follows
  the project (its checkout is where the master starts).
- **Runs in** that project's checkout (`keel project root <id>`), in its own
  terminal window, named `<project name>-master`, Remote Control on. Closing the
  window ends it.
- **Files**: everything of one master is in its own dir,
  `<dataDir>/master/<projectId>/` (`KEEL_MASTER_DIR`, the "masterDir" below).
  Files straight in `<dataDir>/master/` are an older release's and are no longer
  read or written. `<dataDir>` = the keel-board data dir (`src/lib/datadir.mjs`).
- **Identity**: `<masterDir>/session.json` — `{ v: 1, app, sessionId, pid,
  tmuxPane: null, cwd, startedAt, handoff: string | null }`. `keel master start` writes
  it at launch (it picks the session id and passes `--session-id`); the mod
  fills `pid` once loaded. The daemon and board find the master only through
  this file.
- **Heartbeat**: the mod writes `<masterDir>/heartbeat.json` `{ sessionId,
  at, busy }` every 30 s.
- **Requests**: `<masterDir>/requests/<iso>-<trigger>.json` `{ v: 1, id,
  trigger: 'schedule' | 'button' | 'restart' | 'catchup' | 'stop', slot: string
  | null, createdAt, prompt }`. The mod checks every 15 s; when the session is
  idle it moves the file to `done/` and calls `$.prompt.submit({ text: prompt })`;
  while a turn runs it waits. Writers: daemon (schedule, catchup, stop), board API
  (button, restart). One pending request per trigger (a second one is dropped).
  Prompts: `catchup` → `/keel-master:briefing catchup`, `stop` →
  `/keel-master:stop requested from the board`.
- **Restart**:
  - Graceful (`trigger: 'restart'`, or the master deciding to — context over
    ~70%): the master writes a handoff with
    `/keel:create_handoff` into `$KEEL_MASTER_HANDOFFS` (`<masterDir>/handoffs/`),
    records it in `session.json.handoff`, then runs
    `keel master restart --project <id>`.
  - Hard (daemon: a request pending > 15 min and heartbeat older than 5 min):
    `keel master restart --project <id> --force` — no handoff; the new
    session resumes from the latest one there is.
  - Start (no live master process): the daemon runs
    `keel master start --project <id>` (a new terminal window).
  - Every new master's first message: `/keel-master:start` (its own skill — "Let's resume working on this project" made a master in the karmasuite checkout resume a ticket workflow instead);
    it reads the newest file in the master handoffs folder first.
- **Handoffs move with the master** (store collection `masterHandoffs`,
  `src/lib/master-handoffs.ts`; Firestore only, nothing on PocketBase):
  - Doc `masterHandoffs/<projectId>__<file name>` (the name made safe for an id),
    fields `{ uid, projectId, name, content, deviceId, createdAt (the file's
    mtime), size }`.
  - **Every device's daemon uploads**, for every followed project (not only the
    ones whose master is here), each `*.md` in `<dataDir>/master/<projectId>/handoffs/`
    that the store does not have. It skips a file over 512 KB (logged once) and one
    modified in the last 30 s; a stored copy is never refreshed.
  - The store keeps the **newest 10 per project**, chosen from the local files and
    the stored docs together by mtime: a file is uploaded only when it is in
    those ten, and a stored doc outside them is deleted, so a Mac with more than
    ten files does not upload and delete in turns.
  - **The master device's daemon downloads** each stored doc missing from its
    folder, with the same name and mtime. It never overwrites or deletes a local
    file. It runs when the device becomes the project's master device and on every
    change of the listener.
  - One snapshot listener on `masterHandoffs` (every device in device mode on
    Firestore); the local folders are scanned on the daemon's 15 s clock
    (`readdir` and `stat`), the store is never read on a timer. No schema version
    change: the collection is additive, and an older daemon ignores it.
- **Stop** (`masters[id].stopped`): the board writes the flag first, so nothing
  restarts the master. Then the master device's daemon writes a `stop` request
  (the mod submits `/keel-master:stop`, which writes a handoff and runs
  `keel master restart --project <id> --stop --handoff <file>`: it ends
  the session and starts none). The request is written for a master that is
  still starting too (the mod takes it once loaded). The daemon ends a session
  that did not stop, counting from when the request was **taken** (gone from
  `requests/`; `stopTakenAt` in daemon-state.json), never while the heartbeat
  says busy (the stop skill is running): 3 minutes after, if the heartbeat is
  not busy; 20 minutes after, whatever it says. A request nobody took while the
  mod is not beating is acted on 3 minutes after it was written. Ending is
  SIGTERM to its pid, which leaves its window at a shell (asked again
  after the same wait while it lives). The user asking the master to stop in
  conversation runs `keel board master stop [--project <id>]`, which writes
  `masters[id].stopped` as the board's switch does (`start` the opposite;
  refused when the project has no master); the daemon's stop request then runs
  the path above. While
  stopped: no start, restart or scheduled run (a Start press is dropped). A
  scheduled slot that comes due is counted (`missedWhileStopped` in
  daemon-state.json) and its clock moves on. **Start** (the flag off) starts the
  master as a Start press does, and writes one `catchup` request when slots were
  missed and Briefing applies; the flag is then cleared (while Briefing's
  applicability is still unknown it is kept until it is known). A project's
  daemon state is reset when its master moves to this device (the flag as it is
  now seeds `wasStopped`). A stop request still
  waiting when the master is started again is removed.
- **Slack scope**: DMs (incl. group DMs), @mentions anywhere, the person's
  name written anywhere, and the person's own messages (to spot promises and
  replies; never shown as items). No channel is read in full.
- **Sandbox**: in the master's project `keel board` must be a sandbox-excluded
  command (by its first two words; `keel-board`, its old name, too; like `slack`), and PocketBase on 127.0.0.1 reachable.
- **Other devices' boards** cannot read a master's files: its device's daemon
  publishes `devices/{id}.masters` — `{ [projectId]: status }` for the projects
  whose master runs there, written whole when it changes (state, heartbeat, pid,
  `stopped`, `briefing.applies` …). A board asks for a start, a run or a restart
  with a `masterRequests/{uid}` doc `{ trigger, from, projectId, createdAt }`
  (a doc without `projectId` is for the project of the old `masterProjectId`);
  a daemon takes only the docs for projects whose master is on its device and
  leaves the others for theirs; any daemon deletes one older than 15 minutes
  whoever it was for. A device assigned a project's master that it does not
  follow logs it once and reports "master assigned here but this Mac doesn't
  follow <project>" on the Errors page. The first `masters` is written only if
  `masters` is still absent, in a transaction (PocketBase: read again, then
  write).

## Daemon

Every job below runs once per project whose master is on this device
(`meta/settings.masters[id].deviceId` is this device, and this device follows the
project). When a project's master moves to another device, this daemon stops
supervising it; a session still running here is left as it is.

- **Stages and notices**: every 60 s recompute each open item's stage (the
  project's items, by `projectId`); send one macOS notice when an item first turns
  hot, one when it turns overdue, and a re-nag for every still-overdue item at each
  scheduled slot. On startup: recompute, and if any items crossed into hot/overdue
  while the daemon was down, send **one** summary notice (not one per item). The
  pause and reminders switches apply. `<masterDir>/notices.json` `{ v: 1, items:
  { <uid>: { hot?, overdue?, lastNag? } } }` records what was sent — the
  daemon's own file; **the daemon never writes a briefing item**. The notices of a
  project are sent by its master device's daemon.
- **Schedule**: at each `briefing.schedule` slot (local), write a `schedule`
  request, only where Briefing applies to the project (on, and its sources are not
  empty). A slot missed while the daemon was down is written once at startup if
  within the last 6 h. While the master is stopped nothing is written (see Stop).
- **Supervision** (every 60 s): the daemon never starts or restarts a master on
  its own (owner's decision). A master starts stopped (the fill-in, a device
  picked or changed in Settings → Masters) and runs only after Start. One that is
  gone while not stopped (it crashed or exited, the Mac rebooted, or a start
  failed: no live process for `session.json` once the 3-min start grace is over)
  is marked stopped (`masters[id].stopped`, as Stop writes, and a Master event),
  so it stays down, its scheduled runs are counted as missed, and Start brings it
  back with one catch-up run. A stuck request (above) is only logged: Restart is
  the board's.
- **Status** (on change): `devices/{self}.masters`, every master here (above).
- **Master requests**: taken from the listener (the 15 s tick as fallback) for the
  projects whose master is here; a `button` request is dropped where Briefing does
  not apply, and a `button` or `restart` request while the master is stopped or not
  running.

## Board

Pages share one header: keel-board + project, tabs **Board · Desk · Activity
Log · Commands**, then on the right the 🔔 count
(hot + overdue; an inline bell SVG, red when > 0), an **Inbox** button opening
the Plannotator Inbox (badge = open questions + unseen messages across cards),
and a **master** chip (live/busy/stale/starting/down, from heartbeat + session.json; the selected project's master).

- **Desk** (`/desk`; `/briefing`, `/daily` and `/notes` redirect to it): the
  former Briefing page, shown on every project and filtered to the selected one.
  Each card has a small **Slack** or **Typed** tag. `+ Add`: a typed item (text,
  optional due; none = fyi), or a Slack link, only where Briefing is on and the
  project uses Slack (resolved by `conversations.history` / `replies`; a thread
  that already has a card gets the link as evidence, not a second card). Next-up card (first
  card of the first non-empty section), sections in `SECTION_ORDER`, cards
  grouped by `groupKey`, FYI folded, "Show N archived today". Sidebar: master
  card (Brief me now → `button` request, Restart master → `restart` request,
  Open in Claude → `https://claude.ai/code/<bridgeSessionId>` when known),
  sessions roll call (work units with live sessions / waiting / inbox, and Done
  units whose worktree is still on disk), today's counts. Stages update live
  (`useNow`).
- **Change due** dialog: +1h, +4h, tomorrow 12:00, next Monday 09:00, date +
  time, optional reason; warns when moving later; writes `dueAt`,
  `dueSetByYou: true`, a `dueHistory` entry `by: 'you'`, `pushedCount + 1`
  when later. Shows the item's due history.
- **Archive** dialog: the item, its evidence (marked "a hint only"), links, a
  note, resolution Done / Not mine / Won't do, red **Archive** button.
- **No Daily log page.** Log-in and log-off are stashed, so no new daily logs
  are written; existing `daily_logs` stay in the store untouched and nothing
  shows them. The master card (Brief me now, Restart, Start) stays on Desk for
  the master project.
- **Activity Log** (`/activity`, replaces the Backups page; `/backups`
  redirects to `/activity?type=backup`): every background run, newest first,
  with a type chip and filter chips — Backup (`backup_runs`), Briefing
  (`briefing_runs` schedule / button / manual), Log-in / Log-off
  (older `briefing_runs` with those triggers), Master
  (`master_events`), Plugins (`master_events` of kind `plugins`).
- API routes (server-side writes, like `app/api/reminders`):
  `POST /api/briefing/due`, `POST /api/briefing/archive` (one or many uids),
  `POST /api/briefing/request` (`button` | `restart`, writes the request file
  and a `master_events` record),
  `GET /api/briefing/master` (session.json + heartbeat + live check).
  Slack permalink resolution is `/api/desk/slack`, name lookup
  `/api/desk/slack/names`.

## Decisions made while building

- `briefing.enabled` defaults to **false**: no Briefing run is scheduled until it is turned on in Settings. A project's master itself no longer depends on it: it runs once someone presses Start (every master starts stopped), and once gone it is marked stopped and stays down until Start.
- The launcher loads the plugin with `keel session start --local-plugin keel-master` (the repo folder, no install). The master instructions ride as hidden `prompt.submit` context on the conversation's first prompt and on every wake-up. They were a `prompt.compose` section at first, but Claude Code's built-in guard `cc-plugin-sec-default` (Team/Enterprise accounts) skips that event for user-tier plugins, so they never arrived. The mod logs every wake-up it submits to `master/mod.log` with whether it entered or was dropped (and why).
- A fourth skill, `/keel-master:restart <reason>`, holds the graceful restart (handoff into `$KEEL_MASTER_HANDOFFS`, then `keel master restart --handoff <file>`). The board's restart request and the mod's context check (past 70%, once, when idle) all use it.
- The launcher exports `KEEL_MASTER_DIR=<dataDir>/master/<projectId>`, `KEEL_MASTER_HANDOFFS=$KEEL_MASTER_DIR/handoffs`, `KEEL_MASTER_PROJECT` and `KEEL_MASTER_PROJECT_NAME`; without `KEEL_MASTER_DIR` the mod does nothing. Only the master `session.json` names may write `session.json` and the heartbeat.
- Request file names are `<new Date().toISOString()>-<trigger>.json`, written as a dot-file and renamed; a request is dropped when one with the same trigger is pending.
- `<masterDir>/daemon-state.json` `{v, slotAt, lastActionAt, lastAction, wasStopped, stopRequestedAt, missedWhileStopped}` is the daemon's own (slots handled, the 10-minute action gap, the stop it acted on, when it asked the master to stop, and whether a scheduled run was missed while stopped). Others may read it, never write it.
- A `session.json` with `pid: null` under 3 minutes old counts as starting, so the daemon never launches a second master while one boots.
- Several notices owed in one tick (startup catch-up, a pass that adds late items, slot re-nags) become one summary notice.
- `add` merges `links` and `evidence` instead of replacing them.
- **`notices.json` replaces `item.notified`.** The daemon used to record each notice on the item (re-read, then upsert the whole doc), which raced the board: an archive or due change landing in between was reverted. Now it keeps `<masterDir>/notices.json` `{v: 1, items: {<uid>: {hot?, overdue?, lastNag?}}}` (atomic write before the notice is sent; uids no longer open are pruned) and never writes an item. A due change needs no clearing: the daemon counts a notice only if sent after the latest `dueHistory` entry, so moving a due time (CLI or board) re-arms every notice. The CLI still refuses a `notified` field in its input.
- **Writers re-read before writing.** The CLI's `add` (update) and `evidence`, and the board's archive, re-read the item right before the write and skip one archived meanwhile (`{skipped: 'archived'}`); the due route reads right before its write. A write landing in the milliseconds between that read and the write can still be lost: PocketBase REST has no transaction.
- **`archivedAt` is mirrored** on `briefing_items` (`''` while open; index (projectKey, archivedAt)). The board loads `status = 'open' || archivedAt >= now − 60 days` (Firestore: two queries), so an item archived today that fell due long ago still shows, and the Daily log reaches back 60 days.
- **A master in Codex** (`session.json` `app: "codex"`, keel-board 0.44.0): no module and no heartbeat file. The daemon takes its requests (`src/lib/master-codex.ts`): when Keel's live record of the thread says idle, one request is moved to `done/` and queued as a turn built from its trigger and slot; a failure, or a request no turn began for within 90 s, is written beside it as `<name>.dropped` and is on the Activity Log. `keel master restart|stop` in that session leaves `handoffs/.ask.json`, which the daemon checks (a handoff file of that folder, written since this master started, asked within 10 minutes) and runs. `meta/settings.masters[<project>].app` is the setting, `devices/<id>.apps` what a device can run.
- **Finding the master's process.** `session.json` has `pid: null` until the mod fills it, so `keel master start`, `keel master restart` and the board look the process up by session id in `~/.claude/sessions/*.json` (`kind: interactive`, a live pid running `claude`), as the daemon does through its live sessions. With no process found and `session.json` under 3 minutes old the master is **starting**: `keel master start` refuses to start another, `keel master restart` exits 1 (with `--force` too: it restarts only a process it found), and the board shows `starting`. The restart's own relaunch passes `KEEL_MASTER_REPLACING=<old session id>` so `keel master start` may replace the session it just stopped. The board counts the heartbeat only when its `sessionId` is session.json's.
- The daemon also counts a master with `pid: null` as starting (not down) while `heartbeat.json` is under 2 minutes old and its `sessionId` matches session.json's, past the 3-minute `startedAt` grace too.
- The daemon runs `keel master start` / `keel session restart` detached with their output appended to `<masterDir>/launch.log` (no pipes back to the daemon, so a daemon exit can't SIGPIPE them), through `zsh -c` with the login profile (node and claude on PATH under launchd) and the script + args as argv. Only those two get `KEEL_MASTER_DIR=<dataDir>/master/<projectId>` in their env; `keel master start` uses it when set (else resolves the data dir), and `keel master restart` passes its own on to the relaunch.
- **`master_events` is history, not state.** The daemon decides from its files (session.json, heartbeat, requests/, daemon-state.json), never from `master_events`; the Activity Log only reads it. A start/restart event is written as the command launches and completed (`result`) after that first write settled, so the update finds the record instead of creating a second one. A daemon that restarts before the command exits leaves it without a result (the board shows *No result* after 15 min). The daemon records a schedule request only when it writes or drops one, not a failed file write (that tick retries every minute).
- **The Activity Log's backup rows still come from `/api/backup-runs`** (the CLI judges running vs interrupted by the run's pid); the shared provider subscribes to `backup_runs` only as a change signal for that re-read. `useBriefing` keeps the newest 100 briefing runs (was 30) so the log reaches back further.

- **Start master** (board, shown while no master runs, in place of Restart): the board writes `<masterDir>/start-request.json` `{v:1, at, by}`; the daemon watches the master folders and takes it within a second (its 60 s tick catches one it missed), briefing on or off, and runs `keel master start --project <id> --detached` unless a master runs or is starting (no 10-minute gap: a person asked). Recorded in `master_events` (`kind: 'start'`, `by: 'board'`). Restart with no running master is refused (409), and a master drops any `restart` request made before its `startedAt`, so a fresh master never restarts itself on an old click.


## Decisions of 2026-12-01 (Desk)

Owner's decisions (Inbox thread "Notes backfill, Briefing + Daily log as one
page"), built as keel-board 0.14.0 and keel-master 0.3.0:

- Briefing, the Daily log and Notes become one page, **Desk**. Every entry is a
  Briefing item (same due times, escalation, sections, evidence; only the user
  archives).
- An item comes from Slack or is typed. There are no personal items; old
  personal notes and notes in Trash stay hidden in the store.
- Every project shows Desk. The Slack pass and Slack links work only where
  Briefing is on and the project's profile names `slack`.
- Notes are gone, with their reminders; per-card custom reminders and pauses
  stay. Desk items notify as Briefing items do: once when hot, once when
  overdue, then a nag at each schedule slot.
- The Daily log goes. Log-in and log-off are stashed; old daily logs stay in
  the store untouched.
- Moving old notes is one run, by hand, outside Claude's sandbox, after both
  Macs run 0.14.0: `scripts/one-off/notes-to-desk.ts --project <id> [--dry-run]`.
  It only adds. Non-personal, non-Trash notes become items (Slack notes → Slack
  items, one per thread; plain → typed, fyi without a due time; archived →
  archived, resolution done), and existing items without `projectId` get the
  named project.
- Collection names did not change, so no store move.

## Build notes (all parts)

- Bash cannot write under `plugins/keel` (`plugins/keel/board` included; sandbox). Create
  and change files there with the Edit/Write tools. Typecheck without writing:
  `npx tsc --noEmit --incremental false -p <dir>`. `npm test` in `src/` runs the
  node:test suite. `next build` and `keel board start/stop` cannot run from the
  sandbox; the person runs them.
- Do not commit. Do not touch files another part owns; if you need a change
  there, say so in your report.

## Decisions of 2026-12-01 (one master per project)

Owner's decisions (Inbox thread "Master per project"), built as keel-board 0.15.0,
keel-master 0.4.0 and keel 2.1.0 (the launchers); the plan is
`docs/master-per-project-plan.md` at the repo root.

- Every project can have its own master, on any device; at most one device runs
  a project's. Briefing runs for a project when it is on and the project's profile
  names a source. Log-in and log-off stay stashed.
- A master starts sessions only when asked (the `delegate` skill), on any device.
- Stop keeps a master stopped: no restarts, no scheduled runs; Start runs one
  Briefing catch-up if a run was missed.
- Store data format 4. `meta/settings.masters` and `devices/{id}.masters` replace
  `masterDeviceId` / `masterProjectId` and `devices/{id}.master`; `masterRequests`
  and `master_events` carry a `projectId`.
- Today's master (tmux session `keel-master`, files straight in `<dataDir>/master/`)
  is left running after the update, unwatched; close it by hand. The first
  `<project name>-master` starts in its place, from an empty handoffs folder
  (on a Mac whose daemon predates the handoff sync, the keel-master README gives
  the `cp` that brings the old handoffs over; with the sync the folder is
  filled from the store once the daemon is up).
