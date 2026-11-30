# ks-flow links: technical spec

The build spec for decision 12 of `docs/multi-project-design.md` ("Devices talk
over Tailscale; the store is each Mac's own"). Read that section first: it has
the owner's words, the reasons and the open points. This file says what to
build. Where the two differ, this file wins for code and that file wins for
what the owner decided.

## State (2026-11-30)

**Sections 1 to 38 are history.** The owner replaced the links with one shared
Firestore for more than one Mac (section 39); what is being built is section
40. The block below describes the link build, which is kept only as the first
commit of the branch.

Built, in the working tree on branch `multi-project` (nothing committed since
`6463071`): the links (phase 1, sections 4 to 8), the fix slice after review
round 14 (sections 12, 16, 19), each Mac in its own part of Firestore with the
first-start copy, the gate, the mark and `unmark` (section 13, built in 18),
`ks-flow port-store` (sections 10 and 14), becoming the master (sections 17 and
21), the fixes after review round 15 (sections 23 and 24), the store move, one
command a person runs on each Mac, `ks-flow store-switch --go` (section 25; it
replaced the automatic switch of sections 20 and 21), and the fixes after
review round 16 (sections 26 to 30): a command's hand-over carries a digest,
the take-over writes the waiting notes before it is `done`, going back to 0.9
after a branch trial (`ks-flow port-store recopy`), the way out of a left store,
the complete-set rule for a take-over, the clocks compared at the `hello`, one
rule for reading `.env`, and the move rebuilt around a lock and a journal. The
two points of section 31 (an empty provider line is no line; bootstrap leaves
PocketBase alone while the lock exists) were decided after that and are built
by a last small slice. The docs (README, `CLAUDE.md`, release notes, the setup
and config skills, the ks scripts README, the master's instructions and README,
the Briefing contract, this file's State block and pointers, and the design
file's last section) were brought in line with the code three times: after
phase 2, after round 15, and after round 16 (docs pass 3). **`ks-flow
store-switch --go` is not to be run on real data before it was tried on a Mac
whose data can be lost.**

Tests, measured by the designer on 2026-11-30 after the last small slice
(section 31): 913 in `plugins/ks-flow/src` (all pass), 72 in
`plugins/ks-flow/web` (all pass), 167 in `plugins/ks/scripts` (166 pass; the one failure is the old `lib/ks-setup.spec.ts` "shims: rewrites the v2
shims…").

**What the tests are, exactly.** No test starts `daemon.ts`. Some tests read
its text (that the automatic switch is gone from it; that its start checks come
in the order lock, left store, 0.9 after the copy, first copy; that the lock is
looked at before PocketBase starts; that it and the CLI take the running store
from `runningPlace`). The daemon's own loops (its start sequence, the 15 s
clock, the listeners, the jobs, the holds with their problems, notices and
closed door) are run by no test. For a daemon on a left store only `leftCheck`
is tested, and for one that ran 0.9 after its copy only `recopyCheck`; going on
after a hold, raising `store:left`, `store:recopy`, `store:moving` and
`store:choice`, and raising `clock:<id>` are in `daemon.ts`. The link layer runs
as two `PeerNet`s in one process with the daemon's own op table (`buildOps`)
behind them, on loopback addresses. Nothing reaches Firestore or its emulator:
the Firestore code runs against the memory store; a real PocketBase is used
only when its program is on the Mac (else those tests skip). The store move
runs over two memory stores with the stop, the start, `.env`, the prompts and
the clock injected; it is killed at every journal act in one process (the lock
a dead process leaves is imitated by forgetting it) and, with a real child
process (`store-switch-child.fixture.ts`, stores in files, a stop and a start
that write a line into a log), sent SIGINT and SIGTERM at the counts question,
SIGINT at the first question and after `started`, and SIGKILL at four acts,
with `--back` run from another process; two `--go` in two processes race for
the lock. No test sends SIGHUP (the same handler). **Run by no test:** the real
dependencies in `src/store-switch.ts` (open, stop, start, launchd), `bin/ks-flow`
itself (a test reads its text), the board's pages (the board tests call route
handlers and library functions), and `bootstrap.sh` as a whole (only its
`store-env` and `pb-setup` blocks run, under a bare environment, and `bash -n`
checks its syntax).

**Never tried on real hardware:** two real Macs; Tailscale itself; the
first-start copy on a real Firestore; the mark, `unmark` and `mark` on a real
database; `recopy` after a real trial of 0.9; normal running inside a Mac's part
of a real Firestore; a real store move and its real stop and start (launchd,
`bootstrap.sh` rendering the plist and standing back while the lock exists, the
PocketBase server a move starts, a real Firestore, a daemon that starts on a
store it left, on a move's lock or after 0.9 ran); `clock:<id>` between two
Macs; a take-over between two real Macs and the notes that waited for an old
master; commands handed over between two Macs; `port-store` on real data.
Everything was tested with throwaway folders, the memory store, a throwaway
PocketBase and two daemons' link layers in one process.

Versions: ks-flow 0.10.0, ks 1.5.1, ks-master 0.1.2; none is released.

**How to read this file.** Sections 2 to 7 and 10 are the original design,
corrected in place to what was built. Where a part was replaced later, it says
so and points at the section that holds the truth (13, 17, 18, 19, 24, 25, and
for the move 29 and 30). Sections 12 to 31 are the record of why, rounds 14 to
16 included (sections 26 to 31 are the record of round 16 and what followed).
Sections 20 and 21 describe an automatic store switch that section 25
replaced. Section 25 is the earlier description of the move, and **section 30
replaces what it says about the gate, the undo, `--yes` and the outbox**.
Section 31 holds two decisions built by the last small slice.

All paths are under `plugins/ks-flow/`. "Daemon" is `src/daemon.ts` and
`src/lib`; "board" is `web/`. The two are separate packages: the board cannot
import from `src/`, so a file both need has a twin in `web/lib` (as
`lib/device.ts` already has).

## 1. The idea in five lines

- A device's store (PocketBase or Firestore) holds that device's own rows. On
  Firestore each device has its own part of the database (section 13).
- Each daemon has a **door**: an HTTP server on 127.0.0.1 that Tailscale
  publishes inside the tailnet.
- Two devices are **linked** once, by a person, with a code.
- Each daemon **follows** every linked device's door: a snapshot, then every
  change. It keeps the last copy on disk (**mirror**).
- A change to something another device owns is a **call** to that device's
  door. When that device is away, the call waits in a queue on disk.

## 2. Three rules

The rules hold. They were first written to make a Firestore database that two
Macs still share behave like two separate stores; since section 13 each Mac on
Firestore also has its own part, so rule 1 no longer depends on a filter.

1. **Own rows only.** From its store a device reads and writes only: its own
   `devices/<self>`; `workUnits`, `sessions`, `backupUnits`, `backupRuns`,
   `masterEvents` with `deviceId == self`; `deviceCommands` with `to == self`.
   A row with no `deviceId` counts as this device's (a PocketBase store has
   such rows).
2. **Person-level data is the master device's.** `reminders` (every kind:
   `custom`, `pause`, `note`), `briefingItems`, `briefingRuns`, `dailyLogs`
   are read from and written to the store only on the master device. Every
   other device reads them from the master's door and sends its changes there.
   (A device with no link publishes none of the four, and the master does not
   while it takes them over: sections 19 and 21.)
3. **The store is not a channel.** No listener on another device's rows, no
   command, no request and no version number is passed through it. The one
   write to a place two Macs shared is the mark (section 13): a release build
   raises the old layout's `meta/settings.schemaVersion` to 2 and `version` to
   its own once its copy is done, and records what it replaced (`markedFrom`).
   `ks-flow port-store unmark` puts both numbers back and writes `unmarkedAt`
   (no Mac marks after that); `ks-flow port-store mark` marks by hand again. A
   write 0.9 had queued also lands there, as it is. A first idea, "only after this device has a link", was dropped the
   same day (section 12, part 2a). A dev build never marks, so the link can be
   tried on two real Macs from the branch with the whole way back open.

`slack_names` is a cache: each device keeps its own.

## 3. Files in the data folder

| Path | Written by | Shape |
|---|---|---|
| `links.json` (mode 0600) | daemon | `{ v: 1, links: [{ deviceId, name, address, tokenOut, tokenIn, linkedAt }] }` |
| `door.json` | daemon | `{ v: 1, port, tailnetPort, address \| null, published: boolean, error \| null, updatedAt }` (`error` also carries why there is no address, and why the door could not open: port 0) |
| `peers/<deviceId>/state.json` | daemon | `{ v: 1, deviceId, name, address, online, error \| null, unlinked, seenAt \| null, hello: Hello \| null, forgotten?: true }` |
| `peers/<deviceId>/<topic>.json` | daemon | `{ v: 1, updatedAt, docs: { <id>: <doc> } }`, one file per topic |
| `peer-outbox/<deviceId>/<epoch-ms>-<pid>-<seq>.json` | daemon, CLI, board | `{ v: 1, id, op, args, createdAt, expiresAt \| null }` |
| `peer-outbox/failed/` | daemon | calls the other device refused |
| `link-request.json` | CLI, board (Forget) | `{ v: 1, id, kind: 'offer' \| 'accept' \| 'unlink', code?, deviceId?, forget?, at }`: it asks, the daemon answers in `link-result.json` `{ id, ok, code?, expiresAt?, link?: { deviceId, name }, error? }` (mode 0600, deleted by the CLI once read; a request older than two minutes is refused) |
| `store-copy.json` | daemon, `store-switch` | `{ v: 1, state: 'copying' \| 'done', reason?, sentence?, left?: { at, to }, updatedAt }`: while `copying`, nothing but the daemon writes into this device's part (section 18, answer 3). A move sets it too (section 25). `sentence` and `left` are set while the daemon is held on a store this Mac left: a held write answers with `sentence` instead of the copy sentence. *Replaced by section 30: a move no longer writes it, it holds the lock `store-move.lock`. Section 29: `recopy` is a second mark beside `left`, and whichever daemon run finds the store clear opens the hold.* |
| `store-switch.json` (0600) | `store-switch` | `{ v: 1, from, fromStore, to, toStore, bundle, state: 'moving' \| 'done' \| 'failed', at, back?, doneAt?, error?, leftAt?, counts? }`: the last move (section 25). *Replaced by section 30: `v: 2`, the journal (`state` also `undone`, `pid`, `acts`, `servers`).* |
| `.env.before-switch` (0600) | `store-switch` | the `.env` as it was before the last move |
| `port/<time>/`, `port/switch-<time>/` (0700) | `port-store export`, `store-switch` | bundle folders (section 10); the last three `switch-*` are kept; a failed move may leave `outbox-not-sent/` in its folder (the writes of the move that waited in the Firestore outbox, never sent). *Replaced by section 30: the move never writes through the outbox, and there is no `outbox-not-sent/`.* |
| `port/removed-<time>.json` (0600) | an exact import | `{ <collection>: <rows> }`: the rows an exact import is about to remove, written first; when it cannot be written nothing is removed. Nothing reads it. *Replaced by section 30: `{ removed, replaced }`, written before any write, also for a complete take-over and `recopy`; the daemon writes it too.* |
| `events.jsonl` | hooks, CLIs, board | the file the daemon tails. A CLI's event: `{ kind: 'Commands', uid, ts }` (a command was written into this device's own store: its uid is announced, so it may run; without a uid it announces nothing; *section 28, part 1 as built: also `digest`, and without one it announces nothing*) and `{ kind: 'RefreshCard', unitId, ts }` |
| `master-takeover.json` | daemon | `{ v: 1, master, from, fromName, state: 'taking' \| 'done' \| 'none', via: 'link' \| 'flat' \| null, at, counts?, error?, note? }` (section 21; *sections 28 and 29 add `rowsDone`, `merged` and `incomplete`*) |

Two records are documents in a store, not files (`DeviceStore.getMeta`,
`setMeta`, `deleteMeta`; Firestore: `meta/port` and `meta/left` in this
device's part; PocketBase: rows of its `meta` collection): `meta/port`
`{ from: 'flat' \| 'switch', at, fromStore?, counts, left?, master, masterDeviceId, deviceId, markedAt?, markedFrom?, personTakenAt? }` (*section 29 adds `recopiedAt?`*) says when and from where the
store was filled; `meta/left` `{ at, to: <store identity> }` says this Mac left
the store (written by `--go` into the store it leaves, removed from the store a
move enters). A store that carries `meta/left` is not a store to move from or
to work in (section 23, "The guard against A1, corrected").

All writes are a temp file plus rename. `seenAt` is when the follower last got
anything from that device; it replaces `lastSeenAt` for another device. The
daemon also keeps `device.json`, `devices.json`, `errors.json`,
`version-status.json`, `board-settings.json` and the other files the README
lists; they are not part of the links.

## 4. Protocol (`src/lib/peer/protocol.ts`)

`GET /door/v1/hello`, `POST /door/v1/pair`, `GET /door/v1/snapshot`,
`GET /door/v1/events` (SSE: `snapshot`, then `patch` events, a comment line
every 20 s), `POST /door/v1/call` `{ op, args }` → `{ ok: true, result }` or
`{ ok: false, error: { code, message } }`.

- Every call but `hello` and `pair` carries `x-ks-device: <caller's device id>`
  and `authorization: Bearer <tokenOut>`.
- A request with an `Origin` header is refused (403), and so is one whose
  `Host` is not the door's own name: `127.0.0.1`, `localhost`, `[::1]` on any
  port, or the host of its published address (section 19). A body is at most
  2 MiB. No call follows a redirect (`redirect: 'error'`), and an address is
  `https://` (`http://` only for a loopback host or the address
  `KS_DOOR_ADDRESS` names).
- `Hello` is `{ protocol, deviceId, name, version, schemaVersion }`.
- Every call carries `x-ks-schema: <the caller's data format>`.
- An op the door does not know answers `unknown_op` (404): the caller shows
  "that device runs an older ks-flow".
- A call whose caller's data format is lower than this device's, or not known
  (`x-ks-schema`, else its `device` topic, else its last hello), is refused with
  `needs_update` (409) for every op that changes something (all but `ping`,
  `person.get` and `person.export`: `READ_ONLY_OPS`).

### Topics

A topic is a named set of documents by id. A device publishes:

| Topic | Ids | Documents | Notes |
|---|---|---|---|
| `device` | its device id (one doc) | the `DeviceDoc` without `lastSeenAt`, `liveSessionNames` and `forgotten`: `deviceId`, `name`, `label`, `defaultName`, `platform`, `daemonVersion`, `schemaVersion`, `devBuild`, `devReason`, `projectPath`, `commonDir`, `worktreePaths`, `inboxUrl`, `inboxRunning`, `inboxId`, `inboxLinks`, `linearCheckedAt`, `sessions`, `master`, `memoryHead`, `memoryAt`, `store` (the store it runs on and whether that is the shared choice: `{ kind, project?, state: 'on' \| 'other', reason? }`, never a key or path; section 25), plus `releases` (what this device announces: `{ <plugin>: <version> }`, written as it is when HEAD changed, only by a pushed clean clone on `main`) | one `DeviceRecord` document: every change of the record is merged into it and written to the store row and the topic together |
| `cards` | `unitId` | `WorkUnitDoc` | its own cards |
| `sessions` | `sessionId` | `SessionDoc` | its own, `inProject == true` |
| `commands` | `uid` | `DeviceCommandDoc` | commands it was asked to run (`to == self`), kept 30 days |
| `backupUnits` | `uid` | `BackupUnitDoc` | its own |
| `backupRuns` | `uid` | `BackupRunDoc` | its newest 50 |
| `masterEvents` | `uid` | `MasterEventDoc` | its newest 200 |
| `settings` | `shared` (one doc) | `{ briefing, notes, reminders, gcsArchive, transcriptBackup, sharedUpdatedAt, masterDeviceId, masterAt, store? }` (`store`: the shared store choice, section 20) | this device's copy of the shared settings, rewritten whenever `board-settings.json` changes |
| `reminders` | `uid` | `ReminderDoc` | **master device only** |
| `briefingItems` | `uid` | `BriefingItemDoc` | master only: open ones, and archived in the last 60 days |
| `briefingRuns` | `uid` | `BriefingRunDoc` | master only: newest 100 |
| `dailyLogs` | `uid` | `DailyLogDoc` | master only: last 60 days |

A device that stops being the master empties its four master-only topics. A
device with no link publishes none of them, and the master does not while it
takes the person-level rows over (sections 19 and 21).

### Ops (the daemon's fixed table)

`src/lib/peer/ops.ts` `buildOps`. A refusal is a `PeerError` with a code and an
HTTP status; the caller acts on the code.

| Op | Args | Does | Refuses |
|---|---|---|---|
| `ping` | none | `{ version, name }` | never |
| `command.post` | `{ doc: DeviceCommandDoc }` | checks `doc.to == self`, the command name, the shape; takes `from.deviceId` from the calling link (the sender's own word is not trusted; `from.by` is only a label); forces `status: 'queued'`; writes `deviceCommands/<uid>` to its own store unless that uid exists; **announces the uid** to `DeviceCommandQueue` (only an announced uid may run: section 24) and hands it the list. Answers `{ uid, added }` | `bad_request` (400), also when `createdAt` is more than a minute ahead of this device's clock. *Section 28, part 1 as built: the announcement is the uid with a digest of the command and its arguments.* |
| `master.request` | `{ uid, trigger: 'start' \| 'button' \| 'restart', createdAt }` | the master device hands it to `handleMasterRequest` (once per uid); `from` is the calling link | `not_master` (409), `bad_request` |
| `person.write` | `{ coll: 'reminders' \| 'briefingItems', op: 'set' \| 'delete', id, doc? }` | the master device writes the whole doc (checked: a reminder's `kind` and `createdAt`; an item's `status` and `key`; `uid` is the id), or deletes a reminder, in its own store and topic | `not_master` (409; **never final for the sender**: the call stays queued, and is moved, applied or sent again: `lib/peer/person-queue.ts`, section 24); `busy` (503) while it takes the person-level rows over; `bad_request`, also for `delete` on `briefingItems` (an item is archived, never deleted) |
| `person.get` | `{ coll, id }` | the master device answers `{ doc }` (the doc or null) | `not_master`, `bad_request` |
| `person.export` | `{ coll: 'reminders' \| 'briefingItems' \| 'briefingRuns' \| 'dailyLogs', after?, limit? }` | every row of that collection this device holds (not only the recent ones its topics carry), sorted by `uid`, in pages: `{ rows, next? }`; a page is at most `limit` rows (default 200, at most 1000) and 512 KB (one row is always sent); a read, answered whether or not this device is the master now; the full read is reused for the pages of one export (two minutes) | `bad_request` |
| `device.rename` | `{ name: string \| null }` | sets its own `name` (trimmed to 40, empty or null = none) | `bad_request` |
| `device.label` | `{ label: string \| null }` | sets its own `label` if the format is valid and no device it knows holds it; null or empty clears it and the daemon picks one | `bad_request`, `taken` (409) |
| `card.release` | `{ unitId }` | forgets its card: removes the row from its own store (only while the row is still its own) and its `cards` topic entry, marks the caller as the owner in memory | `in_use` (409) when it still has a live worktree or a live session for it; `bad_request` |

The read-only ops (`READ_ONLY_OPS`: `ping`, `person.get`, `person.export`) are
the ones a device on an older data format may still call. Every op is safe to
repeat (a queued call can be delivered twice): they are keyed by `uid`, `id` or
`unitId` and write whole documents. A waiting `person.write` is never refused
for good because the device is not the master any more (`not_master`), and it
survives an unlink (section 24). A caller counts a refusal of `away`, a
Tailscale 502 to 504 and a 503 `busy` as "the device is away" (`isAway`): the
call stays in its queue and is sent again.

## 5. Daemon modules (`src/lib/peer/`)

All of it is built (`protocol.ts`, `topics.ts`, `links.ts`, `door.ts`,
`client.ts`, `mirror.ts`, `away-queue.ts`, `tailscale.ts`, `net.ts`, and also
`layout.ts`, `files.ts`, `ops.ts`, `publish.ts`, `door-publish.ts`,
`cli-call.ts`, and since section 24 `person-queue.ts`). The list below is the original sketch of the modules; the
differences are under "As built".

- **`mirror.ts`**: `PeerMirror`. In memory per linked device: `state` and a
  `Snapshot`. `applySnapshot`, `applyPatch`, `setState`. Writes the files of
  section 3, each topic to its own file, at most once every 2 s per file, and
  at once on `flush()`. Loads them at start, so a device that is away still
  shows its last copy. `devices()` returns `DeviceDoc[]` for every linked
  device from its `device` topic, with `lastSeenAt` filled from `seenAt` (now,
  while online) so existing code that tests "stale after 5 min" keeps working.
  `forget(deviceId)` keeps the files and marks `forgotten: true`; `remove`
  deletes them.
- **`away-queue.ts`**: the queue of section 3. `enqueue(deviceId, call)`,
  `list(deviceId)`, `flush(deviceId, send)` in file order: a call that is
  delivered is deleted; `away` stops the flush; any other refusal moves the
  file to `failed/` and goes on; a call past `expiresAt` is dropped.
  `command.post` gets `expiresAt = createdAt + 15 min`; the others none. Since
  section 24: a `person.write` that a device answers with `not_master` stays in
  the queue (`isHeldRefusal`, flush stops with `not_master`); `clear(deviceId,
  keep)` leaves the calls `keep` names (an unlink keeps waiting `person.write`
  calls); `adopt(deviceId, entry)` takes a call over under the time it was made.
- **`person-queue.ts`**: `PersonQueueKeeper.reconcile()` makes the waiting
  `person.write` calls match who the master is: on the master device it applies
  its waiting calls (any folder) to its own store, oldest first, never while it
  takes over; on another device it moves them from the folders of other devices
  into the new master's folder (only when it is linked), and drops a waiting
  `master.request` for any other device. `onNotMaster(from)` is what the flush
  calls on a `not_master`: it looks again at who the master is. The daemon runs
  `reconcile()` at start, on a master change, after a take-over and from the
  15 s `takeover` job.
- **`tailscale.ts`**: find the CLI (`tailscale` on PATH, else
  `/Applications/Tailscale.app/Contents/MacOS/Tailscale`); `status --json` →
  `{ running, dnsName }`; `serve status --json` (reuse `serveRoutes` and
  `loopbackPort` from `lib/inbox-check.ts`); `ensureServe(tailnetPort,
  localPort)`: leave a mapping that already points at
  `http://127.0.0.1:<localPort>`, turn off one that points elsewhere on a
  loopback port nothing listens on, refuse (and say so) when the port carries
  someone else's live mapping, then
  `tailscale serve --bg --https=<tailnetPort> http://127.0.0.1:<localPort>`.
  Pure parsers are tested; the commands run through an injected `exec`.
- **`net.ts`**: `PeerNet`, the one object the daemon holds. It owns `Links`,
  `Offers`, `Topics`, the `Door`, one `Follower` per link, the `PeerMirror`
  and the `AwayQueue`. It is built from plain options (data folder, self
  identity, the op table, `fetch`, timers), so a test can run two of them in
  one process against two temp folders, with `http://127.0.0.1:<port>`
  addresses and no Tailscale.
  - `start()`, `stop()`.
  - `topics` for the daemon to write into.
  - `call(deviceId, op, args, { queue?: boolean })`: sends; on `away` and
    `queue`, enqueues and resolves `{ queued: true }`.
  - `devices()`: this device's record plus `mirror.devices()`.
  - `docs(deviceId, topic)` and `all(topic)` (`[{ deviceId, id, doc }]`).
  - `on('change', (deviceId, topic) => …)` and `on('state', …)`.
  - `offer()` → `{ code, expiresAt }`; `accept(code)` → the link;
    `unlink(deviceId, { forget })`.
  - A linked device seen at the door (`seen`) kicks its follower. A follower
    that comes online flushes that device's queue.
  - It serves `link-request.json` (a file watcher the daemon already has
    chokidar for).

**As built (slice 1, 2026-11-29; 102 tests in `src/lib/peer/*.test.ts`).**
The code is the reference for names; what differs from the sketch above:

- Also there: `layout.ts` (file names, default ports, `writeJsonAtomic`) and
  `files.ts` (`readPeers(dataDir, now)`, `readLinks`, `readDoor`,
  `readQueueCounts`: read-only, never returns a token; a CLI that calls a door
  reads tokens with `new Links(<dataDir>/links.json)`).
- A device id must match `^[A-Za-z0-9_-]{1,80}$` and a topic name
  `^[A-Za-z][A-Za-z0-9_-]{0,63}$` (they become folder and file names);
  `state` is not a topic name. Everything a follower receives is cleaned
  before it is kept.
- `link-request.json` also takes `forget: boolean` (for `unlink --forget`); a
  request older than two minutes is refused; `link-result.json`'s `expiresAt`
  is an ISO string. Times in queue files are ISO strings; a refused call is
  kept as `peer-outbox/failed/<deviceId>-<file>` with `failedAt` and `error`.
- `PeerNet.all(topic)` returns linked devices only (forgotten ones included);
  `all(topic, { includeSelf: true })` adds this device's.
  `PeerNet.devices()` builds this device's record from its own `device` topic
  doc, so the daemon must publish one under its own id.
- `needs_update` and `unknown_op` are answered by `PeerNet` itself; the
  read-only ops are `ping`, `person.get` and `person.export` (`READ_ONLY_OPS`; `person.export` came with section 17).
- `call(…, { queue: true })` also queues behind calls already waiting, so
  order is kept. Tailscale's own 502/503/504 (Mac up, daemon down) counts as
  away.
- `PeerNet` never runs Tailscale. The daemon finds the CLI, calls
  `resolveDoorAddress` for the `address` option, runs `ensureServe`, tells
  `net.updateDoor(…)`, and calls `net.checkRequests()` from its file watcher.
- Known limits: a link's address is not updated when the other door moves
  (re-link); five wrong codes withdraw an open offer; a link the other side
  removed keeps being tried every five minutes and shows `unlinked` until
  `unlink` here.

**Ports.** The door listens on a fixed local port (`door_port`, default 4327)
and is published on a fixed tailnet HTTPS port (`door_tailnet_port`, default
8460). Neither is in `userConfig`: each is set only by a line in the data
folder's `.env` (`CLAUDE_PLUGIN_OPTION_door_port=<port>`,
`CLAUDE_PLUGIN_OPTION_door_tailnet_port=<port>`), and a link keeps the address
it was made with, so link again after changing the tailnet port. Fixed on purpose: Tailscale keeps a `serve` mapping across a reboot, and
with a fixed target the kept mapping is still the right one, so there is no
leftover to clear (Plannotator's trouble comes from a port that changes).
`KS_DOOR_ADDRESS` overrides the published address (tests, and any other
network later). Without Tailscale and without the override the door still
listens, links already made stay, and `offer` says what is missing.

## 6. Daemon wiring (`src/daemon.ts`)

Line numbers are from commit `6463071`.

- **Device mode is always on.** `deviceMode`, `checkDeviceMode`'s backfill
  message, `onDeviceModeOn`, the `meta/project` writes (`upsertProject`,
  `getLegacyProject`, `deleteLegacyProject`) go. A PocketBase store still gets
  its `meta/settings` row created when missing. A Firestore store from before
  devices needs no backfill: its first start copies the data (section 13, and
  section 15 at its end).
- **Topics.** Wherever the daemon writes one of its own rows to the store it
  also writes the topic: `upsertWorkUnit` → `cards`; `upsertSession`,
  `upsertMany`, `markArchived` → `sessions`; every `mergeDevice(self, …)` →
  `device` (keep one in-memory copy of the device record and publish it
  whole); the command queue's writes → `commands`; `recordMasterEvent` →
  `masterEvents`. `backupUnits`, `backupRuns` and the four master-only topics
  are filled from the store's own listener or read (below). At start the
  topics are seeded from the store's own rows before the door opens.
- **Live sources** (`lib/live-sources.ts`). Keep: `reminders`, `openItems`
  (only wanted on the master device), `backupRuns`, `backupUnits` (rule 1:
  filtered to `deviceId == self`). Remove: `settings`, `devices`,
  `foreignCards`, `masterRequests`, `deviceCommands`. Where there is no
  listener (PocketBase) the existing timed reads stay.
- **Devices.** Every `live.devices.get()` and `getDevices()` becomes
  `net.devices()`. `saveDevicesCache` runs on `net` change of a `device` topic
  or a state. `onDevicesMemory` runs from the same event.
- **Commands.** `DeviceCommandQueue` is fed by the `command.post` op and by a
  read of its own `deviceCommands` rows at start, on a `Commands` event (this
  device's own `device-run`) and hourly (so interrupted and expired ones are
  still handled; not on a 15 s tick, which would break "no timed Firestore
  reads": designer's answer 1 of slice 3a, and slice 3b). `claimDeviceCommand`
  is a transaction on Firestore and a read, then an update, on PocketBase: one
  daemon per device makes that enough.
- **Master requests.** `handleMasterRequest` is called from the
  `master.request` op. The `masterRequests` collection, `MasterRequestQueue`'s
  store reads and `masterStoreSide` go.
- **Reminders and Briefing notices on a device that is not the master.**
  `reminderTick` and `briefingNoticeTick` read `net.docs(master, 'reminders')`
  and `net.docs(master, 'briefingItems')`. Its writes back (`lastFiredAt`,
  deleting a pause record) are `person.write` calls with `queue: true`.
- **Shared settings.** `syncSharedSettings` reconciles `board-settings.json`
  with each linked device's `settings` topic instead of `meta/settings`: the
  newer `sharedUpdatedAt` wins for the five blocks, the newer `masterAt` wins
  for `masterDeviceId`. This device's own `settings` topic is rewritten from
  the file whenever the file changes. `pendingSettingsWrite` goes.
- **Versions.** `decideVersion` gets "the newest `daemonVersion` and
  `schemaVersion` among linked devices" instead of the settings doc's.
  `readOnly` is never set by another device any more (a device's own store is
  its own); `schemaBehind` and `versionBehind` still start the update.
  `onReleasesAnnounced` reads the linked devices' `releases`.
  `maybeAnnounceRelease` writes this device's own `releases` into its record.
  `SCHEMA_VERSION` becomes 2. The old layout's `meta/settings` is raised once
  by the mark (section 13), not by a daemon start.
- **Card owners.** `CardOwners` is seeded from own rows. `onForeignCards`
  goes. `cardOwner` (`lib/card-owner.ts`) finds a card in own rows, else in
  `net.all('cards')`; the owner's `worktreePaths` come from its `device`
  topic. `moveCard`: call `card.release` on the old owner (`queue: true`), then
  append a `RefreshCard` event so this daemon writes the card. (The stamping
  of the row on a shared Firestore, `setWorkUnitOwner`, was removed by section
  13.)
- **CLIs** (`src/device-cli.ts` and the others the map lists): they do not
  start a `PeerNet`. They read `links.json`, `door.json`, `device.json` and the
  mirror files through a small reader (`lib/peer/files.ts`: `readPeers(dataDir)`
  → devices, topics, states), and call a door directly with `callDoor`.
  - `ks-flow link --offer | link <code> | link --list | unlink <device>
    [--forget]`: through `link-request.json` (the daemon holds the offers and
    is the only writer of `links.json`).
  - `device-run`: `callDoor(target, 'command.post')`; a target that is this
    device goes to the own door the same way. `--wait` polls the target's
    mirror file `peers/<id>/commands.json` (own device: the store) until the
    command ends. When the target is away the call is queued and the CLI says
    so (exit 4).
  - `commands`: own rows plus every mirror's `commands`.
  - `peers`, `devices`: `device.json` plus the mirrors.
  - `card-owner`, `card-move`: as "Card owners" above.

**As built (slice 3a, 2026-11-29; 467 tests in `src/`; two real daemons were
smoke-run against each other with throwaway folders and memory stores).**

- New: `lib/peer/ops.ts` (`buildOps`: the eight ops), `lib/peer/publish.ts`
  (`DeviceRecord`: the device's record as one document, written to the store
  row and the `device` topic from the same merge; the topic writers),
  `lib/peer/door-publish.ts` (`publishDoor`), `lib/peer/wiring.test.ts` (two
  devices in one process).
- `daemon.ts`: `deviceMode` and the `meta/project` path are gone. (`SHARED_STORE`
  stood here as the one provider test left, for the one `raiseVersion` of rule
  3; section 13 removed both.)
- Differences from the text above:
  - the daemon never writes `lastFiredAt` (it keeps `reminders-fired.json`),
    so only deleting a pause record is sent to the master;
  - `device.label` with null or empty clears the label and the daemon picks
    one; `person.write` refuses `delete` on `briefingItems` (the store has no
    delete for items); `master.request` takes `from` from the calling link;
  - extra listeners where the store can listen: this device's own
    `devices/<self>` row (a rename the board writes), and on the master the
    recent Briefing items, runs and daily logs (to fill those topics).
- Designer's answers to what the slice asked:
  1. **Commands are not read on a timer.** Read at start (interrupted and
     expired ones), then only what `command.post` brings; one read an hour
     for the 30-day clean-up. A read every 15 s would break "no timed
     Firestore reads". (3b changes it.)
  2. **A store row that names another device is that device's card**, even
     when no link knows it, and `card.release` deletes a row only while it is
     still the releaser's: on a shared Firestore two devices write the same
     doc path. Confirmed.
  3. **Tailscale is touched only for a link.** The `serve` mapping is made
     when this device has at least one link, or when a person asks to link
     (`offer` or `accept`: publish first, then answer). A Mac with no link
     gets no mapping. (3b changes it.)
  4. **No `masterAt` on either side:** the device id that sorts first is the
     master, so both sides agree. Accepted.
  5. **Moving the person-level rows when the master changes** is phase 2
     (with the port tool, whose `person.json` it reuses). **Built as section
     17 says** (sections 21 and 22 record the build): the new master takes the
     rows from the old one.
- A Firestore Mac that is not the master and has no link gets no note or
  Briefing notices any more (rule 2): after updating, the Macs are linked.

**As built (slice 3b, 2026-11-29; 523 tests in `src/`; two daemons and the
commands smoke-run on loopback).**

- New: `lib/link-cli.ts`, `lib/device-run.ts`, `lib/device-views.ts`,
  `lib/events-append.ts`, `lib/peer/cli-call.ts`; `knownDevices()` in
  `lib/device-list.ts` (this device, then the linked ones from the files) is
  what every CLI uses instead of `getDevices()`.
- Commands: `ks-flow link --offer`, `link <code>`, `link --list [--json]`,
  `unlink <device> [--forget]`. The three that change links refuse without a
  terminal unless `--yes`. `device-run` exits 4 when the target is away and
  the command is queued (15 min). `card-move` exits 1 when the old owner
  refuses (`in_use`) or is not linked. `ks-flow briefing` refuses on a device
  that is not the master.
- The three fixes: commands are read at start, on a `Commands` event in
  `events.jsonl` (the own `device-run`), and hourly; Tailscale is touched only
  for a link (`PeerNet`'s `beforeRequest` publishes the door before the first
  offer is answered); `PeerNet.checkQueues()` sends call files another
  process added, on the 1 s poll.
- `door.json`'s `error` also carries the reason there is no address ("no
  device is linked yet…"), so the board does not say "Tailscale is not set
  up" on a Mac with no link.
- Removed from the store interface: every `watch*` of the device store, the
  three `masterRequests` methods, the two legacy-project methods,
  `addDeviceCommand` (only `addDeviceCommandOnce` is left), `upsertProject`,
  `getProject`, `ProjectDoc`; and the old `cardOwner` / `moveCard`. Kept:
  `getDevices` (for the port tool), `createSettings`, `getSettings`,
  `raiseVersion` (now only for the mark and `unmark`). Section 7 has the
  interface as it is. (`setWorkUnitOwner` and `SHARED_STORE` were kept here and
  removed by section 13; `mergeSettings` came back for the settings copy of
  section 16, item 6.)
- Provider tests left in `src/`: starting the PocketBase server, and
  `store-check`'s display.
- Designer's answers to what the slice asked:
  - `unlink` asks y/N before it acts (both forms), unless `--yes`. (Slice 5.)
  - On a shared store, `moveCardVia` set the new owner first and then asked
    the old owner to release. (Slice 5; removed by section 13.)
  - `ks-start-ticket` must take `card-move`'s exit 1 as "the ticket is still
    on another device". (Slice 5.)
- **A leak to guard against in every try-out:** a test daemon inherits
  `KS_MEMORY_DIR` from the shell and then runs the shared-memory sync on the
  person's real memory folder. Clear it (and stop the daemons in the same
  command that started them).

**As built (slice 5, 2026-11-29; 526 tests in `src/`, 35 in `web/`, 155 of
156 in `plugins/ks/scripts` with the one old shim test).** Phase 1 is
complete in the working tree; nothing is committed.

- `moveCardVia` first set the new owner on a shared store and gave the row
  back when the release was refused. **Removed by section 13:** a move is the
  old owner releasing the card and this daemon writing it; nothing is written
  into the old owner's store from here.
- `unlink` asks y/N in both forms; `ks-start-ticket` takes `card-move`'s
  exit 1 as "still on another device" and says to link the Macs or remove the
  ticket there.
- Doctor: `ks-flow:door` and `ks-flow:links` (files only, never a token; a
  quiet ok on a Mac with no link). "2+ Macs" is `deviceCount` in
  `device.json`, on either store.
- Docs: `plugins/ks-flow/README.md` ("Several devices" rewritten, "Updating
  from 0.9", "Not tried yet"), root `CLAUDE.md`, the setup skill, the KS
  rules, `plugins/ks/RELEASES.md`. Versions: ks-flow 0.10.0, ks 1.5.1. (All of
  these were written again by the docs pass after phase 2.)

## 7. Store interface (`src/lib/db/`)

As it is (`src/lib/db/types.ts`):

- `DeviceStore` (this device's own rows and record): `getDevices` (the port
  tool only), `getDevice`, `mergeDevice`, `getSettings`, `createSettings`,
  `mergeSettings` (this device's copy of the five shared blocks, section 16
  item 6), `getWorkUnit`, `getDeviceCommands(self)`,
  `getDeviceCommand(self, uid)` (one document), `getAllDeviceCommands` (the port
  tool only), `addDeviceCommandOnce`, `updateDeviceCommand`,
  `claimDeviceCommand`, `deleteDeviceCommand`, `deleteWorkUnit`, `getMeta` /
  `setMeta` / `deleteMeta` (the store's two records, `StoreMetaKey` =
  `'port' | 'left'`: `meta/port` and `meta/left`; Firestore documents in this
  device's part, PocketBase rows of its `meta` collection; a set writes the
  whole document), and `raiseVersion?` (the flat layout of Firestore only: the
  mark, `unmark` and `mark`).
  Gone: every `watch*` of another device's rows, the `masterRequests` methods,
  the legacy-project methods, `addDeviceCommand`.
- `SessionSource`, `SessionWriter` and the backup and Briefing stores read and
  write own rows only (`workUnits`, `sessions`, `backupUnits`, `backupRuns`,
  `masterEvents`, and on the master the person-level collections). The port
  tool added `getAllMasterEvents(projectId, deviceId?)`, `SlackNamesStore`
  (`DbProvider.slackNames()`), and, for the exact import mode (section 22), seven
  deletes: `deleteSession`, `deleteBackupUnit`, `deleteBackupRun`,
  `deleteBriefingItem`, `deleteBriefingRun`, `deleteDailyLog`,
  `deleteMasterEvent`.
- `DbProvider` also has `docDb?()` (path-level access, Firestore and the memory
  provider), `prefix?` (this device's part: `<firestore_root>/<deviceId>`) and
  the offline outbox (`outbox?()`). The root is applied once, by `rootedDocDb`
  (`db/rooted.ts`); a flat provider (`layout: 'flat'`) has no prefix.
- PocketBase: a migration adds `device_commands`; the provider implements the
  same interface. Nothing in `daemon.ts` or `device-cli.ts` tests
  `provider.name === 'pocketbase'` except starting the PocketBase server
  itself. A PocketBase provider is wrapped in `gatedProvider` (its writes throw
  "not written (…)" while `store-copy.json` says `copying`). On Firestore the
  gate is `Outbox.write`'s: since section 24 a write held by the copy gate
  **throws** the same sentence in every process but the daemon (before, it was
  dropped with one log line), and with no `store-copy.json` a Firestore part is
  held until its `meta/port` has been read once (`copyHold`). *Replaced by section 30: while a move's lock is there every process is held, the daemon too, and the move itself is not; section 29: a hold of the daemon's own is opened by whichever daemon run finds the store clear.*
- The Firestore outbox and its write gate stay: they are about this device's own
  store being offline. Each queued entry carries the full path, so it names the
  part it is for; an entry without the root is from 0.9 and is applied to the
  old layout as it is; a queued person-level write is moved to `failed/` when
  this device is no longer the master at flush time.

## 8. Board (`web/`)

- **Twins:** `web/lib/peers.ts` (read `links.json`, `door.json`, the mirror
  files, the away queue; `callDoor`).
- **`GET /api/peers/live`** (SSE, both providers): watches `peers/` and
  `peer-outbox/` (file times, every second) and sends, in the live route's own
  event format (`snap`, `delta`, `ready`), the keys `peers.states`,
  `peers.device`, `peers.cards`, `peers.sessions`, `peers.commands`,
  `peers.masterEvents`, `peers.backupRuns`, and from the master device
  `peers.reminders`, `peers.briefingItems`, `peers.briefingRuns`,
  `peers.dailyLogs`. Queued `person.write` calls are laid over the master's
  topics the way the outbox is laid over the store today.
- **Rule 1 in the board's own reads:** `/api/store/live` and the PocketBase
  hooks filter `workUnits` and `sessions` to this device, read only this
  device's `devices` row, and attach the person-level keys only on the master
  device.
- **Hooks:** `useBoard`, `useBriefing`, `useActivity` merge their own data
  with the peers feed, so every component keeps the lists it gets today
  (`devices`, `workUnits`, `sessions`, `reminders`, items, runs, logs,
  `deviceCommands`). `settings` is `board-settings.json`'s view
  (`masterDeviceId`, the five blocks). A linked device that is away has
  `lastSeenAt = seenAt`, so today's "stale after 5 min" logic shows it as
  away.
- **Writes on a device that is not the master** (`upsertReminder`,
  `deleteReminder`, `putBriefingItem`, `getBriefingItems` by uid): a
  `person.write` / `person.get` call to the master's door; when it is away the
  write is queued and the route answers `{ queued: true }`.
- **`/api/briefing/request`** with the master elsewhere: a `master.request`
  call; today's 409s for an offline master stay.
- **`/api/devices`:** rename and label of this device write its own row;
  of another device they are `device.rename` / `device.label` calls (409 when
  it is away). Forget is `unlink --forget` through `link-request.json`.
  Master is a write to `board-settings.json` with `masterAt`.
- **`/api/settings`:** writes the file only, on both providers.
- **Settings → Devices** lists the links with their state, shows how to link
  (`ks-flow link --offer`, then `ks-flow link <code>` on the other Mac), and
  the door's address or why it has none.
- **`/commands`** works on both providers. The "needs the Firestore store"
  box goes.
- The board is still never published: `web/proxy.ts` is not touched.

**As built (slice 4, 2026-11-29; 35 tests in `web/test/`, type check and
`next build` clean; tried only against a fake door).**

- New: `lib/peers.ts` (twins; only `readLinkSecret` returns a token, server
  side), `lib/peerMerge.ts` (pure merges, rule 1, overlay), `lib/peersFeed.ts`,
  `lib/peerCalls.ts`, `lib/usePeers.ts`, `app/api/peers/live/route.ts`.
  `web/package.json` got `typecheck` and `test` scripts.
- On Firestore the peers keys also ride on `/api/store/live` as a `peers`
  scope, so a tab still opens one stream. Two extra keys: `peers.settings`
  (the view of `board-settings.json`: `settings` for every component) and
  `peers.door`.
- The version banner compares each device with the newest `daemonVersion`
  and `schemaVersion` among devices that are not forgotten and not dev
  builds.
- A route whose write was queued keeps its old answer and adds
  `queued: true`.
- Designer's answers to what the slice asked:
  - Forget is allowed for any linked device that is not this one and not the
    master (it no longer has to be stale): forgetting is unlinking, and the
    last copy stays.
  - There is no "Take back": a forgotten device is linked again.
  - A device's name or label cannot be changed while it is away (409).
  - On a shared Firestore the board read the newest 400 master events and kept
    this device's; accepted until each Mac has its own part (removed by section
    13).
- What it needs from the daemon (slices 3a and 3b): the ops; its own
  `devices/<self>` row on both providers with `worktreePaths` and
  `lastSeenAt`; the topics; `board-settings.json` with `masterDeviceId`, and
  `masterAt` read; `version-status.json`'s `schemaVersion`;
  `link-request.json` answered within 5 s; **a call file the board adds to
  `peer-outbox/<id>/` while that device is online must be flushed promptly**
  (`PeerNet` today flushes when a follower comes online, or on its retry
  timer).

## 9. Tests each slice must leave

- Slice 1: two `PeerNet`s in one process: link by code (and a wrong, a used
  and an expired code); snapshot then patches arrive in order; a follower
  reconnects after the door restarts; a call that is refused, one that is
  queued while the door is down and delivered when it is back, one that
  expires; a wrong token and an unlinked device are refused; a request with
  `Origin` is refused; the mirror survives a restart; `tailscale.ts` parsers.
- Slice 2: with the memory provider and two `PeerNet`s: a posted command runs
  on the target and its outcome shows in the asker's mirror; a master request
  reaches `handleMasterRequest` once; shared settings converge to the newer
  save; `card-owner` decides from a mirror; the version decision from peers.
- Slice 3: the provider contract test runs against memory and (when a
  PocketBase binary is there) PocketBase, and reads only own rows.
- Slice 4: `web` type-checks and builds; unit tests for the merge functions
  and the overlay.
- Always: `npm test` and `npx tsc --noEmit -p .` in `src/` (314 tests pass at
  `6463071`), and the board's own checks.

## 10. Phase 2: porting (`ks-flow port-store`)

Built (section 14; `unmark` and the first-start copy in 18, the exact import
mode in 22; `mark` and the sharper `unmark` in 24). One CLI, `src/port-store.ts`, wired into `bin/ks-flow` as
`port-store`; the logic is `src/lib/port-store.ts`, over any provider. It
never deletes or changes anything in the store it reads from. Since section 13
it is not what moves a Firestore database's data: the first start of each
daemon does that (the same two steps in memory), and a store move
(`ks-flow store-switch --go`, section 25) moves a Mac's rows between kinds of
store. `port-store` is for moving a Mac's rows by hand, adopting a Mac that is
gone, going back to PocketBase, and `unmark` and `mark`.

### `ks-flow port-store export [--own] [--out <dir>] [--orphans <deviceId>]`

On Firestore, without `--own`, it reads the old layout (the flat collections at
the database root, every Mac's rows) whole, by path, and says so first; with
`--own` it reads this device's part (and, on the master, the person-level
rows). On PocketBase it reads this device's store. It writes a **bundle**
folder (default `<dataDir>/port/<timestamp>/`, mode 0700, files 0600, the
manifest written last, keys and rows sorted):

| File | Holds |
|---|---|
| `manifest.json` | `{ v: 1, exportedAt, exportedBy, own, from: <store identity>, schemaVersion, masterDeviceId, devices: [{ deviceId, name, label, file, counts }], orphans: { to, counts, left? }, files, counts }` |
| `device-<deviceId>.json` | that device's record and its rows: `workUnits`, `sessions`, `backupUnits`, `backupRuns`, `masterEvents` (by `deviceId`), `deviceCommands` (by `to`) |
| `person.json` | `reminders`, `briefingItems`, `briefingRuns`, `dailyLogs` (not written by `--own` on a device that is not the master) |
| `settings.json` | the five shared blocks, `sharedUpdatedAt`, `masterDeviceId` |
| `slack_names.json` | the id → name cache |

- A row with no `deviceId` goes to `--orphans` (default: the exporting
  device) and is counted in the manifest.
- Commands waiting in the away queue are files, not store rows: they are not
  exported.
- It prints one line per file with its counts. The bundle holds no token, but
  it holds the notes and Briefing texts: it is the person's to carry to the
  other Mac.

### `ks-flow port-store import <bundle> [--write] [--force] [--as <deviceId>]`

Run with the daemon stopped (`--write`), and with the Mac's `.env` naming the
store it will use from now on.

- Takes `device-<this device>.json` (`--as` names another file: a Mac whose id
  changed, or that is gone); `person.json` only when the device whose file it
  takes is the bundle's `masterDeviceId`; `slack_names.json` always;
  `settings.json` into `board-settings.json` when its `sharedUpdatedAt` is
  newer than the file's (and `masterDeviceId` with `masterAt` = the export time,
  when the file has none or an older one).
- Without `--write` it is a dry run: counts per collection, and what it
  would skip.
- Refuses when the target is the store the bundle was exported from (the
  store's identity: Firestore project, mode and root; PocketBase URL, data
  dir, device id and project), when the daemon runs (`--write`), when this
  device's part is not filled yet and the copy gate holds writes ("this device
  may not write to the store now: <the gate's sentence> The import writes this
  Mac's part, which the copy has not finished filling. Start ks-flow …, wait
  until the copy is done, stop it …, then import again."; section 24 corrected
  the sentence, which said "behind on the data format"), when the bundle has no
  file for this device, and when the target already holds rows of what it
  would write, unless `--force`.
- Mode `merge` (the only one a person's command reaches): by id, a differing
  target row is kept when it is newer or when either side has no `updatedAt`;
  nothing is removed. Mode `exact` (a store move, `--go` and `--back`, and a
  take-over from a linked old master only; never a person's `port-store import`
  and never the first-start copy): section 22. Before it removes rows, it writes
  them to `<dataDir>/port/removed-<time>.json` (section 3). *Replaced by sections 29 and 30: `exact` is also used by `recopy`, a take-over uses it only from a complete set (else the mode `add`), and the removed file holds `{ removed, replaced }`.*
- Writes through the provider's own interfaces, so it works for PocketBase
  and Firestore alike, and reads every row back.
- A second run with the same bundle changes nothing.

### `ks-flow port-store unmark [--yes]` and `mark [--yes]`

Firestore only, each needs a terminal or `--yes`. `unmark` puts **both** numbers
back that the mark replaced in the old layout's `meta/settings` (`schemaVersion`
and `version`, from this Mac's `meta/port.markedFrom`, else the old layout's own
`markedFrom`; with none recorded: the data format 1, the version as it is, and
it says so), and writes `unmarkedAt` and `unmarkedBy`. No daemon marks an old
layout that carries `unmarkedAt`. `mark` makes the mark again by hand and clears
`unmarkedAt`; it refuses on PocketBase, on a part a move filled, when the old
layout has no `meta/settings`, and when this Mac's copy is not done. Sections 13
and 24.

### The owner's run, now

1. A Mac that is gone: `ks-flow port-store export` (reads the old layout; the
   manifest lists every Mac), then on the Mac that adopts its rows `ks-flow stop`,
   `ks-flow port-store import <bundle> --as <its id> --force` (dry run first,
   then `--write`), `ks-flow start`.
2. A Mac moving to the other kind of store by hand: `export --own`, change
   `.env`, `import`. `ks-flow store-switch --go` (section 25) does the same,
   with guards.
3. The way back at any point: the old `.env` lines. The store that was read
   is never changed.

### The store is one choice for the whole system (owner, Inbox, 2026-11-29)

PocketBase is the default; the user can switch to Firestore. The choice is
one for every linked Mac and every project. **Built as section 25 says**
(section 20 was the first design; its automatic switch was replaced by one
command a person runs on each Mac). Differences from the first sketch that
stood here: the choice is saved in `board-settings.json` and the `settings`
topic as `store: { kind, project?, at }`; each Mac's part of Firestore is
`<firestore_root>/<deviceId>/…` (root `ksFlowDevices`), not `ksflow/<deviceId>/`;
and a person moves each Mac with `ks-flow store-switch --go` (the seven steps
of section 25; *section 30 replaces its gate, undo, `--yes` and outbox: the lock from step 3, a journal, a terminal and no `--yes`*).

### Tests

A fixture store with two devices, an orphan row and person-level rows:
export → the bundle's files and counts; import for each device into an empty
memory provider → own rows only, person-level rows only on the master; a dry
run writes nothing; a second import changes nothing; `--force` keeps a newer
target row; the same-store refusal.

## 11. Out of scope

- The project id in card ids, bucket paths and time-log names (step 3 of the
  multi-project design; with a store per Mac it is a local step later).
- A door on a network other than Tailscale, beyond the `KS_DOOR_ADDRESS`
  override.
- Relaying between devices that are not linked with each other.

## 12. Review round 14 (the checking session, 2026-11-29)

Checked from the frozen phase 1 snapshot. Every finding below is accepted by
the designer and goes to one fix slice. "Door" paths are under
`plugins/ks-flow/`.

Part 1, the door's security and the tests:

1. **Bug.** `person.get` answers `{ doc }` (`src/lib/peer/ops.ts`), and the
   board reads the answer itself as the document (`web/lib/peerCalls.ts`);
   the board's fake door answers the bare document, so the test passed. On a
   Mac that is not the master, with the master online, archiving and moving
   a due time do nothing. Fix: unwrap `.doc`; the fake door answers
   `{ doc }`; one board test that calls the real `buildOps` table behind a
   real door (loaded from `src/` at run time, as the format checks already
   do), so the two packages cannot drift.
2. `command.post` keeps the sender the document names. Set
   `from.deviceId` from the calling link, as `master.request` does.
3. The reserved names (`state` as a topic, `failed` as a device id) are
   compared exactly, and the Mac's file system ignores case. Compare in lower
   case, in `protocol.ts` and the board's twin.
4. The Tailscale mapping is never turned off. When this device has no link
   and no open offer (after the last unlink, after an offer nobody used),
   turn off the mapping, and only one that points at this door's own local
   port.
5. `normalAddress` takes `http://` and any host. Accept `https://` only;
   `http://` only for a loopback host, or for the address `KS_DOOR_ADDRESS`
   itself names.
6. `needs_update` is skipped while the caller's data format is not known yet
   (right after linking). The caller sends its `schemaVersion` with every
   call (`x-ks-schema`); the door uses it, else what it knows; when neither
   is there, a changing op is refused.
7. Every `fetch` to a door gets `redirect: 'error'` (daemon and board).
8. `link-result.json` is written with mode 0600 and deleted by the CLI once
   read (for an offer it holds the code).
9. The door checks `Host` as well as `Origin`: `127.0.0.1`, `localhost`,
   `[::1]`, and the host of its own published address.

The tests counted 521 there and 526 here: the five are the provider
contract's cases against a real local PocketBase, which skip when the binary
is not under the (throwaway) home folder.

Part 2a, the three rules on a Firestore database two Macs still share. The
findings, in short:

1. **Regression.** The backup index row is keyed by unit, read "own rows
   only", then written whole: two Macs with the same unit (the main checkout
   has the same folder name on both; a ticket that moved) upload everything
   again on every sweep and overwrite each other's row.
2. **Regression.** `backup --reindex` rewrites every device's row and can
   strip its owner.
3. A Mac that knows no master names itself (a new Mac on the same database,
   a wiped data folder), and two masters then write the person-level rows.
   Two unstamped choices are settled by "the id that sorts first", so the
   newcomer can win.
4. A card's owner is looked up once: after a `card-move` whose release is
   still queued, the old owner can write the row back and later delete it.
5. Listeners and reads still cover whole shared collections and filter in
   memory, with the limit applied before the filter.
6. The outbox flushes whatever an older version queued, with no rule check.
7. A command row with `to == self` is run whoever wrote it.
8. `meta/settings` is written beyond rule 3's stated exception (`version`).
9. `moveCardVia` stamps and un-stamps a row of an owner that is not linked.
10. A session row is written whole with no owner check.
11. `migrate-store` and the one-off scripts write outside the rules.
12. `slack_names` is one shared collection.

Rules kept by a filter cannot stop two devices writing the same document
path. So these are not patched one by one: section 13 removes the cause.

## 13. Firestore: each device in its own part (designer, 2026-11-29)

Decided after round 14, part 2a. It brings forward what section 10 planned
for the store switch, and it replaces "a shared Firestore keeps working by
three rules" (sections 2 and 6, and rule 3's one raise).

**The rule.** On Firestore, ks-flow 0.10 reads and writes only under
`ksFlowDevices/<deviceId>/…` (the root's name is the setting
`firestore_root`, default `ksFlowDevices`). The collections keep their names
under it (`ksFlowDevices/<id>/workUnits/<unitId>`, `…/meta/settings`,
`…/reminders/<uid>`). Two Macs in one database are then two stores that
happen to live in one place: they never share a document path. The three
rules of section 2 stay as written; rule 1 no longer depends on a filter.
PocketBase is not affected.

**The flat layout** at the database root (what 0.9 wrote) is read once and
never written, with one exception (the mark, below).

**First start on Firestore, when this device's part does not exist yet**
(no `ksFlowDevices/<self>/meta/port`): the daemon copies its own data from
the flat layout into its part, then works there. Until that is done it
writes nothing else.

- It waits until the store answers and the outbox is empty. An outbox entry
  written by 0.9 has a flat path and is applied to the flat layout as it is,
  before the copy; 0.10's entries carry the full path.
- Who the master is comes from the flat `meta/settings.masterDeviceId`, once,
  and goes into `board-settings.json` (with no `masterAt`). A Mac that finds
  none is the master. This also covers a new Mac and a wiped data folder on a
  database that already has a master.
- What is copied: the rows of `workUnits`, `sessions`, `backupUnits`,
  `backupRuns`, `masterEvents` with this device's `deviceId`; `deviceCommands`
  with `to` = this device; `devices/<self>`; `slack_names`. **On the master
  only:** `reminders`, `briefingItems`, `briefingRuns`, `dailyLogs`, the five
  shared blocks of `meta/settings`, and every row of a device-owned
  collection that has no `deviceId`.
- It is the same code as `port-store export --own` and `import` (section
  10), with the flat layout as the source and the device's part as the
  target. `meta/port` records `{ from: 'flat', at, counts }`. A copy that
  stopped half way starts again and writes the same rows.
- Nothing in the flat layout is changed or deleted. It is the way back.

**The mark.** When a daemon that is not a dev build has finished its copy,
it raises the flat `meta/settings.schemaVersion` to 2 and `version` to its
own (the one write to the flat layout), so a Mac still on 0.9 stops writing
there and updates. This replaces "only after this device has a link": a 0.9
Mac that keeps writing notes into the flat layout after the master has
copied would write them where nothing reads any more.

- The way back is one command, for a person: `ks-flow port-store unmark`
  sets the flat `schemaVersion` back to 1 (it needs a terminal or `--yes`).
  After it, a 0.9 daemon writes to the flat layout again, as it was when the
  copy was made.
- A dev build (this branch) copies but never marks.

**What this removes.** `SHARED_STORE`, `setWorkUnitOwner`, the store-row part
of `ownerLookup`, `moveCardVia`'s stamping (a move is: the old owner
releases, this daemon writes the card), the own-rows filters where a query
now reads only this device's part (the helpers may stay), the newest-400
workaround in the board's master events, the `raiseVersion` in the device's
own part.

**Also decided here.**

- A master choice with no `masterAt` never beats one that has it; two
  without are settled by the device id that sorts first.
- The outbox drops (to `failed/`) a queued person-level write when this
  device is not the master at flush time.
- `backup --reindex` writes rows only for units this device owns or that no
  linked device owns.
- `ks-flow migrate-store` writes into the device's part, through the
  provider. The one-off scripts that write `meta/settings.masterDeviceId`
  say in their header that nothing reads it from 0.10 on.
- The board's Firestore reads and writes (`web/lib/serverdb.ts`, the live
  route, `devicesdb.ts`) use the same root.

## 14. Phase 2, slice 1 as built: `ks-flow port-store` (2026-11-29)

571 tests in `src/` (39 for the tool). Not run on real data, and the entry
`src/port-store.ts` itself was not run: the logic is `src/lib/port-store.ts`
(`exportStore`, `importBundle`, `runPortStore(argv, deps)`, `storeIdentity`,
`sameStore`), which takes any provider.

- `ks-flow port-store export [--own] [--out <dir>] [--orphans <deviceId>]`
  and `import <bundle> [--write] [--force] [--as <deviceId>]`, as section 10
  says. The bundle folder is mode 0700, its files 0600, the manifest written
  last, keys and rows sorted.
- Added under `lib/db/`: `getAllDeviceCommands()`,
  `getAllMasterEvents(projectId, deviceId?)`, `SlackNamesStore` and
  `DbProvider.slackNames()`, each in the provider contract test.
- `import --write` refuses while the daemon runs (the launchd agent
  `com.ksflow.ingester` is loaded, or something answers on the door's local
  port); a dry run only says so.
- The same-store refusal compares the store's identity: Firestore project,
  mode and root; PocketBase URL, data dir, this Mac's device id and project.
  A bundle from the flat layout can therefore go into the same project under
  another root (section 13 needs that).
- Designer's answers to what the slice asked:
  - A Mac set up again has no PocketBase program until `ks-flow start` has
    run once: start, stop, then `import --force` (the newer row of each card
    is kept). Accepted as the documented order.
  - Under `--force`, a target row that differs is kept when either side has
    no `updatedAt` (reminders, commands, Briefing runs, Slack names): it never
    loses a row, and it cannot overwrite one. Accepted.
  - A Mac the bundle has no file for is refused; no "settings only" mode (a
    new Mac gets the settings over its links).
  - With `--as X` when X was the master, this Mac becomes the master.
    Accepted.
- Also done: the five phase 1 leftovers; ks-master 0.1.2 (its instructions
  and README changed). Done by the docs pass: `plugins/ks/RELEASES.md` has one
  entry for ks-flow 0.10.0 that names ks 1.5.1 and ks-master 0.1.2 and no longer
  says the tool is not built.

## 15. Review round 14, part 2b: the docs against the code

Mismatches, all accepted. Those marked (13) stop being wrong once section 13
is built; the others go to the docs pass that ends phase 2.

1. `door_port` / `door_tailnet_port` are listed as settings but can only be
   set by a line in the data folder's `.env`
   (`CLAUDE_PLUGIN_OPTION_door_port`, `…door_tailnet_port`); Tailscale's
   refusal text names a setting nobody can reach. Say the ports are fixed and
   how the `.env` line changes them; correct the refusal text.
2. "Every other call waits until delivered … a rename": a rename or label
   change of another Mac is not queued (409 while it is away). README and
   `CLAUDE.md`.
3. `ks-flow devices` never exits 2 (it falls back to the cache).
4. "A Mac reads only its own rows; another Mac's rows are not listened to"
   is not true on a shared Firestore (13).
5. The backfill section contradicts itself, and the daemon no longer logs a
   command to paste (13: a store from before devices needs no backfill any
   more; see below).
6. A command is taken "in a transaction" only on Firestore; on PocketBase it
   is read, then updated (one daemon per device).
7. Release announcements: the announcing side writes its map as it is when
   HEAD changed; "only upward" is the reading side.
8. "Its one 15 s timer": `PeerNet` adds a 1 s look at `link-request.json`
   and `peer-outbox/` (files only).
9. `link-request.json` is also written by the board (Forget).
10. Linking does not check that both Macs run the same version.
11. Only `device-run` exits 4, not `commands` (RELEASES).
12. The doctor's link checks also read `version-status.json` and
    `peers/<id>/device.json` (`plugins/ks/scripts/README.md`).
13. `ks-flow update` row: "when a linked device runs a newer version".
14. `CLAUDE.md`: ks-flow's version no longer drives `meta/settings.version`.
15. `CLAUDE.md`'s `memoryHead` phrase (done in slice 1 of phase 2).
16. README: `inboxId` and `inboxLinks` reach other Macs in the `device`
    topic.
17. README: `liveSessionNames` is only cleared.
18. ks-master's README and instructions (done in slice 1 of phase 2).

One that is code: a door that cannot open (its port is taken) is only
logged, while the doctor says "see the board's Errors page". The daemon
raises a problem entry for it.

**A store from before devices** (section 6 said: not supported, run the
backfill with the old version). With section 13 it needs nothing: the flat
layout has no `meta/settings`, so this Mac is the master and takes every
row, those without a `deviceId` included. The backfill section, the doctor's
backfill command and the daemon's "not supported" state go.

## 16. Review round 14, part 2c: a single Mac with no link

Holds: with no link, no link request and no `KS_DOOR_ADDRESS` the Tailscale
program is not even looked for; a PocketBase Mac keeps its rows, its master
and its settings; the doctor's new checks are quiet.

Findings, with the designer's decision on each. "(13)" = removed by section
13; the rest go to the fix slice after it.

1. A Firestore store with no `meta/settings` stops the daemon at start for
   good, a fresh Firestore project included, and the waiting daemon never
   updates itself. (13): the first-start copy handles an empty layout and one
   from before devices; there is no waiting state.
2. A Mac that is alone on a Firestore that carries another device's rows (a
   retired Mac, or a second Mac not linked yet):
   - its cards, Done and removed ones included, are not on the board. By
     design for a Mac that will be linked. **For a Mac that is gone, its rows
     are adopted:** `ks-flow port-store export`, then
     `import --as <its device id> --force` on the Mac that takes them. The
     docs say so, with how to find the id (the manifest lists the devices).
   - `ks-start-ticket` refused a ticket last owned by the gone Mac. (13): a
     card that is in no linked device's copy and not in this device's part
     has no owner, and the ticket starts.
   - `board-settings.json` names a master that is neither this device nor
     linked: reminders do not fire and every note or Briefing write is
     refused. No automatic take-over (two masters is worse). Instead the
     person is told, in every place it shows: a problem entry on the Errors
     page, a line in Settings → Devices and in the doctor, and the refusal's
     own sentence, each saying "choose this Mac as the master in Settings →
     Devices, or link the two Macs". What becoming the master then copies is
     section 17.
   - Session names lose the `B:` prefix on a Mac with no link. By design.
3. New Firestore reads on a single Mac: the whole `masterEvents` at every
   start (13: the query carries the limit); `device-run self --wait` polls a
   query every second (read the one document, every two seconds); three
   more listeners on the master even with no follower (next point).
4. The master-only topics (`reminders`, `briefingItems`, `briefingRuns`,
   `dailyLogs`) are filled, and their listeners or timed reads run, **only
   while this device has at least one link.** A Mac with no link has nobody
   to hand them to. A failing job must not send a single Mac a notice about
   "linked devices".
5. A door that cannot open is silent: a problem entry, and `door.json` says
   it (also `ks-flow link --offer` while the door is closed must answer with
   that reason, not time out).
6. The store no longer keeps a copy of the shared settings, so a lost data
   folder starts from defaults and the bucket backup goes off without a
   word. The daemon writes the five blocks into its own part's
   `meta/settings` when they change, and at start fills a
   `board-settings.json` that has none of them from there.
7. Going back on Firestore is blocked once the format number is 2. (13):
   `ks-flow port-store unmark`.
8. `ks-setup version` prints "store ?"; `devices --live` exits 0 when the
   store cannot answer (say it in the docs, part 2b item 3).
9. Settings → Devices shows an amber line on a healthy Mac with no link:
   neutral text there ("No Mac is linked. To link one: …"). With a new board
   and an old daemon, say "restart ks-flow" instead of "the door is not
   open".
10. A `job:masterRequests` problem left open by 0.9 is never resolved: clear
    the keys of jobs that no longer exist at start.

## 17. Becoming the master (phase 2, slice 3; designer, 2026-11-29)

When a device becomes the master (the shared settings name it, with a newer
`masterAt`), it needs the person-level rows:

1. the old master is linked and answers: a new op `person.export` returns
   the rows in pages (the same shape as the bundle's `person.json`), and the
   new master imports them (`importBundle`'s rules: by id, the newer row
   kept). Until that has finished the new master does not publish its
   person-level topics, and the board says "taking over the notes and
   Briefing from <name>";
2. the old master is not linked (it is gone), the store is Firestore, and
   this device's `meta/port` says it never took the person-level rows: it
   takes them from the flat layout, as the first-start copy does on a master;
3. neither: it starts with what it has, and says so once.

The old master keeps its rows (it stops publishing them); switching back
runs the same steps the other way.

## 18. Section 13 as built (phase 2, slice 2, 2026-11-29)

600 tests in `src/` (591 under a throwaway home folder, where the nine real
PocketBase cases skip), 39 in `web/`, `next build` clean. No real store was
touched and no daemon was run.

- The root is applied once per package: `rootedDocDb` in
  `src/lib/db/rooted.ts` around the whole DocDb (`docstores.ts` builds every
  store over it; the memory provider runs the same code), and
  `projectPath()` in `web/lib/serverdb.ts` with `web/lib/fsroot.ts`
  (`liveQueries`). `firestore_root` is set only by a line in the data
  folder's `.env` (`CLAUDE_PLUGIN_OPTION_firestore_root` or
  `FIRESTORE_ROOT`).
- Paths outside the root: the flat read for the first copy and for
  `port-store export` without `--own`; the mark; `unmark`; an outbox entry
  written by 0.9, applied as it is.
- Every query under the root is one single-field `where` or one `orderBy`,
  never both (the slice's report lists them; `web/test/fsroot.test.ts`
  asserts the board's). No rules file was touched.
- The copy (`src/lib/first-copy.ts`): `meta/port` is created last, only
  after every copied row was read back from the part; its absence is what
  makes the next start run the copy again (rows compare equal and are left
  alone). `meta/port.markedAt` makes the mark once per device, so a restart
  does not undo an `unmark`; a part a dev build copied is marked by the
  first release build that starts on it. While the copy has not finished the
  daemon writes nothing and holds one problem entry, `store:copy`.
- What each device takes is pinned by `first-copy.test.ts`: the master (own
  rows, the rows with no device, the person-level rows, the blocks), another
  device (own rows only), a brand-new device (the Slack names only, not the
  master), an empty layout (nothing; it is the master), a layout from before
  devices (everything; it is the master). Two devices copying at once: every
  row in exactly one part. The flat layout is byte-identical afterwards
  apart from the mark.
- `ks-flow port-store unmark [--yes]`. `export` without `--own` reads the
  flat layout and says so; `--own` reads this device's part; `import` writes
  the part.
- Removed: `SHARED_STORE`, `maybeRaiseVersion`, `setWorkUnitOwner`, the
  stamping in `moveCardVia`, the store-row part of `ownerLookup`, the "run
  the backfill" state and the doctor's backfill command,
  `directFirestoreStore`, the newest-400 master events read.
- Added by the slice: the daemon's owner lookup skips a forgotten device's
  last copy (else a card moved off a forgotten device would never be written
  on its new device).
- Designer's answers to what the slice asked:
  1. Two Macs starting at once on a layout from before devices both become
     the master and both take the rows. Not guarded: such a layout was one
     Mac's. Said in the docs.
  2. The one-off scripts (`backfill-devices.ts`, `retag-device.ts`) refuse
     to run with 0.10 and say why; their code is not adapted.
  3. **Nothing writes into the part before the copy is done**, not only the
     daemon: the store's write gate holds for the board's server and the
     CLIs too while `meta/port` is missing (the board answers "ks-flow is
     copying its data; try again in a minute"). A manual backup in that
     window would otherwise upload everything again.
  4. Sessions with `inProject: false` are not copied (nothing reads them,
     and the flat layout keeps them); `meta/port` counts them as left.

## 19. The fix slice as built (2026-11-29)

653 tests in `src/`, 51 in `web/`, 158 of 159 in `plugins/ks/scripts` (the
one old shim test), `next build` clean. No daemon was run. Every item of
section 12 part 1, section 16 and section 18's answers is built.

- **The bug:** the board unwraps `person.get`'s `{ doc }`;
  `web/test/door-contract.test.ts` drives the board's callers through the
  real op table behind a real door. No other result shape was wrong.
- **The door:** `command.post` takes `from.deviceId` from the link; reserved
  names are compared in lower case; the Tailscale mapping is turned off
  after the last unlink or an offer that ran out (only one that points at
  this door's own port); addresses are `https://` (`http://` for loopback or
  exactly `KS_DOOR_ADDRESS`); every call carries `x-ks-schema`, and a change
  from a caller whose data format is unknown is refused; no call follows a
  redirect; `link-result.json` is 0600 and deleted once read; a foreign
  `Host` is refused.
- **A single Mac:** `master:unreachable` (Errors page, Settings → Devices,
  the doctor's `ks-flow:master`, and the refusal's last sentence);
  `device-run self --wait` reads one document every two seconds; the
  master-only topics, their three extra listeners and the 15 s `person` job
  run only with a link; a door that cannot open is the problem `door:open`,
  `door.json` says why, and `link --offer` answers with the reason at once
  (`PeerNet.start()` no longer fails on it); the five shared blocks are kept
  in the device's own `meta/settings` and fill an empty
  `board-settings.json` at start; `ks-setup version` shows the store;
  Settings → Devices is neutral on a Mac with no link; problem entries of
  jobs and listeners that no longer exist are closed at start.
- **The copy gate:** `store-copy.json` (`copying` / `done`) holds the CLIs'
  and the board's writes to the part until the first-start copy is done; the
  board answers 409 with one sentence. `meta/port.left.sessions` counts the
  sessions not copied. The two one-off scripts refuse on 0.10.
- Designer's answers: no time limit on `copying` (a limit would let a CLI
  write while no daemon runs); the sentence gains "If this stays, start
  ks-flow (ks-flow start)." The `Host` check compares the name without the
  port; whether `tailscale serve` passes the original `Host` or the local
  one is untried, and both are allowed. The master-only topics are filled
  right after the first follower's snapshot.

## 20. The store switch (the first design; replaced by section 25)

**Replaced:** the automatic switch described here (a daemon that follows the
choice by itself, `store:switch`, the `store` job, `pending`) was taken out
after round 15 (section 23, part 2b). What stands from this section: the choice
(`store: { kind, project?, at }`, the newer `at` wins) and the Settings page's
Store control. A person moves each Mac with `ks-flow store-switch --go`
(section 25).

The owner's decision: PocketBase by default; the user can switch to
Firestore; one choice for every linked Mac and every project.

- **The choice** is `store: { kind: 'pocketbase' | 'firestore', project?: <gcp
  id>, at }` in `board-settings.json` and in the `settings` topic; the newer
  `at` wins, as with the master. No key, no path to a key. A Mac whose file
  has no `store` runs on what its `.env` says and adopts a linked Mac's
  choice when one arrives.
- **Settings page:** one "Store" control on any Mac, and under it one line
  per Mac: "on PocketBase", "on Firestore", "switching", "needs the
  Firestore key", "could not switch: <why>".
- **A Mac follows** when the choice differs from the store it runs on (its
  daemon decides, at start and when the settings change):
  1. **Can it?** Firestore: the project id of the choice, and credentials
     this Mac already has in its data folder's `.env` (a key file that
     exists, or the emulator in a test). PocketBase: nothing. When it cannot,
     it raises the problem `store:switch` with what is missing and where to
     put it, publishes that state in its record, and keeps running on its
     current store. It checks again when `.env` changes and on the 5-minute
     job.
  2. **Export.** `exportStore(--own)` from the current store into
     `<dataDir>/port/switch-<time>/` (0700).
  3. **Hand over.** It writes `<dataDir>/store-switch.json`
     `{ v: 1, to: { kind, project? }, from: <store identity>, bundle, state:
     'pending', at }`, sets `store-copy.json` to `copying`, keeps a copy of
     `.env` as `.env.before-switch`, changes only the store lines of `.env`
     (`DB_PROVIDER`, and for Firestore `FIRESTORE_MODE=cloud` and
     `FIREBASE_PROJECT_ID`), and restarts ks-flow the way an update does
     (daemon and board, so both read the new `.env`).
  4. **Arrive.** At the next start, `storeReady` finds the pending
     `store-switch.json` before anything else: it imports the bundle into the
     new store (`importBundle`, forced, read back), on Firestore writes
     `meta/port { from: 'switch', … }` so the copy from the flat layout does
     not also run, sets the switch `done` and `store-copy.json` `done`. The
     old store is left as it was.
  5. **When it fails** (the new store does not answer, the import is not
     whole): it stays `pending`, holds the problem `store:switch`, and tries
     again at each start and every 5 minutes. The way back for a person:
     `ks-flow store-switch --back` puts `.env.before-switch` back, removes
     the pending switch and restarts; the shared choice is set back to the
     old kind with a new `at`, so the other Macs follow back too.
- Notes, reminders and Briefing stay with the master: its own switch moves
  them. A Mac that is not the master moves only its own rows.
- A dev build follows a switch like a release build.
- **Not tried:** a real switch between a real PocketBase and a real
  Firestore. The logic is tested with two memory stores standing in for the
  two kinds, an injected `.env` writer and an injected restart (section 21
  lists what else was not tried).

## 21. Sections 17 and 20 as built (phase 2, slice 3, 2026-11-30)

**Replaced in part:** the store-switch parts of this section (the five steps,
the `store` job, `store:switch`, `store-switch.json` as `pending`, the restart
of a switch, answers 3 and 6) were replaced by section 25. The take-over parts
stand (section 17's three cases, `person.export`, `master-takeover.json`,
answers 1, 2 and 4); section 24 adds the notes that waited for the old master.

681 tests in `src/`, 59 in `web/`, `next build` clean. No daemon was run, no
real store or `.env` was touched. **Not tried:** a real switch between a real
PocketBase and a real Firestore, the restart itself (launchd, bootstrap
rendering the plist from the new `.env`, the PocketBase download), and a
take-over between two real Macs.

- **Becoming the master** (`src/lib/master-takeover.ts`): the op
  `person.export` `{ coll, after?, limit? }` → `{ rows, next? }` (every row,
  sorted by uid; a page is at most 200 rows and 512 KB; a read; answered
  whether or not the device is the master now). `master-takeover.json`
  `{ v, master, from, fromName, state: 'taking' | 'done' | 'none', via:
  'link' | 'flat' | null, at, counts?, error?, note? }`. While `taking`: no
  person-level topics, no master-only listeners, no reminder or Briefing
  notices, the Briefing schedule waits, `ks-flow briefing` refuses, the
  board's person-level writes answer 409 "Taking over the notes and Briefing
  from <name>…". The problem `master:takeover` is held while the old master
  is away half way; the 15 s `takeover` job retries.
- **The store switch** (`src/lib/store-switch.ts`, `store-choice.ts`,
  `restart.ts`): the five steps of section 20; `store-switch.json`,
  `.env.before-switch`, `port/switch-<time>/`. The `.env` rewrite changes
  only the store lines and keeps every other line byte for byte. A switch's
  restart is the update's restart with the store taken from `.env` (the
  store values the daemon had loaded are removed from what it hands on).
  `ks-flow store-switch --status` and `--back [--yes]`. The Settings page
  has a Store section with one line per Mac. On PocketBase too, writes from
  any process but the daemon are refused while `store-copy.json` says
  `copying` (so sections 13, 18 and 19, which say PocketBase is never gated,
  are now only true outside a switch).
- A single Mac that never changes master or store sees: a Store section
  that says no store is chosen yet, `master-takeover.json` with state
  `none`, two idle jobs (`takeover`, `store`), and the longer gate sentence.
- Designer's answers to what the slice asked:
  1. **On these two arrivals the incoming set wins.** With "by id, a newer
     row kept", a note edited or deleted on the new master would be stale or
     come back after switching back, because reminders, notes, Briefing runs
     and commands carry no `updatedAt`. So: a take-over from a linked old
     master (case 1) and a store switch's arrival make the target hold
     exactly the incoming rows of the collections they bring: a differing
     row is replaced, a target row that is not in the incoming set is
     removed. Three guards: nothing is written before the whole incoming set
     is in hand (all pages, the whole bundle); an incoming collection that
     is **empty** removes nothing (a Mac that lost its data must not empty
     the last copy); the take-over from the flat layout (case 2) and
     `port-store import` keep their merging rules.
  2. **No mark after a switch arrival.** A part with `meta/port.from ==
     'switch'` never marks the flat layout: that layout was not this Mac's
     old home.
  3. A switch that cannot arrive keeps the daemon waiting, so other Macs see
     this one as away and only its own board says why. Accepted.
  4. **A `person.write` that reaches a device while it is taking over is not
     accepted and not lost:** the door answers 503 (`busy`), which the
     caller counts as away, so the call stays in its queue and is sent again.
     (Accepting it would let the exact set of answer 1 remove it.)
  5. Once a shared store choice exists, `ks-setup store …` on one Mac would
     be undone by its daemon: `ks-setup store` says so and points at
     Settings → Store instead of changing anything.
  6. A plugin setting `db_provider` that keeps the daemon on the old store
     after `.env` changed leaves the switch pending, and it says so.
     Accepted; documented.

## 22. The follow-up slice as built (2026-11-30)

710 tests in `src/`, 61 in `web/`, 160 of 161 in `plugins/ks/scripts` (the one
old shim test), `next build` clean. No daemon was run. All four of section
21's decisions are built.

- `importBundle` has `mode: 'merge' | 'exact'` (default merge) and
  `exactColls`. `exact` is called from exactly two places: a store switch's
  arrival (since section 25: the move, `--go` and `--back`), and a take-over
  from a linked old master (the four person-level collections only). `ks-flow port-store import` and the first-start copy
  cannot reach it (pinned by tests).
- Exact: add, replace when different whatever `updatedAt` says, remove what
  the incoming set does not hold; writes first, removals after; the
  read-back checks both directions. Guard A: a bundle whose rows do not match
  its manifest, or a take-over that did not get every page, writes nothing.
  Guard B: an empty incoming collection removes nothing. Guard C: the
  take-over from the flat layout merges. Slack names always merge. A
  session with `inProject: false` is not seen and so never removed.
- Seven deletes were added to the provider interfaces for it (sessions,
  backup units and runs, Briefing items and runs, daily logs, master
  events), each in the contract test on all three providers.
- A part with `meta/port.from == 'switch'` never marks the flat layout.
- `person.write` answers 503 `busy` while the device is taking over. **The
  caller counts a 503 `busy` as away** (`isAway`, daemon and board): before
  this slice it would have gone to `failed/`. The call stays queued, in
  order, and is sent again after the retry delay.
- `ks-setup store` changes nothing once a shared store choice exists, and
  says where it is changed.
- Accepted cost of guard B: a person who deletes every note on the new
  master sees them again after switching the master back.

## 23. Review round 15 (the checking session, 2026-11-30)

Checked from the frozen snapshot of everything after `6463071`. Its own run:
`src` 697 pass (the real-PocketBase cases skip under a throwaway home), `web`
61, `plugins/ks/scripts` 161 of 162; no daemon started. All nine door fixes
of round 14 are confirmed in the code. `exact` and the first-start copy were
found right apart from the findings below.

Part 1, with the designer's decision on each:

1. **A note can be lost on a master switch.** A person-level write made on a
   Mac that is not the master, while the master is away, waits in
   `peer-outbox/<old master>/`. When the master changes, nothing takes it
   back; when the old master answers again it refuses with `not_master`,
   which moves the call to `failed/`. This is the usual moment for a
   take-over. Decision, all three parts:
   - a Mac that **becomes the master** applies its own waiting
     `person.write` calls for the old master to its own store, in order,
     after the take-over's import, and removes them from the queue;
   - a Mac that is **not the master**, when the master changes, moves its
     waiting `person.write` calls from the old master's queue to the new
     master's, keeping their order (by the time they were made);
   - **`not_master` from a door is never a final refusal** for a
     `person.write`: the call stays, and the sender looks again at who the
     master is (and re-addresses, or applies it when the master is itself).
     The board's direct call that gets `not_master` is queued the same way
     and answers `queued: true`.
2. **The copy gate is open when `store-copy.json` does not exist**, which is
   every Mac at its first 0.10 run before the daemon reaches the copy, and
   whenever the daemon is not running. A CLI or the board could write into a
   part that has no `meta/port`. Decision: for a Firestore store, `done` in
   the file opens the gate, `copying` holds it, and **no file** means: read
   the part's `meta/port` once; there → open, missing → held. PocketBase
   stays "no file = open".
3. **During a store switch's hand-over, a call through the door still lands
   in the store being left** (after the export, before the restart), and is
   then missing in the new store. Decision: from the moment the hand-over
   starts until the restart, every op that changes something answers 503
   `busy` (the same refusal as during a take-over), so the caller keeps it
   and sends it again to the new store. What the daemon itself writes in
   those seconds is rebuilt from disk at the next start (cards, sessions);
   a master event written then can be missing.

Also decided from its notes:

- **A net under `exact`:** before an exact import removes rows, it writes
  them to `<dataDir>/port/removed-<time>.json` (0600). Nothing reads the
  file; it is there the day someone asks where a row went.
- On arrival in a PocketBase store that was used long ago, its old rows are
  removed in favour of the incoming set. That is the rule; the removed rows
  are in that file.
- Which `Host` `tailscale serve` hands to the door: look at it on the first
  real link (both likely forms pass).

Part 2a, the docs against the code. All 18 mismatches of round 14 are
confirmed fixed. New, with the decision on each:

1. **Code: on Firestore a write held by the gate is dropped, not refused.**
   `Outbox.write` drops held writes with one log line and the caller goes
   on as if written (made for a Mac behind on the data format; the copy gate
   now rides on it). So during the copy `ks-flow backup` uploads and loses
   its index rows, and a `ks-flow briefing` write is dropped while the
   command reports success; the docs say "not written". Decision: for a
   process that is **not the daemon**, a write held by the copy gate
   **throws** "not written (…)" with the gate's sentence, on both providers
   (PocketBase's `gatedProvider` already does); `ks-flow backup` and
   `ks-flow briefing` check the gate before they do anything and exit with
   that sentence. The daemon's own held writes keep the old behaviour.
2. **`unmark` is not a whole way back.** It sets only `schemaVersion` to 1;
   `version` stays 0.10.0, so a 0.9 daemon still starts its own update; and
   another Mac whose part has not marked yet marks again. Decision: the mark
   records what it replaced (`meta/port.markedFrom { schemaVersion, version
   }`); `unmark` puts both back and writes `unmarkedAt` and `unmarkedBy`
   into the old `meta/settings`; **no daemon marks an old layout that
   carries `unmarkedAt`** (a person said no). `ks-flow port-store mark
   [--yes]` makes the mark again by hand. The docs say what a 0.9 Mac does
   after `unmark`.
3. "Not tried yet" overstates the tests: no test starts `daemon.ts` (two
   `PeerNet`s with the daemon's op table are what runs), the daemon's own
   loops are run by no test, and no test reaches Firestore or its emulator.
   Docs: say exactly that, and add "normal running inside a Mac's part of a
   real Firestore" to the list.
4. Setup skill: `ks-flow:firestore-key` speaks only for a Mac already on
   Firestore; a Mac that stays on PocketBase for want of the key shows
   `store:switch` under `ks-flow:errors`.
5. `port-store import`'s refusal says "behind on the data format … Update
   ks-flow first" when the reachable cause is the copy gate: correct the
   sentence in the code, and the README.
6. `CLAUDE.md`: `ks-flow:device` reads the store on Firestore, it is not
   "read only from the data folder".
7. README, giving up a take-over by unlinking the old master: on Firestore
   the old layout is tried first (case 2), then "starts with what it has".
8. README, store switch steps 2 and 3: `copying` is set before the export;
   the `CLAUDE_PLUGIN_OPTION_…` store lines are rewritten too; the mode is
   `emulator` when that is what the Mac has.
9. README files table: `store-switch --back` also writes `store-copy.json`
   and `board-settings.json` and removes `store-switch.json`;
   `port-store import --write` writes `board-settings.json`.
10. README "the only write to the old layout": also a write 0.9 had queued,
    and `unmark` (and now `mark`).
11. README, import and the master: a file that names a master with no
    `masterAt` is also overridden.
12. README, the store line per Mac: two more texts ("its store is set
    outside its .env", "no Firestore project is chosen").

Smaller: `bin/ks-flow`'s usage text ("when the store holds a newer
version"; a README section that does not exist); README's doctor line for
`tailscale` prints nothing between the update and the first link.

Part 2b, the store switch's `.env` and restart path, and a single Mac on
PocketBase. Findings (A = the switch, B = the single Mac):

- **A1, high.** A Mac that comes up on a store it already left (its `.env`
  store lines went back: a stale editor buffer, a hand edit, a bootstrap run
  from a shell that still carries the old values) follows the choice again:
  it exports the stale store and imports it **exactly** over the live one.
  Everything made since the switch is removed.
- **A2, high.** The store's name lives in the plist and in the daemon's
  environment, and a real environment value wins over `.env`. Long-lived
  children (the master's tmux session, commands) keep the old one, so after
  a switch their `ks-flow` calls use the old store, and a bootstrap run from
  there renders the old provider back into the plist.
- **A3.** Nothing probes the new store before a Mac leaves the old one. A
  mistyped project id in Settings → Store sends every linked Mac that has a
  key into a restart and a waiting loop with no door, no ingest and no
  self-update; each needs `--back` typed on it.
- **A4.** The hand-over window also holds the daemon's own writes and
  `command.post`, and includes bootstrap.
- **A5.** A hand-over that fails after the gate is set leaves the Mac gated
  with no problem entry and no retry.
- **A6.** `--back` puts the whole old `.env` back (a key added since is
  gone); `at` is compared as text and any text is accepted, so a Mac whose
  clock is ahead, or a bad value, can never be beaten (the same for
  `masterAt`); its last sentence is wrong after a partly run arrival;
  `ks-setup` offers `--back` for a finished switch.
- **A7, A8.** The restart kills the new daemon once mid-import; bootstrap's
  early exits blame the wrong thing; bundles are never deleted; the `.env`
  write has no fsync and replaces a symlink.
- **B1.** On PocketBase the daemon now runs command rows it finds in its
  store, and that collection's rules are public: any local process (perhaps
  a web page) can post a row and have a session started or replaced within
  the hour. A `createdAt` in the future never expires.
- **B2.** A Mac that never links gets a red entry and a notice about links
  when the door's port is taken.
- **B3.** One more stream per board tab on PocketBase.
- **B4, B5.** `ks-flow status` prints the Firestore sentence on PocketBase
  before the first heartbeat; Settings → Devices shows the amber door line
  when there is no `door.json` yet, linked or not.

### The designer's decisions on part 2b

**The store switch is made by a person, on each Mac, in the foreground.**
The automatic version (a daemon that exports, rewrites `.env`, restarts and
imports by itself, on every linked Mac, the moment a choice arrives) is
taken out: A1 shows it can destroy what was made since a switch, A2 that it
fights three places that each name the store, A3 that one typing mistake
stops every Mac, and none of its restart path can be tried from here. What
replaces it keeps the owner's rule (one store choice for the whole system):

- **The choice** stays as built: Settings → Store writes it, it travels over
  the links, the newer wins. Saving it asks once ("Every Mac will be asked
  to move to <store>. Each Mac moves when you run one command on it.").
- **A Mac whose store is not the choice says so**, and does nothing by
  itself: Settings → Store shows per Mac "on PocketBase; the choice is
  Firestore: run `ks-flow store-switch --go` on that Mac", the doctor has
  `ks-flow:store`, and the daemon holds one quiet problem entry
  (`store:choice`). No `.env` watcher starts anything.
- **`ks-flow store-switch --go [--yes]`**, in a terminal on that Mac, does
  the whole move in the foreground and says each step:
  1. checks it can (the key for Firestore; the store lines in `.env` name
     the store it runs on; no other switch half done);
  2. **probes the target** (one read, ten seconds), so a wrong project id or
     a key without access stops here, with nothing changed;
  3. stops ks-flow (daemon and board), so nothing is written while it moves:
     there is no hand-over window;
  4. exports this Mac's own rows from the store it leaves (`--own`);
  5. keeps `.env` as `.env.before-switch` and rewrites only the store lines;
  6. imports into the new store, itself, with the incoming set winning,
     after the guard below, and reads back;
  7. starts ks-flow.
  When a step from 5 on fails it puts the store lines back, starts ks-flow
  on the old store, and says what failed. `store-switch.json` records the
  move (`from`, `to`, `at`, `state`).
- **The guard against A1:** before an exact import, when the target holds a
  row that is newer than the newest row of the incoming set (by the cards'
  and sessions' own times), it refuses: "the store you are moving to has
  newer data than the one you are leaving". `--go` also refuses when
  `store-switch.json` shows this Mac already moved to the choice and it now
  runs on the store it left: it says so, shows the store lines to put back,
  and does nothing (`--go --carry-this-store` is the deliberate way).
- **`--back`** undoes the last move the same way in the other direction (a
  move, not a file restore): it rewrites only the store lines, never the
  whole `.env`.
- **One place names the store: the data folder's `.env`.** For the store
  names (`DB_PROVIDER`, `FIRESTORE_MODE`, `FIREBASE_PROJECT_ID`,
  `FIRESTORE_ROOT` and their `CLAUDE_PLUGIN_OPTION_…` forms) a line in
  `.env` wins over the environment, in `lib/envfile.ts`/`config.ts`, in the
  board's config, and in `scripts/bootstrap.sh` (which renders the plist).
  So a long-lived session with old values, and the plugin's own setting,
  cannot turn a Mac back. Without such a line in `.env` everything is as
  before.
- **Times from another Mac** (`store.at`, `masterAt`, `sharedUpdatedAt`) are
  read as times, not text; one that is not a time, or more than five minutes
  ahead of this Mac's clock, is not taken.
- The `.env` write is fsynced, and a `.env` that is a symlink is refused
  with a sentence. The last three bundles are kept; older ones are deleted.

Whether a Mac should ever move by itself again was asked of the owner.
**Answer (Inbox, 2026-11-30): "One command per Mac is how it should be."**
The automatic version is not to be built again.

**B1: a command runs only when it was handed over, never because a row
sits in the store.** The daemon runs a queued command only if its uid came
through the door (`command.post`) or in a local `Commands` event that names
the uid (the own `device-run`). A queued row nobody announced is marked
refused ("not handed to this daemon"). A `createdAt` more than a minute
ahead counts as expired, at the door too. If the bootstrap's PocketBase
superuser can be used simply, `device_commands` also loses its public
rules. The docs say that the message board works on PocketBase.

**B2:** a door that cannot open is a problem entry and a notice only when
this Mac has a link or a link was asked for; else one log line. **B3:**
accepted (corrected by the second docs pass, after the code: a PocketBase tab
opens one stream to the board's server, `/api/peers/live`, next to the browser's
own connection to PocketBase, so it holds two; a Firestore tab holds one in
all, the peers feed riding on `/api/store/live`); documented. **B4, B5:** the two texts are corrected.

### The guard against A1, corrected (after the checking session's caution)

"Refuse when the target holds a row newer than the newest incoming row" is
dropped: notes, reminders and Briefing runs carry no `updatedAt`, so a week
of notes would not trip it. The guard does not rest on row times, and not
on one local file a restored folder could lose:

- **Each store carries its own record.** `meta/port` says when and from
  where it was filled (`{ from: 'flat' | 'switch' | 'new', at, fromStore? }`;
  PocketBase gets the same row in its `meta`). `meta/left` says it was left:
  `{ at, to: <store identity> }`, written by `--go` into the store it leaves
  (the one thing a move writes there), and removed from a store when a move
  arrives in it.
- **A store that carries `meta/left` is not a store to move from, and not a
  store to work in.** `--go` refuses to export from it ("this Mac left this
  store on <date>"), shows the store lines to put back, and does nothing;
  `--go --carry-this-store` is the deliberate way and asks again. A daemon
  that starts on a store carrying `meta/left` writes nothing into it (the
  copy gate holds, for the board and the CLIs too), holds the problem
  `store:left`, and says the same two ways out. This catches the accident
  at the first start, before anything diverges.
- **Counts, as a second net.** When an exact import in `--go` would remove
  more rows than it adds or replaces in a collection that is not empty on
  the incoming side, it stops, says the numbers per collection, and goes on
  only when the person confirms (it runs in the foreground).
- The take-over from a linked old master gets neither: there the new
  master's rows are expected to be older, and its waiting writes are applied
  after the import.

**A clock that is wrong.** A time from another Mac that is more than five
minutes ahead is not taken. The Mac that refuses it holds one problem entry
that names the other Mac ("its clock is ahead; its choices are not taken
here until the clocks agree"), and the docs say what to do (set the clock;
save the choice again).

## 24. Round 15's fixes as built, all but the store switch (2026-11-30)

763 tests in `src/`, 65 in `web/`, `next build` clean. No daemon was run.

- **Notes waiting for the old master** (`src/lib/peer/person-queue.ts`): a
  device that becomes the master applies its waiting `person.write` calls to
  its own store, oldest first, after the take-over ended; a device that is
  not the master moves them to the new master's queue under their original
  times (only when the new master is linked; else they stay); `not_master`
  is never final for a `person.write` (re-address, apply, or keep and try
  again after the retry delay); unlinking keeps waiting `person.write`
  calls; the board queues instead of showing an error.
- **The copy gate:** on Firestore, no `store-copy.json` means one read of
  the part's `meta/port` per process (there → open; missing or unreadable →
  held, looked at again after ten seconds). A held write **throws** in every
  process but the daemon, on both providers. `ks-flow backup` and the
  writing `ks-flow briefing` commands check the gate first. Every board
  write route answers 409 under it (pinned by `web/test/gate-routes.test.ts`).
- **The mark:** `markedFrom` is recorded in `meta/port` and once in the old
  `meta/settings`; `unmark` puts both numbers back and writes `unmarkedAt`
  and `unmarkedBy`; no daemon marks an old layout that carries
  `unmarkedAt`; `ks-flow port-store mark [--yes]` marks by hand (not on a
  part a store switch filled).
- **Commands run only when handed over:** announced through the door or by
  a `Commands` event that names the uid (events written while the daemon was
  down are read at start). An unannounced queued row is refused ten seconds
  after its `createdAt`. A `createdAt` more than a minute ahead is expired,
  at the door too. Announcements are kept in memory: a command that came
  through the door and was not yet run when the daemon restarts is refused
  at the next start, and the asker posts it again. Accepted.
- **PocketBase's `device_commands` stays public:** nothing in the daemon or
  the board authenticates as the superuser, and the browser reads that
  collection directly, so locking it needs a board route and credentials
  handling. Not done; the announce rule is what protects it.
- Rows an exact import removes are first written to
  `port/removed-<time>.json`; when that file cannot be written, nothing is
  removed.
- A closed door is a problem entry only with a link or after a link request;
  the two texts (B4, B5) are corrected; `bin/ks-flow`'s usage text too.
- Found and fixed on the way: on PocketBase the gate refused some reads
  during a copy (`daily get`).

## 25. The store move as built (2026-11-30): one command per Mac

782 tests in `src/`, 67 in `web/`, 162 of 163 in `plugins/ks/scripts` (the one
old shim test), `next build` clean. No daemon was started or stopped, and
`bootstrap.sh` was never run as a whole. This replaces sections 20 and 21's
automatic switch, and section 23 part 1 item 3 (there is no hand-over window
any more: ks-flow is stopped while a Mac moves).

- **The daemon never moves a Mac.** Gone from `daemon.ts`: `checkStoreChoice`,
  `arriveSwitch`, the `.env` watcher, the `store` job, the restart for a
  switch (pinned by a source test). It still: reconciles the shared `store`
  choice; publishes `store: { kind, project?, state: 'on' | 'other' }` in
  its record; holds the quiet problem `store:choice` while its store is not
  the choice; and checks at start whether its store carries `meta/left`.
- **`ks-flow store-switch --go [--yes] [--carry-this-store]`**
  (`src/lib/store-switch.ts`), seven steps printed as they run: can it;
  probe the target with one read; stop ks-flow and check it stopped; export
  `--own`; write `store-switch.json` (`moving`), hold the gate, keep
  `.env.before-switch`, rewrite only the store lines (fsynced; a symlinked
  `.env` is refused); import itself with `exact`, read back, write the
  target's `meta/port { from: 'switch', at, fromStore }`, remove the
  target's `meta/left`, write `meta/left { at, to }` into the store just
  left; `done`, start ks-flow. A failure from step 5 on puts the store lines
  back, removes the `meta/left` it wrote, starts on the old store and says
  what failed. *Replaced by section 30: no `--yes` (a terminal is needed); the
  lock from step 3, which closes the gate before the export; the journal
  `store-switch.json` v2; the one undo (a failure from step 3 on, and
  SIGINT, SIGTERM, SIGHUP); after a kill the way on is `--back`.*
- **Guards:** a store that carries `meta/left` is refused as a source (the
  store lines to put back are printed); `--carry-this-store` asks for a
  typed yes at a terminal and is refused without one; the counts guard runs
  right after the export, before anything is changed, and again before the
  import. *Section 30: the counts guard also counts rows newer in the target,
  and the target's `meta/port.fromStore` is read too.*
- **A daemon that starts on a store it left** writes nothing, holds the gate
  with its own sentence (`store-copy.json` carries `sentence` and `left`),
  raises `store:left` with a notice, looks again every minute, and keeps its
  door, links and jobs closed until it is put right. *Section 29: whichever
  daemon run finds the store clear opens the hold; the running store is what
  `.env` names.*
- **`--back`** is a move the other way after a finished move, and then sets
  the shared choice to that store with a new `at`. For a `moving` or `failed`
  record it only cleans up (store lines back, gate open, the `meta/left` that
  move wrote taken out, ks-flow started) and does not touch the shared choice
  (corrected by the second docs pass, after the code). *Replaced by section 30: `--back` needs a terminal; a move cut off is cleaned up by `--back` or a new `--go`.*
  **`--status [--json]`**. The last three `port/switch-*` bundles are kept.
- **`meta/port` and `meta/left` on both store kinds** (`getMeta`, `setMeta`,
  `deleteMeta` on every provider; PocketBase keeps them as `meta` rows).
- **`.env` wins for the store names** (`DB_PROVIDER`, `FIRESTORE_MODE`,
  `FIREBASE_PROJECT_ID`, `FIRESTORE_ROOT` and their
  `CLAUDE_PLUGIN_OPTION_…` forms): in `src/lib/envfile.ts`, the board's
  twin `web/lib/envfile.ts`, and a marked block in `scripts/bootstrap.sh`
  (tested by running only that block under a bare environment). Every other
  key keeps "the environment wins". `restart.ts` no longer scrubs anything.
  *Replaced by sections 30 and 31: the key file's name is pinned too; one rule
  in four readers (`ks-config.sh` is the fourth); an empty provider line is
  no line.*
- **Times from another Mac** (`lib/linked-time.ts`): parsed as times; one
  that cannot be read, or is more than five minutes ahead, is not taken, and
  the problem `clock:<deviceId>` names that Mac. *Replaced by section 30: the
  clocks are compared at the `hello`, in both directions, with a sentence that
  blames nobody, and nothing time-stamped from that Mac is taken while it is
  open; a time is no longer compared with this Mac's clock.*
- **Board and doctor:** Settings → Store asks once when a choice is saved
  and shows, per Mac, "on <store>" or "on <Y>; the choice is <X>. Run on
  that Mac: ks-flow store-switch --go"; the doctor's `ks-flow:store` warns
  off the choice and is an error for a left store; `ks-setup store` says
  "Change it on the board, Settings → Store, then run ks-flow store-switch
  --go on each Mac."
- Designer's answers to what the slice asked, all accepted as built:
  1. Writes that sit in the Firestore outbox when a move fails were written
     by the move itself (step 1 refuses a non-empty outbox): they are moved
     into the bundle (`outbox-not-sent/`) and never sent. *Replaced by section 30:
     the move never writes through the outbox, and there is no
     `outbox-not-sent/`.*
  2. A move from one Firestore project to another opens a second app for
     the other project; a normal daemon is as before.
  3. Moving to PocketBase when its program is not on the Mac is refused at
     the probe and says where to get it; nothing is downloaded by the move.
  4. With `--carry-this-store`, one typed yes covers both questions.
  5. The doctor's left-store result is an error (it exits non-zero).
  6. `--back` after a finished move needs this Mac to run on that move's
     target; otherwise it points at `--go`.
- **Not tried from here:** the real stop and start (launchd, bootstrap
  rendering the plist from the new `.env`), a real Firestore (the probe's
  time limit, the import, `meta/left`), the PocketBase server started by the
  move, a daemon starting on a left store on a real Mac, `clock:` entries
  between two Macs. *See the State block at the top for the list as it stands.*

### For the docs pass: what is false now, in short

- Everything that says a Mac follows the store choice by itself: the
  README's "The store switch" section, the jobs table's `store` row, the
  files table (`store-switch.json` is written by the move: `moving`, `done`,
  `failed`; `store-copy.json` also carries a left store's sentence;
  `.env.before-switch`; `port/` keeps three bundles and may hold
  `outbox-not-sent/`), the Errors table (`store:switch` is gone; add
  `store:choice`, `store:left`, `clock:<id>`), the commands table (`--go`,
  `--back`, `--status`), "Updating from 0.9", "Not tried yet", `CLAUDE.md`'s
  store-switch sentences, the setup skill, `plugins/ks/scripts/README.md`
  (`ks-flow:store`, `ks-setup store`), RELEASES.
- "A plugin setting `db_provider` wins over `.env`": for the store names a
  line in `.env` wins.
- Where `exact` is used: the move (`--go`, `--back`) and a take-over from a
  linked old master. *Section 29: also `recopy`; a take-over only from a
  complete set, else `add`.*
- From section 24: waiting notes on a master change; `not_master` is not
  final; unlinking keeps waiting notes; the copy gate with no file on
  Firestore; held writes fail loudly; `unmark` puts both numbers back and
  `mark` exists; commands run only when handed over (and the message board
  works on PocketBase); a command not yet run at a daemon restart is
  refused; a future `createdAt` is expired; `door:open` only with a link;
  `removed-<time>.json`; `device-run` on the own Mac needs the daemon to
  read its event.
- From section 23 part 2a: items 3 to 12 and the smaller ones.
- A wrong clock: what the person sees and does.

## 26. Review round 16 (the checking session, 2026-11-30)

Checked from the frozen snapshot of everything after `6463071`. Its own run:
`src` 763 pass (the real-PocketBase cases skip under a throwaway home), `web`
67, `plugins/ks/scripts` 162 of 163; shell syntax clean; no daemon started.

Part 1 (the tests, the note queue, the announce rule, the gate): found
right as read (`person-queue.ts`, `device-commands.ts`, the gate in
`outbox.ts` and `copy-gate.ts`; `ks-flow backup` and the writing
`ks-flow briefing` commands check the gate first, through
`providerCopyHold`). Three low points, each accepted:

1. On PocketBase a command row stays editable by any local process between
   its announcement and its run (a command waiting behind a long one).
   Decision: an announcement is the uid **with a digest of the command and
   its arguments**; a row that no longer matches is refused.
2. After a take-over ends, the board's person-level writes are open at once
   but the notes that waited are applied up to 15 s later, so a note edited
   in those seconds is overwritten by the older waiting write. Decision: the
   take-over is not `done` until the waiting notes are applied (the same
   gate holds until then).
3. `adopt` gives a moved call a new file name; a stop between `adopt` and
   `remove` leaves it in both folders and it is adopted twice (the result is
   still right). Decision: a call whose `id` is already in the master's
   folder is skipped.

Part 2 (the move end to end, `.env` wins, the clocks, the docs) is still to
come; the fixes wait for it.

## 27. Back to 0.9 after a branch trial (designer, 2026-11-30)

Raised by a side note: the first-start copy runs once per Mac. A branch build
copies but never marks, so a Mac can go back to 0.9 after a trial; what 0.9
writes then (notes, reminders, Briefing, the backup index) stays in the old
layout. At the real update the part already has `meta/port`, so the release
build skips the copy, marks, and works from the trial's stale copy. Nothing
says so.

**For the owner's trial now, no code:** run the trial in its own part, with
`FIRESTORE_ROOT=ksFlowTrial` in the data folder's `.env` (for the store
names a line there wins). Remove the line before going back to 0.9 or
updating for real: the real start then finds `ksFlowDevices/<id>` empty and
copies fresh. The README's "Updating from 0.9" step 1 says this.

**The net, to build with round 16's part 2:**

- At every start on Firestore (in `storeReady`, after the part's `meta/port`
  is found and before the mark or any write), the daemon reads the old
  layout's `devices/<self>.lastSeenAt` (0.9's heartbeat, every minute). When
  it is more than two minutes after `meta/port.at`, this Mac ran 0.9 after
  its copy. Then the daemon writes nothing and does not mark, holds the gate
  with its own sentence ("This Mac ran ks-flow 0.9 after its data was copied
  on <date>. What 0.9 wrote since is not here yet. Run: ks-flow port-store
  recopy"), and raises `store:recopy` with a notice.
- `ks-flow port-store recopy [--yes]`, in the foreground with ks-flow
  stopped (as `--go` does): it runs the first-start copy again from the old
  layout into the part, with the old layout's rows winning (the copy's own
  rules for who takes what; `exact` for the collections it brings, the three
  guards, `removed-<time>.json`), shows what it would add, replace and remove
  per collection and asks for a typed yes; then it writes `meta/port.at`
  anew (`recopiedAt`) and starts ks-flow. The rows the trial wrote into the
  part and the old layout does not hold are in the removed file.
- A part that a store move filled (`from: 'switch'`) is not checked: that
  Mac's old home is not the old layout.
- Tests: a part copied, then a newer flat `lastSeenAt` → held, no mark,
  nothing written; `recopy` brings 0.9's later notes, saves the trial's
  rows to the removed file, and the next start runs normally; no false hold
  when the flat heartbeat is older than the copy.

## 28. ks-works and the shared database (checked 2026-11-30)

The owner asked for ks-works' code to be checked ("I am not sure; check its
code"). Read-only check of `~/git/ks-works` at `86ed592` (the same commit as
its GitHub `main`): its only Firestore access is `src/server/lib/firestore.ts`,
one collection, `slack_user_tokens` (a document per Slack user: read and
write). It reads no ks-flow collection, no `meta/settings`, and nothing
under `ksFlowDevices`. ks-flow 0.10 never reads or writes
`slack_user_tokens` (the first-start copy test keeps a document there and
asserts it lands in no part). So the new layout and the mark do not touch
ks-works, and the name `ksFlowDevices` does not collide. Rules: unchanged
(deny-all; both apps use only the Admin SDK).

### Round 16, part 2, first finding (read by the checking session)

**Medium: the documented way out of a left store answers "Nothing to do".**
`ks-flow store-switch` takes "the store this Mac runs on" from `device.json`
first. A daemon held on a left store never rewrites `device.json` (it holds
before that write), so after "moved A → B, then `.env` went back to A" the
file still says B: `--go --carry-this-store` sees "already on B" and exits
0, and `--status` says "runs on B" while it recommends that command. The
other way out (put B's lines back, restart) works. The tests set `running`
by hand, so how the CLI picks it was never tested.

Decision:

- **The CLI takes the running store from this process's config** (the data
  folder's `.env`, which wins for the store names): one place names the
  store, for the CLI as for the daemon. `device.json`'s `store` is for
  display only.
- The held daemon writes `device.json`'s `store` before it starts holding
  (the store it started on, with `held: 'left'`), so the board and the
  doctor show the same thing.
- A CLI test that builds `running` the way `src/store-switch.ts` does, for
  the left-store case end to end (`--status`, `--go` refused,
  `--go --carry-this-store`).

### Round 16 part 1 as built (2026-11-30)

800 tests in `src/`, 67 in `web/`. No daemon was run.

- An announcement is a uid with `commandDigest(doc)` (sha256 of the command
  and its arguments, keys sorted); a queued row whose digest no longer
  matches is refused ("changed after it was handed over: post it again").
  The `Commands` event is `{ kind, uid, digest, ts }`; one without a digest
  announces nothing.
- The take-over applies the waiting notes before it is `done`
  (`PersonQueueKeeper.applyOwn`, one serialized code path). When a note
  cannot be written it stays `taking` with `rowsDone: true` in
  `master-takeover.json`, so a retry or a restart does not import again (a
  second exact import would remove the notes already written).
- `adopt` skips a call that is already in the target folder with the same
  `id`, `op` and `args`.

**An edge the slice named, decided by the designer:** a device whose own
take-over never finished does not hold a complete set, and an exact import
from it would remove rows on the new master. So `person.export` says
whether the exporter's set is complete (`complete: true` when it was the
master from the start or its own take-over reached `rowsDone`); **when it is
not complete, the new master merges instead of using `exact`** (it adds what
it lacks and removes nothing). The same when the master changes again while
a take-over is still `taking`.

### Round 16, part 2a (docs against code, and two code points)

Of the 13 earlier doc mismatches 11 are fixed and two are fixed but not
whole. New, with the decision on each:

1. **Code: after the store lines are put back, the gate stays shut on
   PocketBase.** A held daemon writes `store-copy.json` as `copying` with
   the left sentence; only the same daemon run sets it back to `done`. The
   daemon that starts after the restart, on the right store, never touches
   the file, and on PocketBase nothing else does. Decision: a daemon that
   passes the left-store check clear writes `done` whenever the file
   carries a hold of that kind (left, and the new recopy hold), on both
   store kinds; a `copying` that belongs to a first-start copy or a running
   move is not cleared by it. The decision lives in a lib function with a
   test. (Handed to the slice in work.)
2. **Code: `ks-flow migrate-store --write` is held by the gate for ever** on
   a Mac whose part has no `meta/port`. Decision: **retired.** Its job is
   `ks-flow store-switch --go` now; the command says so and exits 2.
   (Handed to the slice in work.)
3. The by-hand recipe (stop; point `.env` at the new store; `port-store
   import`; start) stops at its own import on Firestore, which refuses a
   part with no `meta/port`. Docs: the way to move a Mac is `--go`; the
   by-hand recipe is for a Mac set up again or a Mac that is gone, and for
   Firestore it starts ks-flow once on the new store first.
4. "Only the daemon's own writes are not held": a running `store-switch`
   is not held either.
5. The clock rule: each of the three times is judged by itself; a choice
   from that Mac with a good time is still taken while `clock:<id>` is open.
6. Settings → Store can also show "not known yet".
7. Files table: `port/` is also written by the daemon (a take-over's
   `removed-<time>.json`).
8. The old layout is also read by a take-over's case 2, by `port-store
   mark`, by the mark and its retry (and now by the recopy check and
   `recopy`).
9. RELEASES, the counts question: "more rows than it adds or replaces".
10. `CLAUDE.md`: with no `firestore_root` line in `.env`, an environment
    value is still used.
11. "Not tried yet": for a daemon on a left store only `leftCheck` is
    tested (the loop, the notice, the closed door and going on are in
    `daemon.ts`, which no test runs); the same for `store:choice` and
    raising `clock:<id>`. Run by no test and missing from the list: the
    real dependencies in `src/store-switch.ts` (open, stop, start),
    `bin/ks-flow` itself, the board's pages, `bootstrap.sh` as a whole.
12. `bin/ks-flow`'s comment names one trigger of the daemon's own update;
    there are two.

All but 1 and 2 go to the docs pass.

### Round 16, part 2b (the move end to end)

The move is right when its own catch blocks run. It is not safe against a
hard kill, and nothing keeps ks-flow stopped while it runs. Findings:

1. **High.** A kill after step 5 (Ctrl-C, a closed terminal, a tool's time
   limit: the CLI has no signal handler, and `--yes` runs without a
   terminal) leaves `.env` on the new store and the newest data in the old
   one. The daemon never reads `store-switch.json`; the next start is
   automatic (a session start runs bootstrap). On a Firestore target it then
   runs the first-start copy into the half-filled part and marks the old
   layout; on PocketBase it runs and writes while the gate says `copying`.
   `--back` then puts the lines back without asking where the Mac ran
   since.
2. **High to medium.** No lock. "Stopped" is checked once; the daemon can
   come back (a session start, an update in flight, `ks-flow start` in
   another terminal) and a CLI can write to the old store after the export.
   The gate closes only at step 5. Two `--go` at once both pass.
3. The gate left at `copying` on PocketBase has two more ways in (kills).
4. The outbox: on failure every waiting file is set aside as "the move's",
   a person's write among them; on success an entry can stay for ever; an
   entry carries no project.
5. `meta/left` on the way back: four holes (a kill between the note and its
   record; a start that fails; a carried note overwritten then deleted; the
   target's note deleted and not put back).
6. Ctrl-C at a prompt leaves ks-flow stopped without a word.
7. The move's own PocketBase server can run with old migrations (no
   `device_commands`), and the move then backs out every time.
8. The record-in-the-store guard is weak for PocketBase (a restored folder
   has no note); the target's `meta/port.fromStore` is not consulted; the
   counts guard counts only removes; replaced rows are not kept.
9. Clocks: times are still compared as text in `port-store.ts`; a Mac whose
   own clock is behind blames the Macs that are right.
10. Low: credentials are not among the pinned names; three `.env` readers
    differ (first line or last line, `export`, a value like `Firestore`);
    bootstrap appends without a newline check; `ks-setup store` writes plain
    lines while an option-form line wins; `--back` writes the shared choice
    after the start.

### The designer's decisions on part 2b: the move is rebuilt around a lock and a journal

**One lock, which everything respects.** `<dataDir>/store-move.lock`,
created with exclusive create at the start of step 3 (`{ pid, at, from, to
}`) and removed only when the move ended (done, undone, or cleaned up by
`--back`). While it exists:

- the **daemon**, at the very start of `storeReady`, writes nothing, opens
  no door, raises `store:moving` with a notice ("A store move is running, or
  stopped half way, on this Mac. If no move is running, run: ks-flow
  store-switch --back") and looks again every 30 seconds;
- the **board** answers 409 and every **CLI** refuses to write, with that
  sentence (the copy gate reads the lock; the move no longer writes
  `store-copy.json`);
- a second `--go` refuses.
So it does not matter who starts the daemon during a move, or after a kill.

**A journal, written before each act.** `store-switch.json` records each
sub-step before it is done (`envRewritten`, `importStarted`, `importDone`,
`targetPortWritten`, `sourceLeftWritten` with the note it replaced,
`targetLeftRemoved` with the note it removed, `choiceWritten`, `started`).
Undo and `--back` read the journal and reverse exactly what it lists.

**After a kill there is one way on: back.** `--back` (and a new `--go`,
which runs the same clean-up first) puts the store lines back to the store
the Mac left, restores or removes the notes the journal names, removes the
lock, and starts ks-flow. That is always right, because while the lock
exists nothing but the move wrote anywhere: the old store still holds the
newest rows. The half-filled target is left; the next move fills it exactly.

**Other decisions.**

- The gate closes at step 3, with the lock, before the export.
- SIGINT, SIGTERM and SIGHUP run the same undo, also at a prompt.
- **`--go` and `--back` need a terminal. `--yes` is removed for them**: a
  move must not run under a tool's time limit. `--status` needs none.
- The move's own writes do not go through the outbox (a write that fails,
  fails); nothing is set aside. The outbox is checked for being empty in
  step 1 and again after the lock. An outbox entry carries the identity of
  its store; the flusher moves one that names another store to `failed/`.
- The move refreshes PocketBase's migrations from the plugin before it
  starts its own server, and the probe reads every collection the plan
  reads.
- The guard also reads the target's `meta/port.fromStore`: a target that was
  filled by a move from this very source, while this source carries no
  `meta/left`, is the left-store case too (a restored data folder). The
  counts question also counts rows where the target's is newer than the
  incoming one, and the file kept before an exact import holds the replaced
  rows as well as the removed ones.
- `--back` writes the shared choice before the start, in the journal.
- **Clocks.** `hello` carries the door's time; a follower that sees more
  than five minutes between the two clocks raises `clock:<deviceId>` on its
  side, and the wording blames nobody ("This Mac's clock and <name>'s differ
  by more than five minutes. Check the date and time on both."). While it is
  open, no time from that Mac is taken. `port-store.ts` compares times as
  times.
- **The pinned names** gain `FIRESTORE_CREDENTIALS` and its option form. The
  rule "the first line of a key counts; `export` is ignored; the value is
  trimmed and lower-cased for the provider; anything but `pocketbase` or
  `firestore` is refused with a sentence" is the same in `envfile.ts`, the
  board's twin, bootstrap's block and `envval`, and `ks-config.sh`.
  Bootstrap ends the file with a newline before it appends. `ks-setup
  store` rewrites both forms of a line.

**Until this is built and round 17 has checked it, `ks-flow store-switch
--go` is not to be run on real data.** The README says so.

## 29. As built: the left-store way out, `recopy`, the complete-set rule (2026-11-30)

817 tests in `src/`, 68 in `web/`, 162 of 163 in `plugins/ks/scripts`. No
daemon was run.

- **The running store is what `.env` names** (`runningPlace(cfg)`, used by
  the CLI and the daemon). `device.json`'s `store` is display only and
  carries `held: 'left' | 'recopy'` when the daemon holds; the held daemon
  writes it before it holds. The board's line and the doctor agree with it.
- **A hold is opened by whichever daemon run finds the store clear**
  (`staleCheckHold` / `openCheckHold` in `copy-gate.ts`), on both store
  kinds; a `copying` of a first-start copy or a move is not opened by it.
- **`ks-flow migrate-store` is retired** (the script is deleted; the command
  says to use Settings → Store and `ks-flow store-switch --go`).
- **The complete-set rule:** `person.export` says `complete` on every page;
  a take-over from an old master whose set is not complete (or that sends no
  `complete`) uses the import mode **`add`** (only rows the target lacks;
  nothing replaced, nothing removed) and records `merged: true`. A Mac whose
  own take-over was left before its rows were in is marked `incomplete` in
  `master-takeover.json`, stays so through later states, passes on only
  `add` take-overs, and is cleared by an exact take-over that ends `done`.
  Accepted by the designer, with its cost: a note deleted on a Mac marked
  incomplete can come back on the next master.
- **Back to 0.9 after the copy** (`src/lib/recopy.ts`): proof that 0.9 ran
  is the old layout's `devices/<self>.lastSeenAt` (only 0.9's daemon wrote
  it, every 60 s) more than two minutes after `meta/port.recopiedAt` or
  `.at`. Then the daemon holds (`store:recopy`, a notice, `store-copy.json`
  with the sentence). `ks-flow port-store recopy [--yes]` runs the same
  copier as the first-start copy (`copyPass`) in exact mode, shows the
  numbers, asks for a typed yes when rows would be removed, writes
  `recopiedAt`, and says to start ks-flow (it does not start it). Order in
  `storeReady`: the left-store check, the recopy check, the first copy and
  the mark.
- `exact` is reached from three places: the move, a take-over from a linked
  old master whose set is complete, and `recopy`.

## 30. The move rebuilt around a lock and a journal, as built (2026-11-30)

903 tests in `src/`, 71 in `web/`, 165 of 166 in `plugins/ks/scripts` (the one
old shim test), `next build` clean, shell syntax clean on `bin/ks-flow`,
`bootstrap.sh`, `ks-setup`, `ks-config.sh`. No daemon was started or stopped;
bootstrap was never run as a whole. This replaces what section 25 says about
the gate, the undo, `--yes` and the outbox.

- **The lock** `store-move.lock` (`src/lib/move-lock.ts`), taken at the start
  of step 3. While it exists the daemon holds before anything opens
  (`holdOnMoveLock`, `store:moving`, a notice, every 30 s), the gate refuses
  every write of the board and the CLIs with that sentence, and a second
  move refuses. The move no longer writes `store-copy.json`.
- **The journal** `store-switch.json` v2 (`src/lib/move-journal.ts`):
  `{ v: 2, state: 'moving' | 'done' | 'failed' | 'undone', pid, at, from,
  fromStore, to, toStore, back?, bundle, acts: [{ act, state: 'about' |
  'done', at, data? }] }`, each write fsynced. `undoFromJournal` is the only
  undo: the failure path, SIGINT / SIGTERM / SIGHUP, `--back`, and a `--go`
  that finds a move that stopped half way (it cleans up and says to run
  `--go` again).
- **`--go` and `--back` need a terminal; `--yes` is gone for them.**
- The move writes straight to the target, never through the outbox; outbox
  entries carry their store and one of another store goes to `failed/`.
- The move refreshes PocketBase's migrations before its own server; the
  probe reads every collection the move reads.
- Guards: a target whose `meta/port.fromStore` names this very source, with
  no `meta/left` here, is the left-store case; the counts question also
  counts rows that are newer in the target; `port/removed-<time>.json` holds
  `{ removed, replaced }` and is written before any write, for the move, a
  complete take-over and `recopy`.
- Clocks: `hello` carries `now`; more than five minutes apart raises
  `clock:<deviceId>` on the follower, in both directions ("This Mac's clock
  and <name>'s differ by more than five minutes. Check the date and time on
  both."); no time-stamped choice is taken from that Mac while it is open.
  `port-store.ts` compares times as times.
- One rule for reading `.env` in all four readers (`src/lib/envfile.ts`,
  `web/lib/envfile.ts`, bootstrap's `store-env` block with `envval`,
  `ks-config.sh`), pinned by one table, `src/lib/env-cases.json`. The key
  file's name is among the pinned names. `ks-setup store` rewrites both
  forms of a line. Bootstrap ends the file with a newline before it appends.
- Tests kill the move at every journal act (in process, and with a real
  child process and SIGKILL, SIGINT, SIGTERM; ten runs, not flaky), and
  check `--back` restores everything.

**Left open by the slice, for the designer:**

1. A Firestore write that timed out can still land after the undo looked;
   the old store then carries a `meta/left` and the daemon holds with
   `store:left`. Safe, confusing. Accepted; the docs say so.
2. The undo of `targetPortWritten` puts back the target's earlier
   `meta/port`. Confirmed.
3. **An empty `DB_PROVIDER=` line is refused; before it meant "not set".
   To change:** an empty value counts as no line. (Decided and built:
   section 31.)
4. The lock is made with a temp file and a hard link (as exclusive as `wx`,
   never without content). Accepted.
5. After a finished move the daemon waits up to 30 s (the lock goes after
   the start). Accepted.
6. An outbox entry with no store is sent only when no lock exists and its
   time is not before the last move's. Accepted.
7. **Bootstrap appending the PocketBase admin lines to `.env` during a move
   can race the move's rewrite.** Open: bootstrap was not to be edited for
   the lock. To decide. (Decided and built: section 31.)
8. A lock whose pid was reused by another `store-switch` process counts as
   running; the person deletes the lock by hand. To document.

## 31. Two points left by section 30, decided (designer, 2026-11-30)

Section 30's "Left open" items 3 and 7. Both are small; one code slice builds
them, and docs pass 3 describes them as decided here.

### An empty provider line is no line

Before round 16 an empty `DB_PROVIDER=` meant "not set". Section 30's one rule
made it a refused line. Decision:

- **For the provider's two names only** (`DB_PROVIDER`,
  `CLAUDE_PLUGIN_OPTION_db_provider`): a line whose value is empty by the rule
  (nothing after `=`, only spaces, only a comment, or empty quotes) **is no
  line**. It is not refused, it does not make the pair win over the
  environment, and the key reads as absent.
- **The first line of a key still decides.** When the first line of a provider
  name is empty, the key has no line: a later line of the same key does not
  count. (`DB_PROVIDER=` followed by `DB_PROVIDER=firestore` reads as no
  `DB_PROVIDER` line.)
- The pair rule is unchanged: with an empty `DB_PROVIDER=` and a
  `CLAUDE_PLUGIN_OPTION_db_provider=firestore` line, the option line makes the
  pair win and the plain name is dropped from the environment.
- **Every other store name keeps today's reading**: an empty
  `FIRESTORE_MODE=`, `FIREBASE_PROJECT_ID=`, `FIRESTORE_ROOT=` or
  `FIRESTORE_CREDENTIALS=` line is a line with an empty value, and it makes
  its pair win (a move to Firestore without a project writes such a line on
  purpose).
- The same in all four readers (`src/lib/envfile.ts`, `web/lib/envfile.ts`,
  bootstrap's `store-env` block, `ks-config.sh`), pinned by
  `src/lib/env-cases.json`: the case "an empty provider is refused too"
  becomes "an empty provider is no line" (`want` null, `refused` null), with
  new cases for only spaces, only a comment, empty quotes, the empty first
  line followed by a second line, and the empty plain line beside a filled
  option line.

### Bootstrap and a move's rewrite of `.env`

Bootstrap appends the two PocketBase admin lines to `.env` when the store is
PocketBase and no password line is there. The move rewrites `.env` whole (a
temp file, fsync, a rename: `writeKeepingMode`). What can go wrong when both
run: the move reads the file, bootstrap appends, the move's rename replaces
the file, and the two admin lines are gone; or bootstrap's append lands on
the file the rename just replaced. In neither case is a store line broken or
half written, because the move never writes in place. The loss repairs
itself: the next bootstrap finds no password line, makes a new password,
appends it and sets it on the superuser (`superuser upsert`).

Decision:

- **While `store-move.lock` exists, bootstrap leaves the PocketBase store
  alone**: it does not refresh `pb_migrations`, download the binary, append to
  `.env` or run `superuser upsert`, and says one line on stderr ("[ks-flow] a
  store move is running, or stopped half way, on this Mac: the store is not
  set up now. If no move is running, run: ks-flow store-switch --back"). The
  rest of bootstrap runs as before; the daemon it starts holds on the lock by
  itself. This also keeps bootstrap from replacing the migrations folder
  under the move's own PocketBase server.
- The check is a function in the `store-env` block (so
  `bootstrap-store-env.test.ts` runs it), read immediately before the
  PocketBase block.
- **Accepted:** the few milliseconds between that check and the append, when
  a move takes the lock in between. The worst outcome is the one above (the
  admin lines lost, made again by the next bootstrap).

### Section 31 as built, and docs pass 3 (2026-11-30)

Run by the designer after both: 913 tests in `src/` (all pass), 72 in `web/`
(all pass), 166 of 167 in `plugins/ks/scripts` (the one old shim test); the
type checks of all three clean; shell syntax clean on `bin/ks-flow`,
`bootstrap.sh`, `ks-setup`, `ks-config.sh`. No daemon was started; bootstrap
was never run as a whole.

- **The empty provider line**: built in all four readers as decided. An empty
  first provider line is remembered as the key's first line (a later line of
  the key is skipped) but the key is not stored. `ks-config.sh` gained
  `ksc_env_value`, split out of `ksc_env_first`. `env-cases.json` has the new
  cases; every reader's table test runs them.
- **Bootstrap under the lock**: `store_move_lock_exists` in the `store-env`
  block; the PocketBase block sits between the new markers `# >>> pb-setup`
  and `# <<< pb-setup`, and the test runs that block through bash with a stub
  `pocketbase` in a throwaway folder (with the lock: `.env` byte for byte the
  same, migrations untouched, the one line on stderr; without: the admin
  lines appended, `superuser upsert` called). The line is printed only when
  the store is PocketBase (on Firestore there is nothing to skip). Not run by
  a test: the block without a lock and without a binary (it would download).
- **Docs pass 3** brought the README, `CLAUDE.md`, the release notes, the two
  skills, the scripts README, the master's instructions and README,
  `briefing.md`, the State block above and the design file's last section in
  line with sections 26 to 31.

**What the docs pass found in the code that the spec said otherwise; the code
stands in each:**

1. **The clocks.** Section 28's part 2a item 5 (a choice with a good time is
   still taken from a Mac while its `clock:<id>` is open) is replaced by
   section 30: while it is open, that Mac's whole shared-settings document is
   not taken (`reconcileLinks`). "Each time judged by itself" holds only for a
   time that cannot be read.
2. **When a clock problem closes.** The two clocks are compared once per
   connection (`afterOnline`), and the daemon closes its `clock:*` entries at
   start. So after the clock is set right, the problem stays until the two
   daemons connect again; the README says `ks-flow restart` does it. Accepted
   for now; a limit to name to round 17.
3. **`recopy` and `--yes`.** At a terminal with `--yes` it asks only when rows
   would be removed; without a terminal it goes on only when it would remove
   nothing. (Section 27 said it always asks.)
4. **`store:moving`**: the daemon's sentence also says when the move started
   and whether its process still runs.
5. **SIGHUP** is handled like SIGINT and SIGTERM but no test sends it; the
   kill tests send SIGKILL, SIGINT and SIGTERM. "Not tried yet" says so.
6. The doctor's `ks-flow:store` is also an error for a provider line that
   names no store.

## 32. Review round 17 (the checking session, 2026-11-30)

Checked from the frozen snapshot of everything after `6463071` (spec sections
26 to 31 built, docs pass 3). Its own run: `src` 890 pass (the 23 fewer are the
real-PocketBase cases, not registered under a throwaway home), `web` 72,
`plugins/ks/scripts` 166 of 167; the child kill tests ran (SIGINT and SIGTERM
five times each, SIGKILL four times); shell syntax clean; no daemon started.

### Partial report 1, and the designer's decisions

1. **Medium to high, confirmed by a run: after a hard kill, the clean-up
   cannot undo the move's notes in a Firestore store.** The clean-up (`--back`,
   or a `--go` that finds a move that stopped half way) runs in a new process.
   `moveBlock` passes only for the process that took the lock (`owned`, filled
   only by `takeLock`), and `cleanUp` never takes it, so `directWrites`
   refuses every `setMeta` / `deleteMeta` of the undo with the lock's own
   sentence. The undo ends not ok, the lock stays, and every later `--back`
   fails the same way; the only way out is deleting the lock by hand. The kill
   tests pass because the child's stores are files and the PocketBase side is
   opened without the gate.

   **Decision: the clean-up takes the lock over before it undoes.**
   - `takeOverLock(dataDir, expected)` in `move-lock.ts`: only when the lock
     on disk is the one `priorMove` judged (same content, its process gone),
     it is replaced, by a temp file and a rename, with a lock that carries
     this process's pid, the original `at`, `from`, `to`, and `takenOverAt`;
     this process then owns it. A lock that changed in between is not taken
     over (the run refuses: "Another ks-flow store-switch is putting the move
     back. Wait until it ends."). A lock that cannot be read is replaced the
     same way. With no lock (a journal still `moving`), the clean-up takes a
     new one with `takeLock` first.
   - So a second `--back` while the first one cleans up sees a live pid and
     refuses, and a clean-up that is killed in turn leaves a lock whose pid is
     gone, which the next `--back` takes over again.
   - Accepted: two clean-ups that read the same dead lock in the same instant
     can both replace it; the undo is idempotent per act, so the result is
     still right.
   - The README's "delete the lock by hand" stays only for the reused pid.
   - Tests: `undoFromJournal` over `directWrites` with a lock this process did
     not take (`forgetOwnLocks`), through `cleanUp`: the Firestore-side notes
     (`meta/left` removed from the source, the target's earlier `meta/port`
     put back) are undone and the lock goes; a second clean-up while the first
     holds the taken-over lock refuses; a lock that changed between the read
     and the take-over is not taken over.

2. **Low: a move to PocketBase that goes well prints bootstrap's "…run:
   ks-flow store-switch --back" line in its step 7**, since the start runs
   under the move's own lock. **Decision:** bootstrap reads the lock's `pid`;
   when that process is alive (`kill -0`, EPERM counts as alive) it says
   "[ks-flow] a store move is running on this Mac: the store is set up when it
   ends." and nothing about `--back`; when the pid is gone or cannot be read,
   the sentence of section 31. It skips the PocketBase setup in both cases, as
   section 31 decided. The slice also says who creates the PocketBase admin
   lines and superuser after a move to PocketBase on a Mac that never had
   PocketBase (the move's own server, or the next bootstrap), and whether the
   daemon works until then.

3. **Low: the undo always starts ks-flow**, also for a move killed before it
   stopped ks-flow, and for a Mac whose ks-flow was stopped before the move.
   **Decision:** the `stopped` act records whether ks-flow was running
   (`wasRunning`); the undo starts ks-flow only when the journal has a
   `stopped` act and it does not say `wasRunning: false`. Otherwise it says
   "ks-flow was not started: it was not running before the move." A journal
   from before this field starts it, as today.

4. **Low: a signal during an act that runs longer than `SETTLE_MS`** (15 s):
   the undo saves `undone` and releases the lock; if the act then ends before
   the process exits, `record(name, 'done')` saves the journal again as
   `moving`, with no lock, and the next `--go` asks to put back a move already
   undone. **Decision:** once the undo has begun, `record` and `save` of that
   run write nothing. Test: an act that ends after the undo finished leaves
   the journal `undone`.

### Report 2, and the designer's decisions

The checking session's reviewers were cut short by a usage limit: **its point
F, the docs against the code, was not done.** Also not covered: the `ks` and
`ks-master` hooks and scripts that call ks-flow; `src/update.ts` under the
lock; the subcommands in `device-cli.ts`; `importBundle` and `exportStore`
internals; the clock rule; the board's settings routes under the lock.

Findings 2, 3 and 4 were confirmed by the designer in the code.

**2. Medium to high: a daemon that held on the lock goes on, in the same
process, with the store its config named when it started.** `cfg` is read
once at module load, before `holdOnMoveLock()`; bootstrap (every Claude
session start) loads the daemon whatever the lock says; the undo stops
ks-flow only when the journal has `started`. A daemon started after step 5
holds with the target's config; when the undo removes the lock it can go on
in the target (first-start copy, mark, door) until the undo's own start boots
it out. **Decision: a daemon that held on a move never goes on in the same
process.** When the lock is gone it logs and exits non-zero, and launchd
(`KeepAlive` true) starts a fresh one that reads `.env` anew. This also
covers the 30 s after a finished move. **The daemon also holds while
`store-switch.json` says `moving`** with no lock (a lock deleted by hand, or a
move killed between its journal and its lock), with the same problem and
sentence; it does not exit for that until the journal is no longer `moving`.
The undo's "stop only after `started`" stays.

**3. High with three or more Macs: a merged take-over ends complete, so the
next exact import can remove the only whole set.** **Decision:** a take-over
that merged (`add`), or that came from the old layout, or that ended `none`
("starts with what it has"), marks this Mac's set `incomplete`. Only an exact
take-over from a complete set clears it. `exportComplete` is false for
`merged`, and for a state file that exists but cannot be read; a missing file
still means complete (a Mac that was master from the start). Test: the
A → B (left `taking`) → C (merged) → A sequence ends with A merging, not
exact, and keeping its rows.

**4. Medium: `rowsDone` is written only when a waiting note is blocked.**
**Decision:** `rowsDone: true` (with `via`, `counts`, `merged`) is written
before `applyWaiting` is called, so a restart after some waiting notes are
written never imports again. Test: a kill (an exception) inside
`applyWaiting` after one note is written; the next attempt does not import.

**5.** `processAlive` treats EPERM as alive without the `ps` check.
**Decision:** ask `ps` for the command in the EPERM case too; only a
`store-switch` of ks-flow counts as a move.

**6.** Deleting the lock by hand let a held daemon go on. Closed by 2 (the
daemon also holds on a `moving` journal). The README's recipe for the reused
pid becomes: `ks-flow stop`, delete the lock, `ks-flow store-switch --back`.

**7.** A lock with a journal that cannot be read is cleaned up as a kill
before the first journal write. **Decision:** when `.env` does not name the
lock's `from`, the clean-up refuses: "The move's record cannot be read and
this Mac's .env names <store>, not <from>. Nothing was changed. Put the store
lines of <from> back in <dataDir>/.env (the copy before the move is
.env.before-switch), then run: ks-flow store-switch --back".

**8.** `releaseLock` removes any lock. **Decision:** it removes the lock only
when the one on disk carries this process's pid; otherwise it leaves it and
says so in the log.

**9.** Low: a kill during step 2's probe of a PocketBase target leaves a
`pocketbase serve` no journal names; `ks-flow stop` by anyone kills the move's
own server (the move fails and undoes). **Accepted, documented.**

**10.** Low: temp names with only pid and sequence can collide after a kill;
`.env.<pid>.tmp` is left with a full copy of `.env`. **Decision:** temp names
carry a random part; step 1 removes the move's own stale temp files (the
lock's and `.env`'s) older than an hour.

**11.** Low: `ks-flow stop` and `start` run with `spawnSync`, so a SIGTERM to
the node process waits for the child. **Documented** beside "SIGHUP is not
tested".

**12.** Low: no directory fsync for the journal, the lock and `.env`.
**Decision:** fsync the folder after each rename or link.

**13. Medium: the old master's own outbox is not counted.** A person-level
write still queued there is not in the set the new master imports exactly,
and when it flushes later `refusePersonWrites` moves it to `outbox/failed/`.
**Decision:** (a) `person.export` answers `busy` (counted as away; the new
master keeps trying) while this Mac's outbox holds person-level entries; (b)
when the flusher finds a person-level entry that this Mac may no longer write
because it is not the master any more, it turns it into a `person.write` call
to the master (the waiting-note queue, `peer/person-queue.ts`), keeping its
time, instead of moving it to `failed/`. Tests for both.

**14.** `recopy` shows no count of rows newer in the part and counts only
removals for its typed yes; and it is the only way out of `store:recopy`.
**Decision:** the plan shows `newer here` per collection; the typed yes is
asked when rows would be removed or a newer row replaced; without a terminal
`--yes` goes on only when neither. A second answer, **`ks-flow port-store
recopy --keep-part`**: clears the hold without copying (writes `recopiedAt`
now) after a typed yes, and says that what 0.9 wrote since the copy stays only
in the old layout.

**15.** A Mac that ran a branch build without the trial root and stays on
0.10 while another Mac on 0.9 writes to the old layout: **outside section 27**
(the trial root is the way to try the branch). **Documented** in "Updating
from 0.9".

**16.** 0.9's offline writes in `outbox/` (flat paths, no store) can be
flushed after the recopy check passed, so the hold comes one start late.
**Decision:** the slice first finds out how 0.10's flusher treats a 0.9
entry. Then: entries that carry no store and were written before the part's
`meta/port.at` are sent to the old layout before the recopy check runs (or,
if they cannot be sent, the check holds as if 0.9 ran), so one start decides.

**17.** `recopy` takes the master from `board-settings.json` first.
**Decision:** the newer of the two by `masterAt` (the flat `masterDeviceId`
with its time, the file's with its own).

**18.** `recopiedAt` goes through the outbox. **Decision:** written directly;
a failure fails the command ("not written").

**19.** `add` keeps the target's differing row, so an edit made on the old
master is dropped. **Documented** beside "a deleted note can come back". The
unreadable state file: decided under 3.

**20.** `runRecopy` asks its yes before it learns that the lock refuses.
**Decision:** it checks the gate (lock, copy) first.

**21.** Narrow: adopt can send a call twice. **Accepted** (`person.write` of
the same row twice ends the same).

**22.** Bootstrap reads `POCKETBASE_ADMIN_PASSWORD` with a plain `grep`.
**Decision:** by the one rule (`store_env_first`).

**23.** An interior CR: the shell readers delete every CR, the TypeScript
ones only the ends. **Decision:** every reader deletes every CR in a line; a
case in `env-cases.json`. Also a case for a line that starts with a
byte-order mark (it reads as the key today in all four).

**24.** With no provider line, each process uses its own environment; a
daemon restarted by launchd keeps the plist's store until the next bootstrap.
**Documented** (a consequence of section 31).

**25.** `POCKETBASE_URL` and `POCKETBASE_PORT` are read differently by the
daemon and the board. **Decision:** the board reads them as the daemon does;
the slice says which is right and makes the other follow.

**Bootstrap under the lock, more:** the accepted race is the whole PocketBase
block, not milliseconds (still: the move fails and undoes). And bootstrap
rebuilds the daemon under the lock, deleting the `dist` the move's own process
runs from. **Decision:** while the lock exists bootstrap also skips the
rebuild.

**The docs (point F)** are checked by the designer after the fixes, and are
round 18's first point together with findings 1 to 4.

### Partial report 1 as built (slice A, 2026-11-30)

932 tests in `src/` when it ended (913 + 14 of its own + 5 of slice B's,
written beside it), 72 in `web/`, 166 of 167 in `plugins/ks/scripts`; the child
kill tests run 15 times without a flake. No daemon was run.

- **The take-over of the lock** (`takeOverLock` in `move-lock.ts`) happens in
  `cleanUp` after the y/N question, immediately before the undo, with no
  `await` in between: a "no", a refusal or a signal at the question leaves
  the dead lock as it was. "Same content" is the raw text `readLock` saw. A
  lock that went in between counts as changed (the run refuses). With no
  lock and a journal still `moving`, a new lock is taken with `takenOverAt`
  and the journal's `at`. `priorMove` treats a lock with `takenOverAt` whose
  `at` equals the journal's as that move's lock, so a clean-up killed in turn
  is cleaned up again with its acts.
- **Bootstrap's alive check**: `kill -0`, else `ps -p`. Two lines: running →
  "the store is set up when it ends"; gone or unreadable → section 31's.
  (Slice C makes it look at the command too.)
- **`wasRunning`**: the real stop asks, before `ks-flow stop`, whether the
  launchd agent is loaded or the door's or board's port answers. A stop that
  cannot tell records nothing (counts as running). An open `v: 1` journal is
  read with a `stopped` act, so its undo starts ks-flow as before. Both
  endings of the undo follow the rule; `UndoResult.startSkipped`; `--back`
  exits 0 when the start was skipped on purpose.
- **No journal write after the undo began**, plus one guard the brief did not
  name: step 7's start is not an act, so a start that outlasts the settle
  time no longer lets the run mark the journal `done` and release the lock
  while the undo runs.
- **Found:** nothing in the move creates the PocketBase admin lines or the
  superuser; the next bootstrap after the move does. The daemon works
  without them (every collection's rules are public). What PocketBase 0.39.2
  does with no superuser (its first-run admin installer) was not checked.
  A Mac without the PocketBase program cannot move to it: the move refuses
  (`programMissing`).
- Decided after the report (slice C): the sentence when the journal has no
  `stopped` act becomes "ks-flow was not started: the move had not stopped
  it."

### Report 2 as built (slice B, 2026-11-30), and three decisions after it

959 tests in `src/` when it ended, 73 in `web/`, 166 of 167 in
`plugins/ks/scripts`. No daemon was run.

- **2.** `lib/move-hold.ts` `moveHoldDecision(dataDir, wasHeld)` → hold, go
  or exit; a daemon that held stops its PocketBase and exits 1; it also holds
  on a journal still `moving`.
- **3, 4.** merged, flat and `none` take-overs mark `incomplete`; only an
  exact take-over from a complete set clears it. `exportComplete(s, {
  unreadable })`: false for `merged`, for an unreadable file, and for
  `taking` with `rowsDone` unless the rows came exactly over the link.
  `rowsDone` (with `via`, `counts`, `merged`) is written before
  `applyWaiting`; `master:takeover` is solved once `rowsDone` is set without
  an error. Checked by the slice: marking `flat` does not leave every Mac
  incomplete after the first real update (the first start writes `none`
  with no `from` and no mark, and the first-copy master never takes over).
- **13.** `person.export` answers 503 `busy` while the outbox holds a
  person-level entry (`personWritesWaiting`). `Outbox.onRefused` → `handed`
  (removed), `later` (kept) or `no` (`failed/`); the daemon wires the
  hand-over (`PersonQueueKeeper.fromStoreOutbox`, idempotent, the time
  kept) before `storeReady`. A set or a delete of a reminder is handed on;
  Briefing runs, daily logs, a Briefing item's delete and a merge still go
  to `failed/`.
- **14.** `newer here` in the plan; the typed yes for a removal or a newer
  row replaced; `--keep-part` (a typed yes; with `--yes` a usage error).
- **16.** Found: 0.10's flusher sends a 0.9 entry (no store) to the old
  layout as it is, after `storeReady`. Built: `Outbox.sendOld(before,
  prefix)`, run by the recopy check before it reads `lastSeenAt`; entries
  left hold as if 0.9 ran. With the cutoff at `meta/port.at` it misses the
  entries that prove 0.9 ran (the first copy flushes the outbox first).
- **17.** `pickMaster`: the newer `masterAt`; the old layout's master has no
  time (0.9 wrote none), so the file wins in practice.
- **18, 20.** `recopiedAt` by `transact`, never the outbox; `recopyGate`
  (the lock, or a `copying` without the recopy or left mark) before anything
  is asked.

**Decisions after the report:**

1. **A take-over from a set that is not complete uses `merge`, not `add`**:
   by id, the row with the newer time wins, nothing is removed. With `add`
   the target kept its own differing row, so an edit made on the old master
   was dropped (finding 19); and since a merge now marks the set, a pair of
   Macs can stay incomplete for good (A → B unlinked, from the old layout →
   A), which made that loss permanent for them. With `merge` the cost of
   `incomplete` is only that a deleted note can come back. The times are
   guarded by the clock rule. The slice first checks that every person-level
   collection has a time the merge can compare; one that has none keeps
   `add`, and the report names it. `merged: true` stays the record's name.
2. **Item 17:** in a recopy the file's master wins only when its `masterAt`
   is after the part's `meta/port.at` (chosen in 0.10 since the copy);
   otherwise the old layout's `masterDeviceId`.
3. **Item 16:** no cutoff. Before the recopy check, every outbox entry with
   no store and a flat path is sent to the old layout; entries left hold as
   if 0.9 ran.

### Slice D as built (2026-11-30), and one more decision

977 of 978 tests in `src/` (one skipped), tsc clean.

- The take-over from a set that is not complete imports `merge` with
  `addColls: ['reminders', 'briefingRuns']`: `merge` compares `updatedAt`,
  and only `briefingItems` and `dailyLogs` carry one. The mode `add` stays
  in `importBundle` but no caller uses it. `importPerson`'s option is still
  named `add` (a test pins the text).
- `pickMaster(file, { id }, copiedAt)`: the copy time is `recopiedAt`, else
  `at`; a file time or copy time that cannot be read lets the old layout
  win; when the old layout wins the file is rewritten with its master and
  no `masterAt`.
- `sendOld(prefix)` has no cutoff.

**Decision: reminders get `updatedAt`.** Notes are reminders (`kind:
'note'`), so with `add` the edit made on the old master was still dropped
for the rows that matter most. Every write that is a person's change to a
reminder (create, edit, done, snooze, delete-by-mark if there is one; the
board's routes, `ks-flow briefing`, the door's `person.write`) sets
`updatedAt` to now; the firing bookkeeping (last nagged, fired-on-device)
does not. A new optional field, ignored by older code: no data-format
change. PocketBase gets a migration for it. Then reminders leave
`addColls`; a row with no `updatedAt` on either side keeps the target's
copy, as now. **`merge` treats a time more than five minutes ahead of this
Mac's clock as not readable** (it does not win), in `planColl`, for every
caller.

### Report 2's lock, `.env` and bootstrap items as built (slice C, 2026-11-30)

977 of 978 tests in `src/` (one skipped: the real-`ps` test, since `/bin/ps`
answers EPERM inside this session's sandbox), 74 in `web/`, 166 of 167 in
`plugins/ks/scripts`; type checks and `bash -n` clean; the child kill tests
six times, 21 of 21 each.

- **5.** `processAlive(pid, io?)` asks `ps` for the command after a
  successful signal and after EPERM; only a `store-switch` counts. `ps`
  exiting 1 = gone; `ps` that cannot run = alive (as before). Bootstrap's
  `store_move_lock_alive` does the same with `ps -p <pid> -o command=`.
- **7.** A readable lock whose journal cannot be read, while `.env` does not
  name the lock's `from`: the clean-up refuses with the decided sentence on
  one line. `.env` unreadable: goes on as before.
- **8.** `releaseLock(dataDir, pid)` → `removed | absent | kept`; a lock with
  another pid or unreadable is left; a clean-up whose lock was taken over
  leaves it and exits 1; a move whose lock was replaced says so.
- **10.** `tempPath` (random part) for the lock, the take-over, `.env`, the
  journal and `.env.before-switch`; `removeStaleTemps` at step 1 and in the
  clean-up (the lock's, `.env`'s and `.env.before-switch`'s temps older than
  an hour; not the journal's).
- **12.** `fsyncDir` after the link or rename of the lock, the take-over,
  `.env`, the journal and `.env.before-switch`; `EISDIR`, `EINVAL`, `EPERM`
  ignored. Only the calls are tested, not durability.
- **22.** The admin password by `store_env_first` (indented, CRLF, quotes, a
  BOM; no second pair on a second run). The email is never read.
- **23.** Every CR of a line is deleted in all four readers. The byte-order
  mark: **the review's premise was wrong for the shell readers** (their grep
  did not match a BOM line); both now accept an optional leading BOM. Both
  cases are in `env-cases.json`.
- **25.** The port is the option `pocketbase_port` alone (the board's raw
  `POCKETBASE_PORT` is gone: nothing else read it, and the daemon starts the
  server on the option's port); an empty `POCKETBASE_URL` line is no URL in
  both (`||`; the daemon had `??`). `web/lib/pbEndpoint.ts`.
- **Rebuild under the lock:** `# >>> build-guard` after `BUILD_STALE` is
  worked out: while the lock exists, `NEED_BUILD=0`, `BUILD_STALE=0`, one
  line on stderr ("…the daemon is not rebuilt now."), so `build.json` and the
  later kickstart are skipped too; the next bootstrap without a lock
  rebuilds.
- **Follow-ups:** "ks-flow was not started: the move had not stopped it."
  when the journal has no `stopped` act; bootstrap's alive check looks at
  the command.

**For the owner, once:** run `bootstrap-store-env.test.ts` outside the
sandbox, so the real-`ps` case runs.

Run by the owner outside the sandbox (2026-11-30): `bootstrap-store-env.test.ts`
19 of 19 pass, none skipped; the real-`ps` case ran (a node that is no
store-switch counts as gone; a throwaway process with `store-switch` in its
command line is alive until killed).

### Reminders' `updatedAt` as built (slice E, 2026-11-30)

- `updatedAt?` on the reminder type (both packages). Set by the board's
  routes on create and every edit (reminders POST; notes POST and PATCH; the
  Slack-resolve POST; pause POST). Deletes are removals: nothing to stamp.
  Firing writes nothing to the doc (`reminders-fired.json`). `ks-flow
  briefing` writes no reminders. `person.write` keeps a readable `updatedAt`
  from the writer, and stamps the master's time when it is missing or
  unreadable; one ahead of the clock is kept as sent (and does not win a
  merge).
- The take-over's `addColls` is `['briefingRuns']` only.
- `planColl` in a merge: a time more than five minutes ahead of the importer's
  clock is not comparable on either side (it never wins and never shields a
  row); `importBundle` and `importPerson` take a clock.
- **The PocketBase migration the slice wrote was removed by the designer:**
  PocketBase keeps the whole row in its `data` JSON column, so `updatedAt` is
  stored and compared from there; a separate column would only stay empty.
  No migration, no data-format change.

## 33. Review round 18 (the checking session, 2026-11-30), and a redesign of the take-over

Code only (docs paused by the owner). Its run: `src` 958 of 959 (the 23
fewer are the real-PocketBase cases under a throwaway home; 1 skipped), `web`
75, `plugins/ks/scripts` 166 of 167; type checks and `bash -n` clean.

Round 17's findings as fixed: 1 (the clean-up's lock take-over) holds, run by
the checker; 2 (the held daemon exits) holds; 4 (`rowsDone` first) holds for a
kill (a full disk can lose it: `set()` swallows a failed write). 3 is closed
only for daemons that see every master change.

New:

- **A. High.** A Mac whose daemon was down across a master change compares
  only its file's master with the current one (`startup`): a master period
  it never saw leaves no trace, so it stays unmarked, answers complete, and
  the next exact import from it removes the notes made in that period.
- **B. Medium.** The `incomplete` mark lives in the data folder, the set in
  the store: a lost data folder answers complete over a partial set.
- **C. Medium.** `person.write` applies a queued or handed-over older write
  over a newer edit on the master (no time compare); a delete is
  unconditional.
- **D. Medium.** While the old master's flush is held (the copy gate:
  `store:recopy`, `store:left`, a lock), `person.export` stays busy with no
  end, the new master blames the old master for not answering, and nothing
  on the old master says an export waits.
- **E. Medium.** In a merge a target row with no `updatedAt` always wins, so
  every note from before this build keeps its old text against a later
  stamped edit; a target time ahead of the clock shields itself; an importer
  whose clock is behind drops correct edits.
- **F. Medium.** recopy's `newer here` needs a time on both sides; the old
  layout has none, so a note edited in 0.10 after the copy is replaced by
  0.9's version without counting, and `recopy --yes` goes on.
- **G. Medium.** recopy's plan pass (`write: false`) flushes the outbox
  before the typed yes ("Nothing was changed" is then false), and the CLI's
  flush sends refused person-level entries to `failed/` where the daemon
  would hand them over.
- **H. Medium.** `pickMaster` compares with `recopiedAt` when set, so a
  master chosen in 0.10 wins at the first recopy and loses at the next one to
  the old layout's older choice; the recopy then runs as a non-master and
  leaves out the person-level rows.
- Low: the old master is not fenced while it exports (a write in the last
  seconds is in neither set, and the next exact import removes it); a queue
  pass already running keeps writing during a take-over's exact import; a
  kill between `adopt` and the outbox `remove` sends a write twice (with C it
  can revert an edit); pause rows have a fixed id, so an unpause comes back
  in any merge; recopy: an entry `sendOld` cannot send holds and
  `--keep-part` cannot clear it, entries skipped by the legacy check are not
  counted, a stale recopy hold on a part with no `meta/port` writes `done`
  before the first copy.

### The designer's decision: a take-over never imports exactly

Rounds 15 to 18 each found a new way for the take-over's `exact` import to
remove notes, every time because "is this set complete" was judged wrong
(the marks, the missing file, a master period a Mac never saw, a queued
write, a lost data folder). `exact` was there only to carry deletes. So:

1. **Deletes of person-level rows become marks (tombstones).** Deleting a
   reminder (a note, a reminder, a pause row's unpause) or a Briefing item
   sets `deletedAt` and `updatedAt` to now and keeps the row (its content may
   be cleared). Every reader skips a row with `deletedAt`: the board's pages
   and routes, the daemon's reminder firing, `ks-flow briefing`, the door's
   `person.get`, anything that lists or counts them. The master's daemon
   removes tombstones older than **90 days** (housekeeping, once a day).
   Daily logs and Briefing runs are not deleted by a person: they keep their
   own retention, unchanged.
2. **Every take-over imports with `merge`** (by id; the row with the newer
   `updatedAt` wins; nothing removed), from a linked old master and from the
   old layout alike. A merge therefore carries edits and deletes, and a
   second import of the same set changes nothing.
3. **The merge rule (E):** an incoming row with a readable time replaces a
   target row whose time is missing or not readable; both readable: the
   later wins; incoming not readable: the target is kept. A time more than
   five minutes ahead of the importer's clock is not readable. An importer
   whose clock is behind is the clock rule's case (`clock:<id>`), not the
   merge's.
4. **`person.write` follows the same rule (C):** a set is applied only when
   its `updatedAt` is later than the stored row's by that rule (a stored row
   with no time loses to a timed write); a delete is a tombstone set with its
   own time, under the same rule. A refused write is dropped with a log line
   and the op answers ok (the master's copy is newer: nothing to retry).
5. **Removed, as no longer needed:** `exact` in the take-over; the
   `complete` / `incomplete` marks, `exportComplete`, `complete` in
   `person.export`; `merged` (kept only as a log word if useful); the take-over's
   `addColls`; the export's `busy` while person-level entries wait in the
   outbox (D: a queued write reaches the new master later as a `person.write`
   through the hand-over, and wins or loses by its time). `rowsDone` stays
   only if the "done after the waiting notes" order needs it; a repeated
   import is now harmless.
6. **Kept:** the take-over's states and the gate while it runs; the waiting
   notes applied before `done`; the outbox hand-over (`onRefused` →
   `person.write`); `exact` in the store move and in `recopy` (both move one
   Mac's own rows).
7. **Data format:** unchanged number. 0.10 is not released and 0.9 never
   reads a part, so no released code meets a tombstone.
8. Accepted: a Mac away for longer than 90 days can bring back a note deleted
   more than 90 days ago; the old master's writes in the last seconds before
   it learns of the change reach the new master only when it next becomes
   master or exports (nothing is removed any more).

This closes A, B, C, D, E, round 17's findings 3 and 4 in kind, and the
low points about the old master's fence, the queue pass during a take-over,
the double send, and the pause row.

### The recopy points (F, G, H, the lows)

- **F:** in recopy's plan a row counts as `newer here` when the part's copy
  has a readable time and the old layout's has none, or a later one.
- **G:** the plan pass does not flush the outbox (only the real run does); the
  CLI's flush leaves a person-level entry it may not write in the outbox (for
  the daemon's hand-over), never `failed/`.
- **H:** `pickMaster` compares with the part's first copy time `meta/port.at`
  always; `recopiedAt` and `--keep-part` do not move it.
- Lows: `--keep-part` also clears a hold caused by entries `sendOld` could not
  send (it says how many stay in the outbox); a stale-hold check runs only
  on a part that has `meta/port`.

### Slice G as built (recopy, 2026-11-30)

986 of 987 tests in `src/` (1 skipped), tsc clean. Files: `recopy.ts`,
`first-copy.ts`, their tests; no change to `src/port-store.ts` or `daemon.ts`.

- **G.** The plan pass does not flush (it logs how many writes wait). The real
  run's flush gets an `onRefused` from `runRecopy` that answers `later`, so a
  person-level entry stays in the outbox, never `failed/`. Found: a kept entry
  blocks the copy (every write queues behind it, and the daemon cannot hand
  it over while `store:recopy` holds), so the run **stops before writing any
  row** and says N writes wait for the master and `--keep-part` lets the
  daemon start and hand them over.
- **H.** `copyPass` takes the copy time from `meta/port.at` only;
  `recopiedAt` is still what the start check (`ranAfterCopy`) uses.
- **Lows.** `--keep-part` says how many writes stay and clears the hold of
  entries `sendOld` could not send (a newer one behind an older one is seen
  only after the older is sent: `SendOldResult` reports the oldest time). With
  no `meta/port` the check opens nothing.

**Decision after the report:** instead of stopping, the recopy hands such an
entry to the master's queue itself, with the daemon's own hand-over
(`PersonQueueKeeper.fromStoreOutbox`, files only), and goes on; it stops as
built only when no master can be named or this Mac is the master. Built after
slice F (that code is in F's files).

### Slice F as built (the take-over redesign, 2026-11-30)

995 tests in `src/` (994 pass, 1 skipped), 79 in `web/`, both type checks
clean, `next build` ok.

- **Tombstones** (`src/lib/person-rows.ts`: `isDeleted`, `liveRows`,
  `reminderTombstone`, `purgeTombstones`, the merge rule `mergeTime` /
  `FUTURE_TIME_MS`). A reminder's tombstone keeps `uid`, `projectId`, `kind`,
  `unitId`, `sessionId`, `createdAt`, sets `updatedAt` and `deletedAt`, drops
  the rest; a delete that reaches a store without the row is still written.
  Delete paths: the board's `serverdb.deleteReminder` (master: tombstone;
  elsewhere: a `person.write` delete with its time), the daemon's
  `deleteReminderEverywhere`, the door's `person.write`, the outbox
  hand-over (a delete carries its outbox time). Briefing items have no delete
  path (they are archived; `person.write` still refuses an item delete); they
  carry `deletedAt?` and every reader skips it. Readers: the daemon's firing,
  Briefing notices, published topics, `person.get` (null), `ks-flow
  briefing`, the board's lists, `peerCalls.personGet`, the overlay, the live
  hooks' merges. The store's `getReminders` / `getBriefingItems` stay raw, so
  export, import, the move and recopy carry tombstones. The live stream route
  sends raw rows (its hooks filter).
- Job `tombstones`: daily and at start, master only, never while taking over;
  removes tombstones older than 90 days.
- Every take-over merges; `person.write` follows the merge rule (the same time
  does not win: a repeated write is dropped, answering ok). `newerThere`
  (recopy's question) counts a parseable target time against a missing or
  earlier incoming one (no five-minute cut there: it errs toward asking).
- Removed: `exportComplete`, `takeoverComplete`, `complete()`,
  `mergedSentence`, `ADD_COLLECTIONS`, `merged` / `incomplete`, `exact` /
  `add` in `importPerson`, `personComplete`, `exportBusy`, `complete` on
  export pages (an old peer's is ignored), `personWritesWaiting`, the mode
  `add` and `addColls`. An older state file still reads.
- `rowsDone` kept: a retry after a waiting note failed writes only the waiting
  notes, instead of asking an old master that may be away (and, on the old
  layout, ending `none`).
- Not run by a test: the board's local Firestore delete path (needs
  firebase-admin or an emulator); the daemon's readers and job inside a
  running daemon (source checks and unit tests).

### Slice H as built (recopy hands kept writes over, 2026-11-30)

998 tests in `src/` (997 pass, 1 skipped), 79 in `web/`. `lib/peer/outbox-handover.ts`
(`outboxHandOver(keeper)`, `keeperForCli`) is shared by the daemon and
`runRecopy`: `handed` → removed and counted; `no` → `failed/` (only what
`person.write` cannot carry: a merge, a Briefing item delete); `later` or a
throw → the entry stays and the run stops before any row, as built in G.

**Found by its runs: two flaky tests.** `person-queue.test.ts` "master away,
note on B, B becomes the master" fails when two writes are stamped in the same
millisecond: the second is dropped by slice F's "the same time does not win".
**Decision:** `person.write` applies a write whose time **equals** the stored
row's (the later delivery wins: one Mac's writes arrive in order, and applying
the same write again changes nothing). The take-over merge keeps the target on
an equal time (deterministic). `net.test.ts` "a queued command expires after
15 minutes" failed once (timing): to be made deterministic.

## 34. Review round 19 (the checking session, 2026-11-30)

Code only. Its run: `src` 976 of 977 (23 fewer real-PocketBase cases; 1
skipped), `web` 79, `plugins/ks/scripts` 166 of 167; type checks and `bash -n`
clean.

**Found right:** every reader skips tombstones (daemon firing, re-nag, pause,
overdue, Briefing notices, topics, `person.get`, the Briefing CLI, the
board's lists on all three paths, the live merges and the overlay); every
reminder delete is a tombstone; real removals only by the purge and the exact
imports of the move and recopy; the purge only on the master, never while
taking over, by `deletedAt`; `mergeWins` as written; a repeated take-over is
harmless; the recopy hand-over keeps the entry's time.

**New:**

- **A. High.** An old master keeps its person rows and nothing refreshes
  them; a merge walks only the incoming rows; only the current master
  purges. So a note deleted on Z and purged after 90 days comes back when
  the master returns to Y, which still holds it live. Normal use, no Mac away.
- **B. High.** `startup` is unchanged: a Mac that became the master while it
  was off (or with a missing state file) takes nothing, and the notes
  written meanwhile on the other Mac stay invisible.
- **C. High for the Briefing.** A queued archive (or push due) from a person
  loses to a later Briefing run's update of the same item (the run rewrites
  the whole item with `updatedAt` now) and is dropped with `ok`: the item is
  open again.
- **D. Medium.** A non-master daemon fires from the master's topic copy with
  no queued changes laid over it, so a note deleted, done or paused there
  while the master is away still fires there.
- **E. Medium.** The notes PATCH writes back the whole row read from a
  mirror: a change of one field on one Mac and of another on a second Mac
  with a stale mirror loses one.
- **F. Medium.** A writer whose clock is more than five minutes fast has its
  edits dropped with `ok` and removed from its queue; nothing sends them
  again. (A master whose clock is behind or was fast is the clock rule's
  case.)
- **G. Medium.** A set or delete with no time is stamped at apply time, so an
  old queued write beats a newer one.
- Low: the master's auto-unpause tombstones from the tick's snapshot without
  the rule; the purge deletes without a second look, and PocketBase's
  `deleteReminder` swallows errors; Briefing runs carry no `updatedAt`, so a
  run left `running` never gets its finished copy in a merge; counts include
  tombstones; not confirmed: `person.write` does not compare with the
  master's own pending outbox.

### The designer's decisions

**A and B: person-level rows live on the master only, literally.** (The
owner's decision of 2026-11-29: notes, reminders and Briefing live on the
master Mac only.) A non-master that holds person-level rows holds rows that
wait for the master:

1. **Each device's record says** how many person-level rows its store holds
   (`personRows`, tombstones included) and, when it is not the master, when
   it stopped being the master (`stoppedMasterAt`; a Mac that was never the
   master and holds rows: the time it first published them).
2. **The master pulls** with `person.export` from every linked Mac whose
   record shows `personRows > 0` and that it has not pulled from since that
   Mac's `stoppedMasterAt`, merges (the rule), and records it in its own
   record (`pulledFrom: { <deviceId>: <time> }`). At start, and whenever a
   linked record changes. The first pull from the previous master is the
   take-over (its states and gate stay); later pulls happen while the master
   runs, without the gate (a merge is harmless).
3. **A non-master drops its person-level rows** once the master's record
   shows `pulledFrom[self] >= stoppedMasterAt`: it writes them to
   `<dataDir>/port/handed-<time>.json` first (nothing reads it), then removes
   them (a real removal, the fourth allowed one). Never while it is the
   master; never before that time.
4. A Mac that learns late that it is no longer the master (it was off or
   unlinked) sets `stoppedMasterAt` when it learns, so rows it wrote until
   then are pulled before it drops them.
5. So a stale copy cannot outlive a pull, the 90-day purge cannot be undone
   by an old master, and a Mac that became the master while off pulls
   everything at its start (B). Accepted: a Mac that is never linked again
   keeps its rows (it cannot become the master without a link).

**C: a Briefing item has two halves, each with its own time.** The person's
half (archive, the due time a person pushed, anything only a person sets)
compares `updatedAt`; the machine's half (what the Briefing runs write: text,
evidence, status) compares a new `machineAt`. The runs set `machineAt`, never
`updatedAt`; a person's write sets `updatedAt` and carries only the person's
half. Every merge and `person.write` merges the two halves separately. The
slice lists the fields of each half from the code.

**D.** A non-master daemon lays its queued person writes over the master's
copy before it fires or notifies (the board's `overlayPersonWrites` rule), in
one shared function.

**E.** The board's note and reminder edits send only the changed fields: a
`person.write` with `op: 'patch'` (a write kind inside the existing op, not a
new door operation), applied onto the stored row when its time wins by the
rule. A take-over merge stays whole-row.

**F.** `person.write` answers why it dropped a write; one dropped for a time
ahead of the master's clock is kept in the writer's queue and tried again
(the clock problem already says why); any other drop is removed, as now.

**G.** A set, patch or delete with no time is stamped with its queue entry's
`createdAt` (or the outbox entry's time), not the apply time.

**Lows.** The auto-unpause and the purge re-read the row just before they
write and follow the rule; PocketBase's `deleteReminder` reports failures and
the purge counts only real removals; Briefing runs get `updatedAt`, set on
every write of a run; counts show live rows and tombstones apart;
`person.write` on the master also compares with its own pending outbox entry
for that row.

### Slice J as built (the master pulls, non-masters drop, 2026-11-30)

1039 tests in `src/` when it ended (1 failing in slice K's work in progress,
1 skipped), 83 in `web/`, tsc clean. `person.export` unchanged; the door's
table unchanged.

- `src/lib/person-pull.ts`: `pullDue`, `pullTargets`, `pulledStamp`,
  `stoppedMasterNext`, `dropDue`, `pulledFromOf`, `countRows`,
  `PersonPuller`, `keepHanded` (`port/handed-<time>.json`, 0600, folder
  0700), `dropPersonRows`. Daemon: job `personHand` (15 s) plus a look on
  every linked record change, a device coming online, a master change, the
  end of a take-over and the end of start.
- `personRows`: one read of the four collections, tombstones included; on
  Firestore only on events (start, master change, take-over end, pull, drop,
  purge; retried each minute until a first count succeeds); on PocketBase
  also at every heartbeat.
- `stoppedMasterAt`: null on the master; now when this Mac learns it is not
  the master (also at a start whose state file names it while another is the
  master); otherwise kept; a Mac holding rows with no time gets now.
- **Pulled time (refined by the slice):** the later of the master's clock and
  the source's `stoppedMasterAt` seen when the pull began, so a fast master
  clock cannot mark later rows as pulled and a slow one cannot pull forever.
  Who is pulled: an older build (no `personRows`) once; `personRows: 0`
  never; rows with `stoppedMasterAt` when there is no entry or an earlier
  one; rows with no `stoppedMasterAt` (it still thinks it is the master) not
  yet. The take-over does not write `pulledFrom` (one extra export later).
  One pull at a time in total; only on the master, never during a
  take-over; failures back off 15 s → 15 min, reset when the device comes
  back online.
- **The drop goes straight to the store, never through the Firestore outbox**
  (found by the slice: a queued reminder delete on a non-master is handed to
  the master as a `person.write` delete and would delete the note there). It
  is skipped while the copy gate holds; the decision is asked again just
  before the first removal; a removal that fails stops it; a drop that leaves
  rows waits 15 min before trying again.
- On a non-master nothing reads its own person rows for display or firing
  (checked: daemon, door, Briefing CLI, the board's server and client); the
  only own-store reads there are `person.export`, the count and the drop.
- Accepted: a pull after the take-over runs without the gate; a master change
  between the drop's last check and its removals (milliseconds).
- Not run by a test: the daemon's wiring in a running daemon (the tests copy
  it into a harness with two real `PeerNet` doors); the Firestore direct
  removal; PocketBase's silent delete failure; real clock skew.

### Slice K as built (2026-11-30)

1040 tests in `src/` (1039 pass, 1 skipped), 84 in `web/`, tsc clean, `next
build` ok.

- **C.** Briefing item halves (`mergeBriefingItem` in `person-rows.ts`):
  person half = the archive group (`status`, `archivedAt`, `resolution`,
  `archiveNote`, written only by the board's archive) and the due group
  (`dueAt`, `dueSetByYou`, `dueHistory`, `pushedCount`, written by the
  board's push); machine half = every other field (the runs' `addOne` and
  `evidence()`). The due group is sticky: a copy with a pushed due keeps it
  over one without; both with one → later `updatedAt`. A tombstone on either
  side merges whole-row by `updatedAt`. New items start with `updatedAt` =
  `machineAt` = `createdAt`; runs set only `machineAt`; a row from before
  `machineAt` uses `updatedAt` as its machine time. The board sends an item
  change as a patch of its group only; an item patch with a machine field is
  refused.
- **E.** `op: 'patch'` inside `person.write` (`patchRow`, `patchProblem`;
  board twin `web/lib/personRows.ts`); a reminder patch cannot change `uid`,
  `projectId`, `kind`, `createdAt`, `deletedAt`; `dueAt: null` removes the
  field. The door's table still has nine operations (a test asserts it).
- **F.** `person.write` answers `{ ok, applied, reason? }` with `older`,
  `future`, `missing`, `deleted`; a `future` drop stays in `AwayQueue` with
  `notBefore` (60 s), skipped so it does not block the entries behind it; the
  board queues a direct call the master answers `future`.
- **G.** `stampWriteTime`: the queue stamps the entry's `createdAt` before
  sending; the hand-over stamps the outbox time; the apply side still stamps
  at apply time for an older peer.
- Briefing runs set `updatedAt` at start and finish. Counts print "N (L live,
  D deleted)" (`manifest.deleted`, `CollPlan.deleted`, `countWithDeleted`).
- The master's own pending outbox: `OpsDeps.personPending`, `newerRow`
  (replays that row's outbox entries); **inert until `daemon.ts` passes
  `outbox` to `personAccess`** (slice L).

### Slice L as built (2026-11-30)

1055 tests in `src/` (1054 pass, 1 skipped), 85 in `web/`, tsc clean, `next
build` ok.

- `daemon.ts` passes `outbox` to `personAccess` (K's pending-outbox compare
  is live).
- **D.** `overlayQueued` in `person-rows.ts` (same as the board's
  `overlayPersonWrites`, a queued patch laid over with no time rule; a parity
  test over nine cases); the daemon's `masterDocs(coll)` joins the master's
  topic with `net.queued(master)` and is the only read of the master's
  reminders and Briefing topics (firing, re-nag, pauses, overdue, Briefing
  notices; overlay first, then the `open` filter).
- **Lows.** `tombstoneIfStill` (written / newer / deleted): the auto-unpause
  re-reads the row and its tombstone carries the tick's time, so a pause made
  again since the snapshot wins. `purgeTombstones` re-reads each row before
  removing it and returns `{ reminders, briefingItems, failed }`. PocketBase's
  `deleteReminder` throws on any failure but a 404; the purge counts it as
  failed and goes on, the non-master drop stops, the exact import fails (the
  move's step undoes). The take-over's manifest, state and log carry live and
  deleted counts apart.

## 35. Review round 20 (the checking session, 2026-11-30), and a simpler shape

Code only. Its run: `src` 1031 of 1032 (23 fewer real-PocketBase cases; 1
skipped), `web` 85, `plugins/ks/scripts` 166 of 167.

**Found right:** the start case of rounds 18 and 19; the 15 s look; no pull is
recorded on a failed fetch or import; the drop goes straight to the store;
every Briefing item field is in a half; runs set only `machineAt`; the
round 19 archive case; `stampWriteTime`; the daemon's overlay equals the
board's.

**New:**

- **A. High.** The drop removes whatever is in the store when it runs, not
  what the master exported: rows that land after a pull (this Mac's own
  take-over or waiting notes still importing when it learns it is not the
  master; the master's own pull still importing when the master changes; a
  `person.write`, a board route or the Briefing CLI in flight) are covered by
  the old `stoppedMasterAt` and dropped unpulled.
- **B. High with a clock a few minutes off.** `pulledFrom` is the master's
  clock, `stoppedMasterAt` the source's; a master four minutes fast makes a
  later stop look pulled, and the source drops rows written while it was the
  master.
- **C. Medium to high.** A patch is judged against the whole row's
  `updatedAt` (and both groups of the item's person half share one time): of
  two patches of different fields, the older one arriving later is dropped;
  an empty patch moves the time.
- **D.** A held `future` entry is skipped and later entries of the same row
  pass it (a patch then `missing`, a delete beaten by the held set later).
- **E.** A change the master drops (`older`, `missing`, `deleted`) vanishes
  on the sender with no word.
- **F.** The board on the master builds its patch from the store, ignoring
  its own pending outbox, and writes a whole-row set.
- **G.** An item copy with no `machineAt` takes the machine half by its
  person time (an older build's whole-row archive brings stale run fields).
- **H.** Rows that are never pulled raise no problem.
- Low: `handed-<time>.json` is read by nothing; the daemon's own
  `person.write` does not hold a `future` answer; a due patch carries the
  whole `dueHistory`; a pending outbox entry that later fails still made a
  remote write lose; an item patch stores `dueAt: null`; a run's whole-row
  write can overwrite an archive that lands between its read and write.

### The designer's decision: no drop, no purge; a time per field

The drop (section 34, A and B) existed only so that a tombstone purged after
90 days could not be undone by an old master's stale live copy. Two rounds
showed the drop is the one act in the design that can lose a person's note.
So:

1. **Tombstones are never purged.** A tombstone is a few fields; a person
   makes far fewer notes than would ever matter. The `tombstones` job is
   removed.
2. **Non-masters never drop.** Their rows stay where they are: inert copies
   that nothing shows or fires (readers already read only the master), and
   that lose to the master's newer rows and tombstones in every merge. The
   drop, `handed-<time>.json`, `stoppedMasterAt`, `pulledFrom` with times and
   the 90-day purge are removed. (The owner's rule stands: the notes are the
   master's; a stale copy elsewhere is never read.)
3. **The pull needs no clock.** Each device's record carries `personDigest`:
   a hash of its person-level rows' ids and times (`personRows` stays, for
   display). The master pulls from every linked Mac whose digest differs from
   the one it last pulled (`pulledDigest: { <deviceId>: <digest> }` in the
   master's record), merges, and records the digest **the export carried**
   (the source computes it over exactly what it exported). A row that lands on
   the source later changes its digest and is pulled next time. Pulls are
   harmless merges, so a repeated one changes nothing. A pull that has failed
   for an hour raises a quiet problem naming the device (H).
4. **A time per field.** Every person-level row carries `fieldAt: { <field>:
   <time> }` for the fields a person or a run sets; `updatedAt` stays as the
   largest of them (for display and for older code paths). A patch applies
   field by field: each field whose time is at least the stored field's time
   (a field with no stored time: the row's `updatedAt`, else always). A merge
   (take-over, pull) takes each field from the side whose field time is later
   (equal: the target). A delete is the field `deletedAt` with its time; a row
   is deleted when `deletedAt` is set and its time is at least every other
   field's; a later edit of a field brings it back, as now. An empty patch
   changes nothing and moves no time. This replaces the Briefing item halves
   (`machineAt` goes): a run stamps only the fields it actually changes, so a
   person's archive and due and a run's evidence all merge by field.
   `dueHistory` merges as a union of its entries. An item patch's `dueAt:
   null` removes the field, as for reminders. Rows copied from 0.9 (no
   times): every field takes the row's own time, else is older than anything
   timed. 0.10 is not released, so no compatibility with earlier branch
   builds' rows is kept.
5. **The board on the master** applies a patch with the same function the door
   uses, including the master's own pending outbox (F).
6. **D.** A held `future` entry holds every later entry of the same row
   behind it (in the away queue and in the waiting-note queue), and the
   sender's Errors page says that a change waits for the clocks.
7. **E.** A change the master drops is reported on the sender: a quiet
   problem entry per dropped change ("A change to <note> made on this Mac was
   older than the master's copy and was not applied"), and the direct board
   routes answer with the reason. With per-field times such drops are rare.
8. The daemon's own `person.write` holds a `future` answer like the board's.

This closes A, B (no drop, no clocks), C (field times), G (no halves), the
handed-file, `dueHistory`, `dueAt: null` and run-overwrite lows.

### Slice N as built (no drop, digest pull, holds; 2026-11-30)

1066 tests in `src/` when it ended (one failing in slice M's file: the purge
job test, since the job is gone; 1 skipped), 85 in `web/`, tsc clean.

- Removed: the drop (`dropPersonRows`, `keepHanded`, `dropDue`,
  `stoppedMasterNext`, `pulledStamp`, `removePersonRow`, the handed file),
  `stoppedMasterAt` / `pulledFrom` (code and both record types), the daemon's
  drop tick, `lastRunMaster`, the `tombstones` job. `purgeTombstones` itself is
  deleted by slice M (its file).
- `person-pull.ts` is the digest pull: `pullDue`, `pullTargets`,
  `pulledDigestOf`, `rowsDigest`, `countRows`, `PersonPuller` (`forget`,
  `onStuck`, `onOk`); no time is read in the decision. The record carries
  `personRows` and `personDigest`; the master's `pulledDigest`. The pull
  records the export's digest (`fetchPersonExport`: the first string `digest`
  on any page); until the export carries one, the record's digest at the
  start of the pull (only ever one pull too many). An older record with no
  digest is pulled once (`PULLED_ONCE = 'older-build'`).
- Problems (`person-problems.ts`, all quiet): `person:held`,
  `person:dropped:<coll>:<id>` (closed 7 days after `firstAt`, hourly; no
  dismiss on the board yet), `person:pull:<deviceId>` (after an hour of
  failures; cleared on success, unlink, no longer due, or not master).
- D: a held `future` entry holds every later entry of its row, in
  `AwayQueue` and in `applyPass`; other rows go on. Item 8: the daemon's own
  queued `person.write` holds `future` (60 s).
- Seen under full-suite load: timing tests in `net.test.ts`,
  `wiring.test.ts` and one 1 s case in `master-takeover.test.ts` failed in
  some runs and pass alone. To be made deterministic.

### Slice M as built (a time per field, 2026-11-30)

1071 tests in `src/` when it ended (1070 pass, 1 skipped), 88 in `web/`, tsc
clean, `next build` ok.

- Every field of a person-level row but `uid`, `updatedAt` and `fieldAt` has a
  time in `fieldAt`; `updatedAt` is recomputed as the largest after every
  write and merge. A row with no `fieldAt` (0.9) takes `updatedAt`, else
  `createdAt`, for every field; **a field with a value but no entry in a row
  that has `fieldAt` counts as older than anything** (falling back to
  `updatedAt` would bring back round 20's C). Merged rows write every field's
  time out.
- Kept from the halves: **the pushed due is sticky** (between a copy with
  `dueSetByYou: true` and one without, `dueAt`, `dueSetByYou` and
  `pushedCount` come from the pushed copy whatever the times); the board's due
  patch always carries `dueSetByYou: true`. `dueHistory` entries are
  identified by `at|by|to`, merged as a union sorted by `at`; a due patch sends
  only the new entry.
- Deletes: a delete at D clears every field whose time is ≤ D except the kept
  fields (`projectId`, `kind`, `unitId`, `sessionId`, `createdAt`, `key`,
  `groupKey`); a field set after D keeps the row live (`deletedAt` removed,
  its time kept in `fieldAt`). Same result in either order. A patch that does
  not bring a row back is dropped `deleted`; a delete older than every field
  is dropped `older`; a delete of a deleted row is not a drop.
- Writers (a table in the slice's report): board creates stamp every field;
  the note PATCH and the item routes send only changed fields; the Briefing
  CLI stamps only the fields a run changes and lays them onto the item read
  again just before the write (no store transaction: a change landing in
  between can still be overwritten; narrowed, not closed); `stampWriteTime`
  per field.
- `applyOnMaster` (board) = the door's `applyWrite` + `withPending` (F).
  Routes answer 409 `{ error, reason }` for `older`/`future`, 404 for
  `missing`/`deleted` (E).
- `person.export` carries `digest` on every page, from one snapshot of the
  four collections taken at the first `reminders` page (or when older than two
  minutes). The designer then added `fieldAt` to the digest line
  (`person-digest.ts`, both callers, `person-digest.test.ts`), so a field
  written with a time older than the row's largest still changes it.
- Removed: `machineAt`, `mergeBriefingItem`, the halves, `patchRow`,
  `applyFields`, `pickFields`, `writerTime`, `newerRow`, `purgeTombstones` and
  its constants, and their tests.
- Accepted: two Macs pushing a due at once can undercount `pushedCount`.

Checks by the designer after the digest change: `src` 1074 tests, 1073 pass, 1
skipped; `web` 88, `next build` ok (the same 5 tracing warnings);
`plugins/ks/scripts` 166 of 167; `bash -n` clean.

### Slice O (deterministic tests, 2026-11-30), and a livelock it found

Only test files changed: the test devices' idle and call limits raised
(`idleMs` 5 s, `callTimeoutMs` 10 s), `until` 20 s, port re-binds replaced by
the `cuttable()` fetch gate or retried listens, races waited out by state, not
by sleeps. Five full suites in a row and four suites at once (8 runs): 0
failures. Every file it touched: 20 of 20 alone.

**Found: a livelock in the link layer.** `PeerNet.seen()` calls
`Follower.kick()`, and `kick()` aborts a connection that is still connecting.
When both Macs' followers of each other are connecting at the same moment,
each connect kicks the other, which aborts it and retries, forever (about 2%
of re-links against a follower that was still retrying, in the slice's
probe). **Decision:** `kick()` wakes only a follower that is waiting (in its
backoff) and never aborts a connect in flight; the retry backoff gets random
jitter (±20%), so two followers do not stay in step.

Built (slice P): `kick()` acts only on a running follower that is offline and
waiting in its backoff (it resets the attempt and wakes it); it never aborts a
connect in flight or an open stream; a kick during a connect that then fails
makes the next wait the shortest backoff. `jitterMs` (±20%, injectable
`random`). Regression test: two doors kicking each other's followers, 200
rounds, both online every round (fails against the old `kick()`). 1080 tests in
`src/`, 1079 pass, 1 skipped; `client.test.ts` and `net.test.ts` 20 of 20.
**Left, decided:** a connect hanging on a dead address now waits for the 60 s
idle timer (nothing aborts it any more); the connect gets its own timeout of
10 s (next slice).

## 36. Review round 21 (the checking session, 2026-11-30)

Code only. Its run: `src` 1056 of 1057 (its usual 23 fewer; 1 skipped), `web`
88, `plugins/ks/scripts` 166 of 167; type checks and `bash -n` clean.

**Question 1, answered no:** nothing removes a person-level row outside the
store move's and recopy's exact imports; no drop, purge or handed-file code is
left; every writer stamps `fieldAt`; the board's twin of the field functions
matches the daemon's. **Found right:** the field rules in every order checked
(deletes vs edits, two deletes, re-create, missing rows, empty patch, 0.9 rows
and stale inert copies against timed tombstones and newer fields), objects and
arrays compared by key-sorted JSON, the sticky due, `dueHistory`, the pull's
failure paths, inert copies never read as live, the holds, the kick.

**High.** H1: the master compares the record's digest with the export's, so a
record whose digest is stale (a failed recount, not retried; a write landing
after the count) makes the master pull again and again. H2: the opposite
order: a late row on a non-master whose record already shows the recorded
digest is never pulled. H3: daily logs, Briefing runs, `merge` entries and a
Briefing item delete waiting in the old master's store outbox go to `failed/`
at a master change (`person.write` cannot carry them).

**Medium.** M1: a write to a row the receiver does not hold is applied even
with times ahead of the clock, and `settle` lets an ahead time shield (a
delete at now of such a row is dropped `older`; a pause row's reused id is
blocked). M2: a merge import reads, plans and writes whole rows with no
re-read while the door stays open: a door patch landing in between is
overwritten. M3: an edit later than a delete revives the row with only that
field (a blank note). M4: a queued change answered `needs_update` goes to
`failed/` silently. M5: a delete that clears nothing is not remembered, so the
result depends on arrival order.

**Low.** L1: `null` and absent differ in `sameValue`, so equal-time merges keep
each side's own. L2: `pushedCount` is last-writer-wins. L3: a `set` cannot
clear a field (a re-pasted Slack note with a blank due keeps the old due). L4:
`person:dropped` can be raised for a change that was applied (a lost answer,
then a later write by another Mac). L5: a take-over records no `pulledDigest`,
so one extra pull follows. L6 (unconfirmed): a stream closed after auth before
a snapshot wakes the other side's waiting follower.

### The designer's decisions

- **H1, H2.** (a) When `person.export` computes a digest that differs from the
  one this Mac's record carries, the daemon republishes its record with it
  (`OpsDeps.onExportDigest`). (b) The master pulls a device again only when its
  record's digest changed since the last pull **and** differs from the digest
  it recorded (it keeps both). (c) A non-master holding person rows recounts
  every 10 minutes, and a failed recount is retried each minute until it
  succeeds.
- **L5.** A take-over records the export's digest as `pulledDigest` for the old
  master.
- **H3.** `person.write` carries all four person-level collections (the
  door's table is unchanged: the same op, the same master-only rule). The
  hand-over turns an outbox `merge` into a patch (its fields at the outbox
  time) and a Briefing item delete into a tombstone, so nothing person-level
  goes to `failed/` at a master change.
- **M1.** A field time more than five minutes ahead of the receiver's clock is
  never stored: `person.write` drops such a write as `future` (the sender
  holds it, as now), `settle` uses the same readability as the merge, and a
  merge import skips an incoming row with an ahead time (counted, the pull not
  recorded, so it is tried again; the clock problem says why).
- **M2.** One writer of person rows at a time inside the daemon
  (`src/lib/person-lock.ts`, `withPersonLock`, written by the designer): the
  door's `person.write`, a pull's and a take-over's merge import, and the
  auto-unpause. A merge import also re-reads each row and merges field by field
  just before writing it. Other processes (the board on the master, `ks-flow
  briefing`) keep a window of milliseconds; accepted.
- **M3.** A patch never brings a tombstone back (dropped `deleted`); only a
  `set` (a create, a re-paste) can. Merges keep the field rule.
- **M4.** `needs_update` is not final: the entry stays queued (like `away`) and
  is sent after the update; the version banner and problem already say why.
- **M5.** A delete keeps its time in `fieldAt.deletedAt` whenever it is later
  than the stored one, even when it clears nothing; a field arriving later
  with an older time than that delete is cleared.
- **L1.** `null` and absent are the same value; a removed field is stored
  absent with its time kept in `fieldAt`.
- **L2.** `pushedCount` is derived from `dueHistory` (the entries a person
  pushed), not stored as a counter.
- **L3.** A `set` is a whole row: a field the stored row has and the set does
  not is removed, at the set's time (when it wins by the rule).
- **L4, L6.** Accepted (L4: the person is shown a change that did land; L6:
  no cause found).
- **Connect timeout** (from slice P): a follower's connect has its own 10 s
  timeout.

### Slice R as built (field rules, H3, the lock in the door; 2026-11-30)

1105 tests in `src/` (1104 pass, 1 skipped), 89 in `web/`, tsc clean, `next
build` ok.

- **The lock is not re-entrant.** The take-over's and pull's imports are
  locked at their call sites (slice Q); `importBundle` itself takes no lock
  (locking inside it too hung them). The first-start copy and `port-store
  import` merge without it (before the door opens; another process).
- H3: `person.write` carries all four collections; a Briefing item delete
  travels as a tombstone `set`; an outbox `merge` becomes a patch; a delete of
  a run or a daily log is still refused (only a move's exact removal makes
  one). M1: `aheadOfClock` (also `updatedAt` and `deletedAt` values) drops a
  write `future`; `settle` uses the merge's readability; the import skips
  ahead rows (`ImportResult.skippedFuture`, `CollPlan.skipped`, left out of the
  read-back). M2: the door's read → decide → write under the lock; a merge
  import of person collections re-reads each row before writing it. M5: a later
  delete is kept in `fieldAt.deletedAt` and answers `applied: true`. L1:
  `null` = absent, also inside objects. L2: `pushedCountOf` counts the person's
  (`by: 'you'`) entries that moved the due later; the counter is no longer
  written. L3: a `set` removes, at its own time, fields it does not mention
  (except the row's naming fields and `deletedAt`). `tombstoneIfStill` writes
  the delete's time even when it answers `newer`. Board twin synced (27
  functions, parity test).

**Two decisions after the report:**

1. **M3 was not order-independent:** a later patch landing after the delete
   leaves a tombstone, before it a live row with only that field. **A row is
   deleted iff `fieldAt.deletedAt` ≥ `fieldAt.setAt`**, where `setAt` is the
   time of the row's last create or `set` (a row from 0.9: its `createdAt`,
   else `updatedAt`). Patches never move `setAt`, so a patch never revives a
   row in either order; its fields are still stored (hidden while deleted) and
   a later `set` replaces the whole row anyway. Merges take `setAt` and
   `deletedAt` like any field. The rule "deleted when `deletedAt` ≥ every
   other field" is replaced; M5's kept delete time stays.
2. **The re-read reads a whole collection per row written** (no single-row
   read in the store interface): quadratic on a large pull, and costly on
   Firestore. The store interface gains single-row reads for the four person
   collections (both providers, the memory store, the board's twin if it
   reads rows), and the import's re-read uses them.

### Slice Q as built (digest staleness, timeouts, holds; 2026-11-30)

1105 tests in `src/` (1104 pass, 1 skipped), 89 in `web/`; `person-pull.test.ts`
and `client.test.ts` 10 of 10.

- `pulledDigest: { <id>: { export, record } }` (`PulledEntry` in
  `db/types.ts`; an old plain string reads as `{ export, record: null }`);
  due when the record digest differs from `export` and from the `record` seen
  at the last pull. `onExportDigest` republishes the record when the export
  finds it stale. `recountDue`: a non-master holding rows recounts every 10
  min, a failed count each minute. The take-over records its entry (L5). The
  pull with `skippedFuture > 0` merges, records nothing and fails (backoff,
  then `person:pull:<id>` after an hour). `web/lib/types.ts` still has the
  old `pulledDigest` type (nothing on the board reads it).
- The lock is taken in `importPerson` (the one entry of the pull's, the
  take-over's and the old-layout import) and around the auto-unpause's
  read and write; nothing inside either holder calls the door or another
  holder; `importBundle` takes none (checked against slice R).
- M4: `needs_update` stays queued (retry 60 s, and when the follower comes
  back online); `PeerNet.call(…, { queue: true })` queues it too.
- Connect timeout: `CONNECT_MS` 10 s, `FollowerOptions.connectMs`; a timeout
  is an `away` failure and the backoff goes on.

### Slice S as built (deleted iff deletedAt ≥ setAt; single-row reads; 2026-11-30)

1109 tests in `src/` (1108 pass, 1 skipped), 90 in `web/`, tsc clean, `next
build` ok.

- `isDeleted` / `liveRows`: deleted iff `fieldAt.deletedAt` ≥ `setAt`
  (`setTimeMs`). A `set` stamps `setAt` (`withSetAt`, `stampAll`,
  `stampWriteTime`); patches never carry it; a tombstone sent as a set is a
  delete and does not move it. **`setAt` of a row with no `fieldAt` (0.9) is
  its `updatedAt`** (0.9 wrote every change as a whole row; the slice's
  departure from "createdAt", accepted: with `createdAt` an older queued write
  would beat a later 0.9 edit); a row with `fieldAt` but no `setAt` (earlier
  branch builds) reads `createdAt`, else `updatedAt`. A merge compares against
  the stored row's set time as read, so an older set cannot push `setAt` back.
  An ahead `setAt` never protects a row.
- A delete clears every field not later than it, whatever the result; later
  fields stay (hidden while deleted). A set or patch that leaves a deleted row
  deleted is dropped `deleted` and nothing is stored (the M3 special case is
  gone; the visible row is the same in every order).
- `getReminder(projectId, uid)` on `SessionWriter` (docstores: memory and
  Firestore and their wrappers; PocketBase; `topicWriter`); the merge import's
  re-read uses it (one single read per row written, tested with a spy).

**Left in files the slice could not touch, given to slice T:** the door's
`personRaw` reads a whole collection to find one row; the door removes a
reminder from its topic on every `delete` op, even one a later `set` keeps
live; comments in `ops.ts` describe the old rule; `tombstoneIfStill` reads the
whole collection; `web/lib/types.ts` has the old `pulledDigest` type.

### Slice T as built (2026-11-30)

`personRaw` uses single-row reads; after a `person.write` the topic entry
follows the stored result (removed only when `isDeleted`, for every op);
`ops.ts` comments state "deleted iff `fieldAt.deletedAt` ≥ `setAt`";
`tombstoneIfStill` re-reads with `getReminder`; the board's `pulledDigest`
type matches. An unchanged write leaves the topic as it was.

Checks by the designer: `src` 1111 tests, 1110 pass, 1 skipped; `web` 90,
`next build` ok; `plugins/ks/scripts` 166 of 167; tsc and `bash -n` clean.

## 37. Review round 22 (the checking session, 2026-11-30), and one convergent model

Code only. Its run: `src` 1087 of 1088 (its usual 23 fewer; 1 skipped), `web`
90, `plugins/ks/scripts` 166 of 167; type checks and `bash -n` clean.

**Found right:** the lock (FIFO, a throw releases, no holder reaches another);
the import's re-read; ahead times (a set and a delete with an ahead time and no
stored row are dropped `future`); `setAt` with sets, deletes, equal times,
pause reuse and the auto-unpause in every order; no reader decides deletion by
the old rule; the twin matches; the widened `person.write`; the digest loop is
gone; the connect timeout.

**High.** H1: a whole-row `set` gives a removal time only to fields the stored
row holds when it arrives, so a patched field survives in one arrival order
and not the other (the Slack re-paste, the pause, and the hand-over of an old
master's outbox `set`, which is that Mac's whole row after its own patch); a
set with no times is stamped now and removes every field it lacks. H2: a
patch on a tombstone is dropped for good, while a tombstone keeps fields newer
than the delete: once a later set brings the row back, the text depends on the
order.

**Medium.** M1: the import's re-read and the auto-unpause ignore the master's
own pending outbox entry. M2: the 10-minute recount is a timed Firestore read
(against the "no timed Firestore reads" rule). M3: a newer Mac's `person.write`
to an older-build master (same `SCHEMA_VERSION`) answered `bad_request` goes
to `failed/`. M4: the lock is held for a whole import (minutes for thousands
of rows; door writes wait and re-send); PocketBase calls have no timeout.

**Low.** L1: a row with `fieldAt` but no `setAt` from an earlier branch build;
L2: `isDeleted` reads times without the clock; L3: the board's delete of a row
it does not hold writes `projectId: ''` on PocketBase; L4: the Briefing CLI
creates again an item whose tombstone it cannot see, replacing the tombstone;
L5: a row with an ahead time is pulled again on every backoff; L6: any write in
the store outbox (even a session's) makes the person import return not ok;
L7: held writes beat a fixed clock's skewed writes (inherent).

### The designer's decision: one model in which every write commutes

Rounds 20 to 22 each found an order dependence, every time from a rule that
looks at what is stored when a write arrives (a removal time for the fields a
set finds, a patch dropped on a tombstone, `missing`). The rules are replaced
by one model in which applying the same writes in any order gives the same
stored row:

1. **A field is a last-writer-wins register.** Each field keeps its value and
   its time (`fieldAt`); a write or merge keeps the later time; **an equal time
   is broken by the value** (the larger key-sorted JSON wins), never by arrival
   order. (`null` and absent are the same value.)
2. **`setAt` and `deletedAt` are such fields too.** A `set` (a create, a
   re-paste, a pause) carries `setAt` = its time, unless it already carries a
   `fieldAt.setAt` of its own (a handed-over row: its own times are kept, and it
   is in effect a field-by-field merge). A delete carries `deletedAt`.
3. **A field is valid only when its time ≥ `setAt`.** Fields older than the
   row's `setAt` are from before the last create and count as absent (readers
   never see them; a write may prune them). So a set "removes" what it does not
   carry by its time alone, in every order (H1, and round 21's L3).
4. **A row is visible iff it has a `setAt` and `deletedAt` < `setAt`** (no
   `deletedAt`: visible). A row with no `setAt` (patches that arrived before the
   create) is stored but hidden; so is a deleted row with its later fields.
5. **No write is dropped except for an ahead time** (`future`, held by the
   sender as now). A patch on a tombstone or on a row not created yet is stored,
   hidden (H2): `deleted` and `missing` disappear as drop reasons, and with them
   the `person:dropped` entries for them. `older` remains only for a write
   whose every field loses (it changes nothing; answered ok).
6. **Stamps from one process are strictly increasing** (a stamp at or before
   the last one given is the last + 1 ms), so two edits in the same millisecond
   on one Mac keep their order. Slice I's "an equal time applies in
   `person.write`" is replaced by rule 1.
7. **Kept as lattices:** `dueHistory` (union) and the pushed due (a copy with
   `dueSetByYou: true` wins its group; both pushed: the later time). Ahead
   times are never stored (round 21 M1). `pushedCount` stays derived.
8. **Rows from 0.9:** `setAt` and every field at the row's `updatedAt`. No
   compatibility with earlier branch builds (L1 dropped). `isDeleted` needs no
   clock, since no ahead time is ever stored (L2).
9. **Readers** use one `visible(row)` and one `validFields(row)`; the board's
   twin and the parity tests follow.

**The rest.**
- **M1:** the import's per-row re-read and the auto-unpause overlay the
  master's own pending outbox entry (`withPending`), as `person.write` does.
- **M2:** no timed recount. A device recounts its digest at daemon start,
  after any person-level write this daemon makes to its own store (imports,
  the auto-unpause, the door's writes while it is the master), and after an
  outbox flush that wrote a person-level path; a failed count is retried with
  a backoff (a retry, not a schedule). PocketBase may keep its heartbeat count
  (a local read).
- **M3:** `bad_request` to a `person.write` stays queued (like
  `needs_update`) and raises a quiet problem naming the master and its
  version ("the master runs an older ks-flow").
- **M4:** the lock is taken per row in an import (re-read, merge, write),
  never across the whole import; every PocketBase call gets a 30 s timeout.
- **L3:** the board's delete of a row it does not hold fills `projectId` as
  the door does. **L4:** the Briefing CLI sees tombstoned items for identity
  and never creates again an item whose tombstone it finds; its create
  writes through the same field functions. **L5, L7:** accepted (the clock
  problem says why). **L6:** only person-level outbox entries make the person
  import wait.

### Slice V as built (M1 import half, M2, M3, M4, L6; 2026-11-30)

1132 tests in `src/` (1131 pass, 1 skipped), 90 in `web/`, tsc clean.

- M1: the import's `personBase()` lays this device's pending outbox entry over
  the stored row (`pendingRow`, `withPending`) before merging.
- M4: the lock per row inside the import; `importPerson` takes none (the lock
  is not re-entrant, so no caller may wrap an import in it). PocketBase:
  `withTimeout(pb, ms)` wraps `pb.send` (30 s, `cfg.pocketbaseTimeoutMs` for
  tests; not the realtime streams; the board's own client untouched).
- M2: `lib/person-recount.ts` `Recounter`: a count at start; `personRowsChanged()`
  after the door's writes and the waiting notes applied as master, the
  auto-unpause, and `Outbox.onPersonFlushed`; imports recount through
  `onPulled` and the take-over's end (a failed import does not; the next pull
  or flush covers it); a failed count retried 1, 2, 4, 8, 15, 15 min. No other
  timer; the heartbeat no longer retries a first count (PocketBase keeps its
  heartbeat count).
- M3: `bad_request` to a `person.write` stays queued **only while the master's
  last-hello version is older than this build or not known** (the slice's
  refinement, accepted: a malformed call to an up-to-date master would block
  the queue for ever); `person:old-master:<id>` (`lib/person-old-master.ts`).
- L6: `ImportResult.waitingPerson`; the person import waits only on
  person-level outbox entries.

### Slice U as built (the commutative model, interim; 2026-11-30)

`web` 92, `next build` ok; `src` tsc clean, 1143 tests: 1131 pass, **11 fail**,
1 skipped. Ten failures are tests in `port-store.test.ts` and
`master-takeover.test.ts` (files the slice could not edit) that still assert
the old rules (the target kept on an equal time or with no times; an ahead
target time not counting; a 0.9 field older than `setAt` taken); one is a
`net.test.ts` reconnect test under full-suite load. `daemon.ts` still has to
pass `pending` to `tombstoneIfStill`. Built: one `join` (normalise + prune),
`visible` / `validFields` / `view`, `StampClock`, `withIdentity`, `EPOCH` for
rows with no time, ties by value then time string; the pushed-due group exempt
from pruning; a seeded commutativity test (300 reminder and 300 item cases,
more than 10,000 orders) and a merge-lattice test.

**On hold:** the owner proposed (2026-11-30, Inbox) that notes and Briefing
items have no master at all: each Mac keeps what it creates, and other Macs
show and change them only while that Mac is connected, like cards. If the
owner confirms, the person-level sync of sections 33 to 37 is removed rather
than finished, and the ten failing tests go with it.

## 38. The owner's decision: notes and the Briefing are not synced (2026-11-30)

**This replaces the person-level sync of sections 17, 21, 24, 29, 33 to 37.**
Asked why notes need syncing at all, the owner answered (Inbox, thread
"Multi-project KS", 2026-11-30): "Why not just keep it simple? There is no
syncing at all. Whoever creates the notes, keep them. Just like every other
feature, they show up only while the system is active, while the system is
connected, because the system that is connected shows its own data, and
that's all." Read back to them and confirmed ("Okay then, let's rebuild it
that way"):

- **A note lives on the Mac where it was made.** Another Mac shows it while
  that Mac is connected, as cards are shown today (the last copy greyed out
  while it is away, as an away Mac's cards).
- **Editing or deleting a note made on another Mac** goes straight to that Mac
  over the link, like a card's actions. While that Mac is away, its notes
  cannot be changed from here (no queue, no later delivery).
- **Reminders** go off on the Mac that owns the note.
- **The Briefing** belongs to the Mac where the master session ran it (its
  items, runs, daily logs). Archiving an item from another Mac goes to that
  Mac, so it needs that Mac on. Moving the master session makes new Briefing
  items on the new Mac; the old ones stay where they are.
- **The master Mac stays**, but only as the Mac that runs the master session
  (Briefing, log-in, log-off), not as the keeper of notes.
- **Existing notes from 0.9** are copied once, at the first start, to the Mac
  that is the master then (the first-start copy as built), and stay there.
- Given up, knowingly: seeing or changing a Mac's notes while that Mac is
  asleep or off.

**What this removes** (to be confirmed against the code by the next session):
moving person rows at a change of master (the take-over's person import,
`master-takeover.json`'s person states), the pull from other Macs
(`person-pull.ts`, `person-digest.ts`, `personRows` / `personDigest` /
`pulledDigest` in records), queued person writes and their hand-over
(`peer/person-queue.ts`, `peer/outbox-handover.ts`, the `future` holds,
`person:held`, `person:dropped`, `person:old-master`), the merge rules and
per-field times (`fieldAt`, `setAt`, tombstones, `person-rows.ts`'s join, the
board twin `web/lib/personRows.ts`), `person-lock.ts`, `person-recount.ts`, the
"master only" rule for person rows in `person.write` / `person.get` /
`person.export` and in the board's routes, the master-only reminder and
Briefing listeners.

**What stays:** the links, doors and last copies; each Mac's store holding its
own rows (rule 1); the master device as the master session's Mac; the store
move (sections 25, 30, 31); recopy (sections 27, 29) and the first-start copy;
the command board; clocks; the `.env` rule; the follower kick and connect
timeout; the store-outbox for a Mac's own writes.

**For the next session to decide:** how a person row names its owner (a
`deviceId` as cards have); which door op carries an edit to the owner (the
existing `person.write`, re-scoped from "the master" to "the row's owner", or
the card-action path; the door's table must not grow); whether notices for a
connected Mac's notes also fire here (the read-back says: on the owner only);
what the Notes and Briefing pages show for an away Mac; the shared on/off
settings for Notes and Briefing; what happens to person rows other Macs
already hold in a trial part. Then one design pass, slices (Sonnet high unless
complicated), one check round, the commit (the owner has an open question on
it), and the two-Mac try.

## 39. The owner's decision: one shared Firestore for more than one Mac (2026-11-30)

**This replaces section 38, and with it the link layer for multi-Mac use.**
The owner, in the chat of 2026-11-30: "what if we make Firestore mandatory for
multi-device setup. So if it's a single device, we can always let them choose
PocketBase or Firestore, starting with PocketBase by default. And if it's
multi-device, then we can enforce Firestore only. That way we can remove
Tailscale and all these syncing stuff … I know we are going back to kind of
original implementation, but I feel we are making system complicated
unnecessarily." Asked to confirm "Firestore required once a second Mac joins;
remove Tailscale, the links and all note syncing": **yes**.

**The decision.**

1. **One Mac:** PocketBase (the default) or Firestore, as now.
2. **Two or more Macs: Firestore only, one shared database** (GCP project
   `ks-flow`, as today). Every Mac reads and writes the same database; there
   are no links, link codes, doors or Tailscale in ks-flow. A Mac joins by
   being on Firestore in that project.
3. **Notes, reminders, pauses and the Briefing** (items, runs, daily logs)
   are shared rows in that database, written by any Mac. A Mac that is
   offline writes to its outbox and syncs later; **the last write of a
   document wins** (as in 0.9). No master keeps them, nothing is taken over,
   pulled or merged. Notices fire on every Mac (each keeps its own fired
   state, as now).
4. **Cards, sessions and the backup index** stay each Mac's own rows (a Mac
   writes only its own); every Mac reads every Mac's rows, so the board shows
   all of them live.
5. **Commands between Macs** (start a ticket, a new session, backup, …) are
   rows in the shared database, followed with snapshot listeners. No timed
   Firestore reads (the rule stays).
6. **The master Mac** stays only as the Mac that runs the master session; the
   choice lives in the shared database.
7. **The store move** (`ks-flow store-switch --go`, sections 25, 30, 31)
   stays: it is the step from one Mac to two (move the first Mac from
   PocketBase to Firestore before a second joins).
8. **Removed:** `src/lib/peer/` and its board side (doors, links, mirrors,
   the away queue, `ks-flow link`/`unlink`, door publishing via Tailscale,
   clocks between Macs over `hello`), the doctor's Tailscale/door/links checks,
   and all of sections 17, 21, 24, 29 (the complete-set rule), 33 to 38's
   person-level sync. ks-flow no longer needs Tailscale (the Plannotator
   Inbox's own linking is separate and unchanged).
9. Given up, knowingly: more than one Mac without Google Cloud; concurrent
   edits of one note on two Macs while one is offline (the later write wins
   the whole note).

**For the next session to decide, first:**

- **The layout.** With one shared database, ask whether 0.10 can simply use
  0.9's flat layout (the collections at the root, each row with `deviceId`).
  If it can, the first-start copy, the mark, `unmark` / `mark`, `recopy`, the
  copy gate and the trial root (`FIRESTORE_ROOT=ksFlowTrial`) may all go too.
  Otherwise: which rows stay in per-Mac parts (`ksFlowDevices/<id>`) and which
  move to a shared area.
- How a second Mac joins (the doctor, `ks-setup`, a refusal to run a second
  Mac on PocketBase), and how an existing PocketBase Mac is told to move.
- What of the command board's hand-over rule (commands run only when
  announced through the door) is needed once commands are Firestore rows
  under deny-all rules and the Admin SDK.
- Versioning between Macs (each Mac's record carries its versions in the
  shared database).
- What of the store move, the `.env` rule and the master take-over code is
  still needed, and what can go.

Then a design pass (section 40), slices (Sonnet high unless complicated), one
check round (code only), the commit (the owner has an open question on it),
and the two-Mac try.

## 40. The design for section 39: 0.10 is 0.9.2 plus a one-command move (designer, 2026-11-30)

**In one line.** `main`'s ks-flow (0.9.2) already is section 39: several Macs
on one shared Firestore with the flat layout, one Mac on PocketBase. So the
rebuild does not strip the link build down. It puts `plugins/ks-flow` back to
`main` and adds a short list on top. The link build stays in history as the
variant commit (`git log --oneline main..multi-project`, the first commit).

**What this rests on** (three read-only inventories of the branch against
`main`, 2026-11-30, and the designer's own reading of `main`):

- Of the branch's change to ks-flow (229 files, +45,029 / −3,568), almost
  everything is links, per-Mac parts, person-level sync, the take-over or the
  store move. About 60 percent of the change to `daemon.ts` is link wiring.
- What is none of those is a dozen small fixes (the list is in "Kept" below).
- The store move as built is tied to the parts and to the person-level sync:
  `store-switch.ts`, `port-store.ts` and `move-journal.ts` import
  `first-copy`, `copy-gate`, `person-rows`, `person-lock`; they export "this
  Mac's own rows" from a per-Mac part, import them with `exact`, and write
  `meta/port` and `meta/left` per Mac. None of that maps onto a shared flat
  database.
- Multi-project step 1 (`plugins/ks`, `plugins/ks-karmasuite`) needs nothing
  of the branch's ks-flow: every ks-flow command it calls (`backup-enabled`,
  `card-owner`, `card-move`, `archive`, `device-id`, `update`,
  `store-check.js`) is on `main`.
- `main` has run on the owner's two Macs with a real Firestore. The branch's
  ks-flow has run on no real hardware.

### 40.1 The points section 39 left open

| Point | Decided |
|---|---|
| The layout | 0.9's flat layout, unchanged: collections at the database root, rows carry `deviceId`. The data format stays `schemaVersion` 1. No per-Mac part, no first-start copy, no gate, no mark, `unmark`, `mark` or `recopy`, no `firestore_root`, no trial root. Updating a Mac from 0.9.2 moves no data. A `ksFlowDevices` collection, should one exist from a trial, is read by nothing. |
| How a second Mac joins | As in 0.9: the Mac is put on Firestore in the same project (`ks-setup store firestore --project <id> --credentials <key.json>`), its daemon starts, finds `meta/settings` and writes its own `devices/<id>`. Nothing links two Macs. |
| A second Mac on PocketBase | Nothing to refuse: two Macs on PocketBase are two separate boards, and neither can know of the other. The doctor's `ks-flow:store` line says a PocketBase board is this Mac only, and names the move. |
| A PocketBase Mac that should join | One command, typed by a person on that Mac: `ks-flow store-switch --go` (40.3). |
| Commands between Macs | As in 0.9: rows in `deviceCommands`, followed by one listener per Mac, taken once in a transaction, a fixed list of commands, no free text. The hand-over rule (announce through the door, digest) goes: it needed the door, and it protected PocketBase's public table, which has no commands again. Who may post a command is whoever holds the service-account key (deny-all rules, Admin SDK only), as in 0.9. On PocketBase the message board answers "needs the Firestore store", as in 0.9. |
| Versioning between Macs | As in 0.9: `meta/settings.schemaVersion` and `version`, raised only upward and never by a dev build; a Mac behind on the data format is read-only and updates itself. |
| The master Mac | As in 0.9: `meta/settings.masterDeviceId`, set in Settings → Devices. It only says which Mac runs the master session. Nothing is taken over. |
| Notes, reminders, Briefing | As in 0.9: shared rows, written by any Mac's board, the outbox while offline, the last write of a document wins. |
| The store move, the `.env` rule, the take-over code | The take-over goes. The move is rebuilt small (40.3). The "`.env` wins for the store names" rule goes with the old move: it existed so that a move's rewrite of `.env` could not be overruled; the new move writes the same lines `ks-setup store` writes, by the same code. |

### 40.2 What goes, what is kept

**Goes** (everything in the variant commit under `plugins/ks-flow` that is not
listed under "Kept"): `src/lib/peer/`, `ks-flow link` / `unlink`, the door,
Tailscale, the mirrors and the away queue; the per-Mac parts, the first-start
copy, the gate, the mark and `recopy`; `ks-flow port-store`; the person-level
rows, pull, digest, queue and tombstones; the master take-over; the store
choice in the shared settings, Settings → Store, the lock, the journal, the
hold, `meta/left`, `--back`, `--carry-this-store`; the `.env` rule's four
readers; the command hand-over; the PocketBase `device_commands` table; the
linked-clock check. In `plugins/ks`: the doctor's `ks-flow:door`,
`ks-flow:links` and `ks-flow:master`, the reworked `ks-flow:store` and
`ks-flow:device`, `ks-setup store`'s refusal, `ksc_flow_*` in `ks-config.sh`,
the "link the two Macs" message of a refused `card-move`, the link steps in
the setup skill and the rules, and the 18 tests of `lib/ks-setup.spec.ts` that
test them. `plugins/ks-master` goes back to `main`.

**Kept**, each ported onto `main`'s code by a slice that first confirms it
still applies there, and drops it with a note when it does not:

1. `bootstrap.sh`: a newline before the PocketBase admin keys are appended to
   `.env` (the first key was glued onto a last line that had no newline).
2. The board and the daemon read the PocketBase address by one rule (the
   board no longer takes a raw `POCKETBASE_PORT` that no daemon reads; an
   empty `POCKETBASE_URL` means the local server).
3. PocketBase deletes count only "already gone" (404) as done; any other
   failure is an error.
4. A PocketBase call that never answers is given up after 30 s.
5. Problems of jobs and listeners that no longer exist are closed at start.
6. The board counts this Mac's own cards as live before its device record
   exists.
7. The test for `reminders-fired.ts` (firing and re-nagging never touch the
   reminder's `updatedAt`).
8. The board's `typecheck` and `test` scripts, with the tests that still have
   a subject.

The first inventory read the big diffs by their headers only, so a second pass
read every line of the diff of `daemon.ts` (2,809 lines) and of the 25 other
modified files under `src/` (4,942 lines), `main` against the variant commit,
looking only for changes that are none of the dropped features. It found three
more, and nothing else:

9. `recomputeDevice` in `daemon.ts` stores the signature of the device facts
   before it writes them. A write that fails is then never tried again until
   the facts change, and the error leaves the card recompute. The signature is
   kept only when the write worked.
10. A pause record that cannot be deleted is logged (it was swallowed).
11. `ks-flow briefing evidence` appends to the row it re-reads just before the
    write, not to its first read, so a change the person made in between is
    not written over.

Looked at and not kept: a command whose `createdAt` lies in the future is
expired (in `main` it runs at once, which is harmless without the door); the
`addOne` re-read guard for a due time the person set in the same instant (it
leans on per-field stamps); `docstores.ts` (it writes whole documents, and so
does `main`'s Firestore provider).

Not kept, though independent: the restart refactor (`lib/restart.ts`), the
`configFromEnv` split, the daemon's PocketBase Slack-name store, the provider
contract test. They served code that goes, or are refactors with no use left.

### 40.3 The move: `ks-flow store-switch --go`

The step from one Mac to two (section 39, point 7). It replaces 0.9's
`ks-flow migrate-store --write` followed by `ks-setup store firestore …` and a
restart, with one command that does the three in order. It is still typed by a
person in a terminal on that Mac, asks once before it writes, and has no
`--yes`. The daemon never does it.

`ks-flow store-switch --go --project <gcp id> --credentials <key.json>`:

1. **Check.** This Mac is on PocketBase and PocketBase answers; the key file
   can be read; Firestore answers; the database's data format is not newer
   than this build's (else: update first).
2. **Count, then ask.** Read what PocketBase holds that the daemon cannot
   rebuild (reminders with notes and pause flags, Briefing items, runs and
   daily logs, master events, the backup index and run history, the Slack
   names), compare with the database by id, and print per collection: to
   add, to replace (this Mac's row is the newer), left as it is. One y/N.
3. **Copy.** Write the rows to add and to replace. A row the database has and
   that is the same age or newer stays. Nothing is removed, in either store.
   Read the counts back.
4. **Settings.** A database with no `meta/settings` and no `meta/project` (a
   new one) gets `meta/settings` from this Mac's, with this Mac as the master.
   A database that has one is left as it is: this Mac joins that board.
5. **Switch.** Write the store lines into the data folder's `.env`, by the
   code `ks-setup store` uses.
6. **Restart** ks-flow. The daemon writes its cards, sessions and device
   record at start, as it does on any start.

Why there is no lock, journal or undo: nothing is removed anywhere, and `.env`
is written after the copy. A run that stops before step 5 leaves the Mac on
PocketBase exactly as it was; running it again writes the same rows. After
step 5 the Mac is on Firestore, and its PocketBase store is still on disk as
it was at the move: `ks-setup store pocketbase` and a restart go back to it
(what was written after the move stays in Firestore). There is no `--back`.

Accepted: ks-flow keeps running during the copy (PocketBase runs with the
daemon), so a note changed in the seconds between the copy and the restart
stays in PocketBase. The command says so before the y/N.

`ks-flow migrate-store` goes (the new command is the same copy, safer, and
whole). `ks-flow store-switch --status` is not built: `ks-flow status` already
says which store a Mac is on.

The daemon is not changed for a new database. A first idea, "the daemon
creates `meta/settings` itself when the database has neither `meta/settings`
nor `meta/project`", was dropped the same day: `main`'s daemon writes
`meta/project` itself while it waits for the backfill, so "neither exists" is
not a safe test inside the daemon. The move's step 4 covers the usual way
onto a new database (a Mac starts on PocketBase, the default, and moves). A
Mac set straight to Firestore on an empty database with `ks-setup store`
still gets the backfill sentence, as in 0.9; the docs will say to use the
move instead. A database that has `meta/project` and no `meta/settings` (one
from before devices) is refused by the move with that same sentence.

### 40.4 Slices

Implementation subagents on Sonnet (high) unless said otherwise; the designer
reruns every suite after each slice.

| Slice | What |
|---|---|
| V | `plugins/ks-flow` back to `main` (the designer, with git). Suites green as on `main`. |
| W | `plugins/ks`, `plugins/ks-master`, the marketplace file and the root `CLAUDE.md`: every hunk that belongs to the link build back to `main`'s text; multi-project step 1 untouched. This is a revert, not a docs pass: the rules, skills and `CLAUDE.md` are read by agents as instructions and must not name commands that are gone. |
| X | The kept fixes of 40.2 (1 to 8, then 9 to 11 as a follow-up), onto `main`'s code, each with its test where one can be written. |
| Y | The move (40.3), with tests over the memory store; the doctor's `ks-flow:store` line names it on PocketBase; `ks-flow` 0.10.0. |
| Z | One check round by the checking session (code only), Highs fixed, then the docs for what changed (the move, the kept fixes), then the commit question to the owner, then the two-Mac try. |

Versions: ks-flow 0.10.0 (one new command, one retired); ks 1.5.1 as on the
branch; ks-master back to 0.1.1.

### 40.5 As built: slices V and X (2026-11-30)

**V.** `plugins/ks-flow` and `plugins/ks-master` are `main`'s content again
(`git restore --source=main`); the marketplace file names ks-flow 0.9.2 and
ks-master 0.1.1 until slice Y raises ks-flow. Measured on that state: 314
tests in `plugins/ks-flow/src`, all pass; the type check clean.

**X.** The eleven kept fixes are on top, in 14 files. Measured by the designer
after the slice: 326 tests in `src` (all pass), type check clean; 7 tests in
`web` (all pass), type check clean, `next build` compiles; `bash -n` on
`bootstrap.sh` clean.

- 1: `env_end_newline` in `bootstrap.sh`. No automated test (`bootstrap.sh` is
  not run by a test); tried by hand on a file with no last newline.
- 2: `web/lib/pbEndpoint.ts`, used by `boardConfig.ts` and `serverdb.ts`;
  `config.ts` takes an empty `POCKETBASE_URL` as the local server. The daemon
  and `bin/ks-flow` read only the plugin option `pocketbase_port`; the board
  was the one reader of a raw `POCKETBASE_PORT`.
- 3: `deleteWhere` in the PocketBase provider. `main` had one delete with a
  catch-all, `deleteReminder`; it is the one switched. Its one caller in
  `src/`, the pause-record delete in `reminderTick`, logs a failure (fix 10).
- 4: `withTimeout`, `PocketbaseTimeout`, `pocketbaseTimeoutMs`.
- 5: `deadProblemKeys`, `scheduler.names()`, one call in `startWatchers()`.
  `main` already closed dead `listener:*` keys; the new part is `job:*`, and
  closing one sends no "works again" notice.
- 6: `liveCardTest(devices, setUp, self)` on the board.
- 7, 8: the `reminders-fired` test; the board's `typecheck` and `test`
  scripts with `test/register.mjs`, and tests for fixes 2 and 6.
- 9: both branches of `recomputeDevice` (the device facts, and the legacy
  `meta/project` write, which had the same order) keep the signature only
  after the write worked, and log a failure.
- 10: the pause-record delete logs a failure.
- 11: `evidence()` appends to the re-read row. A row that is gone at the
  re-read is "not found", as at the first read (before, it was written back).

Noticed and left: `main`'s own loop that closes dead `listener:*` keys sends a
"works again" notice for them; `bin/ks-flow` does not check that the
PocketBase port is a number; the daemon's `lib/liveunits.ts` has no `self`
fallback (the board's twin has it now; the daemon reads its own record from
memory, so it is not needed there, not checked further).

### 40.6 As built: slice W (2026-11-30)

Outside `plugins/ks-flow`, every hunk of the link build is back to `main`'s
text, and multi-project step 1 is as it was. Measured by the designer: 146
tests in `plugins/ks/scripts`, 145 pass; the one failure is the old shim test
("shims: rewrites the v2 shims…"), which fails the same way before the slice.
`bash -n` clean on `ks-setup`, `lib/ks-config.sh`, `lib/peer-name.sh`.

- `scripts/ks-setup`: `door_check`, `links_check`, `master_check`,
  `store_check`, `flow_store_label` and `set_store_line` are gone; the
  `ks-flow:store`, `ks-flow:firestore-key`, `ks-flow:device` and
  `ks-flow:version` checks and `ks-setup store` are `main`'s. The `projects`,
  `profile` and `profile:plugin` checks stay.
- `lib/ks-config.sh`, `skills/setup/SKILL.md`, `skills/config/SKILL.md` and
  `lib/ks-setup.spec.ts` have no difference from `main` left (the spec file's
  whole change was 18 tests of the link build and their helper).
- `lib/worktree.ts`: a refused `card-move` throws `main`'s message again;
  `lib/worktree.spec.ts`, which tested only the "link the two Macs" message,
  is deleted.
- `lib/peer-name.sh`, `rules/ks-rules.md`, `scripts/README.md`: the link
  wording is `main`'s; the step 1 parts stay.
- Root `CLAUDE.md`: the ks-flow, Briefing and ks-master bullets, the Setup
  paragraph and the version paragraph are `main`'s; the step 1 parts stay.
  The designer compared the Setup paragraph word by word: everything the
  link build had added to it was link, store or master text.
- Left for the docs step: `plugins/ks/RELEASES.md` (its 2026-11-30 entry
  still describes the link build) and the versions.

### 40.7 As built: slice Y, the move (2026-11-30)

The owner chose the smaller move (Inbox, 2026-11-30: "Yes, the smaller move").
`ks-flow store-switch --go --project <gcp id> --credentials <key.json>` is
built as 40.3 says; `ks-flow migrate-store` and
`src/migrate-pocketbase-to-firestore.ts` are gone. ks-flow is 0.10.0.

- `src/lib/store-switch.ts`: the six steps as one function over handed-in
  dependencies, and `sortRows` (add; replace only when both rows have an
  `updatedAt` that reads as a time and this Mac's is strictly later; else
  leave). `src/store-switch.ts`: the entry with the real stores.
- The copy list is the old script's: reminders, briefingItems, briefingRuns,
  dailyLogs, masterEvents, backupRuns, backupUnits, slack_names. Master events
  are read page by page (the old script read one page of them).
- A device-owned row (masterEvents, backupRuns, backupUnits) without a
  `deviceId` gets this Mac's. Current PocketBase rows carry one; rows from
  before devices may not.
- `meta/settings` on a new database: the shared blocks of this Mac's
  PocketBase `meta/settings` (else of `board-settings.json`), `masterDeviceId`
  this Mac, `sharedUpdatedAt` now: the shape `checkDeviceMode` creates on
  PocketBase. The daemon raises the version fields at its start.
- Order of the checks: usage (exit 2), terminal, store is PocketBase,
  PocketBase answers, key file reads, `ks-setup` found, Firestore answers,
  data format not newer, not a database from before devices.
- `ks-setup` and `ks-flow restart` are run with the environment the command
  started with, not with the old store lines that loading `.env` adds.
- The read-back checks that every written id is there, not its content.
- The doctor's `ks-flow:store` line on PocketBase says the board is this Mac
  only and names the command.

Measured by the designer: 354 tests in `plugins/ks-flow/src` (all pass; 28
are the move's), type check clean; 7 in `web`, type check clean; 147 in
`plugins/ks/scripts`, 146 pass (the old shim test fails as before); `bash -n`
clean on `bin/ks-flow`, `bootstrap.sh`, `ks-setup`, `lib/ks-config.sh`.

**Found by the designer reading the diff, and repaired:** the slice had
deleted four cases from `bin/ks-flow` (`install-daemon`, `stop`, `restart`,
`set-project`) while replacing `migrate-store`; no test reads that script, and
`restart` is the command the move itself runs. They are back, word for word
from `main`; the script's difference from `main` is now the header line, the
`store-switch` case and the usage line. After that the designer read the
difference from `main` of every file a slice touched for anything else
removed by accident, and found nothing.

**Run by no test:** the entry `src/store-switch.ts` (the real PocketBase and
Firestore, the prompt, `ks-setup`, the restart) and `bin/ks-flow`. Never tried
on a real Mac.

### 40.8 Review round 23 (the checking session, 2026-11-30)

One round, code only, from a frozen snapshot of the tree after slice Y (the
checking session rebuilt it from `main` plus the snapshot and measured the
same test counts). The revert was found clean on all four questions (nothing
outside ks-flow names a command, file or check that is gone; nothing of
multi-project step 1 was removed; `bin/ks-flow` has every case of `main`'s).
Each of the eleven fixes was read as right on `main`'s code. All findings are
in the move.

| # | Finding | What was done |
|---|---|---|
| H1 | A relative `--credentials` path: the command reads the key from the terminal's folder, `ks-setup store` writes the path as typed, and the daemon and the board then look for it from their own folders. The Mac ends on a Firestore it cannot reach while the command says it worked. | Fixed: the path handed on is absolute (a leading `~/` is kept as typed). |
| M1 | The source is read before the question and copied after it: what ks-flow writes to PocketBase while the question sits is not copied, and a second run refuses ("already on Firestore"). | Fixed: read and sorted again after the yes; the printed counts are a preview. |
| M2 | "Replace when newer" can undo an archive: Briefing item ids come from the Slack thread and daily-log ids from the date, so two Macs hold the same ids, and a PocketBase row touched later replaces the shared row whole, status included. | Fixed by a simpler rule, decided by the designer: **the move only adds.** A row whose id the database has is left as it is, always. A Mac that moves joins the board as it is. This changes one sentence of what the owner approved ("replaced only when this Mac's is the newer one"); they are told, with the choice to have it back. |
| M3 | Rows without `updatedAt` (reminders, backup rows, master events, Briefing runs, Slack names) were never compared, and the count line did not say so. | Covered by M2's rule: the line now reads "already there", and the sentence under it says such rows are not compared. Still true, and logged: after going back to PocketBase and moving again, edits made there to rows the database has stay behind; a unit both Macs have (the main checkout) keeps the other Mac's backup-index row, which costs one re-upload. |
| L1 | `ks-setup store` writes the four `.env` lines one by one, `DB_PROVIDER` first; a stop in between reads as the emulator. | Fixed: `DB_PROVIDER` is written last. |
| L2 | `ks-setup store` can exit 0 when the `.env` write failed (an unwritable data folder); the move then restarted and reported Firestore. | Fixed in the move: it reads the store back from `.env` after `ks-setup`, and stops when it is not Firestore. |
| L3 | A client-email and private-key pair set for the daemon wins over the key file; the move clears it only for its own run, so the move can check one identity and the daemon use another. | Logged. |
| L4 | `ks-setup store` needs `KS_PROJECT_ROOT_PATH`; without it the move fails at the switch, after the copy and after the settings were created. A second run is safe. | Logged. |
| L5 | Settings created and the switch then failing leaves a database whose master is a Mac that is not on it yet; a second run on that Mac repairs it. | Logged. |
| L6 | `recomputeDevice` now logs a failed write where it threw to its caller; a write that keeps failing for a reason other than the network is only in the log. `wroteLegacyProject` is set before the write, failed or not (as in `main`). | Logged. |
| L7 | A note deleted on the shared board after a first move comes back on a second move from the old PocketBase copy. It follows from "never deletes". | Logged. |

Per the working rule there is no second check round: the fixes above are
covered by tests and read by the designer.

**As built after round 23.** 40.3's step 2 and step 3 are changed by this:
there is no "replace"; the count line reads `add N, already there N`, both
stores are read again after the yes, and the copy uses that second reading.

- `keyPath(typed, cwd)` in `lib/store-switch.ts`: `~` and `~/…` stay as
  typed, anything else is resolved against the folder the command runs in;
  the one value serves the key check, the Firestore config and `ks-setup`.
- `sortRows` returns the rows to add and the number already there.
- `storeInEnv(text)` reads the store a `.env` text names (the first
  `DB_PROVIDER` line, else Firestore when the mode is `cloud` and a project
  is set, else PocketBase), and the move stops without restarting when it is
  not Firestore after `ks-setup`.
- `ks-setup store firestore` writes the key, the project, the mode and then
  `DB_PROVIDER`. The designer changed the slice's order (mode first) to this
  one: ks-flow takes "cloud with a project" as Firestore even with no
  `DB_PROVIDER` line, so the key has to be there before the mode is.

Measured by the designer: 361 tests in `plugins/ks-flow/src` (all pass; 35
are the move's), type check clean; 7 in `web`, type check clean; 147 in
`plugins/ks/scripts`, 146 pass (the old shim test); `bash -n` clean on the
four scripts. `bin/ks-flow` differs from `main` by 8 lines added and 8
removed, as after the repair.

Docs brought in line with the code after the round (not checked by the
checking session): `plugins/ks/RELEASES.md` (the 2026-11-30 entry rewritten),
`plugins/ks-flow/README.md` ("Moving from PocketBase", the command table),
the root `CLAUDE.md` (the move in the ks-flow paragraph), the setup skill
(which command for which Mac), and a note on the dropped section of
`docs/multi-project-design.md`.
