#!/usr/bin/env node
// daemon.ts — the ks-flow ingester. Always-on (launchd), single project.
//
// Pipeline:
//   backfill (worktree-enumerated projects/ dirs) → chokidar tail of session
//   JSONL + events.jsonl + workflow/**/state.yaml → derive → join → store.
// Only the daemon writes to the DB. Ingestion bookkeeping stays local
// (checkpoints.json); only derived documents go to the store.
import chokidar from 'chokidar';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { loadConfig, readProjectConf } from './lib/config.js';
import { createProvider } from './lib/db/index.js';
import { createFirestoreProvider } from './lib/db/providers/firestore.js';
import { firstCopy } from './lib/first-copy.js';
import { recopyCheck } from './lib/recopy.js';
import { readPersonRows, storeIdentity } from './lib/port-store.js';
import { importPerson, MasterTakeover, personBundle, personGate, waitingSentence, type TakeoverState } from './lib/master-takeover.js';
import { countRows, type HolderRecord, PersonPuller, type PulledEntry, pulledDigestOf, rowsDigest } from './lib/person-pull.js';
import { Recounter } from './lib/person-recount.js';
import { OLD_MASTER_PREFIX, OLD_MASTER_TITLE, oldMasterKey, oldMasterText } from './lib/person-old-master.js';
import {
  DROPPED_TITLE,
  droppedKey,
  droppedText,
  expiredDropped,
  HELD_KEY,
  HELD_OWN_TEXT,
  HELD_TITLE,
  heldText,
  PULL_STUCK_PREFIX,
  PULL_STUCK_TITLE,
  pullStuckKey,
  pullStuckText,
} from './lib/person-problems.js';
import { POCKETBASE_DATA } from './lib/paths.js';
import {
  choiceProblemText,
  ENV_FILE,
  fileChoice,
  leftCheck,
  runningPlace,
  storeState,
  type DeviceStoreState,
  type MovePlace,
} from './lib/store-switch.js';
import { startOutboxFlusher } from './lib/db/outbox-flusher.js';
import { withPersonLock } from './lib/person-lock.js';
import { liveRows, overlayQueued, tombstoneIfStill } from './lib/person-rows.js';
import type {
  BackupRunDoc,
  BackupUnitDoc,
  BriefingItemDoc,
  DeviceCommandDoc,
  DeviceDoc,
  DeviceMasterStatus,
  LiveSession,
  MasterEventDoc,
  MasterRequestDoc,
  ReminderDoc,
  SessionDoc,
  SessionWriter,
  WorkUnitDoc,
} from './lib/db/types.js';
import { backupSettings, briefingSettings, reminderSettings } from './lib/boardsettings.js';
import { composeNotices, owedNotices, recordNotices } from './lib/briefing/notices.js';
import {
  decideManualStart,
  decideSchedule,
  decideSupervision,
  MASTER_RESTART_CMD,
  MASTER_START_CMD,
  masterDir,
  pendingRequests,
  pidIsClaude,
  readDaemonState,
  readHeartbeat,
  readNotices,
  readSession,
  runMasterCommand,
  schedulePrompt,
  takeStartRequest,
  writeDaemonState,
  writeNotices,
  writeRequest,
  BOARD_PROMPTS,
  masterStatusSig,
  readMasterStatus,
  writeStartRequest,
  ksScriptsDir,
} from './lib/master.js';
import { isMasterDevice, MasterRequestGate, masterUnreachable, masterUnreachableText } from './lib/master-device.js';
import { masterEvent, recordMasterEvent, scheduleRequestEvent, supervisorEvent } from './lib/master-events.js';
import {
  defaultDeviceName,
  deviceConfigFile,
  ensureStoredDeviceId,
  readDeviceFile,
  resolveDeviceId,
  writeDeviceFile,
  type DeviceFile,
  type DeviceIdResolution,
} from './lib/device.js';
import { planSelfLabel } from './lib/device-label.js';
import { listDevices, writeDevicesCache } from './lib/device-list.js';
import { sharedBlocks } from './lib/device-backfill.js';
import {
  BOARD_SETTINGS_FILE,
  fileMasterId,
  linkedSettingsDocs,
  readBoardSettings,
  SETTINGS_DOC_ID,
  settingsTopicDoc,
  syncLinkedSettings,
  writeBoardSettings,
} from './lib/sharedsettings.js';
import { hasNoBlocks, restoreFromStore, sharedPatch, sharedSig } from './lib/settings-store.js';
import { ClockWatch, clockProblemText } from './lib/linked-time.js';
import { pruneFired, readFired, recordFired, shouldFire, writeFired } from './lib/reminders-fired.js';
import { CardOwners } from './lib/ownership.js';
import { ownerLookup } from './lib/card-owner.js';
import { activeRun, doneSweeps, lastSweepAt, listRuns, runStatus, type BackupRun } from './lib/backup-runs.js';
import { createHash } from 'node:crypto';
import { listObjects, readArchiveSettings, resolveGcsConfig, type RemoteObject } from './lib/archive-core.js';
import { bucketRoot, unitStatuses } from './lib/transcript-archive.js';
import { writeBackupStatus, type BackupStatusFile } from './lib/backup-status.js';
import { notify, terminalNotifierAvailable } from './lib/notify.js';
import { ksPluginRoot, liveRoot, rootContext } from './lib/ksroot.js';
import { parseKsSetup } from './lib/update.js';
import { cloneState, detectBuild, realGit } from './lib/build-info.js';
import { linkedReleases, marketplaceVersions, newerAnnounced } from './lib/release-announce.js';
import {
  currentRelease,
  decideRelease,
  updateTarget,
  decideVersion,
  linkedVersion,
  newInRelease,
  readReleaseCheck,
  readUpdateState,
  readVersionStatus,
  releaseCheckFrom,
  RELEASE_CHECK_FILE,
  SCHEMA_VERSION,
  startupStatus,
  writeReleaseCheck,
  writeUpdateState,
  writeVersionStatus,
  type CodeVersion,
  type VersionStatus,
} from './lib/versioning.js';
import {
  addOverlay,
  applyLine,
  materialize,
  newAcc,
  type SessionAcc,
} from './lib/derive.js';
import { parseComplete, readRange } from './lib/jsonl.js';
import { Checkpoints } from './lib/checkpoints.js';
import { startPocketbase, type PbHandle } from './lib/pbserver.js';
import { currentPhase, unitCompleted } from './lib/phasemodel.js';
import { joinUnit, sessionMatchesUnit } from './lib/join.js';
import { CLAUDE_SESSIONS_DIR, readLiveProcesses, toLiveSession, type LiveProcess } from './lib/claude-sessions.js';
import { peerSessions, peerSessionsSig } from './lib/peers.js';
import { parseStateYaml, worktreeHolding } from './lib/stateyaml.js';
import {
  CLAUDE_PROJECTS_DIR,
  DAEMON_LOG_PATH,
  DATA_DIR,
  encodeProjectDir,
  EVENTS_PATH,
  expandTilde,
  workflowDir,
} from './lib/paths.js';
import { isInProject, listWorktrees, toplevel } from './lib/worktree.js';
import { dayStr, fileDay, pruneRotations, rotateFile } from './lib/rotate.js';
import { scheduler, type Scheduler } from './lib/schedule.js';
import { LiveMirror, type LiveSpec } from './lib/live-mirror.js';
import { liveSources, MASTER_LISTENERS } from './lib/live-sources.js';
import { deadProblemKeys, openErrors, recordError, resolveError } from './lib/errors-log.js';
import { JOB_TITLES } from './lib/job-titles.js';
import { COMMANDS_CLEANUP_MS, commandDigest, DeviceCommandQueue, refusal, runCommand, type Step, type StepResult } from './lib/device-commands.js';
import { daemonEventOf } from './lib/events-append.js';
import { PeerNet } from './lib/peer/net.js';
import { applyPersonWrite, buildOps, personAccess, READ_ONLY_OPS, releaseCardIn } from './lib/peer/ops.js';
import { AwayQueue } from './lib/peer/away-queue.js';
import { outboxHandOver } from './lib/peer/outbox-handover.js';
import { droppedReason, PersonQueueKeeper } from './lib/peer/person-queue.js';
import {
  briefingItemDocs,
  byId,
  commandStoreWithTopic,
  dailyLogDocs,
  DeviceRecord,
  MASTER_TOPICS,
  masterEventsWithTopic,
  newest,
  sessionDocs as sessionDocsTopic,
  TOPIC_LIMITS,
  TOPICS,
  topicWriter,
} from './lib/peer/publish.js';
import { doorProblemWanted, portListening, publishDoorIfWanted, type DoorPublishResult } from './lib/peer/door-publish.js';
import { execFor, findTailscale } from './lib/peer/tailscale.js';
import { LINK_REQUEST_FILE, outboxDir } from './lib/peer/layout.js';
import { readDoor, readPeers } from './lib/peer/files.js';
import { allowCopyWrites, openCheckHold, openStaleMoveHold, readCopyState, writeCopyState } from './lib/copy-gate.js';
import { EXIT_AFTER_MOVE_HOLD, moveHoldDecision } from './lib/move-hold.js';
import type { Doc } from './lib/peer/protocol.js';
import { fetchLinearFacts, type LinearFacts } from './lib/linear-sync.js';
import { MemorySync, type GitRun } from './lib/memory-sync.js';
import { expandHome } from './lib/ksconfig.js';
import {
  attachInbox,
  InboxReader,
  inboxRunning,
  readInboxLinks,
  plannotatorDataDir,
  readInboxRegistry,
  type ThreadSummary,
} from './lib/inbox.js';

const cfg = loadConfig();
const conf = readProjectConf();
if (!conf) {
  console.error('[ks-flow] no project.conf — run bootstrap or `ks-flow set-project <path>`. Exiting.');
  process.exit(0);
}
const { projectId, commonDir: PROJECT_COMMON_DIR, projectPath } = conf;

// ── this device (one board for several devices) ─────────────────────────────
// Generated once and stored as ks.KS_DEVICE_ID (lib/device.ts; KS_DEVICE_ID in
// the environment overrides), then read back on every start; also written to
// <dataDir>/device.json for the board and the CLIs. Every card, session and
// master event this daemon writes carries it.
let deviceIdError: string | null = null;
const DEVICE_ID: DeviceIdResolution & { stored: boolean } = (() => {
  try {
    return ensureStoredDeviceId();
  } catch (e) {
    deviceIdError = (e as Error)?.message ?? String(e);
    return { ...resolveDeviceId(), stored: false };
  }
})();
/**
 * This device's store. On Firestore it is this device's own part of the
 * database (`<firestore_root>/<deviceId>/…`, lib/db/rooted.ts); the flat layout
 * 0.9 wrote at the database root (`FLAT`) is read once, by the first copy
 * (lib/first-copy.ts, storeReady), and written only by the mark.
 */
const provider = createProvider(cfg, { deviceId: DEVICE_ID.deviceId });
const FLAT = provider.prefix ? createFirestoreProvider(cfg, { deviceId: DEVICE_ID.deviceId, layout: 'flat' }) : null;
// The store's write gate holds every other process of this device while the first-start copy runs
// (lib/copy-gate.ts); the daemon's own writes (the copy, the mark) are not held.
allowCopyWrites(true);
const SELF = { deviceId: DEVICE_ID.deviceId, defaultName: defaultDeviceName() };
const devicesStore = provider.devices();
const DEVICE_HEARTBEAT_MS = 60_000;

// ── versioning (lib/versioning.ts, README "Versioning") ──────────────────────
// This build: ks-flow's plugin.json version (bootstrap leaves it in
// <dataDir>/daemon/build.json), how it was installed, and whether it is a dev
// build (a clone not on main, or with uncommitted changes).
const DAEMON_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
function packageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(DAEMON_DIR, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}
const BUILD = detectBuild({ daemonDir: DAEMON_DIR, findRoot: () => ksPluginRoot('ks-flow'), fallbackVersion: packageVersion() });
const CODE: CodeVersion = { version: BUILD.version, schemaVersion: SCHEMA_VERSION, dev: BUILD.dev, devReason: BUILD.devReason };
const DAEMON_VERSION = BUILD.version;

// ── links to the other devices (lib/peer/, docs/ks-flow-links-spec.md) ──────
// Devices tell each other everything through their doors, never through the
// store. `net` holds this device's door (127.0.0.1, published on the tailnet
// by doorTick), a follower of each linked device and their last copies (the
// mirror files the board and the CLIs read); `net.topics` is what this device
// publishes. Each row the daemon writes to its own store also lands in its
// topic (`writer`, `commandStore`, `masterEventsStore`), and its device record
// is one document in memory (`record`). A Mac with no link works as before:
// the door listens and nobody calls it.
let door: DoorPublishResult = { address: null, reason: 'the door is not open yet', published: false, error: null };
/** The door was published on the tailnet (door.json at start, then each publish): a mapping this daemon made may still be there. */
let doorWasPublished = readDoor(DATA_DIR)?.published === true;
let netStarted = false;
/** `net.start()` ran once (the linked devices' last copies are loaded, even when the door could not open). */
let netTried = false;
/** The store's own writer, without topics (person-level writes on the master device patch their topics themselves). */
const storeWriter: SessionWriter = provider.writer();
/** Writes of person-level rows to this device's own store (the door's `person.write` on the master, and the notes that waited for it). */
const personDeps = personAccess({
  projectId,
  writer: storeWriter,
  briefing: provider.briefing(),
  // While this device takes over the person-level rows its topics stay empty (a half set is never published).
  topics: {
    set: (t, id, d): boolean => (takeover.taking() ? false : net.topics.set(t, id, d)),
    delete: (t, id): boolean => (takeover.taking() ? false : net.topics.delete(t, id)),
  },
  // A person.write is also compared with this device's own pending store-outbox entry for the row (Firestore, offline; PocketBase has no outbox).
  outbox: () => provider.outbox?.() ?? null,
  // A person.write that lost to the stored row's time is dropped with this line.
  log: (l) => log(l),
});
/** The door's `person.write` (and the waiting notes this device applies as the master): each row it writes is counted again (section 37, M2). */
const countedPersonDeps: typeof personDeps = {
  ...personDeps,
  async personWrite(coll, op, id, doc) {
    await personDeps.personWrite(coll, op, id, doc);
    personRowsChanged();
  },
};
const net: PeerNet = new PeerNet({
  dataDir: DATA_DIR,
  self: () => ({ deviceId: SELF.deviceId, name: record.name(), version: DAEMON_VERSION, schemaVersion: SCHEMA_VERSION }),
  ops: buildOps({
    self: () => ({ deviceId: SELF.deviceId, name: record.name(), version: DAEMON_VERSION }),
    isMaster: () => masterHere(),
    takingOver: () => takeover.sentence(),
    addCommand: (doc) => commandStore.addDeviceCommandOnce(doc),
    commandPosted: (doc, added) => {
      if (added) log(`commands: ${doc.command} posted by ${doc.from.by} on ${doc.from.deviceId}`);
      // Handed over through the door: only now may it run (lib/device-commands.ts).
      commandQueue.announce(doc.uid, commandDigest(doc));
      feedCommands();
    },
    masterRequest: (req) => masterRequests.take(req),
    ...countedPersonDeps,
    // A fresh export's digest that the record does not carry yet goes into the record at once (section 36, H1/H2 a).
    onExportDigest: (digest) => onExportDigest(digest),
    setName: (name) => record.patch({ name }).then(onNameOrLabel),
    setLabel: (label) => record.patch({ label }).then(onNameOrLabel),
    devices: () => net.devices(),
    cardInUse: (unitId) => cardInUse(unitId),
    releaseCard: releaseCardIn({
      self: SELF.deviceId,
      store: devicesStore,
      topics: { delete: (t, id): boolean => net.topics.delete(t, id) },
      owned: (unitId, by) => {
        owners.set(unitId, by);
        log(`ownership: ${unitId} released to ${by}`);
      },
    }),
  }),
  readOnlyOps: READ_ONLY_OPS,
  address: () => door.address,
  addressProblem: () => door.reason,
  doorPort: cfg.doorPort,
  tailnetPort: cfg.doorTailnetPort,
  // A person asking to link: publish the door first when it has no address yet,
  // so the very first `ks-flow link --offer` works. A Mac that never links never
  // gets a `serve` mapping.
  beforeRequest: async () => {
    if (!door.address) await publishNow(true);
  },
  // The last link was removed (or Forget): the tailnet mapping goes when nothing wants it any more.
  // The notes that waited for the device that went stay: this device is the master, or hands them on.
  afterRequest: (req) => {
    if (req.kind === 'unlink') {
      void publishNow(false, true).catch((e) => log('links: door check failed', (e as Error)?.message));
      reconcilePersonWrites();
    } else if (!net.isDoorOpen) {
      // The first link request while the door is still closed: now it is worth an entry and a notice.
      linkAsked = true;
      doorOpenProblem();
    }
  },
  // A device said it is not the master to a waiting note: look at who the master is now.
  onNotMaster: (id) => personQueue.onNotMaster(id),
  // The master did not apply a change made here (and said why): one quiet problem for it (section 35, E).
  onPersonAnswer: (_id, args, answer) => {
    const why = droppedReason(answer);
    if (why) reportNotApplied(args, why);
  },
  // Waiting calls were just sent or held for `future`: say so while any is (section 35, D).
  onQueueSettled: () => checkHeldFuture(),
  log: (m) => log(m),
});
/**
 * Notes and Briefing changes that waited for a master device that is not the
 * master any more (lib/peer/person-queue.ts): written here when this device is
 * the master (after the take-over), else moved to the new master's queue.
 */
const personQueue = new PersonQueueKeeper({
  queue: new AwayQueue({ dir: outboxDir(DATA_DIR), log: (m) => log(m) }),
  self: SELF.deviceId,
  master: () => currentMasterId(),
  taking: () => takeover.taking(),
  linked: (id) => net.linkList().some((l) => l.deviceId === id),
  apply: (args) => applyPersonWrite(countedPersonDeps, args),
  kick: (id) => net.kick(id),
  onDropped: (call, why) => reportNotApplied(call.args, why),
  log: (m) => log(m),
});

/**
 * 13b: the store outbox's flusher meets a person-level entry this device may no longer write (it is not the master
 * any more): it becomes a `person.write` call to the master in the waiting-note queue (lib/peer/person-queue.ts),
 * with the time it was made, instead of moving to outbox/failed/. The outbox cannot know the peer layer, so the
 * daemon hands it this callback; wired before the first flush (storeReady's copy can flush too).
 */
function wireOutboxHandOver(): void {
  provider.outbox?.()?.onRefused(outboxHandOver(personQueue));
  // A flush that wrote a person-level document: its rows are counted again (section 37, M2).
  provider.outbox?.()?.onPersonFlushed(personRowsChanged);
}

/** Make the waiting person-level writes match who the master is (at start, on a master change, after a take-over or an unlink). */
function reconcilePersonWrites(): void {
  void personQueue
    .reconcile()
    .then(() => checkHeldFuture())
    .catch((e) => log('person: waiting notes not reconciled', (e as Error)?.message));
}

/** This device's record: devices/<self> in the store and the `device` topic, one document. */
const record = new DeviceRecord({ self: SELF.deviceId, topics: net.topics, write: (p) => devicesStore.mergeDevice(SELF.deviceId, p) });
/** The daemon's writer: cards and sessions also land in their topics. */
const writer: SessionWriter = topicWriter(storeWriter, net.topics);
/** The command methods of the store, each write also in the `commands` topic. */
const commandStore = commandStoreWithTopic(devicesStore, net.topics);
/** A linked device this device let go (Settings → Devices' Forget): its last copy does not count. */
const forgottenPeer = (id: string): boolean => net.peerState(id)?.forgotten === true;

/** This device's store as the port tool names it (lib/port-store.ts storeIdentity). */
const STORE_ID_OPTS = { deviceId: DEVICE_ID.deviceId, projectId, pocketbaseDir: POCKETBASE_DATA, emulatorHost: process.env.FIRESTORE_EMULATOR_HOST };

// ── becoming the master device (lib/master-takeover.ts) ────────────────────
// When the shared settings name this device as the master, it takes the
// person-level rows from the old master (its door's `person.export`), else from
// the flat layout (Firestore, once), else starts with what it has. While it
// takes them it publishes no person-level topic, keeps no master-only
// listener and fires no reminder or Briefing notice (personGate).
const takeover = new MasterTakeover({
  dataDir: DATA_DIR,
  self: DEVICE_ID.deviceId,
  projectId,
  provider,
  identity: storeIdentity(cfg, STORE_ID_OPTS),
  linked: (id) => net.linkList().some((l) => l.deviceId === id),
  name: (id) => {
    const d = net.devices().find((x) => x.deviceId === id);
    return d?.name || d?.defaultName || net.linkList().find((l) => l.deviceId === id)?.name || id;
  },
  call: (id, op, args) => net.call(id, op, args),
  // L5 (section 36): the digest the old master's export carried is recorded for it, so the puller does not pull it once more.
  recordDigest: (id) => recordDigestOf(id),
  recordPulled: (id, entry) => recordPulled(id, entry),
  // The notes that waited for the old master are written before the take-over is done (the board's writes open then).
  applyWaiting: (): Promise<{ blocked: string | null }> => personQueue.applyOwn(),
  flat: FLAT ? { provider: FLAT, identity: storeIdentity(cfg, { ...STORE_ID_OPTS, layout: 'flat' }) } : null,
  log: (l) => log(l),
  onState: (s, before) => onTakeoverState(s, before),
});

// ── the person-level rows live on the master only (lib/person-pull.ts) ─────
// This device's record says how many person-level rows its own store holds
// (`personRows`) and a digest of their ids and times (`personDigest`). The master
// pulls from every linked, online device whose digest is not empty and differs
// from the one it last pulled (`pulledDigest` in its record); no clock is read.
// Nothing is ever dropped or purged: a device that is not the master keeps its
// rows as inert copies (docs/ks-flow-links-spec.md section 35).
// The count is read from the store at start, on a master change, after a
// take-over, after a pull, after a person-level write this daemon makes (the
// door's, an import, the auto-unpause) and after an outbox flush that wrote one,
// and (PocketBase, a local read) at each heartbeat: never on a timer on
// Firestore (a failed count retries with a backoff, lib/person-recount.ts).
/** This device's person-level rows, tombstones included, as last counted (null: not counted yet). */
let personRowsCount: number | null = null;

/** Its name for the log lines: name ?? defaultName ?? the link's name, else the id. */
function personPeerName(id: string): string {
  const d = net.devices().find((x) => x.deviceId === id);
  return d?.name || d?.defaultName || net.linkList().find((l) => l.deviceId === id)?.name || id;
}

const puller = new PersonPuller({
  self: DEVICE_ID.deviceId,
  call: (id, op, args) => net.call(id, op, args),
  importRows: (from, rows) =>
    importPerson({
      provider,
      projectId,
      self: DEVICE_ID.deviceId,
      dataDir: DATA_DIR,
      target: storeIdentity(cfg, STORE_ID_OPTS),
      bundle: personBundle({ self: DEVICE_ID.deviceId, from: { provider: 'peer', device: from }, rows, now: new Date() }),
      log: (l) => log(l),
    }),
  pulledDigest: () => pulledDigestOf(record.get()),
  recordPulled: (id, entry) => recordPulled(id, entry),
  // Only the master pulls, and not while it takes the rows over (the take-over is the first pull from the old master).
  may: () => masterHere() && !takeover.taking(),
  onPulled: () => {
    schedulePersonPublish();
    void countPersonRows();
  },
  // A pull that has kept failing for an hour is named in a quiet problem (section 35, H).
  onStuck: (id, why, since) => problem(pullStuckKey(id), PULL_STUCK_TITLE, pullStuckText(personPeerName(id), why, since), null, { notice: false }),
  onOk: (id) => problemSolved(pullStuckKey(id), true),
  name: (id) => personPeerName(id),
  log: (l) => log(l),
});

/** What the master recorded of a pull from `id`: into this device's record (the puller's and the take-over's). */
async function recordPulled(id: string, entry: PulledEntry): Promise<void> {
  await record.patch({ pulledDigest: { ...pulledDigestOf(record.get()), [id]: entry } });
}

/** The digest the linked device's record shows now, as this device last got it (null: none, or no record here). */
function recordDigestOf(id: string): string | null {
  const d = linkedRecords().find((r) => r.deviceId === id)?.personDigest;
  return typeof d === 'string' ? d : null;
}

/**
 * `person.export` computed a digest over a fresh read of this device's rows (section 36, H1/H2 a): when the record
 * carries another, the record is republished with it (and the rows counted again, for `personRows`), so a record that
 * went stale (a failed recount, a row that landed after the count) is made true by the very pull that found it out.
 */
function onExportDigest(digest: string): void {
  if ((record.get().personDigest ?? '') === digest) return;
  void record
    .patch({ personDigest: digest })
    .catch((e) => log('person: the record not written (tried again with the next change)', (e as Error)?.message))
    .finally(() => void countPersonRows());
}

/**
 * Count this device's person-level rows once (one read of the four collections) and write `personRows` and
 * `personDigest` into its record, then look at the pulls. True when the rows were read; false when the read failed.
 * Never called on a timer: `countPersonRows` asks for it at the moments the rows change, and a failed count is
 * retried with a backoff (lib/person-recount.ts, section 37, M2).
 */
async function countPersonRowsOnce(): Promise<boolean> {
  const p: Partial<DeviceDoc> = {};
  try {
    const rows = await readPersonRows(provider, projectId);
    personRowsCount = countRows(rows);
    p.personRows = personRowsCount;
    p.personDigest = rowsDigest(rows);
  } catch (e) {
    log('person: the notes and Briefing rows here not counted (tried again)', (e as Error)?.message);
    return false;
  }
  await record.patch(p).catch((e) => log('person: the record not written (tried again with the next change)', (e as Error)?.message));
  lookPersonRows();
  return true;
}

const recounter = new Recounter({ count: countPersonRowsOnce });

/** Count the rows now (at start, after a take-over, a pull, a master change; `personRowsChanged` for the writes). A request during a count makes it run once more. */
function countPersonRows(): Promise<void> {
  return recounter.request();
}

/** The first count of this run was asked for: from now on a person-level write or flush asks for another (before it, the start count covers them). */
let personRecountReady = false;

/** This daemon wrote a person-level row to its own store (the door's write, an import, the auto-unpause, an outbox flush): count the rows again. */
function personRowsChanged(): void {
  if (personRecountReady) void countPersonRows();
}

/** The linked devices' records as this device last got them (a device whose record never came is left out). */
function linkedRecords(): HolderRecord[] {
  const out: HolderRecord[] = [];
  for (const l of net.linkList()) {
    const doc = net.docs(l.deviceId, TOPICS.device)[l.deviceId];
    if (doc) out.push({ ...(doc as Record<string, unknown>), deviceId: l.deviceId });
  }
  return out;
}

/** Pull from the linked devices that are due (on the master). At start, on every record change, and every tick. Never throws. */
function lookPersonRows(): void {
  if (!netStarted) return;
  if (!masterHere()) {
    // Not the master: nothing is pulled, and no pull is failing.
    puller.forget();
    return;
  }
  void puller.look({
    records: linkedRecords,
    linked: (id) => net.linkList().some((l) => l.deviceId === id),
    // A device that is away is pulled once it is back.
    online: (id) => net.peerState(id)?.online === true,
  });
}

// ── what the sender of a person-level change reports (lib/person-problems.ts, section 35 D and E) ─────

/** The text the held-change problem has now (so the entry is written once, not at every look). */
let heldSaid: string | null = null;

/** The old-master problem texts open now (key → text), so an entry is written once, not at every look. */
const oldMasterSaid = new Map<string, string>();

/** One quiet problem per master that answered a waiting change `bad_request` while on an older build; closed when none of this Mac's changes waits for it (section 37, M3). */
function checkOldMaster(): void {
  const want = new Map<string, string>();
  for (const o of net.oldMasters()) want.set(oldMasterKey(o.deviceId), oldMasterText(personPeerName(o.deviceId), o.version));
  for (const [key, text] of want) {
    if (oldMasterSaid.get(key) === text) continue;
    oldMasterSaid.set(key, text);
    problem(key, OLD_MASTER_TITLE, text, null, { notice: false });
  }
  for (const key of [...oldMasterSaid.keys(), ...openProblems]) {
    if (!key.startsWith(OLD_MASTER_PREFIX) || want.has(key)) continue;
    oldMasterSaid.delete(key);
    problemSolved(key, true);
  }
}

/** While a change waits for `future` (its time is ahead of the master's clock), one quiet problem says so; it is closed when none waits. */
function checkHeldFuture(): void {
  // The sender's other quiet problem, a master on an older build, is looked at at the same moments (section 37, M3).
  checkOldMaster();
  const text = net.heldForFuture() > 0 ? heldText(personPeerName(currentMasterId())) : personQueue.heldForFuture() > 0 ? HELD_OWN_TEXT : null;
  if (text === null) {
    if (heldSaid !== null || openProblems.has(HELD_KEY)) problemSolved(HELD_KEY, true);
    heldSaid = null;
    return;
  }
  if (heldSaid === text) return;
  heldSaid = text;
  problem(HELD_KEY, HELD_TITLE, text, null, { notice: false });
}

/** A change made here that the master did not apply (the answer's reason is final: `older`, `missing`, `deleted`, …): a quiet problem per change. */
function reportNotApplied(args: Record<string, unknown>, reason: string): void {
  const coll = typeof args.coll === 'string' ? args.coll : '';
  const id = typeof args.id === 'string' ? args.id : '';
  if (!coll || !id) return;
  const fromDoc = (args.doc as { kind?: unknown } | undefined)?.kind;
  let kind: unknown = fromDoc;
  if (kind === undefined && coll === 'reminders') {
    try {
      kind = masterDocs<ReminderDoc>('reminders').find((r) => r.uid === id)?.kind;
    } catch {
      /* the master's copy is not here: a reminder */
    }
  }
  problem(droppedKey(coll, id), DROPPED_TITLE, droppedText(coll, kind, reason), null, { notice: false });
}

/** An hour apart: the "not applied" entries older than 7 days are closed. */
let droppedSweptAt = 0;
function sweepDropped(): void {
  if (Date.now() - droppedSweptAt < 3_600_000) return;
  droppedSweptAt = Date.now();
  for (const key of expiredDropped(openErrors(DATA_DIR), Date.now())) problemSolved(key, true);
}

/** The `personHand` job: the pull, when due (a look also runs on every linked record change); the sender's problems. */
async function personHandTick(): Promise<void> {
  // The rows are counted at start and when they change, never here (section 37, M2); a failed count retries by itself.
  lookPersonRows();
  checkHeldFuture();
  sweepDropped();
}

/**
 * This device's version status (<dataDir>/version-status.json): what the board,
 * the SessionStart hook, `ks-setup doctor` and every store writer of this device
 * read. It starts from the last file's numbers (while this is the same code)
 * and is redone every minute and whenever a linked device's record changes.
 */
let versionStatus: VersionStatus = startupStatus(
  readVersionStatus(DATA_DIR),
  {
    deviceId: SELF.deviceId,
    deviceName: SELF.defaultName,
    version: CODE.version,
    schemaVersion: CODE.schemaVersion,
    dev: CODE.dev,
    devReason: CODE.devReason,
    mode: BUILD.mode,
    update: readUpdateState(DATA_DIR),
    release: currentRelease(readReleaseCheck(DATA_DIR), readUpdateState(DATA_DIR), CODE),
  },
  new Date().toISOString(),
);

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function saveVersionStatus(): void {
  try {
    writeVersionStatus(DATA_DIR, versionStatus);
  } catch (e) {
    log('version: version-status.json not written', (e as Error)?.message);
  }
}

/** Compare this code with the newest among the linked devices (lib/versioning.ts linkedVersion), then notice and update. */
function versionTick(): void {
  const wasReadOnly = versionStatus.readOnly;
  const d = decideVersion({
    prev: versionStatus,
    settings: linkedVersion(net.devices(), SELF.deviceId),
    code: CODE,
    mode: BUILD.mode,
    update: readUpdateState(DATA_DIR),
    release: readReleaseCheck(DATA_DIR),
    now: Date.now(),
    alive: pidAlive,
  });
  versionStatus = d.status;
  saveVersionStatus();
  if (d.status.readOnly !== wasReadOnly) {
    log(
      d.status.readOnly
        ? `version: the store's data format is ${d.status.storeSchemaVersion}, this code writes ${CODE.schemaVersion} — store writes are OFF (dropped, not queued) and the board is read-only until ks-flow updates`
        : 'version: store writes are back on',
    );
  }
  if (d.notice) {
    log(`version: ${d.notice}`);
    notify('ks-flow-version', 'ks-flow update', d.notice);
  }
  // Not while the release check holds ks-setup's lock (the update would find it
  // busy); the next tick, right after the check, starts it.
  if (d.launchUpdate && !releaseChecking) launchUpdate();
}

// ── the release check (lib/versioning.ts decideRelease) ─────────────────────
// The linked devices' versions only say another device runs something newer;
// a new KS release is found here: at most hourly, ks's `ks-setup update --check
// --json` (through the login shell, for claude on PATH; in the KarmaSuite
// checkout, where its installs are resolved), its answer kept in
// <dataDir>/release-check.json. "available" → versionTick starts `ks-flow
// update` (mayAutoUpdate's hourly limit applies, as for the store).
const LOGIN_PRELUDE =
  '{ [ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile"; ' +
  '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc"; } 2>/dev/null;';
const RELEASE_CHECK_TIMEOUT_MS = 10 * 60_000;
let releaseChecking = false;
/** A linked device announced a newer release: the next releaseTick checks at once. */
let releaseForce = false;

// ── release announcements (lib/release-announce.ts) ─────────────────────────
/** The announced map last acted on (so one announcement starts one check). */
let releasesSeen: string | null = null;
/** A linked device's record changed: a release it announces newer than what is installed here → check now. */
function onReleasesAnnounced(): void {
  const releases = linkedReleases(net.devices(), SELF.deviceId);
  const sig = JSON.stringify(releases);
  if (sig === releasesSeen) return;
  releasesSeen = sig;
  const newer = newerAnnounced(releases, installedVersions(Object.keys(releases)));
  if (!newer.length || CODE.dev) return;
  log(`version: announced by a linked device: ${newer.map((n) => `${n.plugin} ${n.installed} → ${n.announced}`).join(', ')}`);
  releaseForce = true;
  releaseTick();
}

/** The pushed clone's HEAD last announced (one transaction per new commit). */
let announcedHead: string | null = null;
/**
 * A daemon running from a clone on main, clean and level with its upstream
 * (pushed): put the clone's marketplace.json versions into this device's own
 * record (`releases`), which every linked device reads. Anything else
 * announces nothing (the last announcement stays).
 */
async function maybeAnnounceRelease(): Promise<void> {
  if (BUILD.mode !== 'clone' || !BUILD.pluginRoot) return;
  const st = cloneState(BUILD.pluginRoot, realGit);
  if (!st || st.branch !== 'main' || st.dirty) return;
  let head: string;
  try {
    head = realGit(['rev-parse', 'HEAD'], st.top);
    if (head !== realGit(['rev-parse', '@{upstream}'], st.top)) return; // not pushed (or behind)
  } catch {
    return;
  }
  if (head === announcedHead) return;
  let mine: Record<string, string>;
  try {
    mine = marketplaceVersions(readFileSync(join(st.top, '.claude-plugin', 'marketplace.json'), 'utf8'));
  } catch {
    return;
  }
  if (!Object.keys(mine).length) return;
  const changed = await record.patch({ releases: mine });
  announcedHead = head;
  if (changed) log(`version: announcing the pushed release to the linked devices: ${Object.entries(mine).map(([p, v]) => `${p} ${v}`).join(', ')}`);
}

/** The KarmaSuite checkout, when it exists (the cwd ks-setup and the resolver see). */
function checkoutDir(): string | null {
  return projectPath && existsSync(projectPath) ? projectPath : null;
}

/** ks's scripts/ks-setup, as `ks-flow update` finds it (src/update.ts), or null. */
function findKsSetup(): string | null {
  const ctx = rootContext();
  const cwd = checkoutDir();
  const ks =
    liveRoot('ks', { ...ctx, cwd: cwd ?? ctx.cwd, projectPath: process.env.KS_PROJECT_ROOT_PATH || projectPath || undefined }) ??
    ksPluginRoot('ks');
  const bin = ks ? join(ks, 'scripts', 'ks-setup') : null;
  return bin && existsSync(bin) ? bin : null;
}

/** The installed version now of each named plugin (null: not found). */
function installedVersions(plugins: string[]): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  const ctx = rootContext();
  const cwd = checkoutDir();
  for (const name of plugins) {
    const p = { plugin: name };
    let v: string | null = null;
    try {
      const root =
        liveRoot(p.plugin, { ...ctx, cwd: cwd ?? ctx.cwd, projectPath: process.env.KS_PROJECT_ROOT_PATH || projectPath || undefined }) ??
        ksPluginRoot(p.plugin);
      if (root) v = (JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')) as { version?: string }).version ?? null;
    } catch {
      v = null;
    }
    out[p.plugin] = v;
  }
  return out;
}

/** Start the release check when it is due (async; its end re-runs versionTick). */
function releaseTick(): void {
  if (releaseChecking || BUILD.mode === 'unknown') return;
  const prev = readReleaseCheck(DATA_DIR);
  const force = releaseForce;
  if (!decideRelease(prev, Date.now(), CODE, readUpdateState(DATA_DIR), pidAlive, installedVersions((prev?.plugins ?? []).map((p) => p.plugin)), force)) return;
  releaseForce = false;
  if (force) log('version: release check now: a newer release was announced in the store');
  const save = (c: ReturnType<typeof releaseCheckFrom>): void => {
    try {
      writeReleaseCheck(DATA_DIR, c);
    } catch (e) {
      log(`version: ${RELEASE_CHECK_FILE} not written`, (e as Error)?.message);
    }
  };
  const ksSetup = findKsSetup();
  if (!ksSetup) {
    // Kept as the answer, so it is tried again in an hour, not every minute.
    save({ checkedAt: nowIso(), state: 'refused', plugins: [], reason: "ks's scripts/ks-setup was not found" });
    log("version: release check skipped: ks's scripts/ks-setup was not found");
    return;
  }
  releaseChecking = true;
  let stdout = '';
  let stderr = '';
  let done = false;
  let timer: NodeJS.Timeout | undefined;
  const finish = (code: number, err?: string): void => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    releaseChecking = false;
    const out = `${stderr}${err ? `\n${err}` : ''}`;
    const c = releaseCheckFrom({ code, json: parseKsSetup(stdout), out }, readReleaseCheck(DATA_DIR), nowIso());
    save(c);
    if (c.busyAt && c.busyAt !== prev?.busyAt) log('version: release check: another update is running (retried in 10 min)');
    else if (c.state === 'available') {
      log(`version: release check: a new KS release (${newInRelease(c).map((p) => `${p.plugin} ${p.installed ?? '?'} → ${p.latest}`).join(', ')})`);
    } else if (c.state !== 'current') log(`version: release check ${c.state}: ${c.reason ?? ''}`);
    // The answer reaches the status file, the notice and the update now.
    try {
      versionTick();
    } catch (e) {
      log('version: tick after the release check failed', (e as Error)?.message);
    }
  };
  try {
    const child = spawn('/bin/zsh', ['-c', `${LOGIN_PRELUDE} exec "$0" "$@"`, ksSetup, 'update', '--check', '--json', '--auto'], {
      cwd: checkoutDir() ?? homedir(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (b: Buffer) => {
      stdout = (stdout + b.toString()).slice(-64_000);
    });
    child.stderr?.on('data', (b: Buffer) => {
      stderr = (stderr + b.toString()).slice(-8_000);
    });
    child.on('error', (e) => finish(1, e.message));
    child.on('close', (code, signal) => finish(code ?? 1, signal ? `killed by ${signal}` : undefined));
    timer = setTimeout(() => child.kill('SIGTERM'), RELEASE_CHECK_TIMEOUT_MS);
    timer.unref();
  } catch (e) {
    finish(1, (e as Error)?.message);
  }
}

/** Start `ks-flow update` detached (its own session), so the daemon restart it does can't kill it. */
function launchUpdate(): void {
  const script = join(DAEMON_DIR, 'dist', 'update.js');
  if (!existsSync(script)) {
    log(`version: ${script} missing — run ks-flow update by hand`);
    return;
  }
  try {
    const out = openSync(join(DATA_DIR, 'update.log'), 'a');
    const child = spawn(process.execPath, [script, '--auto'], {
      detached: true,
      stdio: ['ignore', out, out],
      env: { ...process.env, KS_FLOW_DATA: DATA_DIR },
    });
    child.unref();
    // Recorded now, so the next tick doesn't start a second one before it writes its own.
    writeUpdateState(DATA_DIR, {
      state: 'running',
      startedAt: nowIso(),
      from: CODE.version,
      to: versionStatus.storeVersion ?? newInRelease(versionStatus.release).find((p) => p.plugin === 'ks-flow')?.latest ?? null,
      reason: null,
      pid: child.pid ?? null,
      by: 'auto',
      target: updateTarget(versionStatus),
    });
    log(`version: started ks-flow update (pid ${child.pid}; log ${join(DATA_DIR, 'update.log')})`);
  } catch (e) {
    log('version: ks-flow update not started', (e as Error)?.message);
  }
}

/** This board's settings file's shared blocks (for the store's own meta/settings row). */
function localSharedSettings(): ReturnType<typeof sharedBlocks> {
  return sharedBlocks(readBoardSettings(DATA_DIR));
}

/**
 * The store's meta/settings, once per run: created when it is missing (on
 * Firestore in this device's own part). Nothing reads it back: the shared
 * settings travel over the links, and the flat layout's meta/settings is
 * touched only by the mark (lib/first-copy.ts).
 */
let storeSettingsDone = false;
async function ensureStoreSettings(): Promise<void> {
  if (storeSettingsDone) return;
  if (!(await devicesStore.getSettings())) {
    await devicesStore.createSettings({ ...localSharedSettings(), masterDeviceId: currentMasterId(), sharedUpdatedAt: nowIso() });
    log('devices: created meta/settings in the store');
  }
  storeSettingsDone = true;
}

/** The mark of the flat layout is still to be made (it failed: tried again every minute). */
let markPending = false;

/** store-copy.json: the other processes of this device hold their writes while it says `copying` (lib/copy-gate.ts). */
function saveCopyState(state: 'copying' | 'done', reason: string | null = null): void {
  try {
    writeCopyState(DATA_DIR, state, reason);
  } catch (e) {
    log('store: store-copy.json not written', (e as Error)?.message);
  }
}

/** The first copy's options (lib/first-copy.ts), for this daemon. */
function firstCopyOptions(): Parameters<typeof firstCopy>[0] {
  return {
    flat: FLAT!,
    part: provider,
    self: SELF.deviceId,
    projectId,
    dataDir: DATA_DIR,
    code: CODE,
    onCopying: () => saveCopyState('copying'),
    outbox: provider.outbox?.() ?? null,
    flatIdentity: storeIdentity(cfg, { deviceId: SELF.deviceId, projectId, layout: 'flat', emulatorHost: process.env.FIRESTORE_EMULATOR_HOST }),
    partIdentity: storeIdentity(cfg, { deviceId: SELF.deviceId, projectId, emulatorHost: process.env.FIRESTORE_EMULATOR_HOST }),
    log: (l) => log(`store: ${l}`),
  };
}

/** One more try at the mark (the `devices` job), while one is pending. */
async function retryMark(): Promise<void> {
  if (!markPending || !FLAT) return;
  const r = await firstCopy(firstCopyOptions());
  if (r.state === 'waiting') return;
  if (r.markError) return;
  markPending = false;
}

/**
 * On Firestore, before anything is written: this device's part of the
 * database must have been copied from the flat layout (lib/first-copy.ts).
 * Until it has, the daemon writes nothing to the store, says so once (the log
 * and one problem entry, resolved when the copy is done) and tries again every
 * 30 s. A store of this device's own (PocketBase) has nothing to copy.
 */
async function storeReady(): Promise<void> {
  // A store move runs, or stopped half way (its lock, lib/move-lock.ts): nothing is opened or written until it ended.
  await holdOnMoveLock();
  // An older build's move left store-copy.json at `copying`: no lock is there, so that move ended.
  try {
    if (openStaleMoveHold(DATA_DIR)) log('store: the gate an older store move left held is open again: no move holds its lock');
  } catch (e) {
    log('store: store-copy.json not written', (e as Error)?.message);
  }
  // A store this Mac left (`ks-flow store-switch --go` wrote meta/left there): nothing is written into it.
  await holdOnLeftStore();
  if (!FLAT) {
    // No old layout here: a hold for 0.9 after the copy (from a Firestore start before .env changed) is not this store's.
    try {
      if (openCheckHold(DATA_DIR, 'recopy')) log('store: the gate held because this Mac ran ks-flow 0.9 after its copy is open again: this store is not that part');
    } catch (e) {
      log('store: store-copy.json not written', (e as Error)?.message);
    }
    return;
  }
  // This Mac ran 0.9 after its copy: nothing is written and nothing is marked until a person copies again.
  await holdOnRecopy();
  // Until this run has seen this part's meta/port, no other process of this device writes into it.
  if (readCopyState(DATA_DIR)?.state !== 'done') saveCopyState('copying', 'starting');
  let told = false;
  for (;;) {
    let r: Awaited<ReturnType<typeof firstCopy>>;
    try {
      r = await firstCopy(firstCopyOptions());
    } catch (e) {
      r = { state: 'waiting', reason: (e as Error)?.message ?? String(e) };
    }
    if (r.state !== 'waiting') {
      saveCopyState('done');
      if (r.state === 'copied') {
        const c = r.port.counts;
        log(
          `store: copied this device's data from the flat layout into its own part (${provider.prefix}): ` +
            Object.entries(c).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ') +
            `${r.port.master ? '; as the master device, with the notes, reminders and Briefing' : ''}` +
            `${r.port.left?.sessions ? `; ${r.port.left.sessions} session(s) of this device that are not in the project were left in the flat layout` : ''}`,
        );
      }
      if (r.unmarked) log('store: a person took the mark back from the flat layout (unmark), so this Mac does not mark it. To mark it again: ks-flow port-store mark');
      if (r.markError) {
        markPending = true;
        log(`store: the flat layout is not marked yet (${r.markError}); tried again every minute`);
      }
      if (told) problemSolved('store:copy');
      return;
    }
    if (readCopyState(DATA_DIR)?.state === 'copying') saveCopyState('copying', r.reason);
    if (!told) {
      told = true;
      const msg = `this device's data is being copied from the old shared layout into its own part of the store; nothing else is written until it is done (${r.reason})`;
      log(`store: ${msg}`);
      problem('store:copy', 'Store copy', msg);
    }
    // Not unref'd: nothing else keeps the daemon alive while it waits here.
    await new Promise((res) => setTimeout(res, 30_000));
  }
}

// ── the store chosen for every Mac (lib/store-switch.ts) ─────────────────────
// One store is chosen for every Mac: `store` in the shared settings, reconciled
// like the other shared settings. A Mac never moves by itself: a person runs
// `ks-flow store-switch --go` on it. The daemon only says how it stands: its
// record's `store` (`on`, or `other` while it is not the choice), one quiet
// problem entry `store:choice` (no macOS notice), and at start the check for a
// store this Mac left (`meta/left`): it then writes nothing there.

/** The store this daemon runs on (what .env, else the environment, picked at start). */
const RUNNING: MovePlace = runningPlace(cfg);
const ENV_PATH = join(DATA_DIR, ENV_FILE);

/** The daemon has started (the settings were reconciled with the linked Macs): the record may say how its store stands. */
let storeReportReady = false;
let storeStateSig = '';

/**
 * Say whether this Mac's store is the one chosen for every Mac: the record's
 * `store` and the quiet problem `store:choice`. Run at start and whenever the
 * settings file changes. It never moves the Mac, never writes .env, never
 * restarts anything.
 */
async function reportStoreChoice(): Promise<void> {
  if (!storeReportReady) return;
  const choice = fileChoice(readBoardSettings(DATA_DIR));
  const s: DeviceStoreState = storeState(RUNNING, choice);
  if (s.state === 'other' && choice) problem('store:choice', 'Store choice', choiceProblemText(RUNNING, choice), null, { notice: false });
  else problemSolved('store:choice', true);
  const sig = JSON.stringify(s);
  if (sig === storeStateSig) return;
  await record.patch({ store: s }).then(
    () => {
      storeStateSig = sig;
    },
    (e) => log('store: the record’s store state not written (tried again with the next settings change)', (e as Error)?.message),
  );
}

/** This process held on a store move: it never goes on in the same process (lib/move-hold.ts). */
let heldOnMove = false;

/**
 * At the very start, before any store is opened or written (PocketBase is not
 * even started): while a store move's lock is there (lib/move-lock.ts), or
 * store-switch.json says `moving` with no lock (lib/move-hold.ts), a move runs
 * or stopped half way, and the newest rows may be in either store. The daemon
 * then writes nothing, opens no door, holds the problem `store:moving` with a
 * macOS notice, and looks again every 30 seconds. Whether the move's process
 * still runs is said, never acted on: a lock there is a hold. The way out is
 * the move's end, or the person's `ks-flow store-switch --back`. A daemon that
 * held never goes on in the same process: its config (.env) was read before
 * the move, so when nothing holds any more it exits non-zero and launchd
 * starts a fresh one. A daemon that never had to hold goes on as always.
 */
async function holdOnMoveLock(): Promise<void> {
  await holdUntilClear({
    key: 'store:moving',
    everyMs: 30_000,
    look: async (held) => {
      const c = moveHoldDecision(DATA_DIR, heldOnMove);
      if (c.action !== 'hold') return { state: 'clear', opened: false };
      heldOnMove = true;
      if (!held) {
        log(`store: ${c.sentence}`);
        problem('store:moving', 'Store move', c.sentence);
      }
      return { state: 'held' };
    },
    goingOn: 'the store move ended (its lock and its journal hold nothing any more)',
    opened: '',
  });
  // Never go on in a process that held (lib/move-hold.ts): its config was read before the move.
  if (heldOnMove) {
    log(EXIT_AFTER_MOVE_HOLD);
    pbHandle?.stop();
    process.exit(1);
  }
}

/**
 * At start, before anything is written: a store that carries `meta/left` was
 * left by this Mac (`ks-flow store-switch --go`), so its rows are old. The
 * daemon writes nothing into it: it holds the copy gate with its own sentence
 * (the board and the CLIs are held too), holds the problem `store:left` with a
 * macOS notice, and looks again every minute. The door, the links and every job
 * wait meanwhile (main() has not got past storeReady). The way out is the
 * person's: put the store lines back in .env and restart, or run
 * `ks-flow store-switch --go --carry-this-store`. A store that does not answer
 * is waited for (nothing is written before it has been read).
 */
async function holdOnLeftStore(): Promise<void> {
  await holdUntilClear({
    key: 'store:left',
    look: (held) =>
      leftCheck({
        devices: devicesStore,
        dataDir: DATA_DIR,
        envPath: ENV_PATH,
        held,
        problem: (sentence) => {
          log(`store: ${sentence}`);
          problem('store:left', 'Store left', sentence);
        },
        // device.json says which store it started on, before it holds (the board and the doctor show it).
        heldStore: { self: SELF, running: RUNNING, failed: (e) => log('store: device.json not written', (e as Error)?.message) },
      }),
    goingOn: 'the note that this Mac left this store is gone: going on',
    opened: 'the gate held for a store this Mac left is open again: this store is not one it left',
  });
}

/**
 * At start on Firestore, once the part's `meta/port` is there and before the
 * mark or any write: did this Mac run ks-flow 0.9 after its copy (the flat
 * `devices/<self>.lastSeenAt` more than two minutes after the copy;
 * lib/recopy.ts)? Then, as for a left store, the daemon writes nothing and does
 * not mark, holds the copy gate with its own sentence, holds the problem
 * `store:recopy` with a macOS notice, and looks again every minute. The way
 * out is the person's: ks-flow stop, then ks-flow port-store recopy (or
 * recopy --keep-part). Before it reads 0.9's heartbeat it sends the entries
 * 0.9 left in the outbox to the old layout (`sendOld`); entries that cannot
 * be sent hold the check as if 0.9 ran.
 */
async function holdOnRecopy(): Promise<void> {
  if (!FLAT) return;
  const flat = FLAT;
  await holdUntilClear({
    key: 'store:recopy',
    look: (held) =>
      recopyCheck({
        flat,
        part: provider,
        self: SELF.deviceId,
        dataDir: DATA_DIR,
        held,
        // What 0.9 left in the outbox goes to the old layout (whenever it was written) before the check reads its heartbeat: one start decides.
        sendOld: async () => (await provider.outbox?.()?.sendOld(provider.prefix ?? '')) ?? { sent: 0, left: 0, why: null, oldestAt: null },
        problem: (sentence) => {
          log(`store: ${sentence}`);
          problem('store:recopy', 'Store recopy', sentence);
        },
        heldStore: { self: SELF, running: RUNNING, failed: (e) => log('store: device.json not written', (e as Error)?.message) },
      }),
    goingOn: 'this Mac\'s part of the store was copied again from the old layout: going on',
    opened: 'the gate held because this Mac ran ks-flow 0.9 after its copy is open again: nothing newer from 0.9 was found',
  });
}

/**
 * One start check that may hold (a left store, 0.9 after the copy): look; while
 * it holds, nothing is written and it looks again every minute; a store that
 * does not answer is looked at again every 30 s. `opened`: the check opened a
 * hold of its own still in store-copy.json (from an earlier run). The door, the
 * links and every job wait meanwhile (main() has not got past storeReady).
 */
async function holdUntilClear(c: {
  key: string;
  look: (held: boolean) => Promise<{ state: 'clear'; opened: boolean } | { state: 'held' } | { state: 'unreadable'; why: string }>;
  goingOn: string;
  opened: string;
  /** How often to look again while held (default every minute). */
  everyMs?: number;
}): Promise<void> {
  if (process.env.KS_FLOW_DRYRUN === '1') return;
  let held = false;
  let waitTold = false;
  for (;;) {
    const r = await c.look(held).catch((e) => ({ state: 'unreadable' as const, why: (e as Error)?.message ?? String(e) }));
    if (r.state === 'clear') {
      if (held) log(`store: ${c.goingOn}`);
      else if (r.opened) log(`store: ${c.opened}`);
      if (held) problemSolved(c.key);
      return;
    }
    if (r.state === 'unreadable') {
      if (!waitTold) {
        waitTold = true;
        log(`store: the store did not answer (${r.why}); nothing is written until it has been read. Tried again every 30 s.`);
      }
      // Not unref'd: nothing else keeps the daemon alive while it waits here.
      await new Promise((res) => setTimeout(res, 30_000));
      continue;
    }
    held = true;
    // Not unref'd: nothing else keeps the daemon alive while it waits here.
    await new Promise((res) => setTimeout(res, c.everyMs ?? 60_000));
  }
}

// ── live copies of the store (lib/live-mirror.ts, lib/live-sources.ts) ──────
// No job reads Firestore on a timer: each collection a job needs is followed by
// one snapshot listener, and the jobs read its latest data from memory. The
// clock's one 15 s timer calls mirror.ensure() first: a listener that stopped
// is attached again after a backoff, a healthy one costs nothing. PocketBase (a
// local server) has no listeners here: its jobs read it directly, as before.
// Each problem goes to <dataDir>/errors.json (the board's Errors page) and,
// when new, to a macOS notice.

/** Problems open in errors.json (keys): a success touches the file only when one was open. */
const openProblems = new Set<string>();
/** A job's failures are noticed from the third in a row (one may be a blip); a listener's at once. */
const noticeAfter = (key: string): number => (key.startsWith('job:') ? 3 : 1);

/** `o.notice: false`: a quiet entry, never a macOS notice (store:choice). */
function problem(key: string, title: string, message: string, retryAt: number | null = null, o: { notice?: boolean } = {}): void {
  try {
    const { entry } = recordError(DATA_DIR, { key, title, message, retryAt: retryAt ? new Date(retryAt).toISOString() : null });
    openProblems.add(key);
    if (o.notice === false) {
      if (entry.count === 1) log(`errors: ${title}: ${message}`);
    } else if (entry.count === noticeAfter(key)) {
      log(`errors: ${title}: ${message}`);
      notify(`ks-flow-problem-${key}`, `${title} is failing`, `${message}${retryAt ? ' — retrying on its own' : ''}. See the board's Errors page.`);
    }
  } catch (e) {
    log('errors: errors.json not written', (e as Error)?.message);
  }
}

/** `quiet`: the thing is gone, not mended (no "works again" notice). */
function problemSolved(key: string, quiet = false): void {
  if (!openProblems.has(key)) return;
  openProblems.delete(key);
  try {
    const entry = resolveError(DATA_DIR, key);
    if (entry && !quiet && entry.count >= noticeAfter(key)) {
      log(`errors: ${entry.title} works again`);
      notify(`ks-flow-problem-${key}`, `${entry.title} works again`, `After ${entry.count} failure${entry.count === 1 ? '' : 's'} since ${new Date(entry.firstAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`);
    }
  } catch (e) {
    log('errors: errors.json not written', (e as Error)?.message);
  }
}

const mirror = new LiveMirror({
  onFail: (s) => {
    const at = s.retryAt ? new Date(s.retryAt).toLocaleTimeString() : '?';
    log(`live: ${s.label} listener stopped (${s.error}); attached again at ${at}`);
    problem(`listener:${s.name}`, `${s.label} listener`, s.error ?? 'stopped', s.retryAt);
  },
  onRecover: (s) => problemSolved(`listener:${s.name}`),
  onLive: (s) => problemSolved(`listener:${s.name}`),
});

/** Pass every snapshot on to `fn` as well (the listeners whose changes act at once). */
function tap<T>(spec: LiveSpec<T>, fn: (v: T) => void): LiveSpec<T> {
  return {
    ...spec,
    attach: (onData, onError) =>
      spec.attach((v) => {
        onData(v);
        try {
          fn(v);
        } catch (e) {
          log(`live: ${spec.name} handler failed`, (e as Error)?.message);
        }
      }, onError),
  };
}

let backupStatusKick: ReturnType<typeof setTimeout> | null = null;
/** Run the backupStatus job soon (one-shot, 5 s: a sweep's burst of writes is one run). */
function kickBackupStatus(): void {
  if (backupStatusKick) return;
  backupStatusKick = setTimeout(() => {
    backupStatusKick = null;
    clock?.kick('backupStatus', Date.now());
  }, 5_000);
  backupStatusKick.unref?.();
}

const LIVE = liveSources(provider.docDb?.(), SELF.deviceId);
const live = LIVE
  ? {
      // The board renames or relabels this device in its own row: taken into the record.
      self: mirror.add(
        tap(LIVE.self, (row) => {
          if (record.absorb(row)) void onNameOrLabel();
        }),
      ),
      // A run or an index entry changed: the board's backup status follows in ~5 s, the topics now.
      backupRuns: mirror.add(
        tap(LIVE.backupRuns, (runs) => {
          kickBackupStatus();
          publishBackupTopics(undefined, runs);
        }),
      ),
      backupUnits: mirror.add(
        tap(LIVE.backupUnits, (units) => {
          kickBackupStatus();
          publishBackupTopics(units);
        }),
      ),
      // Person-level data: only on the master device (syncMasterListeners).
      reminders: mirror.add(tap(LIVE.reminders, () => schedulePersonPublish()), false),
      openItems: mirror.add(tap(LIVE.openItems, () => schedulePersonPublish()), false),
      recentItems: mirror.add(tap(LIVE.recentItems, () => schedulePersonPublish()), false),
      briefingRuns: mirror.add(tap(LIVE.briefingRuns, () => schedulePersonPublish()), false),
      dailyLogs: mirror.add(tap(LIVE.dailyLogs, () => schedulePersonPublish()), false),
    }
  : null;

/**
 * The person-level listeners run on the master device only (rule 2); the three
 * that only fill the topics other devices follow also need a link
 * (lib/live-sources.ts masterListenerWanted). The reminder engine's and the
 * Briefing notices' own listeners (reminders, open items) are not affected.
 */
function syncMasterListeners(): void {
  if (!live) return;
  const gate = personNow();
  for (const name of MASTER_LISTENERS) mirror.want(name, gate.listener(name));
}

/** What of the person-level work runs here now (lib/master-takeover.ts personGate): nothing of it while taking over. */
function personNow(): ReturnType<typeof personGate> {
  return personGate({ master: masterHere(), taking: takeover.taking(), linked: hasLinks() });
}

/** One try at taking over the person-level rows, while this device takes them over (the `takeover` job, a change, the old master back). */
function runTakeover(): void {
  if (!takeover.taking()) return;
  void takeover.run().catch((e) => log('master: take-over failed', (e as Error)?.message));
}

/** The take-over's state changed: the listeners, topics and problem entry follow it. */
function onTakeoverState(s: TakeoverState, before: TakeoverState | null): void {
  const wasTaking = before?.state === 'taking' && before.master === SELF.deviceId;
  const taking = s.state === 'taking' && s.master === SELF.deviceId;
  if (taking && s.error && s.from) {
    problem('master:takeover', 'Master take-over', waitingSentence(s.fromName || s.from, s.from, s.error));
  } else if (!taking || (s.rowsDone && !s.error)) {
    // Over, or its rows are in and only the waiting notes are left (nothing waits for the old master any more).
    problemSolved('master:takeover');
  }
  if (taking !== wasTaking) {
    syncMasterListeners();
    schedulePersonPublish();
  }
  // The take-over is over: the rows are counted again and the pulls may start (lib/person-pull.ts).
  if (wasTaking && !taking) void countPersonRows();
  // The take-over is over (or there was none): the notes that waited for the old master are written here, after its rows came in.
  if (!taking) reconcilePersonWrites();
}

/**
 * The master device board-settings.json names is neither this device nor
 * linked (not even a forgotten one): one problem entry, resolved when that
 * changes (the master is chosen again, a link is made). No automatic take-over.
 * Told only when it changes, so the entry's count is not a clock.
 */
let masterProblemKey: string | null = null;
function checkMasterProblem(): void {
  const master = masterDeviceId;
  // From the files (links.json, the kept copies of forgotten devices): right before the link layer has started too.
  const files = readPeers(DATA_DIR);
  const known = [...files.links.map((l) => l.deviceId), ...files.peers.map((p) => p.deviceId)];
  const bad = masterUnreachable({ master, self: SELF.deviceId, known });
  const key = bad ? String(master) : '';
  if (key === masterProblemKey) return;
  masterProblemKey = key;
  if (bad) {
    log(`devices: ${masterUnreachableText(String(master))}`);
    problem('master:unreachable', 'Master device', masterUnreachableText(String(master)));
  } else {
    problemSolved('master:unreachable');
  }
}

/** This device has at least one link (a forgotten device is no link). */
function hasLinks(): boolean {
  return net.linkList().length > 0;
}

/** The first link was made, or the last one went: the person-level listeners and topics follow. */
let personLinked = net.linkList().length > 0;
function onLinksChanged(): void {
  const now = hasLinks();
  if (now === personLinked) return;
  personLinked = now;
  log(`person: ${now ? 'a device is linked now: the Notes and Briefing topics are filled for it' : 'no device is linked any more: the Notes and Briefing topics are emptied'}`);
  syncMasterListeners();
  void publishPersonTopics().catch((e) => log('person: topics not published', (e as Error)?.message));
}

// ── shared settings (lib/sharedsettings.ts) ─────────────────────────────────
// board-settings.json is this device's copy of the settings the linked
// devices share (the five blocks and the master device); the daemon's readers
// (lib/boardsettings) keep reading it. It is published as this device's
// `settings` topic whenever it changes, and reconciled with each linked
// device's `settings` topic whenever one changes (newest save wins).
/** The master device as the file names it (null: none known yet: this device). */
let masterDeviceId: string | null = fileMasterId(readBoardSettings(DATA_DIR));

function currentMasterId(): string {
  return masterDeviceId ?? SELF.deviceId;
}

// ── the store's copy of the shared settings (lib/settings-store.ts) ─────────
// The five shared blocks and sharedUpdatedAt are also written into this device's
// own meta/settings whenever the file's blocks change, and a file with none of
// the five is filled from there at start (a lost data folder keeps its
// settings, the bucket backup does not go off without a word).
/** What this device's meta/settings holds of them (a signature; null: not known). */
let storeSharedSig: string | null = null;
/** The start-up read of meta/settings was tried: from here the file's changes are written. */
let storeSharedReady = false;
let storeSharedTimer: NodeJS.Timeout | null = null;

async function restoreSharedFromStore(): Promise<void> {
  try {
    const cur = await Promise.race([devicesStore.getSettings(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('no answer in 10 s')), 10_000).unref())]);
    const file = readBoardSettings(DATA_DIR);
    const next = restoreFromStore(file, cur);
    if (next) {
      writeBoardSettings(DATA_DIR, next);
      log('settings: board-settings.json had none of the shared blocks; filled them from this device\'s meta/settings');
    }
    storeSharedSig = cur ? sharedSig(cur as unknown as Record<string, unknown>) : sharedSig({});
  } catch (e) {
    log('settings: this device\'s meta/settings not read at start (the shared blocks are not restored from it):', (e as Error)?.message);
  }
  storeSharedReady = true;
}

/** Write the file's shared blocks into meta/settings when they differ from what it holds (a failure is tried again by the heartbeat). */
async function syncStoreSettings(): Promise<void> {
  if (!storeSharedReady) return;
  const file = readBoardSettings(DATA_DIR);
  const sig = sharedSig(file);
  if (sig === storeSharedSig) return;
  // A file with no block at all is no reason to wipe what the store holds, unless the store is known to hold some and the person cleared them.
  if (hasNoBlocks(file) && storeSharedSig === null) return;
  try {
    await ensureStoreSettings(); // the row is created whole (with masterDeviceId) before blocks are merged into it
    await devicesStore.mergeSettings(sharedPatch(file));
    storeSharedSig = sig;
  } catch (e) {
    log('settings: the shared blocks not written to meta/settings (tried again next minute):', (e as Error)?.message);
  }
}

function scheduleStoreSettings(): void {
  if (!storeSharedReady || storeSharedTimer) return;
  storeSharedTimer = setTimeout(() => {
    storeSharedTimer = null;
    void syncStoreSettings();
  }, 1_000);
  storeSharedTimer.unref?.();
}

/** The file changed (the board saved, or this daemon wrote it): publish it; follow a new master device. */
function onSettingsFile(): void {
  scheduleStoreSettings();
  // The store choice may have changed (the person, or a linked Mac's newer choice): say how this Mac stands.
  void reportStoreChoice();
  const file = readBoardSettings(DATA_DIR);
  net.topics.set(TOPICS.settings, SETTINGS_DOC_ID, settingsTopicDoc(file) as unknown as Doc);
  const next = fileMasterId(file);
  if (next !== masterDeviceId) {
    const before = masterDeviceId;
    masterDeviceId = next;
    onMasterDeviceChanged(before, currentMasterId());
  }
}

/** The linked Macs whose clock is more than five minutes from this one, from the hellos this device made (lib/linked-time.ts). */
const clocks = new ClockWatch();
/** Values from a linked Mac that are not a time, already logged (one line each). */
const unreadableLogged = new Set<string>();

/**
 * A hello this device made: the other door's clock against this one. More than
 * five minutes apart opens `clock:<deviceId>` (and none of that Mac's
 * time-stamped choices is taken); a later hello within the limit closes it.
 */
function onClock(deviceId: string, skewMs: number): void {
  const r = clocks.seen(deviceId, skewMs);
  if (r === 'raise') {
    const d = net.devices().find((x) => x.deviceId === deviceId);
    log(`settings: ${deviceId}'s clock is ${Math.round(skewMs / 1000)} s from this Mac's: its choices are not taken until the clocks agree`);
    problem(`clock:${deviceId}`, 'Clocks of two Macs', clockProblemText(d?.name || d?.defaultName || deviceId));
  } else if (r === 'solve') {
    problemSolved(`clock:${deviceId}`);
    // Its choices count again.
    syncSettings();
  }
}

/** Reconcile the file with every linked device's `settings` topic (newest save, newest master choice). */
function syncSettings(): void {
  try {
    const r = syncLinkedSettings({ dataDir: DATA_DIR, self: SELF.deviceId, peers: linkedSettingsDocs(net.all(TOPICS.settings), forgottenPeer), log, skewed: clocks.skewed() });
    // A linked Mac's value that is not a time is not taken: said once in the log.
    for (const x of r.refused) {
      const k = `${x.deviceId}\0${x.field}\0${x.value}`;
      if (unreadableLogged.has(k)) continue;
      unreadableLogged.add(k);
      log(`settings: ${x.deviceId}'s ${x.field} "${x.value}" is not a time; it is not taken`);
    }
    if (r.wrote) onSettingsFile();
  } catch (e) {
    log('settings: sync failed', (e as Error)?.message);
  }
}

// ── card ownership (lib/ownership.ts) ───────────────────────────────────────
// A card another device owns is never written here. Seeded from this device's
// own cards (seedWriteGate); a card first seen later is looked up once: its own
// store row (a row there is this device's), else the linked devices' cards
// (lib/card-owner.ts ownerLookup). A forgotten device's last copy does not
// count: it was let go, and `card-move` takes its cards without asking it.
const owners = new CardOwners(
  SELF.deviceId,
  async (unitId) =>
    ownerLookup(
      unitId,
      await devicesStore.getWorkUnit(unitId),
      net.all(TOPICS.cards).filter((c) => !forgottenPeer(c.deviceId)),
      SELF.deviceId,
    ),
  (msg) => log(`ownership: ${msg}`),
);

/** The card is known to belong to another device. */
function isForeign(unitId: string): boolean {
  const o = owners.known(unitId);
  return !!o && o !== SELF.deviceId;
}

/**
 * A linked device's cards changed: a card it held that left its topic was
 * released (moved to this device, `card.release`) or forgotten there. Its
 * owner is looked up again on the next recompute, and the card written here
 * when this device has it.
 */
function onLinkedCards(deviceId: string): void {
  const theirs = net.docs(deviceId, TOPICS.cards);
  let changed = false;
  for (const unitId of owners.ownedBy(deviceId)) {
    if (Object.hasOwn(theirs, unitId)) continue;
    owners.forget(unitId);
    lastUnitSig.delete(unitId);
    changed = true;
  }
  if (changed) scheduleProjectRecompute();
}

/** Why this device still works the card (`card.release` refuses then), or null. */
function cardInUse(unitId: string): string | null {
  const u = lastJoined.get(unitId);
  if (!u) return null;
  if (u.worktreeDir && new Set(knownWorktrees).has(realpathOr(u.worktreeDir))) return `its worktree ${u.worktreeDir} is live here`;
  if ((u.liveSessions?.length ?? 0) > 0) return 'a Claude session runs in it';
  return null;
}

// ── this device's record ────────────────────────────────────────────────────
// One document (lib/peer/publish.ts DeviceRecord): the store row and the
// `device` topic. Seeded from the store row at start; everything this daemon
// knows of itself is patched into it.
/** The store row was read (or found missing): the record holds what the store had. */
let recordSeeded = false;
let recordSeedFailing = false;

async function seedRecord(): Promise<void> {
  if (recordSeeded) return;
  try {
    // Offline, firebase-admin retries reads until its own deadline: don't hold startup.
    const row = await Promise.race([
      devicesStore.getDevice(SELF.deviceId),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timed out after 10s')), 10_000).unref()),
    ]);
    record.seed(row);
    recordSeeded = true;
    recordSeedFailing = false;
    if (row?.linearCheckedAt && !linearCheckedAt) linearCheckedAt = row.linearCheckedAt;
    // The retired names list (now `sessions`): cleared once.
    if (row?.liveSessionNames != null) await devicesStore.mergeDevice(SELF.deviceId, { liveSessionNames: null }).catch(() => {});
  } catch (e) {
    if (!recordSeedFailing) log("devices: this device's record not readable yet (its label waits for it):", (e as Error)?.message);
    recordSeedFailing = true;
  }
}

/** The `devices` job: the version and release checks, the store's meta/settings, then this device's heartbeat and label. */
async function deviceHeartbeat(): Promise<void> {
  // Every minute: an update's outcome (update-state.json) reaches the status file and the notice.
  versionTick();
  // And the release check, when it is due (at most hourly).
  releaseTick();
  await ensureStoreSettings().catch((e) => log('devices: meta/settings not set up (retried next minute):', (e as Error)?.message));
  await syncStoreSettings();
  await retryMark().catch((e) => log('store: the mark failed (retried next minute):', (e as Error)?.message));
  await seedRecord();
  // PocketBase has no listener: the board's rename or relabel of this device is read here.
  if (!live && recordSeeded) {
    const row = await devicesStore.getDevice(SELF.deviceId).catch(() => null);
    if (record.absorb(row)) await onNameOrLabel();
  }
  await record.patch(
    {
      defaultName: SELF.defaultName,
      platform: process.platform,
      daemonVersion: DAEMON_VERSION,
      schemaVersion: SCHEMA_VERSION,
      devBuild: BUILD.dev,
      devReason: BUILD.devReason,
      projectPath,
      commonDir: PROJECT_COMMON_DIR,
    },
    { extra: { lastSeenAt: nowIso() } },
  );
  await refreshDeviceLabel();
  // The person-level rows' count: PocketBase is a local read, so every heartbeat; Firestore only on the events that change it
  // (a failed count retries with a backoff by itself: lib/person-recount.ts).
  if (cfg.dbProvider === 'pocketbase') await countPersonRows();
  await maybeAnnounceRelease().catch((e) => log('version: release announcement failed', (e as Error)?.message));
}

// ── this device's label (lib/device-label.ts) and the devices cache ─────────
// Every heartbeat: give this device a label when it has none (or loses a
// duplicate), keep <dataDir>/device.json's label, name and deviceCount current
// for the CLIs and the session names (`B:KAR-123`), and cache every device
// (with its published sessions) in <dataDir>/devices.json for `ks-flow
// devices` and `ks-flow peers` offline (lib/device-list.ts). The devices are
// this one and the linked ones (net.devices()).
/** device.json as last written (null before the first write). */
let deviceFileLast: DeviceFile | null = null;

function saveDeviceFile(next: DeviceFile): void {
  const same =
    deviceFileLast &&
    deviceFileLast.deviceId === next.deviceId &&
    deviceFileLast.defaultName === next.defaultName &&
    deviceFileLast.label === next.label &&
    deviceFileLast.name === next.name &&
    deviceFileLast.deviceCount === next.deviceCount &&
    JSON.stringify(deviceFileLast.store ?? null) === JSON.stringify(next.store ?? null);
  if (same) return;
  try {
    writeDeviceFile(DATA_DIR, next);
    deviceFileLast = next;
  } catch (e) {
    log('devices: device.json not written', (e as Error)?.message);
  }
}

async function refreshDeviceLabel(): Promise<void> {
  // Until the row is read, this device's label is not known: picking one now could overwrite the person's.
  // Until the linked devices' last copies are loaded, a label they hold is not known either.
  if (!recordSeeded || !netTried) return;
  const devices = net.devices();
  const plan = planSelfLabel(SELF.deviceId, devices, currentMasterId());
  const was = record.get().label ?? null;
  if (plan.write && plan.label) {
    await record.patch({ label: plan.label });
    log(`devices: label ${plan.label}${was ? ` (was ${was}, held by another device)` : ''}`);
  }
  saveDeviceFile({ ...SELF, label: plan.label, name: plan.name, deviceCount: plan.deviceCount, store: RUNNING });
  saveDevicesCache();
}

/** The name or label changed (the board, or another device's `device.rename` / `device.label`). */
async function onNameOrLabel(): Promise<void> {
  await refreshDeviceLabel().catch((e) => log('devices: label check failed', (e as Error)?.message));
}

/** <dataDir>/devices.json: every device (sessions, master status) for `ks-flow peers` and the board. */
function saveDevicesCache(): void {
  try {
    writeDevicesCache(DATA_DIR, {
      updatedAt: nowIso(),
      self: SELF.deviceId,
      devices: listDevices(net.devices(), SELF.deviceId, currentMasterId(), Date.now()),
    });
  } catch (e) {
    log('devices: devices.json not written', (e as Error)?.message);
  }
}

let devicesChangedTimer: NodeJS.Timeout | null = null;
/** A linked device's record or state changed: the shared memory, the version and release checks, the label and the caches follow (one pass per burst). */
function onDevicesChanged(): void {
  if (devicesChangedTimer) return;
  devicesChangedTimer = setTimeout(() => {
    devicesChangedTimer = null;
    try {
      const list = net.devices();
      onDevicesMemory(list);
      versionTick();
      onReleasesAnnounced();
    } catch (e) {
      log('devices: change not handled', (e as Error)?.message);
    }
    // A label another device now holds is given up here at once; device.json and devices.json follow.
    void onNameOrLabel();
    // A linked record changed: a pull (on the master) or a drop (elsewhere) may be due.
    lookPersonRows();
  }, 500);
  devicesChangedTimer.unref?.();
}

const IDLE_MS = cfg.idleMinutes * 60_000;
const OVERLAY_TTL_MS = 10 * 60_000;

// Daily-rotated log: daemon.log is the *current day's* log. A leftover log from
// a previous day is rolled to daemon.<that-day>.log at startup (keeping the last
// 30 days); a same-day restart APPENDS so the day's earlier run isn't lost. The
// daemon owns this file (launchd's StandardOutPath → /dev/null) to avoid two
// writers. Also mirror to stdout so `ks-flow daemon` (foreground) shows logs.
// `activeDay` is the calendar day daemon.log + events.jsonl currently belong to;
// rotateLogsIfNewDay() rolls both when it changes (see startWatchers).
let activeDay = dayStr();
function openDaemonLog(): ReturnType<typeof createWriteStream> {
  const prev = fileDay(DAEMON_LOG_PATH);
  if (prev && prev !== activeDay) {
    rotateFile(DAEMON_LOG_PATH, prev);
    pruneRotations(DAEMON_LOG_PATH);
  }
  return createWriteStream(DAEMON_LOG_PATH, { flags: 'a' });
}
let logStream = openDaemonLog();
function log(...a: unknown[]): void {
  const msg = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  const line = `[${new Date().toISOString()}] [ks-flow] ${msg}\n`;
  logStream.write(line);
  process.stdout.write(line);
}
function nowIso(): string {
  return new Date().toISOString();
}
function sessionIdFromPath(p: string): string {
  return p.replace(/\.jsonl$/, '').split('/').pop()!;
}
function realpathOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

// ── in-memory state ─────────────────────────────────────────────────────────
const checkpoints = new Checkpoints();
const accs = new Map<string, SessionAcc>(); // sessionId → accumulator
const sessionDocs = new Map<string, SessionDoc>(); // last materialized doc
const units = new Map<string, WorkUnitDoc>(); // stateYamlPath → work-unit
const stateMtimes = new Map<string, number>(); // stateYamlPath → last-parsed mtimeMs (read-I/O gate)
const lastUnitSig = new Map<string, string>(); // unitId → last-written doc signature (write gate)

/** Fields that change without the doc changing: the write stamp, and a card's
 * time of the last Linear read (every 3 minutes, even when nothing in Linear
 * changed; devices/{self}.linearCheckedAt records that instead, one write
 * per read rather than one per card). */
const SIG_IGNORED = new Set(['updatedAt', 'linearSyncedAt']);

/** A doc's write-gate signature: key order and undefined fields don't count, and
 * neither do SIG_IGNORED fields, so a doc read back from the store matches the
 * one the daemon would write. */
function docSig(doc: object): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        const x = (v as Record<string, unknown>)[k];
        if (x !== undefined && !SIG_IGNORED.has(k)) out[k] = norm(x);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(norm(doc));
}

/**
 * Seed the write gate from this device's own cards in the store (rule 1: only
 * its own rows), so a restart only writes the cards that changed while the
 * daemon was down instead of every card (one network round-trip each with
 * Firestore). They are also its `cards` topic until the first recompute. Best
 * effort: on any read error the gate starts empty and everything is written,
 * as before.
 */
async function seedWriteGate(): Promise<void> {
  try {
    const source = provider.source();
    // Offline, firebase-admin retries reads until its own deadline; don't hold startup for it.
    const timeout = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timed out after 10s')), 10_000).unref());
    const units = await Promise.race([source.getWorkUnits(projectId, SELF.deviceId), timeout]);
    owners.seed(units);
    net.topics.replace(
      TOPICS.cards,
      byId(units, (u) => u.unitId),
    );
    for (const u of units) {
      lastUnitSig.set(u.unitId, docSig(u));
      // In-memory facts the cards carry, restored so the first recompute writes
      // the last known values instead of falling back to state.yaml's (an old
      // Linear status until the next Linear read) — which also kept every
      // ticket card failing the write gate.
      if (u.type === 'ticket' && u.linearSyncedAt && !linearLive.has(u.identifier)) {
        linearLive.set(u.identifier, {
          title: u.title,
          url: u.linearUrl ?? '',
          // exact stored values (nulls included), so the rebuilt card matches the store
          priority: (u.priority ?? { value: null, name: '' }) as LinearFacts['priority'],
          estimate: u.estimate,
          status:
            u.linearStatus && u.linearStatusColor
              ? { name: u.linearStatus, type: u.linearStatusType as string, color: u.linearStatusColor }
              : null,
          syncedAt: u.linearSyncedAt,
        });
      }
      if (u.cardRefreshedAt && !cardRefresh.has(u.unitId)) {
        cardRefresh.set(u.unitId, { at: u.cardRefreshedAt, error: u.cardRefreshError ?? null });
      }
    }
    log(`write gate: ${units.length} card(s) already in the store`);
  } catch (e) {
    log('write gate: store not readable, writing every card', (e as Error)?.message);
  }
}
const linearLive = new Map<string, LinearFacts>(); // identifier → last values read from Linear
let linearCheckedAt: string | null = null; // last successful Linear read of the board's tickets
let boardTickets: string[] = []; // identifiers of the tickets the board shows as cards
const lastJoined = new Map<string, WorkUnitDoc>(); // unitId → the card as last computed (sessions joined)
const cardRefresh = new Map<string, { at: string; error: string | null }>(); // unitId → last card Refresh
let clock: Scheduler | null = null; // the one clock (startWatchers)
const worktreePathCache = new Map<string, string | null>(); // cwd → toplevel
const pendingOverlays = new Map<string, Array<{ id: string; kind: string; since: string }>>();
let knownWorktrees: string[] = conf.worktreePaths ?? [];
let liveSessions: LiveSession[] = []; // Claude processes running now, cards' fields (lib/claude-sessions)
let liveProcs: LiveProcess[] = []; // the same with Remote Control id and busy/idle (peers)
let eventsOffset = 0;
let pbHandle: PbHandle | null = null;

// ── Plannotator Inbox (lib/inbox) ─────────────────────────────────────────
const PLANNOTATOR_DIR = plannotatorDataDir();
// Inbox projects are keyed by the main checkout's realpath.
const inboxReader = new InboxReader(
  PLANNOTATOR_DIR,
  new Set([projectPath, realpathOr(projectPath)]),
  (msg) => log(msg),
);
let inboxThreads: ThreadSummary[] = []; // threads with something for the person
let inboxUrl: string | null = null; // from inbox.json: the port changes on every restart
/** This Inbox's id and the Inboxes linked with it (inbox/machines.json), for this device's record. */
let inboxId: string | null = null;
let inboxLinks: string[] = [];
let inboxIsRunning = false;
let inboxHealthAt = 0; // ms epoch of the last health check
let inboxHealthKey = ''; // the url + serverSession it checked
const INBOX_HEALTH_MS = 60_000;
const inboxAnnounced = new Set<string>(); // question ids already announced
let inboxRead = false; // the Inbox has been read at least once
let inboxPrimed = false; // the first read only records what was already open: no notices
let pausedUnitIds = new Set<string>(); // cards paused on the board (reminderTick keeps it)

// ── reminders ─────────────────────────────────────────────────────────────
interface StopState {
  stoppedAt: string; // ISO of the Stop event
  lastRemind: number; // ms epoch of the last nudge fired
  count: number; // nudges fired (capped)
  fromRestart?: boolean; // armed at startup (cold replay / warm reconstruct) →
  // its first notice is batched into one grouped restart notice, not fired solo
}
const stopState = new Map<string, StopState>(); // sessionId → stop-nudge state
// True only during startup arming, so stop-nudges armed then (cold-start events
// replay or warm-restart reconstruction) are marked fromRestart and consolidated
// into a single grouped notice instead of an N-notice burst. Cleared after the
// first reminderTick.
let armingFromStartup = true;
/** The daemon's one clock (lib/schedule); every job interval is a multiple of it. */
const TICK_MS = 15_000;
const REMINDER_TICK_MS = 30_000; // 2 ticks
const LINEAR_SYNC_MS = 180_000; // 12 ticks
// Activity newer than the stop by more than this = a genuine resume (not the
// turn-ending transcript line, which trails the Stop event by a few seconds).
const RESUME_MARGIN_MS = 30_000;
let reminderLastTickMs = 0; // for OS-wake (timer-gap) detection
let reminderStartup = true; // first tick re-fires lapsed custom reminders

function worktreePathFor(cwd: string | null): string | null {
  if (!cwd) return null;
  if (worktreePathCache.has(cwd)) return worktreePathCache.get(cwd)!;
  const top = toplevel(cwd);
  worktreePathCache.set(cwd, top);
  return top;
}

// ── session ingestion ───────────────────────────────────────────────────────
/** Read new bytes of a session file, fold into its accumulator. Returns the
 * inProject decision (undefined = not yet determinable). `rebuild` forces a full
 * re-read from offset 0 to reconstruct the in-memory doc — used by startup
 * backfill, because a session file sits at its persisted EOF across a restart,
 * so the normal "no new bytes" fast path would never build its acc/SessionDoc.
 * Without the doc, stop-nudges can't match the session to its work-unit and
 * fall silent. The watcher keeps the fast path (rebuild=false). */
function ingestSessionFile(path: string, rebuild = false): boolean | undefined {
  let st;
  try {
    st = statSync(path);
  } catch {
    const cp = checkpoints.get(path);
    if (cp) writer.markArchived(projectId, cp.sessionId).catch(() => {});
    return undefined;
  }
  const cp = checkpoints.get(path);
  const sessionId = cp?.sessionId ?? sessionIdFromPath(path);
  let start = cp?.byteOffset ?? 0;
  if (cp && (st.ino !== cp.inode || st.size < cp.byteOffset)) {
    start = 0; // truncate/replace → idempotent replay from 0
    accs.delete(sessionId);
  }
  if (rebuild && !accs.has(sessionId)) {
    start = 0; // rebuild the in-memory doc from scratch after a restart
  }
  if (st.size <= start && cp) return cp.inProject;

  let acc = accs.get(sessionId);
  if (!acc) {
    acc = newAcc(sessionId, path, path.split('/').slice(0, -1).join('/'));
    accs.set(sessionId, acc);
    drainPendingOverlays(acc);
  }

  const data = readRange(path, start, st.size);
  const { lines, consumedBytes } = parseComplete(data);
  for (const line of lines) applyLine(acc, line);

  // Membership is stable per file (cwd never changes). Cache once known.
  let inProject = cp?.inProject;
  if (inProject === undefined && acc.cwd) {
    inProject = isInProject(acc.cwd, PROJECT_COMMON_DIR, knownWorktrees);
  }

  const newOffset = consumedBytes > 0 ? start + consumedBytes : start;
  checkpoints.set(path, {
    byteOffset: newOffset,
    fileSize: st.size,
    inode: st.ino,
    sessionId,
    inProject,
  });
  return inProject;
}

function drainPendingOverlays(acc: SessionAcc): void {
  const pend = pendingOverlays.get(acc.sessionId);
  if (!pend) return;
  for (const o of pend) addOverlay(acc, o.id, o.kind, o.since);
  pendingOverlays.delete(acc.sessionId);
}

function snapshot(acc: SessionAcc, inProject: boolean): SessionDoc {
  const doc = materialize(acc, {
    nowMs: Date.now(),
    idleMs: IDLE_MS,
    overlayTtlMs: OVERLAY_TTL_MS,
    worktreePath: worktreePathFor(acc.cwd),
    inProject,
    nowIso: nowIso(),
  });
  doc.deviceId = SELF.deviceId;
  sessionDocs.set(acc.sessionId, doc);
  return doc;
}

// ── debounced writes ────────────────────────────────────────────────────────
const sessionTimers = new Map<string, NodeJS.Timeout>();
function scheduleSessionUpsert(sessionId: string): void {
  const existing = sessionTimers.get(sessionId);
  if (existing) clearTimeout(existing);
  sessionTimers.set(
    sessionId,
    setTimeout(() => {
      sessionTimers.delete(sessionId);
      const acc = accs.get(sessionId);
      if (!acc) return;
      const doc = snapshot(acc, true);
      writer.upsertSession(projectId, doc).catch((e) => log('upsertSession failed', e?.message));
      scheduleProjectRecompute();
    }, 1000),
  );
}

let projectTimer: NodeJS.Timeout | null = null;
function scheduleProjectRecompute(): void {
  if (projectTimer) return;
  projectTimer = setTimeout(() => {
    projectTimer = null;
    recomputeProject().catch((e) => log('recomputeProject failed', e?.message));
  }, 700);
}

// ── live Linear fields ───────────────────────────────────────────────────────
/** A unit with the values last read from Linear laid over its state.yaml snapshot. */
function withLinear(u: WorkUnitDoc): WorkUnitDoc {
  const live = u.type === 'ticket' ? linearLive.get(u.identifier) : undefined;
  if (!live) return u;
  return {
    ...u,
    title: live.title,
    linearUrl: live.url,
    priority: live.priority,
    estimate: live.estimate,
    linearStatus: live.status?.name ?? u.linearStatus,
    linearStatusColor: live.status?.color ?? null,
    linearStatusType: live.status?.type ?? null,
    linearSyncedAt: live.syncedAt,
  };
}

/**
 * The `linear` job: read every board ticket from Linear in one call and lay the
 * values over the cards. Only the board's cards (live worktree, not finished) —
 * a ticket moving to Done is seen here, and its card then leaves the board and
 * stops being polled. A failed call keeps the last good values.
 */
async function syncLinear(): Promise<void> {
  try {
    await readLinear(boardTickets);
  } catch (e) {
    log('linear sync failed (keeping last values):', (e as Error)?.message);
  }
}

/** Read `ids` from Linear into linearLive. Throws on failure (last values stay). */
async function readLinear(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const facts = await fetchLinearFacts(ids);
  for (const [id, f] of facts) linearLive.set(id, f);
  // Only a read that succeeded moves it (a failure throws above).
  linearCheckedAt = [...facts.values()].reduce<string>((t, f) => (f.syncedAt > t ? f.syncedAt : t), '') || nowIso();
  scheduleProjectRecompute();
}

/**
 * The `inbox` job: read what the Plannotator Inbox appended since the last
 * tick, and its address (inbox.json; the port moves on each restart) with a
 * health check every minute. The cards are recomputed when either changed.
 * Read-only; a failure keeps the last values and is logged by the clock.
 */
async function pollInbox(): Promise<void> {
  let changed = false;
  if (inboxReader.poll() || !inboxRead) {
    inboxThreads = inboxReader.threads();
    changed = true;
  }
  inboxRead = true;
  const reg = readInboxRegistry(PLANNOTATOR_DIR);
  const url = reg?.url ?? null;
  const key = reg ? `${reg.url} ${reg.serverSession}` : '';
  let running = inboxIsRunning;
  if (!reg) running = false;
  else if (key !== inboxHealthKey || Date.now() - inboxHealthAt >= INBOX_HEALTH_MS) {
    running = await inboxRunning(reg);
    inboxHealthAt = Date.now();
    inboxHealthKey = key;
  }
  if (url !== inboxUrl || running !== inboxIsRunning) changed = true;
  inboxUrl = url;
  inboxIsRunning = running;
  const linked = readInboxLinks(PLANNOTATOR_DIR);
  if (linked.self !== inboxId || linked.links.join(',') !== inboxLinks.join(',')) changed = true;
  inboxId = linked.self;
  inboxLinks = linked.links;
  if (changed) scheduleProjectRecompute();
}

/**
 * A macOS notice for each Inbox question or action item that newly waits on
 * the person, one per card (the first read after a start only records what
 * was already open). Silenced by the reminders switch and a paused card.
 */
function noticeInbox(cards: WorkUnitDoc[]): void {
  if (!inboxRead) return; // cards recomputed before the first read know no threads yet
  const enabled = reminderSettings().enabled;
  for (const card of cards) {
    const fresh = (card.inbox?.threads ?? [])
      .flatMap((t) => t.questions)
      .filter((q) => q.state === 'open' && !inboxAnnounced.has(q.id));
    if (fresh.length === 0) continue;
    for (const q of fresh) inboxAnnounced.add(q.id);
    if (!inboxPrimed || !enabled || pausedUnitIds.has(card.unitId)) continue;
    const first = fresh.find((q) => q.stopped) ?? fresh[0]!;
    const what = first.kind === 'action' ? 'needs you to do something' : 'asked you';
    const subtitle = first.stopped ? `Stopped on you — ${what} in the Inbox` : `Claude ${what} in the Inbox`;
    const more = fresh.length > 1 ? ` (+${fresh.length - 1} more)` : '';
    notify(`inbox-${card.unitId}`, subtitle, `${first.prompt}${more}`, card.identifier);
  }
  inboxPrimed = true;
}

/** The `stateYaml` job for one card: re-parse its state.yaml copies even if their
 * mtime says unchanged (a Refresh is the user saying "look again"). */
function rescanUnitStateYaml(unitId: string): void {
  for (const [path, u] of units) {
    if (u.unitId !== unitId) continue;
    try {
      ingestStateYaml(path, statSync(path).mtimeMs);
    } catch {
      // gone since the last scan — the next full scan drops it
    }
  }
}

/** Catch up one card's session transcripts (normally the watcher's job). */
function catchUpUnitSessions(unitId: string): void {
  for (const sessionId of lastJoined.get(unitId)?.sessionIds ?? []) {
    const path = sessionDocs.get(sessionId)?.filePath;
    if (path) onSession(path);
  }
}

/**
 * A card's Refresh (the board appends a RefreshCard event): run every clock job
 * that has a per-card form for this card — worktrees, its state.yaml, its Linear
 * fields — catch up its session transcripts, then rewrite the card with
 * cardRefreshedAt (and cardRefreshError when a step failed) so the board knows
 * it is done.
 */
async function refreshCard(unitId: string): Promise<void> {
  if (!clock) return; // startup replay: the first tick refreshes everything anyway
  // Its owner is looked up again: a card moved here (card-move, after the old
  // owner's card.release) is written by this device from now on.
  owners.forget(unitId);
  lastUnitSig.delete(unitId);
  const failed = await clock.runFor(unitId);
  catchUpUnitSessions(unitId);
  cardRefresh.set(unitId, {
    at: nowIso(),
    error: failed.length ? failed.map((f) => `${f.name}: ${f.error}`).join('; ') : null,
  });
  await recomputeProject();
}

/**
 * This device's facts into its record (the store row and the `device` topic),
 * written only when they changed. A failed store write is logged and tried
 * again with the next change; it never holds up the cards.
 */
async function recomputeDevice(): Promise<void> {
  const facts: Partial<DeviceDoc> = {
    projectPath,
    commonDir: PROJECT_COMMON_DIR,
    worktreePaths: knownWorktrees,
    inboxUrl,
    inboxRunning: inboxIsRunning,
    inboxId,
    inboxLinks,
    linearCheckedAt,
  };
  await record.patch(facts).catch((e) => log('devices: record not written (tried again with the next change)', (e as Error)?.message));
}

async function recomputeProject(): Promise<void> {
  const unitList = [...units.values()].map(withLinear);
  const sessions = [...sessionDocs.values()].filter((s) => s.inProject);
  // phase model + per-card column
  const withPhase = unitList.map((u) => ({ ...u, currentPhase: currentPhase(u) }));

  // Dedup per unitId by SOURCE precedence: the same unit can appear in the main
  // checkout AND in a worktree. The lifecycle is: a ticket's state.yaml lives in
  // its worktree while in progress (main has only a stale stub), then on
  // completion the workflow is copied back to main and the worktree is deleted.
  // So a worktree copy is authoritative and always overrides the main copy; the
  // main copy only wins once no worktree carries that unit (i.e. after cleanup).
  // Among multiple worktree copies (rare), prefer a live worktree then the
  // more-advanced one.
  const live = new Set(knownWorktrees);
  const isLive = (wt: string | null): boolean => !!(wt && live.has(realpathOr(wt)));
  const user = cfg.workflowUser ?? deriveWorkflowUser();
  const mainRoot = workflowDir(projectPath, user);
  const isMainCopy = (u: (typeof withPhase)[number]): boolean =>
    u.stateYamlPath.startsWith(mainRoot);
  // rank tuple (higher wins): [from-worktree, worktree-live, phase#, #phases]
  const rank = (u: (typeof withPhase)[number]): [number, number, number, number] => [
    isMainCopy(u) ? 0 : 1,
    isLive(u.worktreeDir) ? 1 : 0,
    u.currentPhase?.number ?? -1,
    u.phases.length,
  ];
  const gt = (a: number[], b: number[]): boolean => {
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return a[i] > b[i];
    }
    return false;
  };
  const best = new Map<string, (typeof withPhase)[number]>();
  for (const u of withPhase) {
    const cur = best.get(u.unitId);
    if (!cur || gt(rank(u), rank(cur))) best.set(u.unitId, u);
  }
  const deduped = [...best.values()];
  // join sessions onto each card, then their Inbox threads (by session id / worktree)
  const joined = deduped.map((u) => attachInbox(joinUnit(u, sessions, liveSessions), inboxThreads));
  lastJoined.clear();
  for (const u of joined) lastJoined.set(u.unitId, u);
  // Every ticket with a live worktree, Done ones included: they sit in the Done
  // column until removed, and a reopened ticket must move back to its phase.
  // Only this device's: another device's card is read from Linear by its own daemon.
  boardTickets = joined
    .filter((u) => u.type === 'ticket' && /^[A-Z]+-\d+$/.test(u.identifier) && isLive(u.worktreeDir))
    .filter((u) => !isForeign(u.unitId))
    .map((u) => u.identifier);

  // Write gate: only upsert docs that actually changed. recomputeProject runs on
  // every state.yaml/session change but touches every unit, so without this a
  // single edit re-writes the whole (ever-growing) set each time. The signature
  // excludes updatedAt so an unchanged doc isn't seen as "new" via its stamp.
  await recomputeDevice();

  // A card is worktree-backed only if its worktreeDir is a CURRENT git worktree
  // (old state.yaml records removed worktrees; leftover dirs still exist, so
  // existsSync isn't enough). Null it otherwise so the board hides the backlog.
  for (const u of joined) {
    const worktreeDir = isLive(u.worktreeDir) ? u.worktreeDir : null;
    const refreshed = cardRefresh.get(u.unitId);
    const doc = {
      ...u,
      deviceId: SELF.deviceId,
      worktreeDir,
      ...(refreshed ? { cardRefreshedAt: refreshed.at, cardRefreshError: refreshed.error } : {}),
    };
    const sig = docSig(doc);
    if (lastUnitSig.get(u.unitId) === sig) continue; // unchanged → skip the DB write
    // Another device's card (or an owner the store can't tell yet): never written here.
    if (!(await owners.decide(u.unitId)).write) continue;
    lastUnitSig.set(u.unitId, sig);
    owners.wrote(u.unitId);
    await writer.upsertWorkUnit(projectId, { ...doc, updatedAt: nowIso() });
  }
  noticeInbox(joined.filter((u) => isLive(u.worktreeDir) && !isForeign(u.unitId)));
}

/**
 * Re-read the running Claude processes; recompute the cards if the set changed
 * (cards keep only the fixed fields: busy/idle flips don't rewrite them), and
 * publish this device's sessions for `ks-flow peers` when they changed.
 */
function rescanLiveSessions(): void {
  const before = JSON.stringify(liveSessions);
  liveProcs = readLiveProcesses();
  liveSessions = liveProcs.map(toLiveSession);
  if (JSON.stringify(liveSessions) !== before) scheduleProjectRecompute();
  publishPeerSessions();
}

// ── this device's running sessions for `ks-flow peers` (lib/peers.ts) ──────
// The record's `sessions` (store row and `device` topic): written only when something in them changed (a
// session started or ended, busy/idle, a wait, its card), so at most once per
// 15 s tick. The card match uses the cards as last computed: a new session's
// card shows up on the next tick after its recompute.
let lastPeerSig: string | null = null;
function publishPeerSessions(): void {
  const sessions = peerSessions(liveProcs, [...lastJoined.values()], (id) => sessionDocs.get(id));
  const sig = peerSessionsSig(sessions);
  if (sig === lastPeerSig) return;
  lastPeerSig = sig;
  record.patch({ sessions }).catch((e) => {
    lastPeerSig = null; // try again next tick
    log('devices: sessions not published', (e as Error)?.message);
  });
}

// ── state.yaml ingestion ────────────────────────────────────────────────────
function ingestStateYaml(path: string, mtimeMs: number): void {
  const parsed = parseStateYaml(path);
  if (!parsed) return; // mid-write / malformed → keep last good, retry next tick (mtime NOT recorded)
  const u: WorkUnitDoc = {
    ...parsed.doc,
    // No worktree_dir recorded (a ticket start that stopped after making the
    // worktree): the unit's own worktree, when this state.yaml lives in it.
    worktreeDir: parsed.doc.worktreeDir ?? worktreeHolding(path, parsed.doc.identifier, knownWorktrees, projectPath ?? null),
    currentPhase: null,
    waiting: null,
    sessionIds: [],
    lastActivity: null,
    updatedAt: nowIso(),
  };
  units.set(path, u);
  stateMtimes.set(path, mtimeMs);
  scheduleProjectRecompute();
}

// ── events.jsonl overlay ────────────────────────────────────────────────────
function ingestEvents(): void {
  if (!existsSync(EVENTS_PATH)) return;
  const st = statSync(EVENTS_PATH);
  if (st.size < eventsOffset) eventsOffset = 0;
  if (st.size <= eventsOffset) return;
  const data = readRange(EVENTS_PATH, eventsOffset, st.size);
  const { lines, consumedBytes } = parseComplete(data);
  if (consumedBytes > 0) {
    eventsOffset += consumedBytes;
    // Persist so a daemon RESTART resumes here instead of replaying the file
    // from 0 (which re-fired stop-nudges for the last `maxAge` of stops on every
    // restart). A cold start with no checkpoint still replays from 0, and a
    // daemon that was down still reads forward over events it missed — so the
    // intended "fire backlog stops on startup" behaviour is preserved.
    checkpoints.set(EVENTS_PATH, {
      byteOffset: eventsOffset,
      fileSize: st.size,
      inode: 0,
      sessionId: '__events__',
    });
  }
  for (const line of lines) {
    const ev = line as Record<string, unknown>;
    const kind = typeof ev.kind === 'string' ? ev.kind : null;
    // What a tool wrote for the daemon (lib/events-append.ts).
    const told = daemonEventOf(ev);
    if (told?.kind === 'Commands') {
      // `ks-flow device-run` wrote a command into this device's own store and named its uid: that hands it over.
      // Announced at once, also while start-up is running and for an event written while the daemon was down
      // (this file is read forward from the checkpoint): the announcement is what lets the row run.
      commandQueue.announce(told.uid, told.digest);
      // Read now, not at the hourly job. Not before start-up has fed the queue itself (the worktrees a command is checked against are not known yet).
      if (commandsLive) commandsRead().catch((e) => log('commands: read failed', (e as Error)?.message));
      continue;
    }
    if (told?.kind === 'RefreshCard') {
      // A card's Refresh (the board or `ks-flow card-move` appends this): bring that card up to date now.
      const unitId = told.unitId;
      refreshCard(unitId).catch((e) => log(`refresh ${unitId} failed`, (e as Error)?.message));
      continue;
    }
    if (kind === 'RefreshCard') continue; // a RefreshCard without a unit

    const sessionId = typeof ev.sessionId === 'string' ? ev.sessionId : null;
    const id = typeof ev.id === 'string' ? ev.id : null;
    const since = typeof ev.ts === 'string' ? ev.ts : nowIso();
    if (!sessionId || !kind || !id) continue;
    // Reminder lifecycle events (drive the stop-nudge, not the waiting overlay).
    if (kind === 'Stop') {
      // (Re)arm the stop-nudge. The hook fires NO immediate notice — the daemon
      // owns the first notice too, gated by the debounce in reminderTick (count
      // 0 → fire after `debounceSec` of true quiet, incl. teammate activity).
      // Seed lastRemind at the stop time; the count===0 branch keys off the
      // debounce, later repeats off the interval.
      stopState.set(sessionId, {
        stoppedAt: since,
        lastRemind: Date.parse(since) || Date.now(),
        count: 0,
        fromRestart: armingFromStartup, // cold-start replay → batch into one notice
      });
      continue;
    }
    if (kind === 'SessionEnd') {
      stopState.delete(sessionId);
      continue;
    }
    // AskUserQuestion/ExitPlanMode are governed by the JSONL tool_use — ignore
    // them here to avoid double-counting (they carry no tool_use_id).
    if (kind !== 'PermissionRequest' && kind !== 'Elicitation') continue;
    const acc = accs.get(sessionId);
    if (acc) {
      addOverlay(acc, id, kind, since);
      scheduleSessionUpsert(sessionId);
    } else {
      const arr = pendingOverlays.get(sessionId) ?? [];
      arr.push({ id, kind, since });
      pendingOverlays.set(sessionId, arr);
    }
  }
}

// ── log rotation ────────────────────────────────────────────────────────────
// Roll events.jsonl out to events.<day>.jsonl and reset the read offset. Caller
// must have ingested to EOF first (so no events are lost to the roll).
function rotateEvents(day: string): void {
  const rolled = rotateFile(EVENTS_PATH, day);
  if (!rolled) return;
  eventsOffset = 0;
  checkpoints.set(EVENTS_PATH, { byteOffset: 0, fileSize: 0, inode: 0, sessionId: '__events__' });
  pruneRotations(EVENTS_PATH);
  log(`rotated events → ${rolled.split('/').pop()} (keeping last 30 days)`);
}

// Once the calendar day flips, roll both logs for the day that just closed and
// start fresh files for the new day. Hooks recreate events.jsonl on their next
// append (the events watcher re-ingests from 0); daemon.log reopens here.
function rotateLogsIfNewDay(): void {
  const today = dayStr();
  if (today === activeDay) return;
  const closing = activeDay;
  ingestEvents(); // drain to EOF before the roll so nothing is lost
  rotateEvents(closing);
  const old = logStream;
  const rolled = rotateFile(DAEMON_LOG_PATH, closing);
  logStream = createWriteStream(DAEMON_LOG_PATH, { flags: 'a' });
  old.end();
  if (rolled) pruneRotations(DAEMON_LOG_PATH);
  activeDay = today;
  log(`new day ${activeDay} — logs rotated`);
}

// ── reminders ─────────────────────────────────────────────────────────────
function unitTitle(unitId: string | undefined): string | null {
  if (!unitId) return null;
  for (const u of units.values()) if (u.unitId === unitId) return u.title;
  return null;
}

/** The notification label + detail for a stopped session, enriched with its
 * work-unit. SessionDoc.unitId is never populated, so match by worktree the way
 * join does. `label` is the short identifier (the bold title line); `detail` is
 * the long descriptive text. macOS truncates the title/subtitle to one line but
 * WRAPS the message body, so callers put `detail` in the body. Ticket →
 * "KAR-1234" / its title; project → its slug / its title; no unit → brand /
 * session title or branch. */
function stopNotice(doc: SessionDoc | undefined): { label: string; detail: string } {
  const unit = doc ? [...units.values()].find((u) => sessionMatchesUnit(doc, u)) : undefined;
  if (unit?.type === 'ticket') return { label: unit.identifier, detail: unit.title };
  if (unit?.type === 'project')
    return { label: unit.identifier, detail: unit.title || doc?.gitBranch || 'project' };
  return { label: 'ks-flow', detail: doc?.title ?? doc?.gitBranch ?? 'idle' };
}

/** Latest activity (ms epoch) across the stopped session AND any sibling
 * session in the same worktree — covers "resumed" and "new session started". */
function latestActivity(doc: SessionDoc | undefined): number {
  let max = doc?.lastActivity ? Date.parse(doc.lastActivity) : -1;
  const wt = doc?.worktreePath ?? null;
  if (wt) {
    for (const s of sessionDocs.values()) {
      if (s.worktreePath === wt && s.lastActivity) {
        const t = Date.parse(s.lastActivity);
        if (t > max) max = t;
      }
    }
  }
  return max;
}

/** Latest teammate/subagent transcript activity (ms epoch) for a session, or -1.
 * Teammate turns are written to `<projectDir>/<sessionId>/subagents/agent-*.jsonl`
 * — a nested dir the watcher (depth:0) and backfill (top-level) never read, so
 * their timestamps never reach `lastActivity`. We stat those files directly:
 * while a teammate is mid-turn the session is ACTIVE even though the main agent
 * has Stopped, and we must not fire an idle notice. Only called for the (small)
 * set of stopped sessions, every REMINDER_TICK_MS — cheap. */
function subagentActivityMs(sid: string): number {
  const acc = accs.get(sid);
  if (!acc) return -1;
  const subDir = join(acc.projectDir, sid, 'subagents');
  let files: string[];
  try {
    files = readdirSync(subDir);
  } catch {
    return -1; // no subagents dir → no teammates
  }
  let max = -1;
  for (const f of files) {
    if (!f.endsWith('.jsonl')) continue;
    try {
      const m = statSync(join(subDir, f)).mtimeMs;
      if (m > max) max = m;
    } catch {
      /* file vanished mid-stat — ignore */
    }
  }
  return max;
}

// Re-arm stop-nudges after a daemon restart. The events.jsonl read offset is
// persisted (so a restart doesn't replay/duplicate consumed Stops), which also
// means stopState — in-memory only — starts empty: a session that is STILL idle
// and waiting would silently lose its nudge across a restart. So we scan the
// events log for each session's LAST lifecycle event; if it's a `Stop` (not
// `SessionEnd`) and within maxAge, re-arm it as fromRestart. reminderTick then
// applies the usual gates (resume / completed / unmatched / paused) and the
// grouped-notice batching. Sessions that resumed or ended are NOT re-armed.
function reconstructStopState(): void {
  if (!existsSync(EVENTS_PATH)) return;
  let data: string;
  try {
    data = readFileSync(EVENTS_PATH, 'utf8');
  } catch {
    return;
  }
  const lastLifecycle = new Map<string, { kind: string; ts: string }>();
  for (const line of data.split('\n')) {
    if (!line.trim()) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const sid = typeof ev.sessionId === 'string' ? ev.sessionId : null;
    const kind = typeof ev.kind === 'string' ? ev.kind : null;
    if (!sid || (kind !== 'Stop' && kind !== 'SessionEnd')) continue;
    lastLifecycle.set(sid, { kind, ts: typeof ev.ts === 'string' ? ev.ts : nowIso() });
  }
  const settings = reminderSettings();
  const maxAgeMs = settings.capCount * settings.stopIntervalMin * 60_000;
  const now = Date.now();
  let armed = 0;
  for (const [sid, ev] of lastLifecycle) {
    if (ev.kind !== 'Stop') continue; // ended → not waiting
    if (stopState.has(sid)) continue; // already armed via cold-start replay
    const stoppedMs = Date.parse(ev.ts);
    if (!stoppedMs || now - stoppedMs > maxAgeMs) continue; // too old to nudge
    stopState.set(sid, { stoppedAt: ev.ts, lastRemind: stoppedMs, count: 0, fromRestart: true });
    armed++;
  }
  if (armed) log(`reconstructed ${armed} stop-nudge(s) still waiting after restart`);
}

/** The master device is linked and has been heard from at least once (its last copy is something to go by). */
function masterCopyKnown(): boolean {
  return !!net.peerState(currentMasterId())?.seenAt;
}

/**
 * Every reminder (custom, pause, note) but the deleted ones (tombstones,
 * lib/person-rows.ts): on the master device from its own store (the listener's
 * copy on Firestore, a read on PocketBase), elsewhere from the master's
 * `reminders` topic (rule 2) with this device's own waiting `person.write`
 * calls laid over it (`masterDocs`). Null when not known now (the listener has
 * not delivered, the store failed, the master was never heard).
 */
async function readReminders(): Promise<ReminderDoc[] | null> {
  const all = await readAllReminders();
  return all ? liveRows(all) : null;
}

async function readAllReminders(): Promise<ReminderDoc[] | null> {
  // Taking over: the set is not whole yet, so nothing fires from it.
  if (takeover.taking()) return null;
  if (!masterHere()) return masterCopyKnown() ? masterDocs<ReminderDoc>('reminders') : null;
  if (live) return live.reminders.get() ?? null;
  try {
    return await storeWriter.getReminders(projectId);
  } catch (e) {
    log('getReminders failed', (e as { message?: string })?.message);
    return null; // transient — retry next tick
  }
}

/**
 * A person-level collection as this device (not the master) holds it: the master's last copy (its topic) with this
 * device's own `person.write` calls, still waiting in the queue for the master, laid over it (lib/person-rows.ts
 * `overlayQueued`, the board's rule), so what the person changed here while the master is away already counts: a note
 * deleted, done or paused here does not fire, an archived item sends no notice (section 34, D). Tombstones are gone.
 */
function masterDocs<T extends { uid: string }>(coll: 'reminders' | 'briefingItems'): T[] {
  const master = currentMasterId();
  return overlayQueued(Object.values(net.docs(master, TOPICS[coll])) as unknown as Array<T & Record<string, unknown>>, net.queued(master), coll);
}

/**
 * Delete a reminder (a pause record): a tombstone (lib/person-rows.ts) in the
 * store on the master device, else a delete call to it with the time it was
 * made (queued while it is away; the master writes the tombstone if the time wins).
 */
async function deleteReminderEverywhere(uid: string, prev: ReminderDoc | null = null, decidedAt: number = Date.now()): Promise<void> {
  const at = new Date(decidedAt).toISOString();
  if (masterHere()) {
    // The row is read again just before the tombstone goes in and follows the merge rule at the time the decision was
    // made: a pause made again since the tick's snapshot has a later time and stays (lib/person-rows.ts tombstoneIfStill).
    // One writer of person-level rows at a time (section 36, M2): the door's person.write and the imports wait for it.
    // Nothing in the read → write calls another holder (the store only); the topic is touched after the lock is let go.
    const r = await withPersonLock(() => tombstoneIfStill({ projectId, writer: storeWriter, uid, prev, at, now: Date.now() }));
    if (r === 'newer') log(`reminders: ${uid} was written again after the decision to remove it; kept`);
    else net.topics.delete(TOPICS.reminders, uid);
    if (r === 'written') personRowsChanged();
    return;
  }
  await net.call(currentMasterId(), 'person.write', { coll: 'reminders', op: 'delete', id: uid, updatedAt: at }, { queue: true });
}

async function reminderTick(): Promise<void> {
  // On the master device: no data yet (the listener has not delivered, or the
  // read failed): this tick is skipped whole, so the startup catch-up and a
  // wake's re-fire wait for the first snapshot instead of being used up.
  // Elsewhere: the master's copy may be unknown (no link yet); the stop-nudges
  // (this device's own) still run, the person-level part waits.
  const known = await readReminders();
  if (!known && masterHere() && !takeover.taking()) return;
  const reminders: ReminderDoc[] = known ?? [];
  const settings = reminderSettings();
  const now = Date.now();
  const wake =
    reminderLastTickMs !== 0 && now - reminderLastTickMs > Math.max(2 * REMINDER_TICK_MS, 120_000);
  const startup = reminderStartup;
  reminderLastTickMs = now;
  if (known) reminderStartup = false;
  const paused = new Set(
    reminders.filter((r) => r.kind === 'pause' && r.sessionId).map((r) => r.sessionId!),
  );
  // A work-unit is paused if any of its sessions has a pause record (mirrors the
  // board's per-card Pause). Pausing a card silences ALL of its notices — the
  // stop-nudge AND its per-card custom reminders.
  const pausedUnits = new Set<string>();
  for (const u of units.values()) {
    if (u.sessionIds?.some((sid) => paused.has(sid))) pausedUnits.add(u.unitId);
  }
  // The Inbox notices read the joined cards (their sessionIds are filled in).
  pausedUnitIds = new Set(
    [...lastJoined.values()].filter((u) => u.sessionIds.some((sid) => paused.has(sid))).map((u) => u.unitId),
  );

  // Stop-nudges: a debounced first notice, then repeat every interval until
  // resume / cap / expiry. The gate is "time since last activity" (quiet
  // duration), NOT a `stoppedMs` vs activity comparison — the Stop event's ts is
  // whole-second (the hook truncates to .000) while transcript activity is
  // millisecond and the turn-ENDING line lands a beat AFTER the Stop event, so a
  // direct compare wrongly reads the session's own turn-end as a "resume" and
  // kills the nudge. Quiet-duration sidesteps that entirely. `lastAct` spans the
  // session transcript, its worktree siblings, AND its teammates' subagent
  // transcripts → active (incl. mid-multi-agent-turn) ⇒ no notice.
  if (settings.enabled) {
    const intervalMs = settings.stopIntervalMin * 60_000;
    const debounceMs = settings.debounceSec * 1000;
    const maxAgeMs = settings.capCount * intervalMs;
    // First notices of sessions armed at startup are collected here and fired as
    // ONE grouped notice (so a restart with N still-waiting sessions yields a
    // single "N sessions waiting" notice, not N separate ones). Later nudges go
    // back to individual per-session notices.
    const restartBatch: Array<{ sid: string; st: StopState; label: string; detail: string }> = [];
    for (const [sid, st] of [...stopState]) {
      const doc = sessionDocs.get(sid);
      const stoppedMs = Date.parse(st.stoppedAt);
      const lastAct = Math.max(latestActivity(doc), subagentActivityMs(sid), stoppedMs);
      // Genuine resume: activity well past the stop (margin clears the turn-end
      // line, which trails the Stop event by a few seconds) → drop + unpause.
      if (lastAct - stoppedMs > RESUME_MARGIN_MS) {
        stopState.delete(sid);
        const pauseRec = reminders.find((r) => r.kind === 'pause' && r.sessionId === sid);
        if (pauseRec) await deleteReminderEverywhere(pauseRec.uid, pauseRec, now).catch((e) => log('reminders: pause record not deleted', (e as Error)?.message));
        continue;
      }
      if (now - stoppedMs > maxAgeMs || st.count >= settings.capCount) {
        stopState.delete(sid); // expired / hit the cap
        continue;
      }
      // Only nudge for a real tracked ticket/project. No matched unit (ad-hoc /
      // main-checkout session, or a Stop whose worktree is gone) → skip the
      // generic notice; it's not meaningful work to wait on. Left in stopState
      // so a late-parsing unit can still fire; maxAge cleans it otherwise.
      const unit = doc ? [...units.values()].find((u) => sessionMatchesUnit(doc, u)) : undefined;
      if (!unit) continue;
      // Ticket/project finished its workflow → an idle session here is done
      // work, not a session waiting on the user. Drop the nudge.
      if (unitCompleted(unit)) {
        stopState.delete(sid);
        continue;
      }
      if (paused.has(sid)) continue;
      // Not quiet long enough yet — still active, or teammates churning.
      if (now - lastAct < debounceMs) continue;
      if (st.count === 0) {
        const n = stopNotice(doc);
        if (st.fromRestart) {
          // Defer: batch into the one grouped restart notice fired after the loop.
          restartBatch.push({ sid, st, label: n.label, detail: n.detail });
          st.fromRestart = false;
          continue;
        }
        // subtitle = short status (one line), message body = full detail (wraps).
        notify(sid, 'Claude is waiting on you', n.detail, n.label);
        st.lastRemind = now;
        st.count += 1;
      } else if (now - st.lastRemind >= intervalMs) {
        const n = stopNotice(doc);
        notify(sid, 'Claude is still waiting on you', n.detail, n.label);
        st.lastRemind = now;
        st.count += 1;
      }
    }
    // Flush the restart batch as a single grouped notice (a lone session falls
    // back to its normal rich individual notice). Each batched session is marked
    // as having had its first notice (count=1) so it resumes individual repeats.
    if (restartBatch.length === 1) {
      const { sid, st, label, detail } = restartBatch[0];
      notify(sid, 'Claude is waiting on you', detail, label);
      st.lastRemind = now;
      st.count = 1;
    } else if (restartBatch.length > 1) {
      const labels = restartBatch.map((b) => b.label).join(', ');
      notify('ks-flow-restart', `${restartBatch.length} sessions waiting on you`, labels, 'ks-flow');
      for (const { st } of restartBatch) {
        st.lastRemind = now;
        st.count = 1;
      }
    }
  }

  // Custom per-card reminders + standalone Notes-page reminders: fire at due,
  // then re-nag ONCE A DAY until cleared (also on wake / startup so a lapse that
  // straddled sleep still nags). Never more than once per 24h on a plain tick.
  // Gated by the same master `reminders.enabled` switch as stop-nudges — turning
  // reminders OFF silences every notification (stop-nudge + custom + note).
  // Every device notifies: what THIS device already sent lives in its own
  // <dataDir>/reminders-fired.json (lib/reminders-fired.ts), never in the
  // shared reminder doc, which the daemon does not write.
  // Not known now (the master's copy, elsewhere): nothing fires and nothing is pruned.
  if (!known) return;
  let fired = readFired(DATA_DIR);
  const pruned = pruneFired(fired, new Set(reminders.map((r) => r.uid)));
  let firedChanged = pruned.changed;
  fired = pruned.map;
  const due: Array<{ r: ReminderDoc; subtitle: string }> = [];
  if (settings.enabled) {
    for (const r of reminders) {
      if ((r.kind !== 'custom' && r.kind !== 'note') || r.cleared || r.done || !r.dueAt) continue;
      // Paused card → silence its custom reminder too (notes have no unit/pause).
      if (r.kind === 'custom' && r.unitId && pausedUnits.has(r.unitId)) continue;
      // First fire, or a day has passed since the last, or we woke / just started.
      if (!shouldFire(r, fired, now, { wake, startup })) continue;
      const subtitle =
        r.kind === 'note'
          ? `${r.workType === 'personal' ? 'Personal' : 'Professional'} ${
              r.section === 'slack' ? 'Slack note' : 'note'
            }`
          : unitTitle(r.unitId) ?? r.unitId ?? 'reminder';
      due.push({ r, subtitle });
      fired = recordFired(fired, r, now);
      firedChanged = true;
    }
  }
  if (firedChanged) {
    // Written before the notices go out: a failed write must not repeat them every tick.
    try {
      writeFired(DATA_DIR, fired);
    } catch (e) {
      log('reminders: reminders-fired.json write failed, not notifying', (e as Error)?.message);
      return;
    }
  }
  for (const { r, subtitle } of due) notify(r.uid, subtitle, r.note || r.text || 'Reminder due');
}

// ── backfill ────────────────────────────────────────────────────────────────
function enumerateProjectDirs(): string[] {
  const wts = listWorktrees(projectPath);
  knownWorktrees = wts.map((w) => w.path);
  const dirs = new Set<string>();
  for (const w of knownWorktrees) {
    const d = join(CLAUDE_PROJECTS_DIR, encodeProjectDir(w));
    if (existsSync(d)) dirs.add(d);
  }
  return [...dirs];
}

async function backfill(): Promise<void> {
  const dirs = enumerateProjectDirs();
  log(`backfill: ${dirs.length} in-project session dir(s)`);
  const batch: SessionDoc[] = [];
  for (const dir of dirs) {
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of files) {
      const path = join(dir, f);
      const inProject = ingestSessionFile(path, true); // rebuild in-memory docs
      if (inProject === true) {
        const acc = accs.get(sessionIdFromPath(path));
        if (acc) batch.push(snapshot(acc, true));
      }
    }
  }
  checkpoints.flush();
  if (batch.length) await writer.upsertMany(projectId, batch);
  log(`backfill: ${batch.length} session(s) ingested`);

  // workflow state.yaml backfill — across the main repo AND every worktree
  scanAllStateYaml();
  await recomputeProject();
}

/** Workflow roots to scan: the main repo plus each worktree. Each worktree
 * carries its own copy of workflow/** (gitignored; create-worktree copies the
 * main checkout's in), so a ticket's real progress lives in ITS worktree, not
 * the main checkout (which is often a stale stub). */
function workflowRoots(): string[] {
  const user = cfg.workflowUser ?? deriveWorkflowUser();
  const roots = new Set<string>([workflowDir(projectPath, user)]);
  for (const wt of knownWorktrees) roots.add(workflowDir(wt, user));
  return [...roots];
}

function scanAllStateYaml(): void {
  for (const root of workflowRoots()) scanStateYaml(root);
}

function deriveWorkflowUser(): string {
  // best-effort: first segment under workflow/ that exists
  const wfBase = join(projectPath, 'workflow');
  try {
    const subs = readdirSync(wfBase).filter((d) => {
      try {
        return statSync(join(wfBase, d)).isDirectory();
      } catch {
        return false;
      }
    });
    if (subs[0]) return subs[0];
  } catch {
    /* ignore */
  }
  return 'unknown';
}

function scanStateYaml(root: string): void {
  if (!existsSync(root)) return;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(dir, e);
      let s;
      try {
        s = statSync(p);
      } catch {
        continue;
      }
      if (s.isDirectory()) stack.push(p);
      else if (e === 'state.yaml') {
        // Read-I/O gate: only readFileSync + YAML-parse when the file actually
        // changed since last parse. statSync above is cheap; the parse is not,
        // and completed tickets' state.yaml in the main checkout never change
        // yet accumulate forever. Unchanged + already-known → skip.
        if (stateMtimes.get(p) === s.mtimeMs && units.has(p)) continue;
        ingestStateYaml(p, s.mtimeMs);
      }
    }
  }
}

// ── shared memory (lib/memory-sync.ts) ──────────────────────────────────────
// ks.KS_MEMORY_DIR: the clone of the person's private memory repo, which every
// Mac's Claude Code reads through autoMemoryDirectory (ks-setup memory). Unset
// or not a clone: off (no watcher, the job does nothing, no field written).
const MEMORY_DIR = expandHome(process.env.KS_MEMORY_DIR ?? '');
/** git through the login shell, so the person's SSH agent / Keychain / gh credentials work under launchd. */
const loginGit: GitRun = (args, cwd) =>
  new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn('/bin/zsh', ['-c', `${LOGIN_PRELUDE} exec git "$@"`, 'git', ...args], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
    } catch (e) {
      resolve({ code: 127, out: (e as Error).message });
      return;
    }
    const timer = setTimeout(() => child.kill('SIGTERM'), 120_000);
    timer.unref();
    child.stdout.on('data', (b: Buffer) => (out += b.toString('utf8')));
    child.stderr.on('data', (b: Buffer) => (out += b.toString('utf8')));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 127, out: e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out: out.trim() });
    });
  });
let memory: MemorySync | null = null;
let memoryWatcher: FSWatcher | null = null;
/** HEAD after the last sync, and the one last written to this device's record. */
let memoryHead: string | null = null;
let memoryHeadPublished: string | null = null;
/** Each other device's memoryHead already looked at. */
const memoryHeadsSeen = new Map<string, string>();

function startMemory(): void {
  if (!MEMORY_DIR) return;
  if (!existsSync(join(MEMORY_DIR, '.git'))) {
    log(`memory: ${MEMORY_DIR} is not a git clone, shared memory off (ks-setup memory init)`);
    return;
  }
  memory = new MemorySync(MEMORY_DIR, loginGit, { home: homedir(), label: SELF.defaultName });
  watchMemory();
  log(`memory: sharing ${MEMORY_DIR} (a sync 2 min after the last change in it, and when another device pushes)`);
}

function watchMemory(): void {
  try {
    // One FSEvents stream for the whole clone; every file counts but `.git/` and `.DS_Store` (MemorySync.changed).
    memoryWatcher = watch(MEMORY_DIR, { recursive: true }, (_event, file) => {
      if (file && memory) memory.changed(String(file), Date.now());
    });
    memoryWatcher.on('error', (e) => {
      log('memory: watcher stopped', e.message);
      memoryWatcher?.close();
      memoryWatcher = null; // memoryTick attaches it again
    });
  } catch (e) {
    log('memory: watcher not started', (e as Error).message);
    memoryWatcher = null;
  }
}

async function memoryTick(): Promise<void> {
  if (!memory) return;
  if (!memoryWatcher && existsSync(MEMORY_DIR)) watchMemory();
  const out = await memory.tick(Date.now());
  if (out) {
    memoryHead = out.head;
    if (out.committed || out.changed) log(`memory: synced, ${out.committed} file(s) of this Mac's, head ${out.head.slice(0, 8)}`);
  }
  if (memoryHead && memoryHead !== memoryHeadPublished) {
    await record.patch({ memoryHead, memoryAt: new Date().toISOString() });
    memoryHeadPublished = memoryHead;
  }
}

/** Another device pushed (its memoryHead): a sync on the next tick unless this clone has it. */
function onDevicesMemory(list: DeviceDoc[]): void {
  if (!memory) return;
  for (const d of list) {
    if (d.deviceId === SELF.deviceId || d.forgotten || !d.memoryHead) continue;
    if (memoryHeadsSeen.get(d.deviceId) === d.memoryHead) continue;
    memoryHeadsSeen.set(d.deviceId, d.memoryHead);
    if (d.memoryHead === memoryHead) continue;
    memory.seen(d.memoryHead).catch((e) => log('memory: head check failed', (e as Error)?.message));
  }
}

// ── watchers ────────────────────────────────────────────────────────────────
function startWatchers(): void {
  const usePoll = process.env.KS_FLOW_POLL === '1';
  const dirs = enumerateProjectDirs();

  // Watch the session DIRS (not a per-file glob) at depth 0 — one FSWatcher
  // per in-project dir. A watcher 'error' (e.g. EMFILE) is logged, never fatal.
  const sessionWatcher = chokidar.watch(dirs, {
    ignoreInitial: true,
    awaitWriteFinish: false,
    usePolling: usePoll,
    depth: 0,
  });
  const onSessionPath = (p: string) => {
    if (p.endsWith('.jsonl')) onSession(p);
  };
  sessionWatcher.on('add', onSessionPath);
  sessionWatcher.on('change', onSessionPath);
  sessionWatcher.on('unlink', (p) => {
    const cp = checkpoints.get(p);
    if (cp) writer.markArchived(projectId, cp.sessionId).catch(() => {});
  });
  sessionWatcher.on('error', (e) => log('session watcher error (continuing):', (e as Error)?.message));

  const eventsWatcher = chokidar.watch(EVENTS_PATH, {
    ignoreInitial: true,
    usePolling: usePoll,
  });
  eventsWatcher.on('add', ingestEvents);
  eventsWatcher.on('change', ingestEvents);
  eventsWatcher.on('error', (e) => log('events watcher error (continuing):', (e as Error)?.message));

  // Claude writes ~/.claude/sessions/<pid>.json when a session starts and
  // deletes it on exit. Its 'change' events are busy/idle flips, which the
  // cards don't carry, so only add/unlink rescan; the clock catches crashes.
  const procWatcher = chokidar.watch(CLAUDE_SESSIONS_DIR, {
    ignoreInitial: true,
    usePolling: usePoll,
    depth: 0,
  });
  procWatcher.on('add', rescanLiveSessions);
  procWatcher.on('unlink', rescanLiveSessions);
  procWatcher.on('error', (e) => log('sessions watcher error (continuing):', (e as Error)?.message));

  // The data folder's files the daemon acts on at once: board-settings.json
  // (the board saved the settings or picked the master device: publish it to
  // the linked devices) and link-request.json (`ks-flow link`: PeerNet carries
  // it out; its own 1 s poll is the fallback). .env is not watched: a store
  // change is a person's command (ks-flow store-switch --go), never a file event.
  const dataWatcher = chokidar.watch([join(DATA_DIR, BOARD_SETTINGS_FILE), join(DATA_DIR, LINK_REQUEST_FILE)], {
    ignoreInitial: true,
    usePolling: usePoll,
    depth: 0,
  });
  const onDataFile = (p: string): void => {
    if (p.endsWith(`/${BOARD_SETTINGS_FILE}`)) onSettingsFile();
    else if (p.endsWith(`/${LINK_REQUEST_FILE}`)) net.checkRequests();
  };
  dataWatcher.on('add', onDataFile);
  dataWatcher.on('change', onDataFile);
  dataWatcher.on('error', (e) => log('data folder watcher error (continuing):', (e as Error)?.message));

  // The board's "Start master" drops master/start-request.json: act on it now,
  // not at the master job's next 60 s tick. The job itself reads and removes
  // the file, so a press caught here and by the tick is still one start.
  try {
    mkdirSync(MASTER_DIR, { recursive: true });
    const startWatcher = chokidar.watch(MASTER_DIR, { ignoreInitial: true, usePolling: usePoll, depth: 0 });
    startWatcher.on('add', (p) => {
      if (p.endsWith('/start-request.json')) setTimeout(masterSuperviseTick, 250);
    });
    // The master's own files changed (a start, a pid filled in, a heartbeat):
    // publish its status now rather than at the next 15 s tick.
    const onMasterFile = (p: string): void => {
      if (p.endsWith('/session.json') || p.endsWith('/heartbeat.json')) scheduleMasterPublish();
    };
    startWatcher.on('add', onMasterFile);
    startWatcher.on('change', onMasterFile);
    startWatcher.on('unlink', onMasterFile);
    startWatcher.on('error', (e) => log('master watcher error (continuing):', (e as Error)?.message));
  } catch (e) {
    log('master watcher not started (the 60 s tick still takes start requests):', (e as Error)?.message);
  }

  // Every periodic job runs off one clock (lib/schedule): a tick every TICK_MS
  // runs the jobs whose interval has passed, never one still running from the
  // last tick. A wake from sleep runs each overdue job once on the first tick.
  // The debounces and watchers above are event-driven, not polls, so they stay
  // off the clock.
  // Worktree re-enumeration → add watches for new worktrees. When the set
  // changes (a worktree created or removed), recompute so dead worktreeDirs get
  // nulled, and rescan state.yaml now so a new worktree's unit shows without
  // waiting for its tick.
  const rescanWorktrees = (): void => {
    const before = knownWorktrees.join('\n');
    const fresh = enumerateProjectDirs();
    sessionWatcher.add(fresh);
    if (knownWorktrees.join('\n') !== before) {
      scheduleProjectRecompute();
      clock?.kick('stateYaml', Date.now());
    }
  };

  // Table order is also the order a card's Refresh runs the per-card forms
  // (runFor): worktrees, live Claude processes, state.yaml, then Linear.
  clock = scheduler(
    {
      // One `git worktree list`; per card it is the same call — whether the
      // card's worktree is still live is a property of the whole list.
      worktrees: { every: 60_000, run: rescanWorktrees, runFor: rescanWorktrees },

      // Live Claude processes per card: a crashed session leaves its pid file
      // behind, so liveness is re-checked here, not only on watcher events.
      liveSessions: { every: TICK_MS, run: rescanLiveSessions, runFor: rescanLiveSessions },

      // state.yaml: a recursive chokidar `**` glob over the workflow tree opens an
      // FSWatcher per directory and blows the FD limit (EMFILE) on a big tree.
      // state.yaml changes are infrequent, so a periodic re-scan (idempotent,
      // mtime-gated) is both cheaper and far more robust.
      stateYaml: { every: TICK_MS, run: scanAllStateYaml, runFor: rescanUnitStateYaml },

      // Reminder engine: stop-nudges + due custom reminders.
      reminders: { every: REMINDER_TICK_MS, run: reminderTick },

      // End-of-day transcript backup: fires the sweep at most once per day (also
      // catching up after sleep). The check is a settings read plus, until
      // today's sweep has run, one small store read.
      backup: { every: 60_000, run: backupTick },

      // The board's backup status (each card's chip and Restore, Activity's
      // Backup rows): written from the listeners, the bucket listed only after
      // a change. Nothing card-specific: a card's Refresh leaves it out.
      backupStatus: { every: 60_000, run: backupStatusTick },

      // Daily log rotation: roll events.jsonl + daemon.log at the midnight
      // boundary, keeping the last 30 days of each. A minute is plenty for a day flip.
      rotateLogs: { every: 60_000, run: rotateLogsIfNewDay },

      // Live Linear fields (status, title, priority, estimate, URL) for every
      // ticket on the board, in one `linear issue batch-get` call; per card,
      // the same call for that one ticket.
      linear: {
        every: LINEAR_SYNC_MS,
        run: syncLinear,
        runFor: (unitId) => (/^[A-Z]+-\d+$/.test(unitId) ? readLinear([unitId]) : undefined),
      },

      // Plannotator Inbox threads per card (lib/inbox): tails its project logs,
      // re-reads inbox.json for the address. One read covers every card, so a
      // card's Refresh runs the same read.
      inbox: { every: TICK_MS, run: pollInbox, runFor: pollInbox },

      // Briefing (docs/briefing.md): stage notices for the items, the master's
      // scheduled requests, and its supervisor. Nothing card-specific, so a
      // card's Refresh leaves them out.
      briefingNotices: { every: BRIEFING_TICK_MS, run: briefingNoticeTick },
      // Both only on the master device (the shared settings' masterDeviceId).
      briefingSchedule: { every: BRIEFING_TICK_MS, run: briefingScheduleTick },
      master: { every: BRIEFING_TICK_MS, run: masterSuperviseTick },

      // The master device: its master's status in this device's record (when
      // it changed; `master: null` on any other device).
      masterStatus: { every: TICK_MS, run: masterStatusTick },

      // This device's record (devices/{id} and the `device` topic), the version
      // and release checks, the store's meta/settings.
      devices: { every: DEVICE_HEARTBEAT_MS, run: deviceHeartbeat },

      // Commands for this device: a new one arrives at once through the door
      // (`command.post`) or as a `Commands` event (its own CLI); the store is
      // read at start and once an hour (an interrupted or expired one is
      // handled, a finished one deleted after 30 days), never on a short timer.
      commands: { every: COMMANDS_CLEANUP_MS, run: commandsTick },

      // The master device's person-level topics (reminders, Briefing items,
      // runs, daily logs) from its store; emptied on any other device.
      person: { every: TICK_MS, run: publishPersonTopics },

      // The person-level rows live on the master only: it pulls them from the other devices whose digest changed
      // (lib/person-pull.ts), and nothing is dropped or purged. Also on every linked record change.
      personHand: { every: TICK_MS, run: personHandTick },

      // Becoming the master: one more try at taking over the notes and Briefing, while that waits.
      takeover: { every: TICK_MS, run: () => (takeover.taking() ? takeover.run().then(() => undefined) : personQueue.reconcile().then(() => undefined)) },

      // The door on the tailnet (Tailscale): its address, the `serve` mapping.
      door: { every: DOOR_CHECK_MS, run: doorTick },

      // Shared memory (ks.KS_MEMORY_DIR, lib/memory-sync.ts): a sync once an
      // index change has been quiet for 2 min, or another device pushed. Each
      // tick only looks at the clock unless one is due.
      memory: { every: TICK_MS, run: memoryTick },
    },
    (name, e) => {
      log(`${name} failed`, (e as Error)?.message);
      // A card's Refresh (`name (KAR-1)`) shows its own error on the card.
      if (!name.includes(' (')) problem(`job:${name}`, JOB_TITLES[name] ?? `The ${name} job`, (e as Error)?.message ?? String(e));
    },
    (name) => problemSolved(`job:${name}`),
  );
  // A problem left open by an earlier version for a job or listener that is not registered now can never resolve: drop it (no notice).
  for (const key of deadProblemKeys(openProblems, { jobs: clock.names(), listeners: mirror.status().map((s) => s.name) })) {
    log(`errors: ${key} belongs to something this version does not have any more: closed`);
    problemSolved(key, true);
  }
  // No tick now: startup has just scanned state.yaml (backfill) and runs its own
  // reminder pass after reconstructStopState() — a reminder tick here would come
  // before the re-arm and use up the startup catch-up. The first tick is at
  // +TICK_MS, when every job runs once.
  // The daemon's one timer: listeners first (a stopped one is attached again),
  // then every job that is due.
  setInterval(() => {
    mirror.ensure();
    clock?.tick(Date.now());
  }, TICK_MS);

  log('watching', dirs.length, `session dir(s) + events; one ${TICK_MS / 1000}s clock for the periodic jobs`);
}

function onSession(path: string): void {
  const inProject = ingestSessionFile(path);
  checkpoints.flush();
  const sessionId = sessionIdFromPath(path);
  if (inProject === true) scheduleSessionUpsert(sessionId);
}

// ── transcript backup (end-of-day sweep) ────────────────────────────────────
//
// Claude Code prunes ~/.claude/projects/**/*.jsonl at 30 days, so a session
// parked for a month loses its transcript. Until now the only thing that pushed
// one to GCS was the board's Remove button — i.e. only work you were finished
// with. This runs the sweep once a day so a session you intend to come back to
// is recoverable.
//
// Runs as a CHILD PROCESS, not inline: it spends its time in zstd and in GCS
// round-trips, and the daemon's event loop has JSONL ingestion to keep up with.
// It is also the exact code path the board's manual buttons invoke, so there is
// one implementation to reason about.
let backupRunning = false;
let backupLastAttemptDay: string | null = null;

/** Where dist/transcript-backup.js sits relative to dist/daemon.js. */
function backupScriptPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'transcript-backup.js');
}

/** The backup run history; null when the store cannot be read. */
async function backupRuns(): Promise<BackupRun[] | null> {
  if (live) {
    // The backupRuns listener's copy (this device's among the newest 100: today's
    // sweep and the catch-up's 24 h are among them); none yet: the check waits for it.
    const docs = live.backupRuns.get();
    if (!docs) return null;
    const ctx = { self: backupSelf() };
    return docs.map((d) => ({ ...d, status: runStatus(d, ctx) })).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }
  try {
    return await listRuns(provider.backups(), projectId, { self: backupSelf() });
  } catch {
    return null; // store down: the sweep it would start reports that itself
  }
}

let backupChecking = false;

// ── backup status for the board (lib/backup-status.ts) ──────────────────────
/** The bucket as last listed, and the index/runs signature it was listed for. */
let bucketListing: { sig: string; objects: RemoteObject[]; at: string } | null = null;

/** Changes when the bucket may have: an index entry written, or a run finished (any device's). */
function bucketSig(bucket: string, root: string, units: Array<{ uid: string }>, runs: BackupRun[]): string {
  const h = createHash('sha1');
  h.update(`${bucket}/${root}\n`);
  for (const u of [...units].sort((a, b) => a.uid.localeCompare(b.uid))) h.update(JSON.stringify(u));
  for (const r of runs) if (r.outcome) h.update(`${r.uid}:${r.outcome}:${r.endedAt ?? ''}\n`);
  return h.digest('hex');
}

/** This device's backup index and newest runs as its `backupUnits` / `backupRuns` topics (either may be left as it is). */
function publishBackupTopics(units?: BackupUnitDoc[], runs?: BackupRunDoc[]): void {
  if (units)
    net.topics.replace(
      TOPICS.backupUnits,
      byId(units, (u) => u.uid),
    );
  if (runs)
    net.topics.replace(
      TOPICS.backupRuns,
      byId(
        newest(runs, TOPIC_LIMITS.backupRuns, (r) => r.startedAt),
        (r) => r.uid,
      ),
    );
}

/** The backup topics from this device's own rows (a store without listeners: PocketBase). */
async function publishBackupTopicsFromStore(): Promise<void> {
  const b = provider.backups();
  const [units, runs] = await Promise.all([b.getBackupUnits(projectId, SELF.deviceId), b.getBackupRuns(projectId, SELF.deviceId)]);
  publishBackupTopics(units, runs);
}

/**
 * The `backupStatus` job (Firestore): <dataDir>/backup-status.json from the
 * listeners and the cached bucket listing, so the board never reads the store
 * or lists the bucket on its polls. PocketBase: the board runs the CLI as
 * before; this job only publishes the backup topics from a read.
 */
async function backupStatusTick(): Promise<void> {
  if (!live) {
    await publishBackupTopicsFromStore();
    return;
  }
  const runDocs = live.backupRuns.get();
  const unitDocs = live.backupUnits.get();
  if (!runDocs || !unitDocs) return; // the listeners have not delivered yet
  const self = backupSelf();
  const lastSeen = new Map(net.devices().map((d) => [d.deviceId, d.lastSeenAt ?? '']));
  const runs = runDocs
    .map((d) => ({ ...d, status: runStatus(d, { self, lastSeen }) }))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const out: BackupStatusFile = {
    updatedAt: nowIso(),
    ok: true,
    error: null,
    units: [],
    lastSweepAt: lastSweepAt(runs, self),
    runs,
    listedAt: bucketListing?.at ?? null,
  };
  const settings = readArchiveSettings();
  if (!settings.enabled) {
    out.disabled = true;
    writeBackupStatus(DATA_DIR, out);
    return;
  }
  const { config, missing } = resolveGcsConfig(settings);
  if (!config) {
    out.ok = false;
    out.error = `GCS archive is on but misconfigured: ${missing.join('; ')}`;
    writeBackupStatus(DATA_DIR, out);
    return;
  }
  const root = bucketRoot(config);
  const sig = bucketSig(config.bucket, root, unitDocs, runs);
  try {
    if (!bucketListing || bucketListing.sig !== sig) {
      bucketListing = { sig, objects: await listObjects(config, root), at: nowIso() };
      out.listedAt = bucketListing.at;
    }
    const index = { units: Object.fromEntries(unitDocs.map(({ uid: _uid, ...u }) => [u.identifier, u])) };
    out.units = await unitStatuses(projectPath ?? null, config, null, projectId, { objects: bucketListing.objects, index });
  } catch (e) {
    out.ok = false;
    out.error = `could not read the bucket: ${(e as Error)?.message ?? e}`;
    writeBackupStatus(DATA_DIR, out);
    throw e; // the job's problem (the Errors page)
  }
  writeBackupStatus(DATA_DIR, out);
}

/** Whose runs count here: this device's. */
function backupSelf(): string {
  return SELF.deviceId;
}

async function backupTick(): Promise<void> {
  const s = backupSettings();
  if (!s.enabled || backupRunning || backupChecking) return;

  const now = new Date();
  const today = dayStr();
  // Once per calendar day at most, regardless of how the trigger fired.
  if (backupLastAttemptDay === today) return;

  backupChecking = true;
  const runs = await backupRuns().finally(() => {
    backupChecking = false;
  });
  // Any sweep still going (a "Back up now", a removal) owns the bucket and the
  // index for now: wait for it rather than start a second one beside it.
  // Only this device's: each device sweeps its own worktrees.
  // No snapshot of the runs yet: not knowing today's sweep, wait for it.
  if (live && !runs) return;
  if (runs && activeRun(runs, backupSelf())) return;
  // Today's sweep is any full sweep of THIS device that started today and did
  // its job — the daily one or a "Back up now". One card's backup is not the
  // project's, and another device's sweep never covers this one's sessions.
  const fullSweeps = doneSweeps(runs ?? [], backupSelf());
  const lastSweptToday = fullSweeps.some((r) => dayStr(new Date(r.startedAt)) === today);
  if (lastSweptToday) return;
  const lastMs = fullSweeps.length ? Math.max(...fullSweeps.map((r) => Date.parse(r.startedAt))) : NaN;
  const dueByClock =
    now.getHours() > s.hour || (now.getHours() === s.hour && now.getMinutes() >= s.minute);
  // Catch-up: a Mac asleep through the window would otherwise skip the day
  // entirely, which is exactly when transcripts age past the cutoff unwatched.
  const overdue = !Number.isFinite(lastMs) || Date.now() - lastMs >= 86_400_000;
  if (!dueByClock && !overdue) return;

  backupRunning = true;
  backupLastAttemptDay = today;
  const script = backupScriptPath();
  log(`transcript backup sweep starting (window ${s.sinceHours}h)`);
  const child = spawn(process.execPath, [script, '--since-hours', String(s.sinceHours), '--trigger', 'daily'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let tail = '';
  const keep = (d: Buffer): void => {
    tail = (tail + d.toString()).slice(-2000);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  child.on('error', (e: Error) => {
    backupRunning = false;
    log('transcript backup failed to spawn:', e.message);
  });
  child.on('close', (code: number | null) => {
    backupRunning = false;
    const summary = tail.trim().split('\n').slice(-3).join(' | ');
    if (code === 0) log('transcript backup done:', summary || '(no output)');
    else log(`transcript backup exited ${code}:`, summary || '(no output)');
  });
}

// ── briefing (docs/briefing.md, "Daemon") ───────────────────────────────────
//
// Three clock jobs: stage notices for briefing items (lib/briefing/notices),
// the scheduled request files for the master, and the master's supervisor
// (lib/master). The store holds the items; <dataDir>/master/ holds the master's
// files, and daemon-state.json there remembers the last slot handled and the
// last start/restart across daemon restarts.
const BRIEFING_TICK_MS = 60_000; // 4 ticks
const briefingStore = provider.briefing();
/** Master events go to the store and to this device's `masterEvents` topic (its newest 200). */
const masterEventsStore = masterEventsWithTopic(briefingStore, net.topics);
/** Record a master event (lib/master-events), stamped with this device. */
function recordEvent(doc: MasterEventDoc, l: (...a: unknown[]) => void = log): Promise<void> {
  return recordMasterEvent(masterEventsStore, projectId, { ...doc, deviceId: SELF.deviceId }, l);
}
const MASTER_DIR = masterDir(DATA_DIR);
let masterState: ReturnType<typeof readDaemonState> | null = null; // read on first use
let lastMasterWhy: string | null = null; // the supervisor's last "held" reason (log once)

function saveMasterState(): void {
  if (!masterState) return;
  try {
    writeDaemonState(MASTER_DIR, masterState);
  } catch (e) {
    log('master: daemon-state.json write failed', (e as Error)?.message);
  }
}

/**
 * The `briefingNotices` job: a notice when an open item first turns hot, one
 * when it turns overdue, and a re-nag for each still-overdue item at every
 * schedule slot. Several owed in one tick (the first tick after a start finds
 * everything that crossed while the daemon was down) go out as ONE summary.
 * Muted by the reminders switch and by a paused card (an item's `unit`).
 * What was sent lives in <dataDir>/master/notices.json (the daemon's own file),
 * never in the items: the board and the CLI are the items' only writers, so a
 * notice cannot undo an archive or a due change landing at the same moment.
 * The file is written before the notice is sent, so a failed write never
 * repeats a notice every minute; uids no longer open are pruned from it.
 */
async function briefingNoticeTick(): Promise<void> {
  // Taking over the person-level rows: no notice from a half set.
  if (!personNow().notices) return;
  // The master device: the open items listener's copy (Firestore; none yet:
  // next minute), or a read. Elsewhere: the master's `briefingItems` topic
  // (rule 2), once the master was heard from.
  let items: BriefingItemDoc[] | undefined;
  if (masterHere()) items = live ? live.openItems.get() : await briefingStore.getBriefingItems(projectId, { status: 'open' });
  // With this device's own waiting changes laid over it first (an item archived here sends nothing), then the open ones.
  else if (masterCopyKnown()) items = masterDocs<BriefingItemDoc>('briefingItems').filter((i) => i.status === 'open');
  if (!items) return;
  // A deleted item (a tombstone, lib/person-rows.ts) sends nothing.
  items = liveRows(items);
  const now = new Date();
  const sent = readNotices(MASTER_DIR);
  const owed = owedNotices(items, now, sent, {
    schedule: briefingSettings().schedule,
    enabled: reminderSettings().enabled,
    pausedUnits: pausedUnitIds,
  });
  const { map, changed } = recordNotices(sent, owed, new Set(items.map((i) => i.uid)));
  if (!changed) return;
  try {
    writeNotices(MASTER_DIR, map);
  } catch (e) {
    log('briefing: notices.json write failed, not sending', (e as Error)?.message);
    return;
  }
  for (const n of composeNotices(owed, now)) notify(n.group, n.subtitle, n.message, n.title);
  if (owed.length) log(`briefing: ${owed.map((o) => `${o.kind} ${o.uid}`).join(', ')}`);
}

/**
 * The `briefingSchedule` job: at each briefing.schedule slot (local) write a
 * `schedule` request for the master — none while briefing is off, and none
 * when one is still pending (one per trigger). A slot missed while the daemon
 * was down is written on the first tick if it is at most 6 h old.
 */
function briefingScheduleTick(): void {
  if (!masterHere()) return; // another device is the master device
  // Taking over the Briefing's rows: the slot waits (a slot up to 6 h old is still written once it is done).
  if (takeover.taking()) return;
  masterState ??= readDaemonState(MASTER_DIR);
  const s = briefingSettings();
  const d = decideSchedule({ now: new Date(), schedule: s.schedule, enabled: s.enabled, slotAt: masterState.slotAt });
  if (!d.advanceTo) return;
  if (d.write) {
    const req = writeRequest(MASTER_DIR, {
      trigger: 'schedule',
      slot: d.write.slot,
      prompt: schedulePrompt(d.write.slot),
    });
    log(
      req
        ? `briefing: schedule request for the ${d.write.slot} slot written (${req.id})`
        : `briefing: ${d.write.slot} slot — a schedule request is already pending, not writing another`,
    );
    void recordEvent(scheduleRequestEvent(d.write.slot, req), log);
  } else if (s.enabled) {
    log(`briefing: ${slotLabel(d.advanceTo)} slot not requested (${d.why})`);
  }
  masterState.slotAt = d.advanceTo.toISOString();
  saveMasterState();
}

function slotLabel(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * The `master` job. First, always (briefing on or off): the board's "Start
 * master" press (start-request.json) launches claude-ks-master --detached unless
 * a master runs or is starting. Then, only while briefing is on: no live process
 * for session.json → claude-ks-master --detached; a request pending > 15 min
 * with a heartbeat older than 5 min → claude-ks-restart --master --force. At
 * most one of either per 10 min. Live = session.json's pid or session id among
 * the running Claude processes (liveSessions), else its pid running `claude`.
 */
function masterSuperviseTick(): void {
  // Another device is the master device: no start, no restart here. A master
  // session already running on this device is left as it is.
  if (!masterHere()) return;
  masterState ??= readDaemonState(MASTER_DIR);
  const session = readSession(MASTER_DIR);
  const alive =
    !!session &&
    (liveSessions.some((l) => l.sessionId === session.sessionId || (session.pid !== null && l.pid === session.pid)) ||
      (session.pid !== null && pidIsClaude(session.pid)));
  const now = Date.now();
  const press = takeStartRequest(MASTER_DIR);
  // A press on another device's board (masterRequests) names that device.
  const pressReason = press?.from ? `Start master (board on ${press.from})` : 'Start master (board)';
  if (press) {
    const m = decideManualStart({ now, session, alive, heartbeat: readHeartbeat(MASTER_DIR) });
    if (!m.start) {
      log(`master: start requested from the board, not starting (${m.why})`);
      void recordEvent(
        masterEvent({ kind: 'start', reason: pressReason, by: 'board', result: 'dropped', detail: m.why }),
        log,
      );
      return;
    }
    log(`master: start (${m.why}) → ${MASTER_START_CMD.join(' ')}`);
    masterState.lastActionAt = new Date(now).toISOString();
    masterState.lastAction = 'start';
    saveMasterState();
    const ev = masterEvent({ kind: 'start', reason: pressReason, by: 'board' });
    const recorded = recordEvent(ev, log);
    runMasterCommand(MASTER_START_CMD, MASTER_DIR, log, (outcome) => {
      void recorded.then(() => recordEvent({ ...ev, ...outcome }, log));
    });
    return;
  }
  if (!briefingSettings().enabled) return;
  const pending = pendingRequests(MASTER_DIR);
  const lastAction = masterState.lastActionAt ? Date.parse(masterState.lastActionAt) : NaN;
  const d = decideSupervision({
    now,
    session,
    alive,
    heartbeat: readHeartbeat(MASTER_DIR),
    oldestRequestAt: pending.length ? Math.min(...pending.map((p) => p.createdAt)) : null,
    lastActionAt: Number.isFinite(lastAction) ? lastAction : null,
  });
  if (!d.action) {
    // A held action is logged once, not on every tick of its 10 min.
    if (d.why !== 'ok' && d.why !== lastMasterWhy) log(`master: ${d.why}`);
    lastMasterWhy = d.why;
    return;
  }
  lastMasterWhy = null;
  const cmd = d.action === 'start' ? MASTER_START_CMD : MASTER_RESTART_CMD;
  log(`master: ${d.action} (${d.why}) → ${cmd.join(' ')}`);
  masterState.lastActionAt = new Date(now).toISOString();
  masterState.lastAction = d.action;
  saveMasterState();
  // The Activity Log's record: written now (no result while the command runs),
  // completed when it exits — after the first write settled, so the update
  // finds the record instead of creating a second one.
  const ev = supervisorEvent(d.action, d.why);
  const recorded = recordEvent(ev, log);
  runMasterCommand(cmd, MASTER_DIR, log, (outcome) => {
    void recorded.then(() => recordEvent({ ...ev, ...outcome }, log));
  });
}

// ── the master device (lib/master-device.ts) ────────────────────────────────
// One master, on the device the shared settings name (`masterDeviceId` in
// board-settings.json, kept in step over the links). Only its daemon runs the
// two jobs above, publishes the master's status in its record, takes other
// devices' `master.request` calls and keeps the person-level data (rule 2).
// A device that knows of no master device is its own (as one device always was).

/** This device runs the master. */
function masterHere(): boolean {
  return isMasterDevice(masterDeviceId, SELF.deviceId);
}


/** The shared settings named a (new) master device: start or stop being it. */
function onMasterDeviceChanged(before: string | null, now: string): void {
  const self = SELF.deviceId;
  const was = before ?? self;
  if (was === now) return;
  log(`devices: master device is now ${now}${now === self ? ' (this device)' : ''}`);
  if (now === self) {
    log('master: this device is the master device now — the Briefing schedule, the master supervisor and the notes and Briefing data run here');
  } else if (was === self) {
    log(`master: ${now} is the master device now — the Briefing schedule and the master supervisor stop here; a master session still running on this device is left as it is`);
  }
  // Becoming the master: the notes and Briefing come over first (nothing of them is published or fires meanwhile).
  if (takeover.begin(before, now)) runTakeover();
  // The count, and with it a look at the pulls (off the master, no pull is failing any more).
  void countPersonRows();
  syncMasterListeners();
  checkMasterProblem();
  void publishPersonTopics().catch((e) => log('person: topics not published', (e as Error)?.message));
  scheduleMasterPublish();
}

/** Its name for logs and events: name ?? defaultName, else the id. */
async function deviceLabel(deviceId: string): Promise<string> {
  const d = net.devices().find((x) => x.deviceId === deviceId);
  return d?.name || d?.defaultName || deviceId;
}

// ── person-level topics (rule 2: the master device's) ───────────────────────
// The master device publishes the person's reminders and notes, Briefing items
// (open, and archived in the last 60 days), runs (newest 100) and daily logs
// (last 60 days) as its `reminders`, `briefingItems`, `briefingRuns` and
// `dailyLogs` topics: from its listeners (Firestore) or a read every tick
// (PocketBase). Any other device empties them.
let personTimer: NodeJS.Timeout | null = null;
function schedulePersonPublish(): void {
  if (personTimer) return;
  personTimer = setTimeout(() => {
    personTimer = null;
    void publishPersonTopics().catch((e) => log('person: topics not published', (e as Error)?.message));
  }, 500);
  personTimer.unref?.();
}

async function publishPersonTopics(): Promise<void> {
  // Another device is the master, nobody is linked to be handed the topics (and no store read is spent on them),
  // or this device is still taking the rows over from the old master.
  if (!personNow().topics) {
    for (const t of MASTER_TOPICS) net.topics.replace(t, {});
    return;
  }
  const now = Date.now();
  let reminders: ReminderDoc[] | undefined;
  let items: BriefingItemDoc[] | undefined;
  let runs: Awaited<ReturnType<typeof briefingStore.getBriefingRuns>> | undefined;
  let logs: Awaited<ReturnType<typeof briefingStore.getDailyLogs>> | undefined;
  if (live) {
    reminders = live.reminders.get();
    const open = live.openItems.get();
    const recent = live.recentItems.get();
    items = open && recent ? [...recent, ...open] : undefined;
    runs = live.briefingRuns.get();
    logs = live.dailyLogs.get();
  } else {
    [reminders, items, runs, logs] = await Promise.all([
      storeWriter.getReminders(projectId),
      briefingStore.getBriefingItems(projectId),
      briefingStore.getBriefingRuns(projectId),
      briefingStore.getDailyLogs(projectId),
    ]);
  }
  // A deleted row (a tombstone, lib/person-rows.ts) is not published: it leaves the topic, so the other devices drop it.
  if (reminders) reminders = liveRows(reminders);
  if (items) items = liveRows(items);
  if (reminders)
    net.topics.replace(
      TOPICS.reminders,
      byId(reminders, (r) => r.uid),
    );
  if (items) net.topics.replace(TOPICS.briefingItems, briefingItemDocs(items, now));
  if (runs)
    net.topics.replace(
      TOPICS.briefingRuns,
      byId(
        newest(runs, TOPIC_LIMITS.briefingRuns, (r) => r.startedAt),
        (r) => r.uid,
      ),
    );
  if (logs) net.topics.replace(TOPICS.dailyLogs, dailyLogDocs(logs, now));
}

// The record's `master`: always written whole (every field, nulls included),
// on change; `master: null` once when this device is (no longer) the master.
let lastMasterSig: string | null = null;
let masterPublishTimer: NodeJS.Timeout | null = null;
let masterPublishing = false;

function scheduleMasterPublish(): void {
  if (masterPublishTimer) return;
  masterPublishTimer = setTimeout(() => {
    masterPublishTimer = null;
    void masterStatusTick().catch((e) => log('master: status not published', (e as Error)?.message));
  }, 500);
}

async function masterStatusTick(): Promise<void> {
  if (masterPublishing) return;
  masterPublishing = true;
  try {
    if (!masterHere()) {
      if (lastMasterSig === 'null') return;
      await record.patch({ master: null });
      lastMasterSig = 'null';
      return;
    }
    const b = briefingSettings();
    const st = readMasterStatus(MASTER_DIR, { briefing: { enabled: b.enabled, schedule: b.schedule } });
    const sig = masterStatusSig(st);
    if (sig === lastMasterSig) return;
    await record.patch({ master: st as unknown as DeviceMasterStatus });
    lastMasterSig = sig;
  } finally {
    masterPublishing = false;
  }
}

// master.request: another device's board asking for a start, a run or a restart.
const BOARD_REASON: Record<'button' | 'restart', string> = {
  button: 'Brief me now',
  restart: 'Restart master',
};

/** Turn one request into the local file this device's board would have written, and record it. */
async function handleMasterRequest(req: MasterRequestDoc, expired: boolean): Promise<void> {
  const from = await deviceLabel(req.from);
  const label = req.trigger === 'start' ? 'Start master' : BOARD_REASON[req.trigger];
  const reason = `${label} (board on ${from})`;
  const kind = req.trigger === 'start' ? 'start' : 'request';
  const trigger = req.trigger === 'start' ? undefined : req.trigger;
  if (expired) {
    const mins = Math.round((Date.now() - Date.parse(req.createdAt)) / 60_000);
    log(`master: ${req.trigger} request from ${from} dropped: ${Number.isFinite(mins) ? `${mins} min old` : 'no time'} (requests expire after 15 min)`);
    await recordEvent(masterEvent({ kind, trigger, reason, by: 'board', result: 'dropped', detail: 'asked more than 15 min ago' }));
    return;
  }
  if (req.trigger === 'start') {
    // The master job takes it (and records the event) like a local press.
    writeStartRequest(MASTER_DIR, { by: 'board', from });
    setTimeout(masterSuperviseTick, 250);
    log(`master: start requested from ${from}`);
    return;
  }
  const b = briefingSettings();
  if (!readMasterStatus(MASTER_DIR, { briefing: { enabled: b.enabled, schedule: b.schedule } }).alive) {
    log(`master: ${req.trigger} request from ${from} dropped: no master is running`);
    await recordEvent(masterEvent({ kind, trigger, reason, by: 'board', result: 'dropped', detail: 'no master is running' }));
    return;
  }
  const written = writeRequest(MASTER_DIR, { trigger: req.trigger, slot: null, prompt: BOARD_PROMPTS[req.trigger] });
  log(`master: ${req.trigger} request from ${from} ${written ? 'written' : 'dropped (one is already pending)'}`);
  await recordEvent(
    masterEvent({
      kind,
      trigger,
      reason,
      by: 'board',
      result: written ? 'ok' : 'dropped',
      detail: written ? `${written.createdAt}-${req.trigger}.json` : `a ${req.trigger} request was already pending`,
    }),
  );
  scheduleMasterPublish();
}

/** `master.request` calls (lib/peer/ops.ts), each uid handled once. */
const masterRequests = new MasterRequestGate(handleMasterRequest, (m) => log(m));

// ── the message board (lib/device-commands.ts) ─────────────────────────────
// Commands for this device arrive through its door (`command.post`: stored
// once in its own deviceCommands, then handed to the queue) and, for any it
// has not handled (interrupted by a restart, queued while it was down), from
// a read of its own rows at start and on every tick. Each is checked, taken
// once and run here, and its outcome written back onto its row and its
// `commands` topic (the asking device's mirror; the board's Commands page).

/** Where a command may open a session: the checkout and its live worktrees. */
const commandContext = {
  projectPath: projectPath && existsSync(projectPath) ? projectPath : null,
  worktrees: () => knownWorktrees,
};

/** A command's longest run (a ticket's worktree with its dependencies can take minutes). */
const COMMAND_TIMEOUT_MS = 15 * 60_000;

/** Run one step through the login shell (the user's PATH: tmux, claude, the KS commands), output captured. */
function execCommandStep(step: Step): Promise<StepResult> {
  return new Promise((resolve) => {
    let script: string;
    if (step.kind === 'backup') script = backupScriptPath();
    else {
      const dir = ksScriptsDir();
      if (!dir) {
        resolve({ code: 127, output: 'plugins/ks/scripts not found (set KS_SCRIPTS_DIR)' });
        return;
      }
      script = join(dir, step.name);
    }
    const argv = step.kind === 'backup' ? [process.execPath, script, ...step.args] : [script, ...step.args];
    // The shell string is fixed: the program and its args go in as argv ($0 "$@").
    const prelude = `${LOGIN_PRELUDE} export PATH="$KS_FLOW_NODE_DIR:$PATH";`;
    let output = '';
    const keep = (b: Buffer): void => {
      output += b.toString('utf8');
      if (output.length > 200_000) output = output.slice(-100_000);
    };
    let child;
    try {
      child = spawn('/bin/zsh', ['-c', `${prelude} exec "$0" "$@"`, ...argv], {
        cwd: step.cwd ?? (commandContext.projectPath || undefined),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, KS_FLOW_NODE_DIR: dirname(process.execPath), KS_COMMAND: '1' },
      });
    } catch (e) {
      resolve({ code: 127, output: `failed to start: ${(e as Error)?.message}` });
      return;
    }
    const timer = setTimeout(() => {
      output += `\n[ks-flow] stopped after ${COMMAND_TIMEOUT_MS / 60_000} min`;
      child.kill('SIGTERM');
    }, COMMAND_TIMEOUT_MS);
    timer.unref();
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('error', (e: Error) => {
      clearTimeout(timer);
      resolve({ code: 127, output: `${output}\nfailed to start: ${e.message}` });
    });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

const commandQueue = new DeviceCommandQueue(
  commandStore,
  (doc) => runCommand(doc, commandContext, execCommandStep, { version: DAEMON_VERSION, device: SELF.defaultName }),
  (doc) => refusal(doc, commandContext),
  (m) => log(m),
);

/** Hand the commands this device knows (its `commands` topic) to the queue: a new one runs, an old one is expired or deleted. */
function feedCommands(): void {
  void commandQueue.take(Object.values(net.topics.docs(TOPICS.commands)) as unknown as DeviceCommandDoc[]);
}

/**
 * This device's own `deviceCommands` rows read from its store, then the queue.
 * Not on a timer: it runs at start (through seedTopics and feedCommands), when a
 * `Commands` event says the CLI wrote a command into this device's store, and
 * once an hour (`commandsTick`) for the 30-day clean-up.
 */
let commandsLive = false;

async function commandsRead(): Promise<void> {
  const list = await commandStore.getDeviceCommands(SELF.deviceId);
  await commandQueue.take(list);
}

/** The `commands` job: the hourly clean-up read (an interrupted or expired command is handled, a finished one deleted after 30 days). */
async function commandsTick(): Promise<void> {
  await commandsRead();
}

// ── the door (lib/peer/net.ts, lib/peer/door-publish.ts) ────────────────────
/** How often the door's address and its `tailscale serve` mapping are checked. */
const DOOR_CHECK_MS = 5 * 60_000;
/** The last thing said about the door (each new state is logged once). */
let doorSaid = '';

function sayDoor(msg: string): void {
  if (msg === doorSaid) return;
  doorSaid = msg;
  log(msg);
}

/**
 * The door's own problem entry (the Errors page): raised while it cannot open
 * (its port is taken), resolved when it listens. door.json says the reason too.
 */
function doorOpenProblem(): void {
  if (net.isDoorOpen) {
    linkAsked = false;
    problemSolved('door:open');
    return;
  }
  const why = net.doorError ?? 'the door is not open';
  door = { address: null, reason: why, published: false, error: null };
  sayDoor(`links: ${why} (tried again in ${DOOR_CHECK_MS / 60_000} min)`);
  // A problem entry and a notice only for a Mac that has a link or was asked to link; any other has one log line, and door.json says why.
  if (doorProblemWanted({ open: false, links: net.linkList().length, asked: linkAsked })) {
    problem('door:open', 'Door', `${why}. Links with other Macs wait until it opens`, Date.now() + DOOR_CHECK_MS);
  } else {
    problemSolved('door:open', true);
  }
}

/** A person asked to link (offer or accept) while the door was closed: from now on the closed door is a problem entry. */
let linkAsked = false;

/** Start the link layer: the linked devices' last copies, their followers, and the door. A door that cannot open (its port taken) is retried by doorTick. */
async function startNet(): Promise<void> {
  if (netStarted) return;
  netTried = true;
  try {
    await net.start();
    netStarted = true;
  } catch (e) {
    door = { address: null, reason: `the link layer did not start: ${(e as Error)?.message ?? e}`, published: false, error: null };
    sayDoor(`links: ${door.reason} (tried again in ${DOOR_CHECK_MS / 60_000} min)`);
    return;
  }
  doorOpenProblem();
  if (net.isDoorOpen) {
    const links = net.linkList();
    sayDoor(`links: the door listens on 127.0.0.1:${net.port}; ${links.length ? `linked with ${links.map((l) => l.name || l.deviceId).join(', ')}` : 'no linked device'}`);
  }
}

/** A publish that is running: the `door` job and a person's link request share it. */
let publishing: Promise<void> | null = null;

/**
 * Find Tailscale, the door's address and its `serve` mapping, and say how it is
 * in door.json. Tailscale is touched only for a link: with no link and no
 * request to link (`requested`), nothing is run (lib/peer/door-publish.ts).
 */
function publishNow(requested: boolean, again = false): Promise<void> {
  const run = async (): Promise<void> => {
    let r: DoorPublishResult;
    try {
      r = await publishDoorIfWanted(
        {
          find: () => findTailscale(),
          execFor: (bin) => execFor(bin),
          override: process.env.KS_DOOR_ADDRESS ?? null,
          tailnetPort: cfg.doorTailnetPort,
          localPort: net.port || cfg.doorPort,
          listening: (port) => portListening(port),
        },
        { links: net.linkList().length, requested, offerOpen: net.hasOpenOffer(), wasPublished: doorWasPublished || door.published },
      );
    } catch (e) {
      r = { address: null, reason: `Tailscale could not be asked: ${(e as Error)?.message ?? e}`, published: doorWasPublished, error: null };
    }
    // Nothing wants the door any more (no link, no open offer): its mapping was turned off, and door.json says it is not published.
    door = r;
    doorWasPublished = r.published;
    // door.json's `error` also carries why there is no address (the board and `ks-flow link --list` show it).
    net.updateDoor({ tailnetPort: cfg.doorTailnetPort, published: door.published, error: door.error ?? (door.address ? null : door.reason) });
    sayDoor(door.address ? `links: other devices reach this door at ${door.address}` : `links: the door has no address on the tailnet yet: ${door.reason}`);
  };
  // A publish already running (the timed job with no link, which touches nothing) must not answer a person's request:
  // the request waits for it and then runs its own.
  if (publishing) return requested || again ? publishing.then(run) : publishing;
  const p = run().finally(() => {
    if (publishing === p) publishing = null;
  });
  publishing = p;
  return p;
}

/**
 * The `door` job: open the door if it is not, then publish it when this device
 * has a link. A Mac without Tailscale is not an error: one line in the log, and
 * the door keeps listening on 127.0.0.1 (links already made stay; `offer` says
 * what is missing).
 */
async function doorTick(): Promise<void> {
  if (!netStarted) await startNet();
  if (!netStarted) return;
  if (!net.isDoorOpen) {
    await net.openDoor();
    doorOpenProblem();
    if (!net.isDoorOpen) return;
    sayDoor(`links: the door listens on 127.0.0.1:${net.port}`);
  }
  await publishNow(false);
}

/** What the daemon does when a linked device changes or its state does. */
function wireNet(): void {
  net.on('change', (deviceId, topic) => {
    if (topic === TOPICS.device) onDevicesChanged();
    else if (topic === TOPICS.settings) syncSettings();
    else if (topic === TOPICS.cards) onLinkedCards(deviceId);
  });
  net.on('clock', (deviceId, skewMs) => onClock(deviceId, skewMs));
  net.on('state', (deviceId, st) => {
    // A Mac unlinked or forgotten: its clock is nobody's concern here any more.
    if ((st?.unlinked || st?.forgotten) && clocks.forget(deviceId)) problemSolved(`clock:${deviceId}`, true);
    // The old master is back while this device waits for its notes and Briefing.
    if (st?.online && takeover.taking() && takeover.state()?.from === deviceId) runTakeover();
    // A Mac unlinked or forgotten: no pull from it is failing any more.
    if (st?.forgotten || !net.linkList().some((l) => l.deviceId === deviceId)) puller.forget(deviceId);
    // A device back: a pull from it that failed is tried at the next look.
    if (st?.online) puller.back(deviceId);
    checkMasterProblem();
    onLinksChanged();
    onDevicesChanged();
  });
}

/**
 * The topics from this device's own rows, before the door opens (the cards
 * and the record are seeded by seedWriteGate and seedRecord): sessions,
 * commands, master events, backups, settings and, on the master device, the
 * person-level ones. Each read on its own: one that fails leaves its topic to
 * the writes and ticks that follow.
 */
async function seedTopics(): Promise<void> {
  const source = provider.source();
  const step = async (what: string, fn: () => Promise<unknown>): Promise<void> => {
    try {
      await Promise.race([fn(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timed out after 10s')), 10_000).unref())]);
    } catch (e) {
      log(`links: the ${what} topic not seeded from the store:`, (e as Error)?.message);
    }
  };
  await step('sessions', async () => net.topics.replace(TOPICS.sessions, sessionDocsTopic(await source.getSessions(projectId, SELF.deviceId))));
  await step('commands', () => commandStore.getDeviceCommands(SELF.deviceId));
  await step('masterEvents', async () =>
    net.topics.replace(
      TOPICS.masterEvents,
      byId(await briefingStore.getMasterEvents(projectId, TOPIC_LIMITS.masterEvents, SELF.deviceId), (e) => e.uid),
    ),
  );
  if (!live) await step('backups', () => publishBackupTopicsFromStore());
  await step('person', () => publishPersonTopics());
  onSettingsFile();
}

// ── lifecycle ───────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  checkpoints.load();
  log(`project ${projectId} (${projectPath}) common-dir ${PROJECT_COMMON_DIR}`);
  log(`db_provider=${cfg.dbProvider} firestore_mode=${cfg.firestoreMode}`);
  // PocketBase is a local server we own — start it (and its migrations) and
  // wait for health BEFORE any write. Dry-run uses the in-memory provider, so
  // skip it there.
  // A store move runs, or stopped half way: not even PocketBase is started until it ended (lib/move-lock.ts).
  await holdOnMoveLock();
  if (cfg.dbProvider === 'pocketbase' && process.env.KS_FLOW_DRYRUN !== '1') {
    pbHandle = await startPocketbase(cfg.pocketbasePort, log);
  }
  // Versioning: publish this build's status first (the board and the hooks read it).
  saveVersionStatus();
  log(`ks-flow ${CODE.version} (schema ${CODE.schemaVersion}, ${BUILD.mode}${CODE.dev ? `, dev build: ${CODE.devReason}` : ''})`);
  // A person-level write in the store outbox that this device may not write any more is handed to the master (not failed/).
  wireOutboxHandOver();
  // Firestore: this device's part is copied from the flat layout first (waits here; writes nothing before).
  await storeReady();
  // A data folder that lost board-settings.json gets the shared blocks back from this device's own meta/settings.
  await restoreSharedFromStore();
  // Offline mode (Firestore): writes that couldn't reach the store wait in
  // <dataDir>/outbox; the daemon is the one that syncs them.
  const outbox = provider.outbox?.();
  if (outbox && process.env.KS_FLOW_BACKFILL_ONLY !== '1') startOutboxFlusher(outbox, log);
  eventsOffset = checkpoints.get(EVENTS_PATH)?.byteOffset ?? 0; // resume, don't replay
  ingestEvents(); // catch up overlay offset
  // A leftover events.jsonl from a previous day (daemon was down across midnight)
  // → roll it out now that we've drained it, so today starts a fresh file.
  const evDay = fileDay(EVENTS_PATH);
  if (evDay && evDay !== activeDay) rotateEvents(evDay);
  liveProcs = readLiveProcesses(); // before backfill's first recompute
  liveSessions = liveProcs.map(toLiveSession);
  {
    // The last label, name and count carry over a restart (same device): the
    // first heartbeat rewrites them from the store.
    const prev = readDeviceFile(DATA_DIR);
    const carried = prev?.deviceId === SELF.deviceId ? prev : null;
    saveDeviceFile({
      ...SELF,
      label: carried?.label ?? null,
      name: carried?.name ?? null,
      deviceCount: carried?.deviceCount ?? 1,
      // The store this daemon runs on: `ks-flow store-switch` and the doctor read it.
      store: RUNNING,
    });
  }
  const idFrom = {
    env: 'from KS_DEVICE_ID in the environment',
    config: `stored in ${deviceConfigFile()}`,
    hardware: DEVICE_ID.stored ? `generated, now stored in ${deviceConfigFile()}` : 'generated (not stored)',
    hostname: 'from the host name',
  }[DEVICE_ID.source];
  log(`device ${SELF.deviceId} (${SELF.defaultName}), ${idFrom}`);
  if (deviceIdError) log('devices: WARNING the device id was not stored', deviceIdError);
  if (DEVICE_ID.source === 'hostname') {
    log('devices: WARNING no hardware id on this machine — the device id comes from the host name and is not stored (ks-config set ks.KS_DEVICE_ID <id> to pin one)');
  }
  if (DEVICE_ID.source === 'config' && DEVICE_ID.hardwareId &&DEVICE_ID.hardwareId !== SELF.deviceId) {
    log(
      `devices: WARNING the device id ${SELF.deviceId} is not this Mac's own (${DEVICE_ID.hardwareId}): ` +
        'the config was copied from another Mac, or the logic board was replaced. If another Mac uses this id, ' +
        'the two fight over the cards: on the copy, ks-config unset ks.KS_DEVICE_ID and restart ks-flow.',
    );
  }
  // The store's listeners (lib/live-mirror.ts); problems left open by the last run
  // are resolved by the first success of each listener or job.
  for (const e of openErrors(DATA_DIR)) openProblems.add(e.key);
  // A take-over that did not finish goes on, and a master change made while the daemon was stopped starts one:
  // decided before any listener, topic or notice (they hold while taking).
  const takeoverDue = takeover.startup(currentMasterId());
  if (!takeover.taking()) problemSolved('master:takeover', true);
  syncMasterListeners();
  mirror.ensure();
  for (const key of [...openProblems]) {
    // A listener this run doesn't keep (none on PocketBase; the person-level ones off the master device) can't recover.
    if (key.startsWith('listener:') && !mirror.status().some((s) => `listener:${s.name}` === key && s.state !== 'off')) problemSolved(key);
    // A store this run found set up (store:settings is the retired "predates devices" entry).
    if (key === 'store:settings' || key === 'store:copy') problemSolved(key);
    // The automatic store switch is gone: its entry has nothing left to say. (store:left is resolved by holdOnLeftStore.)
    if (key === 'store:switch') problemSolved(key, true);
    // storeReady got past the check for meta/left, so this store is not one this Mac left.
    if (key === 'store:left') problemSolved(key);
    // storeReady got past the check for 0.9 after the copy too.
    if (key === 'store:recopy') problemSolved(key);
    // And past the move's lock.
    if (key === 'store:moving') problemSolved(key);
    // Two clocks are compared again at this run's hellos; an entry an earlier run left is closed until then.
    if (key.startsWith('clock:')) problemSolved(key, true);
    // A failing pull is counted from this run's first failure; the held changes are looked at again by the first personHand tick.
    if (key.startsWith(PULL_STUCK_PREFIX) || key === HELD_KEY) problemSolved(key, true);
    // The old-master entries are decided again by the first look at the queues.
    if (key.startsWith(OLD_MASTER_PREFIX)) problemSolved(key, true);
  }
  if (masterDeviceId === null) {
    // No master device known yet: this one, unstamped, until a linked device or the person says otherwise.
    syncSettings();
  }
  log(`devices: this device ${SELF.deviceId}, master device ${currentMasterId()}${masterHere() ? ' (this device)' : ''}`);
  // This device's record and own cards from its store, before anything is written.
  await seedRecord();
  // Its person-level rows: how many it holds, and their digest (lib/person-pull.ts). From here on a write or an outbox flush asks again.
  personRecountReady = true;
  await countPersonRows();
  await seedWriteGate();
  await deviceHeartbeat().catch((e) => log('devices: heartbeat failed', (e as Error)?.message));
  await seedTopics();
  // The Inbox before the first cards are written: until its first read the
  // cards carry no threads, and writing them would clear every card's NEEDS
  // YOU sash and Inbox wait on every board until the next tick (each restart,
  // so each update).
  await pollInbox().catch((e) => log('inbox: first read failed', (e as Error)?.message));
  await backfill();
  // Backfill-only mode: ingest once, flush, exit (deterministic verification /
  // one-shot debug). No watchers, no live tailing.
  if (process.env.KS_FLOW_BACKFILL_ONLY === '1') {
    log('backfill-only: done, flushing and exiting');
    checkpoints.flush();
    if (writer.close) await writer.close();
    process.exit(0);
  }
  // The door and the links: after the store's own rows are in the topics and the
  // cards computed (card.release asks whether a card is still in use here).
  wireNet();
  await startNet();
  // The linked devices' last copies are loaded: the caches, the versions, the label and the settings follow them.
  checkMasterProblem();
  onDevicesChanged();
  await onNameOrLabel();
  syncSettings();
  feedCommands();
  commandsLive = true;
  // A `Commands` event that came in while start-up was running was ignored: one read now covers it.
  void commandsRead().catch((e) => log('commands: read failed', (e as Error)?.message));
  void doorTick().catch((e) => log('links: door check failed', (e as Error)?.message));
  if (takeoverDue) runTakeover();
  else reconcilePersonWrites();
  // The master pulls the person-level rows other devices hold (also when it became the master while it was off).
  lookPersonRows();
  // The store choice: said from here (the settings were reconciled with the linked Macs just above). Never followed by itself.
  storeReportReady = true;
  void reportStoreChoice();
  startMemory();
  startWatchers();
  if (!terminalNotifierAvailable()) {
    log('WARNING: terminal-notifier not found — notifications are disabled. Install: brew install terminal-notifier');
  }
  // Re-arm stop-nudges for sessions still waiting after a restart (needs units +
  // sessionDocs from backfill). Their first notice is grouped by reminderTick.
  reconstructStopState();
  // Startup catch-up: re-fire any lapsed (uncleared) custom reminders now, and
  // fire the single grouped restart notice for the re-armed stop-nudges.
  await reminderTick().catch((e) => log('reminderTick failed', e?.message));
  armingFromStartup = false; // live Stops from here on nudge individually
  log('ready');
}

function shutdown(): void {
  mirror.stopAll();
  checkpoints.flush();
  pbHandle?.stop();
  // The door closes (followers stop, the mirror files are written), at most 2 s.
  const doorClosed = Promise.race([net.stop().catch(() => {}), new Promise<void>((r) => setTimeout(r, 2_000).unref())]);
  void doorClosed.then(() => {
    if (writer.close) writer.close().finally(() => process.exit(0));
    else process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

main().catch((e) => {
  console.error('[ks-flow] fatal', e);
  process.exit(1);
});
