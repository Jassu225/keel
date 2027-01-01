#!/usr/bin/env node
// daemon.ts — the keel-board ingester. Always-on (launchd), one per Mac, following
// every project this Mac added with `keel project add` (board switch on, root on
// disk): its "contexts" (lib/projects.ts; docs/ks-flow-multi-project-spec.md
// section 5). With none it still runs devices, Briefing, the master,
// reminders and notes; it just has no cards.
//
// Pipeline:
//   backfill (worktree-enumerated projects/ dirs of every context) → chokidar
//   tail of session JSONL + events.jsonl + workflow/**/state.yaml → derive →
//   join → store. A card's id is `<projectId>~<unit>` (cardUid).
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
  renameSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { loadConfig } from './lib/config.js';
import { childEnv } from './lib/child-env.js';
import { daemonGates, tryBackupAllowed, tryMode, tryModeLogLine, tryStoreRefusal } from './lib/trymode.js';
import { createProvider } from './lib/db/index.js';
import { startOutboxFlusher } from './lib/db/outbox-flusher.js';
import type {
  BriefingItemDoc,
  DeviceDoc,
  DeviceMasterStatus,
  LiveSession,
  MasterEventDoc,
  MasterHandoffDoc,
  MasterRequestDoc,
  MasterSetting,
  ProjectDoc,
  ReminderDoc,
  SessionDoc,
  SessionWriter,
  SettingsDoc,
  WorkUnitDoc,
} from './lib/db/types.js';
import { syncUnitPrefixRows } from './lib/unit-prefix-sync.js';
import { defaultProjectContextRunnerAsync, parseProjectContext, projectPluginsMap, sourcesToPublish } from './lib/project-sources.js';
import { backupSettings, briefingSettings, reminderSettings } from './lib/boardsettings.js';
import { briefingReads } from './lib/briefing/sources.js';
import type { RememberedRefs } from './lib/briefing/refs.js';
import { fillDeskRefs, type FillDeps } from './lib/briefing/refs-job.js';
import { composeNotices, owedNotices, recordNotices } from './lib/briefing/notices.js';
import {
  beatState,
  CATCHUP_PROMPT,
  decideManualStart,
  decideSchedule,
  decideStop,
  decideSupervision,
  endMasterSession,
  masterDir,
  masterRoot,
  masterStarting,
  masterStartCmd,
  pendingRequests,
  readDaemonState,
  readHeartbeat,
  readNotices,
  readSession,
  removePendingRequests,
  runMasterCommand,
  schedulePrompt,
  stateOnTakeover,
  STOP_PROMPT,
  takeStartRequest,
  writeDaemonState,
  writeNotices,
  writeRequest,
  BOARD_PROMPTS,
  masterStatusSig,
  readMasterStatus,
  writeStartRequest,
  ksScriptsDir,
  type DaemonState,
} from './lib/master.js';
import { masterApp, masterBeat, masterProcess, type MasterProcess } from './lib/master-live.mjs';
import { deliverRequest, takeAsk, tellAskFailed } from './lib/master-codex.js';
import type { Trigger as MasterTrigger } from './lib/master.js';
import { effectiveMasterProject, fillMastersOnce, isMasterDevice, masterStopChange, mastersFillIn, MasterRequestQueue, mastersOnDevice, requestProject, unfollowedMasters } from './lib/master-device.js';
import { masterEvent, recordMasterEvent, scheduleRequestEvent } from './lib/master-events.js';
import { autoMessage, statePathProblem, writeAutoAsync } from './lib/auto-state.js';
import { inFlightOf, planHandoffSync, settleInFlight, type InFlightEntry, readHandoffDoc, scanHandoffDir, writeHandoffFile } from './lib/master-handoffs.js';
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
import { listDevices, readDevicesCache, writeDevicesCache } from './lib/device-list.js';
import { sharedBlocks } from './lib/device-backfill.js';
import { pendingSettingsWrite, syncSharedSettings } from './lib/sharedsettings.js';
import { seedPatch } from './lib/projectsettings.js';
import { pruneFired, readFired, recordFired, shouldFire, writeFired } from './lib/reminders-fired.js';
import { CardOwners } from './lib/ownership.js';
import { activeRun, doneSweeps, lastSweepAt, listRuns, runStatus, type BackupRun } from './lib/backup-runs.js';
import { createHash } from 'node:crypto';
import { listObjects, readArchiveSettings, resolveGcsConfig, type RemoteObject } from './lib/archive-core.js';
import { bucketRoot, unitStatuses } from './lib/transcript-archive.js';
import { writeBackupStatus, type BackupStatusFile } from './lib/backup-status.js';
import { notify, terminalNotifierAvailable } from './lib/notify.js';
import { ksPluginRoot, liveRoot, rootContext } from './lib/ksroot.js';
import { heldRelease, newestCachedRoot, parseKsSetup } from './lib/update.js';
import { cloneState, detectBuild, movedBuild, readBuildFile, realGit } from './lib/build-info.js';
import { announcePatch, marketplaceVersions, newerAnnounced } from './lib/release-announce.js';
import {
  currentRelease,
  decideRelease,
  initialSchemaVersion,
  readOnlyReason,
  updateTarget,
  decideVersion,
  newInRelease,
  raisePatch,
  readReleaseCheck,
  readUpdateState,
  readVersionStatus,
  releaseCheckFrom,
  RELEASE_CHECK_FILE,
  PROJECT_MOVE_SCHEMA,
  SCHEMA_VERSION,
  SETTINGS_UNREAD,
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
import { Checkpoints, decideFileProject } from './lib/checkpoints.js';
import { startPocketbase, type PbHandle } from './lib/pbserver.js';
import {
  currentPhase,
  derivePhaseModel,
  projectWorkflowType,
  unitCompleted,
} from './lib/phasemodel.js';
import { joinUnit, sameOrUnder, sessionMatchesUnit } from './lib/join.js';
import { TaskLists } from './lib/tasks.js';
import { CLAUDE_SESSIONS_DIR, readLiveProcesses, toLiveSession, type LiveProcess } from './lib/claude-sessions.js';
import { peerSessions, peerSessionsSig } from './lib/peers.js';
import { CodexHistory, codexResumed, codexSessionDoc, codexSessionsDir, codexStopDoc, readCodexProcesses } from './lib/codex-sessions.js';
import type { CodexProcess } from './lib/codex-sessions.js';
import { SessionPlugins } from './lib/session-plugins.js';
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
import { commonDir, isInProject, listWorktrees, toplevel } from './lib/worktree.js';
import {
  ANY_PROJECT,
  defaultKsProjectRun,
  diffContexts,
  findKsProject,
  keepTracked,
  loadContextsAsync,
  mayWriteProjectRows,
  pickColour,
  registryFile,
  registryRetryMs,
  registryStamp,
  rowsSharingRemote,
  safeCardUid,
  splitUid,
  writeTracked,
  type ProjectContext,
} from './lib/projects.js';
import { dedupCards } from './lib/card-dedup.js';
import { dayStr, fileDay, pruneRotations, rotateFile } from './lib/rotate.js';
import { scheduler, type Scheduler } from './lib/schedule.js';
import { LiveMirror, type LiveSpec } from './lib/live-mirror.js';
import { startPowerWatch, type PowerWatch } from './lib/power.js';
import { writeDaemonStatus } from './lib/daemon-status.js';
import { liveSources } from './lib/live-sources.js';
import { deadProblemKeys, openErrors, recordError, resolveError } from './lib/errors-log.js';
import { DeviceCommandQueue, refusal, runCommand, stepEnv, type CommandContext, type Step, type StepResult } from './lib/device-commands.js';
import { fetchLinearFacts, type LinearFacts } from './lib/linear-sync.js';
import { PluginJobRunner } from './lib/plugin-jobs-runner.js';
import { RecordFeeds } from './lib/plugin-record-handover.js';
import { defaultLocations as pluginLocations, enabledPluginKeys } from './lib/plugin-jobs.js';
import { ProfileSync } from './lib/profile-sync.js';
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
import { boardFiles, isNormalBoardData, pluginDir } from './lib/keel-home.mjs';
import { appliedChanges, appliedLists, appliedSig, type AppliedLists, PLUGIN_SYNC_FULL_MS, PLUGIN_SYNC_TIMEOUT_MS, MESSAGING_KEY, anyListed, externalSig, messagingDue, parseSyncOutput, projectsDue, syncProblemKey, TASKS_KEY, tasksDue } from './lib/plugin-sync.js';
import { type PluginStatusDoc, parsePluginStatus, safeLine, statusFilesSig } from './lib/plugin-status.js';
import { readClaudeAccount } from './lib/claude-account.js';

const cfg = loadConfig();
// Try mode (KEEL_TRY=1, lib/trymode.ts): PocketBase only. Refused before any store is created.
{
  const refusal = tryStoreRefusal(cfg.dbProvider);
  if (refusal) await idleRefused(refusal);
}

/**
 * The daemon may not run with this config (review round 25 L9). Its launchd job
 * has an unconditional KeepAlive (scripts/bootstrap.sh writes `<true/>`), so any
 * exit, whatever its code, is a restart 10 s later: a loop. So it idles instead:
 * no store is opened, one line now and one every hour. When the data folder's
 * `.env` changes (the config read at start comes from it) it exits, so launchd
 * starts it again with the new config; `keel board stop` / a bootout ends it too.
 */
async function idleRefused(refusal: string): Promise<never> {
  const say = (line: string): void => console.error(`[keel-board ${new Date().toISOString()}] ${line}`);
  say(`${refusal} Idle: no store is opened; this repeats every hour until the config changes.`);
  const envFile = boardFiles(DATA_DIR).env;
  const stamp = (): string => {
    try {
      const st = statSync(envFile);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return 'none';
    }
  };
  const first = stamp();
  let saidAt = Date.now();
  setInterval(() => {
    if (stamp() !== first) {
      say(`${envFile} changed: exiting, so launchd starts the daemon again with it.`);
      process.exit(0);
    }
    if (Date.now() - saidAt >= 60 * 60_000) {
      saidAt = Date.now();
      say(`still idle: ${refusal}`);
    }
  }, 60_000);
  return new Promise<never>(() => {});
}
/** Which side effects this daemon may have (every one is off in try mode). */
const GATES = daemonGates();
const provider = createProvider(cfg);
const writer: SessionWriter = provider.writer();

// ── the followed projects (lib/projects.ts; spec D1, section 5) ─────────────
// Loaded at start and again whenever the keel registry file changes (the
// `projects` clock job: one stat per tick). Every per-project fact the daemon
// once held in module constants (the checkout, its common dir and worktrees,
// the workflow folder, the Linear switch) lives on a context.
let contexts: ProjectContext[] = [];
/** registryStamp() of the registry file at the last load attempt (null: none yet). */
let registrySeen: string | null = null;
/** The contexts have been loaded once (the first load logs the list and needs no follow-up). */
let contextsLoaded = false;
/** When the last load failed (0: it did not): retried after registryRetryMs() even with no change to the file. */
let registryFailedAt = 0;
const REGISTRY_FILE = registryFile();
/**
 * Claude Code's list of installed plugins. A plugin installed or updated can make a
 * project's profile references resolve (a refused import, a pulled profile's problems)
 * or change its jobs, so its stamp counts as a change to the registry.
 */
const INSTALLED_PLUGINS_FILE = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'plugins', 'installed_plugins.json');
/**
 * Projects whose shared `projects/<id>` row is confirmed (found under this id,
 * or created here): only their cards and sessions are written (D2: nothing is
 * written under a local id that a realign would replace).
 */
const confirmedProjects = new Set<string>();
/** Session dirs the watcher has (a new one is read once from the start). */
const watchedDirs = new Set<string>();
/** startWatchers' worktree rescan, for a change of the followed projects. */
let rescanWorktreesNow: (() => void) | null = null;

// ── this device (one board for several devices) ─────────────────────────────
// Generated once and stored as keel.KEEL_DEVICE_ID (lib/device.ts; KEEL_DEVICE_ID in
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
const SELF = { deviceId: DEVICE_ID.deviceId, defaultName: defaultDeviceName() };
const devicesStore = provider.devices();
/** The command that sets a store up for devices (scripts/one-off/backfill-devices.ts),
 * ready to paste: the board's own folder and this daemon's data dir. */
function backfillCmd(): string {
  const root = ksPluginRoot('keel-board');
  const q = (p: string) => `'${p.replace(/'/g, `'\\''`)}'`;
  const src = root ? q(join(root, 'src')) : 'plugins/keel/board/src';
  return `cd ${src} && { [ -d node_modules ] || npm ci; } && npx tsx ../scripts/one-off/backfill-devices.ts --data-dir ${q(DATA_DIR)}`;
}
/**
 * Device mode: meta/settings exists (the backfill ran), so this daemon keeps
 * devices/{self}. Until then it keeps the one-device behaviour (meta/project)
 * and writes no device data, so a board that predates devices keeps working;
 * every heartbeat checks again, so running the backfill switches it over
 * within a minute.
 */
let deviceMode = false;
/**
 * May this daemon write devices/{self} now? Device mode, meta/settings read once
 * in this run, and the store writable here (a write the gate drops would still
 * count as written by the callers' signatures, and never be sent again).
 */
function deviceWritesOpen(): boolean {
  return deviceMode && settingsRead && !versionStatus.readOnly;
}
let backfillAsked = false; // "run the backfill" logged once
const DEVICE_HEARTBEAT_MS = 60_000;

// ── versioning (lib/versioning.ts, README "Versioning") ──────────────────────
// This build: the version in board/'s plugin.json, keel's (bootstrap leaves it in
// <dataDir>/daemon/build.json), how it was installed, and whether it is a dev
// build (a clone not on main, or with uncommitted changes, or any build while
// dev mode is on: <dataDir>/dev-mode.json, bin/keel-board-dev).
const DAEMON_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
function packageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(DAEMON_DIR, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}
const readBuild = () => detectBuild({ daemonDir: DAEMON_DIR, findRoot: () => ksPluginRoot('keel-board'), fallbackVersion: packageVersion() });
/** build.json as this daemon started from it, and as last taken. */
const STARTED_BUILD = readBuildFile(DAEMON_DIR);
let takenBuild = STARTED_BUILD;
const BUILD = readBuild();
const CODE: CodeVersion = { version: BUILD.version, schemaVersion: SCHEMA_VERSION, dev: BUILD.dev, devReason: BUILD.devReason };
let DAEMON_VERSION = BUILD.version;

/**
 * A release that changed nothing under board/ doesn't restart this daemon:
 * bootstrap.sh moves build.json's version and folder on, and they are taken
 * here (every heartbeat) as a fresh start would take them.
 */
function takeMovedBuild(): void {
  const moved = movedBuild(readBuildFile(DAEMON_DIR), STARTED_BUILD?.boardHash ?? null, takenBuild);
  if (!moved) return;
  takenBuild = moved;
  Object.assign(BUILD, readBuild());
  Object.assign(CODE, { version: BUILD.version, dev: BUILD.dev, devReason: BUILD.devReason });
  DAEMON_VERSION = BUILD.version;
  versionRaised = false; // the store's version goes up to this one
  pluginSyncMissing = false; // another keel: ask it again
  log(`version: now ${BUILD.version} (nothing under board/ changed: not restarted)`);
  saveDaemonStatus();
}

/**
 * This device's version status (<dataDir>/version-status.json): what the board,
 * the SessionStart hook, `keel doctor` and every store writer of this device
 * read. It starts from the last file (still read-only while this is the same,
 * behind code) and is redone on every meta/settings read and every minute.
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

/**
 * meta/settings has been read once in this run (found, or found missing). Until
 * then nothing about a project is written (cards, sessions, meta/project, the
 * backup sweep), whatever the last status file said (M2: the simplest rule): a
 * new build must not write rows in a format the store may have left behind.
 * New code also starts read-only (`settings-unread`, lib/versioning.ts
 * startupStatus), so the board, its outbox and the CLIs hold their writes too;
 * the first read clears it (versionTick, then the held writes go out).
 */
let settingsRead = false;
function markSettingsRead(): void {
  if (settingsRead) return;
  settingsRead = true;
  // A start's `settings-unread` ends here: versionTick recomputes the status (a
  // change to writable releases the held writes there); else they go out now.
  if (versionStatus.readOnlyWhy === SETTINGS_UNREAD) versionTick(sharedSettings);
  else if (!versionStatus.readOnly) releaseHeldWrites();
  // Commands that arrived before the read were not taken (the claim needs a writable store).
  const cmds = live?.deviceCommands.get();
  if (cmds?.length) void commandQueue.take(cmds);
}

/**
 * Writes held while project writes were off (before the first settings read,
 * or read-only) go out now: each followed project's sessions as last built, its
 * cards on the recompute (a skipped card kept no write-gate signature), the
 * projects' store rows.
 */
function releaseHeldWrites(): void {
  setTimeout(() => {
    for (const c of contexts) {
      if (!mayWriteProject(c.id)) continue;
      const docs = [...sessionDocs.values()].filter((d) => d.projectId === c.id);
      if (docs.length) writer.upsertMany(c.id, docs).catch((e) => log('sessions: held writes not written', (e as Error)?.message));
    }
    scheduleProjectRecompute();
    void ensureProjectRows().catch(() => {});
  }, 0);
}

/**
 * Compare this code with meta/settings (null: not read / no meta/settings), then
 * notice, gate and update. `read`: meta/settings has been read in this run
 * (default: settingsRead).
 */
function versionTick(settings: SettingsDoc | null, read: boolean = settingsRead): void {
  const wasReadOnly = versionStatus.readOnly;
  const d = decideVersion({
    prev: versionStatus,
    settings,
    code: CODE,
    mode: BUILD.mode,
    update: readUpdateState(DATA_DIR),
    release: readReleaseCheck(DATA_DIR),
    held: heldRelease(),
    now: Date.now(),
    alive: pidAlive,
    settingsRead: read,
  });
  versionStatus = d.status;
  saveVersionStatus();
  if (d.status.readOnly !== wasReadOnly) {
    // Writes held while read-only (projects' rows, sessions, cards) go out now;
    // before the first settings read, markSettingsRead does it once that is done.
    if (!d.status.readOnly && settingsRead) releaseHeldWrites();
    log(
      d.status.readOnly
        ? d.status.readOnlyWhy === SETTINGS_UNREAD
          ? `version: store writes wait for the first read of meta/settings (Firestore: queued in the outbox; PocketBase: dropped): ${readOnlyReason(d.status)}`
          : `version: store writes are OFF (dropped, not queued) and the board is read-only: ${readOnlyReason(d.status) ?? `the store's data format is ${d.status.storeSchemaVersion}, this code writes ${CODE.schemaVersion}`}`
        : 'version: store writes are back on',
    );
  }
  if (d.notice) {
    log(`version: ${d.notice}`);
    notify('keel-board-version', 'Keel update', d.notice);
  }
  // Not while the release check holds keel setup's lock (the update would find it
  // busy); the next tick, right after the check, starts it.
  if (d.launchUpdate && !releaseChecking && GATES.update) launchUpdate();
}

// ── the release check (lib/versioning.ts decideRelease) ─────────────────────
// The store's version only moves when another device runs something newer;
// a new Keel release is found here: at most hourly, keel's `keel update --check
// --json` (through the login shell, for claude on PATH; in the KarmaSuite
// checkout, where its installs are resolved), its answer kept in
// <dataDir>/release-check.json. "available" → versionTick starts `keel board
// update` (mayAutoUpdate's hourly limit applies, as for the store).
const LOGIN_PRELUDE =
  '{ [ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile"; ' +
  '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc"; } 2>/dev/null;';
const RELEASE_CHECK_TIMEOUT_MS = 10 * 60_000;
let releaseChecking = false;
/** A newer release was announced in meta/settings.releases: the next releaseTick checks at once. */
let releaseForce = false;

// ── release announcements (lib/release-announce.ts) ─────────────────────────
/** The announced map last acted on (so one announcement starts one check). */
let releasesSeen: string | null = null;
/** meta/settings changed: a release newer than what is installed here → check now. */
function onReleasesAnnounced(settings: SettingsDoc): void {
  if (!GATES.update) return;
  // Keys sorted: the listener and the 60 s read give them in different orders.
  const sig = JSON.stringify(Object.entries(settings.releases ?? {}).sort(([a], [b]) => a.localeCompare(b)));
  if (sig === releasesSeen) return;
  releasesSeen = sig;
  const newer = newerAnnounced(settings.releases, installedVersions(Object.keys(settings.releases ?? {})));
  if (!newer.length || CODE.dev) return;
  log(`version: announced in the store: ${newer.map((n) => `${n.plugin} ${n.installed} → ${n.announced}`).join(', ')}`);
  releaseForce = true;
  releaseTick();
}

/** The pushed clone's HEAD last announced (one transaction per new commit). */
let announcedHead: string | null = null;
/**
 * A daemon running from a clone on main, clean and level with its upstream
 * (pushed): raise meta/settings.releases to the clone's marketplace.json
 * versions, only upward. Anything else announces nothing.
 */
async function maybeAnnounceRelease(): Promise<void> {
  if (!GATES.update) return;
  // A dev build announces nothing: in dev mode (keel-board-dev) the clone may be clean and pushed.
  if (CODE.dev) return;
  if (BUILD.mode !== 'clone' || !BUILD.pluginRoot || !devicesStore.raiseVersion) return;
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
  const next = await devicesStore.raiseVersion((cur) => {
    const r = announcePatch(cur?.releases, mine);
    return r ? { releases: r, releasesBy: SELF.deviceId, releasesAt: nowIso() } : null;
  });
  announcedHead = head;
  if (next) log(`version: announced the pushed release in the store: ${Object.entries(next.releases ?? {}).map(([p, v]) => `${p} ${v}`).join(', ')}`);
}

/** The first followed project's checkout, when it exists (the cwd keel setup and the resolver see); else null (home). */
function checkoutDir(): string | null {
  for (const c of contexts) for (const r of c.roots) if (existsSync(r.root)) return r.root;
  return null;
}

/** keel's scripts/keel-setup, as `keel board update` finds it (src/update.ts), or null. */
function findKsSetup(): string | null {
  const ctx = rootContext();
  const cwd = checkoutDir();
  const keel =
    liveRoot('keel', { ...ctx, cwd: cwd ?? ctx.cwd, projectPath: process.env.KEEL_PROJECT_ROOT_PATH || cwd || undefined }) ??
    ksPluginRoot('keel') ??
    // Keel has no copy yet (making it failed): Claude Code's newest one, whose keel setup tries again.
    newestCachedRoot('keel', 'keel', homedir());
  const bin = keel ? join(keel, 'scripts', 'keel-setup') : null;
  return bin && existsSync(bin) ? bin : null;
}

// ── keel setup sync: each project's shared plugin list, applied on this Mac (lib/plugin-sync.ts) ──

let pluginSyncRunning = false;
/** When the next full pass is due (0: the first tick). */
let pluginSyncFullAt = 0;
/** The projects' plugins that aren't Keel's at the last full pass (externalSig). */
let pluginSyncOutside = '';
/** This keel has no `keel setup sync` (exit 2): not asked again until the daemon restarts (an update restarts it). */
let pluginSyncMissing = false;
/** After a busy answer (another update or sync holds the lock), no new run before this. */
let pluginSyncBusyUntil = 0;
const readJsonFile = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/** The lists applied here, at the last tick: when they change (the board's Add applies one itself), the status follows at once. */
let pluginsAppliedSig: string | null = null;
/** The applied lists the Activity Log last heard of; a file, so a change made while the daemon was down is still recorded. */
const PLUGINS_SEEN_FILE = join(DATA_DIR, 'plugins-applied-seen.json');
/** Each project whose plugins changed on this Mac: a `plugins` row in the Activity Log. */
function recordPluginChanges(registry: unknown): void {
  const seen = readJsonFile(PLUGINS_SEEN_FILE) as AppliedLists | null;
  const lists = appliedLists(registry);
  // A project not in the list for a moment (an unapplied or hand-edited entry) keeps what was seen.
  const next = { ...seen, ...lists };
  if (seen && JSON.stringify(next) === JSON.stringify(seen)) return;
  try {
    writeFileSync(PLUGINS_SEEN_FILE, JSON.stringify(next));
  } catch (e) {
    log('plugins: could not note the applied lists', (e as Error)?.message);
    return; // else every tick would record it again
  }
  for (const c of appliedChanges(seen, lists)) void recordEvent(masterEvent({ kind: 'plugins', reason: c.text, by: 'daemon', result: 'ok' }), c.id);
}
/** On the clock: a list not applied here yet (or a full pass every 15 min) → `keel setup sync`, one run at a time, never blocking the tick. */
function pluginSyncTick(): void {
  if (tryMode() || pluginSyncRunning || pluginSyncMissing) return;
  const now = Date.now();
  if (now < pluginSyncBusyUntil) return;
  const registry = readJsonFile(REGISTRY_FILE);
  if (!anyListed(registry)) return;
  const applied = appliedSig(registry);
  if (pluginsAppliedSig !== null && applied !== pluginsAppliedSig) void publishPluginStatus().catch((e) => log('plugins: status', (e as Error)?.message));
  if (applied !== pluginsAppliedSig) recordPluginChanges(registry);
  pluginsAppliedSig = applied;
  // A plugin that isn't Keel's, added or taken off on any Mac: only a full pass applies those.
  const outside = externalSig(registry);
  const full = now >= pluginSyncFullAt || outside !== pluginSyncOutside;
  const due = full ? [] : projectsDue(registry, readJsonFile(join(pluginDir('keel', 'data'), 'plugin-sync.json')), now);
  if (!full && !due.length) return;
  const ksSetup = findKsSetup();
  if (!ksSetup) return;
  if (full) {
    pluginSyncFullAt = now + PLUGIN_SYNC_FULL_MS;
    pluginSyncOutside = outside;
  }
  pluginSyncRunning = true;
  let stdout = '';
  let stderr = '';
  let done = false;
  const finish = (code: number, err?: string) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    pluginSyncRunning = false;
    if (code === 2) {
      pluginSyncMissing = true;
      log('plugins: this keel has no `keel setup sync` (an older keel): the shared plugin lists are not applied here until it updates');
      return;
    }
    if (code === 3) {
      // Another update or sync holds the lock: again in a minute, the full pass too when this was one.
      pluginSyncBusyUntil = Date.now() + 60_000;
      if (full) pluginSyncFullAt = 0;
      return;
    }
    const out = parseSyncOutput(stdout);
    if (!out) {
      log(`plugins: keel setup sync gave no answer (exit ${code})${err ? `: ${err}` : ''} ${stderr.trim().split('\n').slice(-2).join(' ')}`);
      return;
    }
    for (const p of out.projects) {
      const key = syncProblemKey(p.id);
      if (p.state === 'applied' || p.state === 'unchanged') {
        problemSolved(key, true);
        if (p.state === 'applied') log(`plugins: ${p.name}: its shared list applied (${p.did.join('; ')})`);
        if (p.turnedOff.length) notify(`keel-board-plugin-sync-${p.id}`, `Plugins switched off in ${p.name}`, `Its shared plugin list turned off ${p.turnedOff.map((k) => k.replace(/@.*$/, '')).join(', ')} on this Mac. Sessions pick it up at /reload-plugins.`);
      } else if (p.state === 'failed' || p.state === 'conflict') {
        const was = openProblems.has(key);
        const what = p.state === 'conflict' ? 'can’t be applied' : 'was not applied';
        if (!was) void recordEvent(masterEvent({ kind: 'plugins', reason: `shared plugin list ${what}`, by: 'daemon', result: 'failed', detail: p.problems.join('; ') }), p.id);
        problem(key, `Shared plugin list of ${p.name}`, `${what}: ${p.problems.join('; ')}`);
        if (was && p.notice) notify(`keel-board-problem-${key}`, `Shared plugin list of ${p.name} ${what}`, `${p.problems[0] ?? ''} See the board's Errors page.`);
      }
    }
  };
  let timer: ReturnType<typeof setTimeout>;
  try {
    const argv = ['sync', '--json', '--auto', ...(full ? [] : ['--if-changed'])];
    // Its own process group: at the timeout the whole run stops (keel-setup's lock is let go by its trap, and
    // the node under it must not go on without it).
    const child = spawn('/bin/zsh', ['-c', `${LOGIN_PRELUDE} exec "$0" "$@"`, ksSetup, ...argv], {
      cwd: homedir(),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...childEnv(), GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes' },
    });
    child.stdout?.on('data', (b: Buffer) => {
      stdout = (stdout + b.toString()).slice(-64_000);
    });
    child.stderr?.on('data', (b: Buffer) => {
      stderr = (stderr + b.toString()).slice(-8_000);
    });
    child.on('error', (e) => finish(1, e.message));
    child.on('close', (code, signal) => finish(code ?? 1, signal ? `killed by ${signal}` : undefined));
    timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
    }, PLUGIN_SYNC_TIMEOUT_MS);
    timer.unref();
  } catch (e) {
    timer = setTimeout(() => undefined, 0);
    finish(1, (e as Error)?.message);
  }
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
        liveRoot(p.plugin, { ...ctx, cwd: cwd ?? ctx.cwd, projectPath: process.env.KEEL_PROJECT_ROOT_PATH || cwd || undefined }) ??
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
  if (!GATES.update) return;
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
    save({ checkedAt: nowIso(), state: 'refused', plugins: [], reason: "keel's scripts/keel-setup was not found" });
    log("version: release check skipped: keel's scripts/keel-setup was not found");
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
      log(`version: release check: a new Keel release (${newInRelease(c).map((p) => `${p.plugin} ${p.installed ?? '?'} → ${p.latest}`).join(', ')})`);
    } else if (c.state !== 'current') log(`version: release check ${c.state}: ${c.reason ?? ''}`);
    // The answer reaches the status file, the notice and the update now.
    try {
      versionTick(sharedSettings);
    } catch (e) {
      log('version: tick after the release check failed', (e as Error)?.message);
    }
  };
  try {
    const child = spawn('/bin/zsh', ['-c', `${LOGIN_PRELUDE} exec "$0" "$@"`, ksSetup, 'update', '--check', '--json', '--auto'], {
      cwd: checkoutDir() ?? homedir(),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv(),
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

/** Start `keel board update` detached (its own session), so the daemon restart it does can't kill it. */
function launchUpdate(): void {
  const script = join(DAEMON_DIR, 'dist', 'update.js');
  if (!existsSync(script)) {
    log(`version: ${script} missing — run keel update by hand`);
    return;
  }
  try {
    const out = openSync(join(DATA_DIR, 'update.log'), 'a');
    const child = spawn(process.execPath, [script, '--auto'], {
      detached: true,
      stdio: ['ignore', out, out],
      env: { ...childEnv(), KEEL_BOARD_DATA: DATA_DIR },
    });
    child.unref();
    // Recorded now, so the next tick doesn't start a second one before it writes its own.
    writeUpdateState(DATA_DIR, {
      state: 'running',
      startedAt: nowIso(),
      from: CODE.version,
      to: versionStatus.storeVersion ?? newInRelease(versionStatus.release).find((p) => p.plugin === 'keel')?.latest ?? null,
      reason: null,
      pid: child.pid ?? null,
      by: 'auto',
      target: updateTarget(versionStatus),
    });
    log(`version: started keel board update (pid ${child.pid}; log ${join(DATA_DIR, 'update.log')})`);
  } catch (e) {
    log('version: keel board update not started', (e as Error)?.message);
  }
}

/** Once per run: raise meta/settings' version (and schema) to this code's, only upward; never from a dev build. */
let versionRaised = false;
async function maybeRaiseVersion(): Promise<void> {
  if (versionRaised || !devicesStore.raiseVersion) return;
  if (CODE.dev) {
    versionRaised = true;
    log(`version: dev build (${CODE.devReason}) — meta/settings' version is left alone`);
    return;
  }
  const next = await devicesStore.raiseVersion((cur) => raisePatch(cur, CODE, SELF.deviceId, nowIso()));
  versionRaised = true;
  if (next) {
    log(`version: raised meta/settings to ${next.version ?? '?'} (schema ${next.schemaVersion ?? '?'})`);
    applySettings(next);
  }
}

/** This board's settings file's shared blocks (for a PocketBase store's own meta/settings). */
function localSharedSettings(): ReturnType<typeof sharedBlocks> {
  try {
    return sharedBlocks(JSON.parse(readFileSync(boardFiles(DATA_DIR).settings, 'utf8')));
  } catch {
    return {};
  }
}

/**
 * Is meta/settings there? Switches device mode on when it appears. A store
 * that can't be read keeps the current mode. PocketBase is one device's own
 * store: with no meta/settings there, the daemon creates it itself.
 */
async function checkDeviceMode(): Promise<void> {
  let settings: SettingsDoc | null | undefined;
  if (live) {
    // The listener's copy (it applies each change itself); none yet: the direct
    // read's (settingsFallbackTick), else wait for either.
    settings = live.settings.get();
    if (settings === undefined) settings = polledSettings;
    if (settings === undefined) return;
  } else {
    try {
      settings = await devicesStore.getSettings();
    } catch (e) {
      if (!deviceMode) log('devices: meta/settings not readable, keeping the one-device behaviour for now:', (e as Error)?.message);
      return;
    }
  }
  if (!settings && provider.name === 'pocketbase') {
    // Found missing: the create is that first read's outcome. A start's
    // `settings-unread` stays until it succeeded (review round 26 L1: the
    // provider lets this one create through while writes only wait; a failed
    // create throws here, keeps the device read-only, and the next devices
    // tick tries again). The settings it makes then clear it (applySettings).
    // The data format it starts on (spec section 3): 2 on an empty store, 1
    // when old project rows are there (they still need keel board migrate-projects).
    const counts = await pocketbaseRowCounts();
    const schemaVersion = initialSchemaVersion(counts);
    await devicesStore.createSettings({
      ...localSharedSettings(),
      masterDeviceId: SELF.deviceId,
      sharedUpdatedAt: nowIso(),
      schemaVersion,
    });
    settings = await devicesStore.getSettings();
    log(`devices: created meta/settings in PocketBase (this device is the master device; data format ${schemaVersion})`);
  }
  if (!settings) {
    if (!backfillAsked) {
      backfillAsked = true;
      log(`devices: no meta/settings in the store — run the one-time backfill on this device: ${backfillCmd()} (see its header). Until then this daemon keeps writing meta/project and no device data.`);
    }
    markSettingsRead(); // read: none there
    return;
  }
  if (!live) applySettings(settings);
  await maybeRaiseVersion().catch((e) => log('version: raise failed (retried next minute):', (e as Error)?.message));
  if (!deviceMode) {
    deviceMode = true;
    log(`devices: meta/settings found — device mode on (this device ${SELF.deviceId})`);
    await onDeviceModeOn();
  }
}

// ── the first settings read without the listener (review round 26 M6) ───────
// Firestore: new code is read-only (`settings-unread`) until its first read of
// meta/settings, and the listener may not deliver for long (offline at start,
// or failing into its backoff, up to 15 min). When it has not delivered within
// 20 s of the start, or is in backoff, one timed direct read (15 s) counts as
// the first read; tried again on the 15 s clock while still unread.
const STARTED_AT = Date.now();
const SETTINGS_DIRECT_AFTER_MS = 20_000;
const SETTINGS_DIRECT_TIMEOUT_MS = 15_000;
/** meta/settings as the direct read found it (null: none there); undefined: not read that way. */
let polledSettings: SettingsDoc | null | undefined;
let settingsPolling = false;
/** The retry before the clock runs (startup's backfill can take a while). */
let settingsDirectTimer: ReturnType<typeof setTimeout> | null = null;

function settingsDirectRetry(ms: number): void {
  if (clock || settingsDirectTimer) return; // the clock retries once it runs
  settingsDirectTimer = setTimeout(() => {
    settingsDirectTimer = null;
    settingsFallbackTick();
  }, ms);
  settingsDirectTimer.unref?.();
}

/** Each tick, and at start: the direct read of meta/settings when it is due (see above). */
function settingsFallbackTick(): void {
  if (!live || settingsRead || settingsPolling || live.settings.get() !== undefined) return;
  const waited = Date.now() - STARTED_AT;
  const backoff = mirror.status().some((s) => s.name === 'settings' && s.state === 'failed');
  if (waited < SETTINGS_DIRECT_AFTER_MS && !backoff) {
    settingsDirectRetry(SETTINGS_DIRECT_AFTER_MS - waited);
    return;
  }
  settingsPolling = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error(`no answer within ${SETTINGS_DIRECT_TIMEOUT_MS / 1000} s`)), SETTINGS_DIRECT_TIMEOUT_MS);
  });
  void Promise.race([devicesStore.getSettings(), timeout])
    .then((s) => {
      if (settingsRead || live.settings.get() !== undefined) return; // the listener came first
      polledSettings = s;
      log(`settings: read meta/settings directly, the listener has not delivered (${s ? 'found' : 'none there'})`);
      if (s) applySettings(s);
      else markSettingsRead();
      clock?.kick('devices', Date.now()); // device mode now, not at the next minute
    })
    .catch((e) => {
      log('settings: direct read of meta/settings failed (tried again in 15 s):', (e as Error)?.message);
      settingsDirectRetry(TICK_MS);
    })
    .finally(() => {
      clearTimeout(timer);
      settingsPolling = false;
    });
}

/** How many rows PocketBase holds in the collections the project move rewrites (initialSchemaVersion). */
async function pocketbaseRowCounts(): Promise<Record<string, number>> {
  const src = provider.source();
  const bk = provider.backups();
  const [workUnits, sessions, backupUnits, backupRuns] = await Promise.all([
    src.getWorkUnits(ANY_PROJECT),
    src.getSessions(ANY_PROJECT),
    bk.getBackupUnits(ANY_PROJECT),
    bk.getBackupRuns(ANY_PROJECT),
  ]);
  return { workUnits: workUnits.length, sessions: sessions.length, backupUnits: backupUnits.length, backupRuns: backupRuns.length };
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
// A plugin's job (`job:<plugin>/<name>:<project>`) reaches this file only at its third failure in a row (lib/plugin-jobs-runner.ts): notice at once.
const noticeAfter = (key: string): number => (key.startsWith('job:') && !key.includes('/') ? 3 : 1);

function problem(key: string, title: string, message: string, retryAt: number | null = null): void {
  try {
    const { entry } = recordError(DATA_DIR, { key, title, message, retryAt: retryAt ? new Date(retryAt).toISOString() : null });
    openProblems.add(key);
    if (entry.count === noticeAfter(key)) {
      log(`errors: ${title}: ${message}`);
      notify(`keel-board-problem-${key}`, `${title} is failing`, `${message}${retryAt ? ' — retrying on its own' : ''}. See the board's Errors page.`);
    }
  } catch (e) {
    log('errors: errors.json not written', (e as Error)?.message);
  }
}

function problemSolved(key: string, quiet = false): void {
  if (!openProblems.has(key)) return;
  openProblems.delete(key);
  try {
    const entry = resolveError(DATA_DIR, key);
    if (entry && !quiet && entry.count >= noticeAfter(key)) {
      log(`errors: ${entry.title} works again`);
      notify(`keel-board-problem-${key}`, `${entry.title} works again`, `After ${entry.count} failure${entry.count === 1 ? '' : 's'} since ${new Date(entry.firstAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`);
    }
  } catch (e) {
    log('errors: errors.json not written', (e as Error)?.message);
  }
}

let power: PowerWatch | null = null;
/** The plugins' jobs (lib/plugin-jobs-runner.ts); null in try mode. */
let pluginJobs: PluginJobRunner | null = null;
/** The profile and settings of each project, in step between projects.json and the store (lib/profile-sync.ts); null in try mode. */
let profileSync: ProfileSync | null = null;
const DAEMON_STARTED_AT = new Date().toISOString();
/** Set in main() from the config. */
let storeKind: 'firestore' | 'pocketbase' = 'firestore';
let pausedSince: string | null = null;
let daemonStatusTimer: ReturnType<typeof setTimeout> | null = null;

/** <dataDir>/daemon-status.json for the Processes page (lib/daemon-status.ts). */
function saveDaemonStatus(): void {
  if (daemonStatusTimer) {
    clearTimeout(daemonStatusTimer);
    daemonStatusTimer = null;
  }
  try {
    writeDaemonStatus(DATA_DIR, {
      updatedAt: new Date().toISOString(),
      pid: process.pid,
      startedAt: DAEMON_STARTED_AT,
      version: CODE.version,
      boardHash: STARTED_BUILD?.boardHash,
      dev: CODE.dev,
      store: storeKind,
      paused: mirror.isPaused(),
      pausedSince: mirror.isPaused() ? pausedSince : null,
      power: power?.status() ?? null,
      listeners: mirror.status(),
      ...(pluginJobs ? { jobs: pluginJobs.status() } : {}),
      // keel's SessionStart hook leaves a project's list to this daemon when it says so.
      pluginSync: !tryMode() && !pluginSyncMissing,
    });
  } catch (e) {
    log('status: daemon-status.json not written', (e as Error)?.message);
  }
}

/** A listener changed state: write the file within a second (several changes, one write). */
function daemonStatusSoon(): void {
  daemonStatusTimer ??= setTimeout(saveDaemonStatus, 1000);
}

const mirror = new LiveMirror({
  onFail: (s) => {
    const at = s.retryAt ? new Date(s.retryAt).toLocaleTimeString() : '?';
    log(`live: ${s.label} listener stopped (${s.error}); attached again at ${at}`);
    problem(`listener:${s.name}`, `${s.label} listener`, s.error ?? 'stopped', s.retryAt);
    daemonStatusSoon();
  },
  onRecover: (s) => {
    problemSolved(`listener:${s.name}`);
    daemonStatusSoon();
  },
  onLive: (s) => {
    problemSolved(`listener:${s.name}`);
    daemonStatusSoon();
  },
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

let settingsArrived: () => void = () => {};
/** The first meta/settings snapshot (startup waits for it, at most 10 s, before the device-mode check). */
const settingsReady = new Promise<void>((res) => (settingsArrived = res));

const LIVE = liveSources(provider.docDb?.(), devicesStore, SELF.deviceId);
const live = LIVE
  ? {
      settings: mirror.add(
        tap(LIVE.settings, (s) => {
          settingsArrived();
          if (s) applySettings(s);
          else markSettingsRead(); // no meta/settings (before the backfill): read, nothing there
        }),
      ),
      // Each change rewrites devices.json at once (peers, the board's master status).
      devices: mirror.add(
        tap(LIVE.devices, (list) => {
          saveDevicesCache(list);
          pluginJobs?.onDevices(list);
        }),
      ),
      foreignCards: mirror.add(
        tap(LIVE.foreignCards, (list) => {
          onForeignCards(list);
          maybeSyncUnitCounters();
        }),
      ),
      reminders: mirror.add(LIVE.reminders),
      openItems: mirror.add(LIVE.openItems),
      // A run or an index entry changed: the board's backup status follows in ~5 s.
      backupRuns: mirror.add(tap(LIVE.backupRuns, () => kickBackupStatus())),
      backupUnits: mirror.add(tap(LIVE.backupUnits, () => kickBackupStatus())),
      // The message board (lib/device-commands.ts): commands for this device.
      // Taken only once meta/settings was read (before it the store is read-only here: markSettingsRead takes them then).
      deviceCommands: mirror.add(tap(LIVE.deviceCommands, (list) => (settingsRead ? void commandQueue.take(list) : undefined))),
      // Each project's shared row (D2): a followed project's is created or realigned from it.
      projects: mirror.add(tap(LIVE.projects, (rows) => {
        onProjectRows(rows);
        void ensureProjectRows().catch((e) => log('projects: rows not checked', (e as Error)?.message));
        void syncUnitPrefixes().catch((e) => log('projects: unit prefixes not checked', (e as Error)?.message));
      })),
      // Only on the master device (syncMasterRequestsListener).
      masterRequests: mirror.add(
        tap(LIVE.masterRequests, (list) => {
          if (list.length) void masterRequests.take(list);
        }),
        false,
      ),
      // Every device uploads its handoff files and the project's master device downloads the ones it lacks (syncMasterHandoffs); off outside device mode and on PocketBase.
      masterHandoffs: mirror.add(tap(LIVE.masterHandoffs, () => kickHandoffSync()), false),
    }
  : null;

// ── shared settings (lib/sharedsettings.ts) ─────────────────────────────────
// meta/settings holds the blocks every device shares; board-settings.json
// stays the local mirror the daemon's readers (lib/boardsettings) and the
// synchronous readers keep using. Each read of meta/settings (the 60 s device
// check, and the listener when the store has one) is mirrored into the file.
/** meta/settings as last read; null before the backfill (or before the first read). */
let sharedSettings: SettingsDoc | null = null;
let settingsSyncing: Promise<unknown> = Promise.resolve();

/** A meta/settings write from this device still waiting in the offline outbox. */
function settingsWritePending(): boolean {
  const ob = provider.outbox?.();
  return ob ? pendingSettingsWrite(ob.entries()) : false;
}

/** Take a freshly read meta/settings: remember it, mirror it into the file (one pass at a time). */
function applySettings(settings: SettingsDoc): void {
  const first = sharedSettings === null;
  const before = sharedSettings?.masters ?? null;
  sharedSettings = settings;
  onProjectSettings(settings);
  onReleasesAnnounced(settings);
  // First: a newer data format in the store turns this device's writes off
  // before anything else here writes; then project writes may start (M2).
  versionTick(settings);
  markSettingsRead();
  // `masters` is followed whatever sharedUpdatedAt says: Settings → Masters
  // changes it alone, without a stamp (the stamp guards the blocks only).
  if (first || JSON.stringify(before) !== JSON.stringify(settings.masters ?? null)) onMastersChanged(first ? undefined : before, settings.masters ?? null);
  void fillMasters().catch((e) => log('master: masters not filled in (retried on the next status tick):', (e as Error)?.message));
  settingsSyncing = settingsSyncing
    .then(() =>
      syncSharedSettings({
        dataDir: DATA_DIR,
        store: devicesStore,
        known: settings,
        pendingStoreWrite: settingsWritePending,
        log,
      }),
    )
    .catch((e) => log('settings: mirror failed', (e as Error)?.message));
}

/** True once this run wrote meta/project (legacy mode): device mode deletes it again. */
let wroteLegacyProject = false;

/**
 * Device mode just started: meta/project is retired. A write this run made
 * before the backfill (or one still queued offline) would bring it back, so it
 * is deleted once more; then devices/{self} gets this device's facts.
 */
async function onDeviceModeOn(): Promise<void> {
  if (wroteLegacyProject) {
    await devicesStore.deleteLegacyProject().catch((e) => log('devices: meta/project not deleted', (e as Error)?.message));
    wroteLegacyProject = false;
  }
  lastDeviceSig = null;
  scheduleProjectRecompute();
}

// ── card ownership (lib/ownership.ts) ───────────────────────────────────────
// A card another device owns is never written here. Seeded by seedWriteGate,
// kept current by the store's listener (another device's card-move). Keyed by
// the card's uid (`<projectId>~<unit>`, its doc id).
const owners = new CardOwners(
  SELF.deviceId,
  async (uid) => {
    const card = await devicesStore.getWorkUnit(uid);
    return { exists: !!card, deviceId: card?.deviceId ?? null };
  },
  (msg) => log(`ownership: ${msg}`),
);

/** The card (by uid) is known to belong to another device. */
function isForeign(uid: string): boolean {
  const o = owners.known(uid);
  return !!o && o !== SELF.deviceId;
}

/** The cards (uids) other devices owned at the last snapshot. */
let foreignBefore = new Set<string>();

/**
 * The foreignCards listener: the cards other devices own. One that leaves the
 * list was moved to this device (keel board card-move) or deleted: written here
 * again when this device has its worktree. One that joins it is left alone.
 */
function onForeignCards(list: Array<{ uid: string; deviceId: string }>): void {
  const now = new Set<string>();
  let movedHere = false;
  for (const { uid, deviceId } of list) {
    now.add(uid);
    if (owners.known(uid) !== deviceId) owners.set(uid, deviceId);
  }
  for (const uid of foreignBefore) {
    if (now.has(uid)) continue;
    owners.set(uid, SELF.deviceId);
    lastUnitSig.delete(uid); // its content is the other device's: write ours
    movedHere = true;
  }
  foreignBefore = now;
  if (movedHere) scheduleProjectRecompute();
}

/** The `devices` job: device mode check, then this device's heartbeat (merge; never `name`), then its label. */
async function deviceHeartbeat(): Promise<void> {
  takeMovedBuild();
  await checkDeviceMode();
  // Every minute: an update's outcome (update-state.json) reaches the status file and the notice.
  versionTick(sharedSettings);
  // And the release check, when it is due (at most hourly).
  releaseTick();
  if (!deviceMode || !settingsRead) return;
  const beat: Partial<DeviceDoc> = {
    defaultName: SELF.defaultName,
    platform: process.platform,
    daemonVersion: DAEMON_VERSION,
    schemaVersion: SCHEMA_VERSION,
    devBuild: BUILD.dev,
    devReason: BUILD.devReason,
    lastSeenAt: nowIso(),
  };
  await devicesStore.mergeDevice(SELF.deviceId, beat);
  // Each followed project's shared row (D2), once the store takes writes.
  await ensureProjectRows().catch((e) => log('projects: rows not checked', (e as Error)?.message));
  await refreshDeviceLabel();
  await maybeAnnounceRelease().catch((e) => log('version: release announcement failed', (e as Error)?.message));
}

// ── this device's label (lib/device-label.ts) and the devices cache ─────────
// Read every device each heartbeat: give this one a label when it has none (or
// loses a duplicate), keep <dataDir>/device.json's label, name and deviceCount
// current for the CLIs and the session names (`B:KAR-123`), and cache every
// device (with its published sessions) in <dataDir>/devices.json for
// `keel board devices` and `keel board peers` offline (lib/device-list.ts).
/** device.json as last written (null before the first write). */
let deviceFileLast: DeviceFile | null = null;
/** The last devices read failed (logged once until one succeeds). */
let labelReadFailing = false;

function saveDeviceFile(next: DeviceFile): void {
  const same =
    deviceFileLast &&
    deviceFileLast.deviceId === next.deviceId &&
    deviceFileLast.defaultName === next.defaultName &&
    deviceFileLast.label === next.label &&
    deviceFileLast.name === next.name &&
    deviceFileLast.deviceCount === next.deviceCount;
  if (same) return;
  try {
    writeDeviceFile(DATA_DIR, next);
    deviceFileLast = next;
  } catch (e) {
    log('devices: device.json not written', (e as Error)?.message);
  }
}

async function refreshDeviceLabel(): Promise<void> {
  let devices: DeviceDoc[];
  if (live) {
    // The devices listener's copy: no read here.
    const d = live.devices.get();
    if (!d) {
      if (!labelReadFailing) log('devices: label check waits for the devices listener');
      labelReadFailing = true;
      return;
    }
    devices = d;
  } else {
    try {
      // Offline, firebase-admin retries reads until its own deadline: don't hold the heartbeat.
      devices = await Promise.race([
        devicesStore.getDevices(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timed out after 10s')), 10_000).unref()),
      ]);
    } catch (e) {
      if (!labelReadFailing) log('devices: label check skipped until the devices are readable again:', (e as Error)?.message);
      labelReadFailing = true;
      return;
    }
  }
  labelReadFailing = false;
  const masterId = sharedSettings?.masterDeviceId ?? null;
  const plan = planSelfLabel(SELF.deviceId, devices, masterId);
  const selfDoc = devices.find((d) => d.deviceId === SELF.deviceId);
  const patch: Partial<DeviceDoc> = {};
  if (plan.write && plan.label) patch.label = plan.label;
  // The retired names list (now devices/{id}.sessions): cleared once.
  if (selfDoc?.liveSessionNames != null) patch.liveSessionNames = null;
  if (Object.keys(patch).length) {
    await devicesStore.mergeDevice(SELF.deviceId, patch);
    if (patch.label) log(`devices: label ${plan.label}${selfDoc?.label ? ` (was ${selfDoc.label}, held by another device)` : ''}`);
  }
  saveDeviceFile({ ...SELF, label: plan.label, name: plan.name, deviceCount: plan.deviceCount });
  // The cache: the devices as just read, with this device's own write applied.
  saveDevicesCache(selfDoc ? devices.map((d) => (d.deviceId === SELF.deviceId ? { ...d, ...patch } : d)) : devices);
}

/** <dataDir>/devices.json: every device (sessions, master status) for `keel board peers` and the board. */
function saveDevicesCache(devices: DeviceDoc[]): void {
  try {
    writeDevicesCache(DATA_DIR, {
      updatedAt: nowIso(),
      self: SELF.deviceId,
      devices: listDevices(devices, SELF.deviceId, sharedSettings?.masters ?? null, Date.now()),
    });
  } catch (e) {
    log('devices: devices.json not written', (e as Error)?.message);
  }
}

const IDLE_MS = cfg.idleMinutes * 60_000;
const OVERLAY_TTL_MS = 10 * 60_000;

// Daily-rotated log: daemon.log is the *current day's* log. A leftover log from
// a previous day is rolled to daemon.<that-day>.log at startup (keeping the last
// 30 days); a same-day restart APPENDS so the day's earlier run isn't lost. The
// daemon owns this file (launchd's StandardOutPath → /dev/null) to avoid two
// writers. Also mirror to stdout so `keel board daemon` (foreground) shows logs.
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
  const line = `[${new Date().toISOString()}] [keel-board] ${msg}\n`;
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
const taskLists = new TaskLists(); // each card's task list (lib/tasks.ts), read with the state.yaml scan
const stateMtimes = new Map<string, number>(); // stateYamlPath → last-parsed mtimeMs (read-I/O gate)
const lastUnitSig = new Map<string, string>(); // card uid → last-written doc signature (write gate)
const sessionProject = new Map<string, string>(); // sessionId → the followed project its folder is in
let lastProjectSig: string | null = null; // last-written meta/project signature (legacy mode write gate)
let lastDeviceSig: string | null = null; // last-written devices/{self} facts signature (write gate)
let retiredDeviceFieldsGone = false; // devices/{self}.projectPath / commonDir deleted by this run

/** Fields that change without the doc changing: the write stamp, and a card's
 * time of the last Linear read (every 3 minutes, even when nothing in Linear
 * changed; devices/{self}.linearCheckedAt (meta/project's before the backfill) records that instead, one write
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
 * Seed the write gate from what the store already holds, so a restart only
 * writes the cards that changed while the daemon was down instead of every
 * card (one network round-trip each with Firestore). Best effort: on any read
 * error the gate starts empty and everything is written, as before.
 */
async function seedWriteGate(): Promise<void> {
  try {
    const source = provider.source();
    // Offline, firebase-admin retries reads until its own deadline; don't hold startup for it.
    const timeout = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timed out after 10s')), 10_000).unref());
    const [proj, self, units] = await Promise.race([
      Promise.all([
        deviceMode ? Promise.resolve(null) : source.getProject(ANY_PROJECT),
        deviceMode ? devicesStore.getDevice(SELF.deviceId) : Promise.resolve(null),
        source.getWorkUnits(ANY_PROJECT),
      ]),
      timeout,
    ]);
    if (proj) {
      lastProjectSig = docSig(proj);
      linearCheckedAt = proj.linearCheckedAt ?? null;
    }
    if (self) linearCheckedAt = self.linearCheckedAt ?? null;
    owners.seed(units);
    for (const u of units) {
      // Keyed by the card's uid; a card from before projects (no uid) can't match one this daemon writes.
      const key = u.uid || u.unitId;
      lastUnitSig.set(key, docSig(u));
      // In-memory facts the cards carry, restored so the first recompute writes
      // the last known values instead of falling back to state.yaml's (an old
      // Linear status until the next Linear read) — which also kept every
      // ticket card failing the write gate.
      if (u.type === 'ticket' && u.uid && u.linearSyncedAt && !linearLive.has(u.uid)) {
        linearLive.set(u.uid, {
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
      if (u.cardRefreshedAt && !cardRefresh.has(key)) {
        cardRefresh.set(key, { at: u.cardRefreshedAt, error: u.cardRefreshError ?? null });
      }
    }
    log(`write gate: ${units.length} card(s) already in the store`);
  } catch (e) {
    log('write gate: store not readable, writing every card', (e as Error)?.message);
  }
}
const linearLive = new Map<string, LinearFacts>(); // card uid → last values read from Linear
let linearCheckedAt: string | null = null; // last successful Linear read of the board's tickets
let boardTickets = new Map<string, string[]>(); // projectId → identifiers of its tickets the board shows as cards (projects with Linear only)
const lastJoined = new Map<string, WorkUnitDoc>(); // card uid → the card as last computed (sessions joined)
const cardRefresh = new Map<string, { at: string; error: string | null }>(); // card uid → last card Refresh
let clock: Scheduler | null = null; // the one clock (startWatchers)
const worktreePathCache = new Map<string, string | null>(); // cwd → toplevel
const pendingOverlays = new Map<string, Array<{ id: string; kind: string; since: string }>>();
let knownWorktrees: string[] = []; // every followed project's current worktrees (the union; each context keeps its own)
let liveSessions: LiveSession[] = []; // Claude processes running now, cards' fields (lib/claude-sessions)
let liveProcs: LiveProcess[] = []; // who can be messaged (peers), with Remote Control id and busy/idle: a session moved to the background as its own process
let codexProcs: CodexProcess[] = []; // Codex sessions from keel's live records
const codexHistory = new CodexHistory(); // and the ones before, from Codex's own files
const codexSigs = new Map<string, string>(); // Codex session id → last-written doc signature (write gate)
let eventsOffset = 0;
let pbHandle: PbHandle | null = null;

// ── Plannotator Inbox (lib/inbox) ─────────────────────────────────────────
const PLANNOTATOR_DIR = plannotatorDataDir();
// Inbox projects are keyed by the main checkout's realpath: every followed
// project's roots (the union). A new reader when they change (it remembers
// the other repositories' folders it skipped).
let inboxRoots = '';
let inboxReader = new InboxReader(PLANNOTATOR_DIR, new Set<string>(), (msg) => log(msg));
function syncInboxReader(): void {
  const roots = [...new Set(contexts.flatMap((c) => c.roots.flatMap((r) => [r.root, realpathOr(r.root)])))].sort();
  const key = roots.join('\n');
  if (key === inboxRoots) return;
  inboxRoots = key;
  inboxReader = new InboxReader(PLANNOTATOR_DIR, new Set(roots), (msg) => log(msg));
  // Its first read records what is already open (no notices for it).
  inboxRead = false;
  inboxPrimed = false;
}
let inboxThreads: ThreadSummary[] = []; // threads with something for the person
let inboxUrl: string | null = null; // from inbox.json: the port changes on every restart
/** This Inbox's id and the Inboxes linked with it (inbox/machines.json), for devices/{self}. */
let inboxId: string | null = null;
let inboxLinks: string[] = [];
let inboxIsRunning = false;
let inboxHealthAt = 0; // ms epoch of the last health check
let inboxHealthKey = ''; // the url + serverSession it checked
const INBOX_HEALTH_MS = 60_000;
const inboxAnnounced = new Set<string>(); // question ids already announced
let inboxRead = false; // the Inbox has been read at least once
let inboxPrimed = false; // the first read only records what was already open: no notices
let pausedUids = new Set<string>(); // cards (uids) paused on the board (reminderTick keeps it)
let pausedUnitIds = new Set<string>(); // the same cards' bare units (a Briefing item names a bare unit)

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
/** Each job's name on the Errors page and in notices. */
const JOB_TITLES: Record<string, string> = {
  worktrees: 'Worktree scan',
  liveSessions: 'Live session scan',
  stateYaml: 'Workflow (state.yaml) scan',
  reminders: 'Reminders',
  backup: 'Daily backup check',
  backupStatus: 'Backup status',
  rotateLogs: 'Log rotation',
  linear: 'Linear refresh',
  inbox: 'Plannotator Inbox read',
  briefingNotices: 'Briefing notices',
  deskRefsAtStart: 'Desk references (once at start)',
  briefingSchedule: 'Briefing schedule',
  master: 'Master supervisor',
  masterStatus: 'Master status',
  masterRequests: 'Master requests',
  masterHandoffs: 'Master handoffs (store sync)',
  devices: 'Device heartbeat',
  projects: 'Followed projects (registry check)',
  projectSources: 'Project sources (profile)',
  projectPlugins: 'Project plugins (switched on)',
  pluginStatus: 'Plugin status (Settings → Plugins)',
  messaging: 'keel-messaging and keel-tasks for the projects that need them',
  pluginSync: 'Shared plugin lists (keel setup sync)',
  'projects-list': 'Followed projects (keel project list)',
  'project-reid': 'Project id realign (keel project reid)',
};
const REMINDER_TICK_MS = 30_000; // 2 ticks
const LINEAR_SYNC_MS = 180_000; // 12 ticks
const PROJECT_SOURCES_MS = 300_000; // 20 ticks
const PROJECT_PLUGINS_MS = 60_000; // 4 ticks: as often as the plugin jobs are discovered again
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
 * followed project its cwd is in (null: none; undefined = not yet
 * determinable). The decision is cached per file. `rebuild` forces a full
 * re-read from offset 0 to reconstruct the in-memory doc — used by startup
 * backfill, because a session file sits at its persisted EOF across a restart,
 * so the normal "no new bytes" fast path would never build its acc/SessionDoc.
 * Without the doc, stop-nudges can't match the session to its work-unit and
 * fall silent. The watcher keeps the fast path (rebuild=false). */
function ingestSessionFile(path: string, rebuild = false): string | null | undefined {
  let st;
  try {
    st = statSync(path);
  } catch {
    const cp = checkpoints.get(path);
    if (cp && cp.projectId && mayWriteProject(cp.projectId)) writer.markArchived(cp.projectId, cp.sessionId).catch(() => {});
    return undefined;
  }
  const cp = checkpoints.get(path);
  const sessionId = cp?.sessionId ?? sessionIdFromPath(path);
  let start = cp?.byteOffset ?? 0;
  if (cp && (st.ino !== cp.inode || st.size < cp.byteOffset)) {
    start = 0; // truncate/replace → idempotent replay from 0
    accs.delete(sessionId);
  }
  if (!accs.has(sessionId)) {
    // No in-memory doc (a restart, or its project was dropped and is followed
    // again): rebuild it from the start; one read from the middle would miss
    // what came before.
    start = 0;
  }
  if (st.size <= start && cp) {
    const known = fileProject(cp, accs.get(sessionId));
    // A decision made again (a project realigned or dropped): cache it.
    if (known !== undefined && known !== cp.projectId) checkpoints.set(path, { ...cp, inProject: known !== null, projectId: known });
    return known === undefined ? undefined : followedId(known);
  }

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
  const projectId = fileProject(cp, acc);

  const newOffset = consumedBytes > 0 ? start + consumedBytes : start;
  checkpoints.set(path, {
    byteOffset: newOffset,
    fileSize: st.size,
    inode: st.ino,
    sessionId,
    ...(projectId === undefined ? {} : { inProject: projectId !== null, projectId }),
  });
  return projectId === undefined ? undefined : followedId(projectId);
}

/**
 * A session file's project: the cached decision while it is "none" or names a
 * project followed now, else decided from its cwd now (a project id realigned
 * or dropped since: lib/checkpoints.ts decideFileProject). undefined: no cwd read yet.
 */
function fileProject(cp: { projectId?: string | null } | undefined, acc: SessionAcc | undefined): string | null | undefined {
  return decideFileProject(cp, acc?.cwd, (id) => !!ctxById(id), (cwd) => isInProject(cwd, contexts));
}

function drainPendingOverlays(acc: SessionAcc): void {
  const pend = pendingOverlays.get(acc.sessionId);
  if (!pend) return;
  for (const o of pend) addOverlay(acc, o.id, o.kind, o.since);
  pendingOverlays.delete(acc.sessionId);
}

/** The session's doc now, in project `projectId` (sessions outside every followed project are never written). */
function snapshot(acc: SessionAcc, projectId: string): SessionDoc {
  const doc = materialize(acc, {
    nowMs: Date.now(),
    idleMs: IDLE_MS,
    overlayTtlMs: OVERLAY_TTL_MS,
    worktreePath: worktreePathFor(acc.cwd),
    inProject: true,
    nowIso: nowIso(),
  });
  doc.deviceId = SELF.deviceId;
  doc.projectId = projectId;
  const sub = subagentActivityMs(acc.sessionId);
  doc.subagentActivity = sub > 0 ? new Date(sub).toISOString() : null;
  sessionProject.set(acc.sessionId, projectId);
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
      const projectId = followedId(sessionProject.get(sessionId) ?? (acc.cwd ? isInProject(acc.cwd, contexts) : null));
      if (!projectId) return; // in no followed project (now): not written
      const doc = snapshot(acc, projectId);
      // Until the project's store row is confirmed (D2) the session waits; confirmProject writes it then.
      if (mayWriteProject(projectId)) writer.upsertSession(projectId, doc).catch((e) => log('upsertSession failed', e?.message));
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
  const live = u.type === 'ticket' && u.uid ? linearLive.get(u.uid) : undefined;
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
 * The `linear` job: for each followed project whose profile has a `linear`
 * source (D11), read its board tickets from Linear in one call and lay the
 * values over its cards. Only the board's cards (live worktree, not finished) —
 * a ticket moving to Done is seen here, and its card then leaves the board and
 * stops being polled. A failed call keeps the last good values; its problem
 * carries the project (`job:linear:<id>`).
 */
async function syncLinear(): Promise<void> {
  for (const c of contexts) {
    if (!c.linear) continue;
    const key = `job:linear:${c.id}`;
    try {
      await readLinear(c, boardTickets.get(c.id) ?? []);
      problemSolved(key);
    } catch (e) {
      log(`linear sync failed for ${c.name} (keeping last values):`, (e as Error)?.message);
      problem(key, `Linear refresh (${c.name})`, (e as Error)?.message ?? String(e));
    }
  }
}

/** Read `ids` (one project's tickets) from Linear into linearLive. Throws on failure (last values stay). */
async function readLinear(ctx: ProjectContext, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  // In the project's checkout: the linear CLI's source guard allows it there (its profile names linear).
  const facts = await fetchLinearFacts(ids, { cwd: ctx.roots[0]?.root });
  for (const [id, f] of facts) {
    const uid = safeCardUid(ctx.id, id);
    if (uid) linearLive.set(uid, f);
  }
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
  for (const card of cards) {
    const enabled = reminderSettings(card.projectId).enabled;
    const fresh = (card.inbox?.threads ?? [])
      .flatMap((t) => t.questions)
      .filter((q) => q.state === 'open' && !inboxAnnounced.has(q.id));
    if (fresh.length === 0) continue;
    for (const q of fresh) inboxAnnounced.add(q.id);
    if (!inboxPrimed || !enabled || pausedUids.has(card.uid ?? card.unitId)) continue;
    const first = fresh.find((q) => q.stopped) ?? fresh[0]!;
    const what = first.kind === 'action' ? 'needs you to do something' : 'asked you';
    const subtitle = first.stopped ? `Stopped on you — ${what} in the Inbox` : `Claude ${what} in the Inbox`;
    const more = fresh.length > 1 ? ` (+${fresh.length - 1} more)` : '';
    notify(`inbox-${card.uid ?? card.unitId}`, subtitle, `${first.prompt}${more}`, withProject(card.projectId, card.identifier));
  }
  inboxPrimed = true;
}

/** The `stateYaml` job for one card (by uid): re-parse its state.yaml copies even if their
 * mtime says unchanged (a Refresh is the user saying "look again"). */
function rescanUnitStateYaml(uid: string): void {
  for (const [path, u] of units) {
    if (u.uid !== uid) continue;
    const ctx = ctxById(u.projectId);
    if (!ctx) continue;
    try {
      ingestStateYaml(path, statSync(path).mtimeMs, ctx);
    } catch {
      // gone since the last scan — the next full scan drops it
    }
  }
}

/** Catch up one card's (uid) session transcripts (normally the watcher's job). */
function catchUpUnitSessions(uid: string): void {
  for (const sessionId of lastJoined.get(uid)?.sessionIds ?? []) {
    const doc = sessionDocs.get(sessionId);
    if (doc?.filePath && doc.app !== 'codex') onSession(doc.filePath); // Codex's: the live session scan just did
  }
}

/**
 * A card's Refresh (the board appends a RefreshCard event): run every clock job
 * that has a per-card form for this card — worktrees, its state.yaml, its Linear
 * fields — catch up its session transcripts, then rewrite the card with
 * cardRefreshedAt (and cardRefreshError when a step failed) so the board knows
 * it is done.
 */
async function refreshCard(uid: string): Promise<void> {
  if (!clock) return; // startup replay: the first tick refreshes everything anyway
  const failed = await clock.runFor(uid);
  catchUpUnitSessions(uid);
  cardRefresh.set(uid, {
    at: nowIso(),
    error: failed.length ? failed.map((f) => `${f.name}: ${f.error}`).join('; ') : null,
  });
  await recomputeProject();
}

/**
 * This device's facts: devices/{self} (merge) in device mode, written only when
 * they changed. Before the backfill (no meta/settings), the one-device
 * meta/project as before, columns included, so a board that predates devices
 * keeps working.
 */
async function recomputeDevice(joined: WorkUnitDoc[], deduped: WorkUnitDoc[]): Promise<void> {
  if (deviceMode) {
    // Not before the first settings read, nor while read-only: the next
    // recompute after that (releaseHeldWrites schedules one) writes them.
    if (!deviceWritesOpen()) return;
    // D7: each followed project (its first existing root, common dir and
    // worktrees), and every project's worktrees at the top (the liveness test
    // needs only the folder; an older board keeps working). No top-level
    // projectPath / commonDir any more.
    const projects: NonNullable<DeviceDoc['projects']> = {};
    for (const c of contexts) {
      const first = c.roots.find((r) => existsSync(r.root)) ?? c.roots[0];
      if (!first) continue;
      projects[c.id] = { path: first.root, commonDir: first.commonDir, worktreePaths: c.worktreePaths };
    }
    const facts: Partial<DeviceDoc> = {
      projects,
      worktreePaths: knownWorktrees,
      inboxUrl,
      inboxRunning: inboxIsRunning,
      inboxId,
      inboxLinks,
      linearCheckedAt,
    };
    const sig = docSig(facts);
    if (sig === lastDeviceSig) return;
    // `projects` is written whole (a project no longer followed disappears from
    // it); the retired top-level projectPath / commonDir are deleted by the
    // first write of the run (lib/db/merge.ts `replace`).
    const replace: Array<keyof DeviceDoc & string> = retiredDeviceFieldsGone ? ['projects'] : ['projects', 'projectPath', 'commonDir'];
    // Kept only once the write worked: a failed one is tried again by the next recompute.
    try {
      await devicesStore.mergeDevice(SELF.deviceId, facts, { replace });
      lastDeviceSig = sig;
      retiredDeviceFieldsGone = true;
    } catch (e) {
      log('devices: facts not written', (e as Error)?.message);
    }
    return;
  }
  // Before the device backfill (no meta/settings): the retired one-device
  // meta/project, from the first followed project (none: nothing to write).
  // Not before meta/settings was read (a store with devices has none), nor while read-only.
  const first = contexts[0];
  if (!first || !settingsRead || versionStatus.readOnly) return;
  const projectDoc = {
    projectId: first.id,
    projectPath: first.roots[0].root,
    commonDir: first.roots[0].commonDir,
    workflowType: projectWorkflowType(joined),
    phaseModel: derivePhaseModel(deduped),
    worktreePaths: knownWorktrees,
    inboxUrl,
    inboxRunning: inboxIsRunning,
    linearCheckedAt,
  };
  const projectSig = docSig(projectDoc);
  if (projectSig !== lastProjectSig) {
    wroteLegacyProject = true;
    // Kept only once the write worked: a failed one is tried again by the next recompute.
    try {
      await writer.upsertProject({ ...projectDoc, updatedAt: nowIso() });
      lastProjectSig = projectSig;
    } catch (e) {
      log('devices: project not written', (e as Error)?.message);
    }
  }
}

async function recomputeProject(): Promise<void> {
  // Only the followed projects' cards (a dropped project's stay in the store, unwritten).
  const unitList = [...units.values()].filter((u) => followedId(u.projectId)).map(withLinear);
  const sessions = [...sessionDocs.values()].filter((s) => s.inProject);
  // phase model + per-card column
  const withPhase = unitList.map((u) => ({ ...u, currentPhase: currentPhase(u) }));

  // One card per uid (lib/card-dedup.ts): a worktree copy of a state.yaml wins
  // over its project's main-checkout copy; per project, since the uid holds it.
  const live = new Set(knownWorktrees);
  const isLive = (wt: string | null): boolean => !!(wt && live.has(realpathOr(wt)));
  const mainRoots = new Map(contexts.map((c) => [c.id, c.roots.map((r) => workflowDir(r.root, workflowUserOf(c)))]));
  const deduped = dedupCards(withPhase, {
    isMainCopy: (u) => (mainRoots.get(u.projectId ?? '') ?? []).some((m) => u.stateYamlPath.startsWith(m)),
    isLive,
  });
  // join sessions onto each card, then their Inbox threads (by session id / worktree)
  const joined = deduped.map((u) => {
    const card = attachInbox(joinUnit(u, sessions, liveSessions, codexProcs.map(toLiveSession)), inboxThreads);
    const tasks = taskLists.get(u.stateYamlPath);
    return tasks ? { ...card, tasks } : card;
  });
  lastJoined.clear();
  for (const u of joined) lastJoined.set(u.uid ?? u.unitId, u);
  // Every ticket with a live worktree, Done ones included: they sit in the Done
  // column until removed, and a reopened ticket must move back to its phase.
  // Only this device's: another device's card is read from Linear by its own
  // daemon. Per project, and only for a project whose profile has Linear (D11).
  const tickets = new Map<string, string[]>();
  for (const u of joined) {
    if (u.type !== 'ticket' || !/^[A-Z]+-\d+$/.test(u.identifier) || !isLive(u.worktreeDir)) continue;
    if (!u.projectId || !ctxById(u.projectId)?.linear || isForeign(u.uid ?? u.unitId)) continue;
    tickets.set(u.projectId, [...(tickets.get(u.projectId) ?? []), u.identifier]);
  }
  boardTickets = tickets;

  // Write gate: only upsert docs that actually changed. recomputeProject runs on
  // every state.yaml/session change but touches every unit, so without this a
  // single edit re-writes the whole (ever-growing) set each time. The signature
  // excludes updatedAt so an unchanged doc isn't seen as "new" via its stamp.
  await recomputeDevice(joined, deduped);
  // A unit number this pass sees for the first time raises the project's counter (M1).
  maybeSyncUnitCounters();

  // A card is worktree-backed only if its worktreeDir is a CURRENT git worktree
  // (old state.yaml records removed worktrees; leftover dirs still exist, so
  // existsSync isn't enough). Null it otherwise so the board hides the backlog.
  for (const u of joined) {
    const uid = u.uid;
    if (!uid || !u.projectId) continue;
    const worktreeDir = isLive(u.worktreeDir) ? u.worktreeDir : null;
    const refreshed = cardRefresh.get(uid);
    const doc = {
      ...u,
      deviceId: SELF.deviceId,
      worktreeDir,
      ...(refreshed ? { cardRefreshedAt: refreshed.at, cardRefreshError: refreshed.error } : {}),
    };
    const sig = docSig(doc);
    if (lastUnitSig.get(uid) === sig) continue; // unchanged → skip the DB write
    // The project's store row is not confirmed yet (D2): nothing is written under its id.
    if (!mayWriteProject(u.projectId)) continue;
    // Another device's card (or an owner the store can't tell yet): never written here.
    if (!(await owners.decide(uid)).write) continue;
    lastUnitSig.set(uid, sig);
    owners.wrote(uid);
    await writer.upsertWorkUnit(u.projectId, { ...doc, updatedAt: nowIso() });
  }
  noticeInbox(joined.filter((u) => isLive(u.worktreeDir) && !isForeign(u.uid ?? u.unitId)));
}

/**
 * Re-read the running Claude processes; recompute the cards if the set changed
 * (cards keep only the fixed fields: busy/idle flips don't rewrite them), and
 * publish this device's sessions for `keel board peers` when they changed.
 */
function rescanLiveSessions(): void {
  const running = (): string => JSON.stringify([liveSessions, codexProcs.map(toLiveSession)]);
  const before = running();
  const read = readLiveProcesses();
  liveProcs = read.peers;
  codexProcs = readCodexProcesses();
  liveSessions = read.terminals.map(toLiveSession);
  const codexChanged = rescanCodexDocs();
  if (codexChanged || running() !== before) scheduleProjectRecompute();
  publishPeerSessions();
}

/**
 * The Codex sessions of the followed projects as session docs (lib/codex-sessions.ts),
 * beside Claude Code's in sessionDocs: the cards' join, the Inbox match and the reminders
 * read them the same way. Written only when one changed. True: a doc changed.
 */
function rescanCodexDocs(): boolean {
  const live = new Map(codexProcs.map((p) => [p.sessionId, p]));
  let changed = false;
  // A folder that is gone is not asked about: projectOfCwd would keep its "no project", and a
  // worktree made again at that path would stay hidden until the followed projects change.
  const followed = (cwd: string): boolean => (cwdProject.has(cwd) || existsSync(cwd)) && projectOfCwd(cwd) !== null;
  for (const s of codexHistory.scan(codexProcs, followed)) {
    const projectId = projectOfCwd(s.cwd)!;
    const doc = codexSessionDoc(s, live.get(s.sessionId), { projectId, deviceId: SELF.deviceId, worktreePath: worktreePathFor(s.cwd), nowIso: nowIso() });
    const sig = docSig(doc);
    const had = sessionDocs.get(s.sessionId);
    if (!had || docSig(had) !== sig) {
      sessionDocs.set(s.sessionId, doc);
      sessionProject.set(s.sessionId, projectId);
      changed = true;
    }
    // Until the project's store row is confirmed (D2) it waits: confirmProject writes it, or a later scan.
    if (codexSigs.get(s.sessionId) === sig || !mayWriteProject(projectId)) continue;
    codexSigs.set(s.sessionId, sig);
    writer.upsertSession(projectId, doc).catch((e) => {
      codexSigs.delete(s.sessionId); // the next scan tries again
      log('upsertSession (codex) failed', (e as Error)?.message);
    });
  }
  return changed;
}

// ── this device's running sessions for `keel board peers` (lib/peers.ts) ──────
// devices/{self}.sessions: written only when something in them changed (a
// session started or ended, busy/idle, a wait, its card), so at most once per
// 15 s tick. The card match uses the cards as last computed: a new session's
// card shows up on the next tick after its recompute.
let lastPeerSig: string | null = null;
const sessionPlugins = new SessionPlugins(pluginLocations());
function publishPeerSessions(): void {
  if (!deviceWritesOpen()) return;
  const sessions = peerSessions(
    liveProcs,
    [...lastJoined.values()],
    (id) => sessionDocs.get(id),
    projectOfCwd,
    readClaudeAccount(),
    codexProcs,
    (cwd, app) => (app === 'codex' ? sessionPlugins.codex(cwd) : sessionPlugins.claude(cwd, rootOfCwd(cwd))),
  );
  const sig = peerSessionsSig(sessions);
  if (sig === lastPeerSig) return;
  lastPeerSig = sig;
  devicesStore.mergeDevice(SELF.deviceId, { sessions }).catch((e) => {
    lastPeerSig = null; // try again next tick
    log('devices: sessions not published', (e as Error)?.message);
  });
}

// ── state.yaml ingestion ────────────────────────────────────────────────────
const badUnitIds = new Set<string>(); // logged once each
function ingestStateYaml(path: string, mtimeMs: number, ctx: ProjectContext): void {
  const parsed = parseStateYaml(path);
  if (!parsed) return; // mid-write / malformed → keep last good, retry next tick (mtime NOT recorded)
  const uid = safeCardUid(ctx.id, parsed.doc.unitId);
  if (!uid) {
    if (!badUnitIds.has(path)) log(`state.yaml ${path}: unit ${JSON.stringify(parsed.doc.unitId)} can't make a card id, skipped`);
    badUnitIds.add(path);
    return;
  }
  const mainCheckout = ctx.roots.find((r) => path.startsWith(`${r.root}/`))?.root ?? ctx.roots[0]?.root ?? null;
  const u: WorkUnitDoc = {
    ...parsed.doc,
    uid,
    projectId: ctx.id,
    // No worktree_dir recorded (a ticket start that stopped after making the
    // worktree): the unit's own worktree, when this state.yaml lives in it.
    worktreeDir: parsed.doc.worktreeDir ?? worktreeHolding(path, parsed.doc.identifier, ctx.worktreePaths, mainCheckout),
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
    // A card's Refresh (the board appends this): bring that card up to date now.
    // By its uid; a bare unitId (an older board) only when it names one card.
    if (kind === 'RunJob') {
      runJobEvent(ev);
      continue;
    }
    if (kind === 'RefreshCard') {
      const uid = refreshTarget(ev);
      if (uid) refreshCard(uid).catch((e) => log(`refresh ${uid} failed`, (e as Error)?.message));
      continue;
    }
    const sessionId = typeof ev.sessionId === 'string' ? ev.sessionId : null;
    const id = typeof ev.id === 'string' ? ev.id : null;
    const since = typeof ev.ts === 'string' ? ev.ts : nowIso();
    if (!sessionId || !kind || !id) continue;
    // A project not followed (now): its events are ignored, unless the session's
    // transcript put it in a followed project (a hook's cached id from before a realign).
    if (typeof ev.projectId === 'string' && ev.projectId && !followedId(ev.projectId) && !followedId(sessionProject.get(sessionId))) continue;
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
    // A Codex session's waits come from keel's hook, which also says when they are over (lib/codex-sessions.ts): the event is only its notice.
    if (ev.app === 'codex') continue;
    // The hooks name the session's project (tracked.json): a hint until its transcript says.
    if (typeof ev.projectId === 'string' && followedId(ev.projectId) && !sessionProject.has(sessionId)) sessionProject.set(sessionId, ev.projectId);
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

/** The card a RefreshCard event names: `uid`, else a bare `unitId` that matches exactly one card; else null (logged). */
function refreshTarget(ev: Record<string, unknown>): string | null {
  if (typeof ev.uid === 'string' && ev.uid) return ev.uid;
  if (typeof ev.unitId !== 'string' || !ev.unitId) return null;
  const unitId = ev.unitId;
  const matches = [...lastJoined.values()].filter((u) => u.unitId === unitId && u.uid);
  if (matches.length === 1) return matches[0].uid!;
  log(`refresh ${unitId}: ${matches.length ? `${matches.length} cards have that unit (one per project): the board must send the card's uid` : 'no such card'}; ignored`);
  return null;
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
/** A custom reminder's card title: by its uid when the reminder names its project, else the first card with that unit. */
function unitTitle(unitId: string | undefined, projectId?: string | null): string | null {
  if (!unitId) return null;
  const uid = ctxById(projectId) ? safeCardUid(projectId, unitId) : null;
  for (const u of units.values()) if (uid ? u.uid === uid : u.unitId === unitId) return u.title;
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
  // With several projects followed, the label names the project ("karmasuite · KAR-123").
  if (unit?.type === 'ticket') return { label: withProject(unit.projectId, unit.identifier), detail: unit.title };
  if (unit?.type === 'project' || unit?.type === 'unit')
    return { label: withProject(unit.projectId, unit.identifier), detail: unit.title || doc?.gitBranch || unit.type };
  return { label: 'keel-board', detail: doc?.title ?? doc?.gitBranch ?? 'idle' };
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
  if (!acc) return Date.parse(sessionDocs.get(sid)?.subagentActivity ?? '') || -1; // Codex: its doc has it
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

const SUBAGENT_REPUBLISH_MS = 60_000;

/** Subagent writes in a running session republish it (at most once a minute
 * per session), so its card glows while a subagent works and the main agent waits. */
function subagentTick(): void {
  for (const p of liveProcs) {
    if (!accs.has(p.sessionId)) continue;
    const m = subagentActivityMs(p.sessionId);
    if (m <= 0) continue;
    const prev = sessionDocs.get(p.sessionId)?.subagentActivity;
    if (!prev || m - Date.parse(prev) >= SUBAGENT_REPUBLISH_MS) scheduleSessionUpsert(p.sessionId);
  }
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

async function reminderTick(): Promise<void> {
  // The reminders listener's copy (Firestore); PocketBase is read directly.
  // No data yet: this tick is skipped whole, so the startup catch-up and a
  // wake's re-fire wait for the first snapshot instead of being used up.
  let reminders: ReminderDoc[];
  if (live) {
    const r = live.reminders.get();
    if (!r) return;
    reminders = r;
  } else {
    try {
      reminders = await writer.getReminders(ANY_PROJECT);
    } catch (e) {
      log('getReminders failed', (e as { message?: string })?.message);
      return; // transient — retry next tick
    }
  }
  const now = Date.now();
  const wake =
    reminderLastTickMs !== 0 && now - reminderLastTickMs > Math.max(2 * REMINDER_TICK_MS, 120_000);
  const startup = reminderStartup;
  reminderLastTickMs = now;
  reminderStartup = false;
  const paused = new Set(
    reminders.filter((r) => r.kind === 'pause' && r.sessionId).map((r) => r.sessionId!),
  );
  // A work-unit is paused if any of its sessions has a pause record (mirrors the
  // board's per-card Pause). Pausing a card silences ALL of its notices — the
  // stop-nudge AND its per-card custom reminders.
  // Keyed by card uid; a reminder names its card by unit + projectId.
  const pausedUnits = new Set<string>();
  for (const u of units.values()) {
    if (u.sessionIds?.some((sid) => paused.has(sid))) pausedUnits.add(u.uid ?? u.unitId);
  }
  // The Inbox notices read the joined cards (their sessionIds are filled in).
  const pausedCards = [...lastJoined.values()].filter((u) => u.sessionIds.some((sid) => paused.has(sid)));
  pausedUids = new Set(pausedCards.map((u) => u.uid ?? u.unitId));
  pausedUnitIds = new Set(pausedCards.map((u) => u.unitId));
  // A custom reminder's card: its uid (unit + projectId), else (older reminder, no project id) any paused card with that unit.
  const reminderPaused = (r: ReminderDoc): boolean => {
    if (!r.unitId) return false;
    const uid = ctxById(r.projectId) ? safeCardUid(r.projectId, r.unitId) : null;
    return uid !== null ? pausedUnits.has(uid) || pausedUids.has(uid) : pausedUnitIds.has(r.unitId);
  };

  // Stop-nudges: a debounced first notice, then repeat every interval until
  // resume / cap / expiry. The gate is "time since last activity" (quiet
  // duration), NOT a `stoppedMs` vs activity comparison — the Stop event's ts is
  // whole-second (the hook truncates to .000) while transcript activity is
  // millisecond and the turn-ENDING line lands a beat AFTER the Stop event, so a
  // direct compare wrongly reads the session's own turn-end as a "resume" and
  // kills the nudge. Quiet-duration sidesteps that entirely. `lastAct` spans the
  // session transcript, its worktree siblings, AND its teammates' subagent
  // transcripts → active (incl. mid-multi-agent-turn) ⇒ no notice.
  {
    // First notices of sessions armed at startup are collected here and fired as
    // ONE grouped notice (so a restart with N still-waiting sessions yields a
    // single "N sessions waiting" notice, not N separate ones). Later nudges go
    // back to individual per-session notices.
    const restartBatch: Array<{ sid: string; st: StopState; label: string; detail: string; agent: string }> = [];
    for (const [sid, st] of [...stopState]) {
      const codex = codexProcs.find((p) => p.sessionId === sid);
      const doc = sessionDocs.get(sid) ?? (codex ? codexStopDoc(codex) : undefined);
      const agent = codex || doc?.app === 'codex' ? 'Codex' : 'Claude';
      // The session's project's reminder settings (its card's; none matched yet: the top-level ones).
      const ownUnit = doc ? [...units.values()].find((u) => sessionMatchesUnit(doc, u)) : undefined;
      const settings = reminderSettings(ownUnit?.projectId);
      if (!settings.enabled) continue;
      const intervalMs = settings.stopIntervalMin * 60_000;
      const debounceMs = settings.debounceSec * 1000;
      const maxAgeMs = settings.capCount * intervalMs;
      const stoppedMs = Date.parse(st.stoppedAt);
      const lastAct = Math.max(latestActivity(doc), subagentActivityMs(sid), stoppedMs);
      // Genuine resume: activity well past the stop (margin clears the turn-end
      // line, which trails the Stop event by a few seconds) → drop + unpause.
      // A Codex session's live record says so itself.
      if ((codex && codexResumed(codex, stoppedMs)) || lastAct - stoppedMs > RESUME_MARGIN_MS) {
        stopState.delete(sid);
        const pauseRec = reminders.find((r) => r.kind === 'pause' && r.sessionId === sid);
        if (pauseRec) await writer.deleteReminder(pauseRec.projectId || ANY_PROJECT, pauseRec.uid).catch((e) => log('reminders: pause record not deleted', (e as Error)?.message));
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
      const unit = ownUnit;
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
          restartBatch.push({ sid, st, label: n.label, detail: n.detail, agent });
          st.fromRestart = false;
          continue;
        }
        // subtitle = short status (one line), message body = full detail (wraps).
        notify(sid, `${agent} is waiting on you`, n.detail, n.label);
        st.lastRemind = now;
        st.count += 1;
      } else if (now - st.lastRemind >= intervalMs) {
        const n = stopNotice(doc);
        notify(sid, `${agent} is still waiting on you`, n.detail, n.label);
        st.lastRemind = now;
        st.count += 1;
      }
    }
    // Flush the restart batch as a single grouped notice (a lone session falls
    // back to its normal rich individual notice). Each batched session is marked
    // as having had its first notice (count=1) so it resumes individual repeats.
    if (restartBatch.length === 1) {
      const { sid, st, label, detail, agent } = restartBatch[0];
      notify(sid, `${agent} is waiting on you`, detail, label);
      st.lastRemind = now;
      st.count = 1;
    } else if (restartBatch.length > 1) {
      const labels = restartBatch.map((b) => b.label).join(', ');
      notify('keel-board-restart', `${restartBatch.length} sessions waiting on you`, labels, 'keel-board');
      for (const { st } of restartBatch) {
        st.lastRemind = now;
        st.count = 1;
      }
    }
  }

  // Custom per-card reminders: fire at due,
  // then re-nag ONCE A DAY until cleared (also on wake / startup so a lapse that
  // straddled sleep still nags). Never more than once per 24h on a plain tick.
  // Gated by the same master `reminders.enabled` switch as stop-nudges — turning
  // reminders OFF silences every notification (stop-nudge + custom). Note reminders
  // (the retired Notes page) no longer fire: Desk items notify as Briefing items do.
  // Every device notifies: what THIS device already sent lives in its own
  // <dataDir>/reminders-fired.json (lib/reminders-fired.ts), never in the
  // shared reminder doc, which the daemon does not write.
  let fired = readFired(DATA_DIR);
  const pruned = pruneFired(fired, new Set(reminders.map((r) => r.uid)));
  let firedChanged = pruned.changed;
  fired = pruned.map;
  const due: Array<{ r: ReminderDoc; subtitle: string }> = [];
  {
    for (const r of reminders) {
      if (r.kind !== 'custom' || r.cleared || r.done || !r.dueAt) continue;
      // The card's project's reminders switch (lib/projectsettings.ts).
      if (!reminderSettings(r.projectId).enabled) continue;
      // Paused card → silence its custom reminder too.
      if (reminderPaused(r)) continue;
      // First fire, or a day has passed since the last, or we woke / just started.
      if (!shouldFire(r, fired, now, { wake, startup })) continue;
      const subtitle = withProject(r.projectId, unitTitle(r.unitId, r.projectId) ?? r.unitId ?? 'reminder');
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

// ── the followed projects: load, drop, store rows ───────────────────────────
function ctxById(id: string | null | undefined): ProjectContext | null {
  return (id && contexts.find((c) => c.id === id)) || null;
}

/** cwd → the followed project it is in (null: none); emptied when the followed projects change. */
const cwdProject = new Map<string, string | null>();
/** The followed project a live session's folder is in, cached per folder (one git call each). */
function projectOfCwd(cwd: string): string | null {
  if (!cwdProject.has(cwd)) cwdProject.set(cwd, isInProject(cwd, contexts));
  return cwdProject.get(cwd) ?? null;
}

/** cwd → the main checkout of its followed project (null: none); emptied with cwdProject. */
const cwdRoot = new Map<string, string | null>();
function rootOfCwd(cwd: string): string | null {
  if (!cwdRoot.has(cwd)) {
    const c = ctxById(projectOfCwd(cwd));
    // A worktree sits outside its checkout: the root whose git dir it shares (one git call per folder, cached).
    const cd = c && c.roots.length > 1 && !c.roots.some((r) => sameOrUnder(cwd, r.root)) ? commonDir(cwd) : null;
    cwdRoot.set(cwd, c ? (c.roots.find((r) => sameOrUnder(cwd, r.root)) ?? c.roots.find((r) => cd !== null && r.commonDir === cd) ?? c.roots[0])?.root ?? null : null);
  }
  return cwdRoot.get(cwd) ?? null;
}

/** `id` when it is a project this Mac follows now, else null. */
function followedId(id: string | null | undefined): string | null {
  return ctxById(id) ? id! : null;
}

/** A notice's label, with the project's name in front when this Mac follows several ("karmasuite · KAR-123"). */
function withProject(projectId: string | null | undefined, label: string): string {
  const c = contexts.length > 1 ? ctxById(projectId) : null;
  return c ? `${c.name} · ${label}` : label;
}

function writeTrackedQuiet(): void {
  try {
    writeTracked(DATA_DIR, contexts);
  } catch (e) {
    log('projects: tracked.json not written', (e as Error)?.message);
  }
}

/** The reload running now (one at a time), and whether another was asked for meanwhile. */
let reloading: Promise<void> | null = null;
let reloadAgain = false;

/**
 * (Re)load the followed projects when the registry file changed (`force`:
 * always). When `keel project list` can't be read, the last contexts stay, the
 * problem goes to the Errors page (`job:projects-list`), and it is tried again
 * in 5 minutes (30 s while none was ever read) or when the file changes. `keel project` runs without blocking
 * (lib/projects.ts loadContextsAsync), and never twice at once: a forced
 * reload asked for while one runs runs once more after it.
 */
function reloadContexts(force = false): Promise<void> {
  if (reloading) {
    if (force) reloadAgain = true;
    return reloading;
  }
  reloading = (async () => {
    try {
      await reloadContextsOnce(force);
      while (reloadAgain) {
        reloadAgain = false;
        await reloadContextsOnce(true);
      }
    } finally {
      reloading = null;
    }
  })();
  return reloading;
}

async function reloadContextsOnce(force: boolean): Promise<void> {
  const stamp = `${registryStamp(REGISTRY_FILE)}|${registryStamp(INSTALLED_PLUGINS_FILE)}`;
  const retry = registryFailedAt > 0 && Date.now() - registryFailedAt >= registryRetryMs(contextsLoaded);
  if (!force && !retry && stamp === registrySeen) return;
  registrySeen = stamp;
  let next: ProjectContext[];
  try {
    next = await loadContextsAsync();
  } catch (e) {
    // The last contexts stay (none at start: no cards, everything else runs); tried again in registryRetryMs or on a change.
    if (!registryFailedAt || contextsLoaded) log('projects: the followed projects could not be read, keeping the last ones (tried again on its own):', (e as Error)?.message);
    registryFailedAt = Date.now();
    problem('job:projects-list', 'Followed projects (keel project list)', (e as Error)?.message ?? String(e));
    if (!contextsLoaded) {
      try {
        keepTracked(DATA_DIR);
      } catch (err) {
        log('projects: tracked.json not written', (err as Error)?.message);
      }
    }
    return;
  }
  registryFailedAt = 0;
  problemSolved('job:projects-list');
  const firstLoad = !contextsLoaded;
  contextsLoaded = true;
  for (const c of next) c.workflowUser = deriveWorkflowUser(c.roots[0].root);
  const d = diffContexts(contexts, next);
  contexts = next;
  pluginJobs?.reload();
  profileSync?.request('file'); // projects.json changed (or its projects did): its profiles and settings are looked at again
  // A prefix set with `keel project prefix` changes no other part of a context: look at it before the early returns below.
  void syncUnitPrefixes().catch((e) => log('projects: unit prefixes not checked', (e as Error)?.message));
  cwdProject.clear();
  cwdRoot.clear();
  refreshWorktrees();
  writeTrackedQuiet();
  const describe = (c: ProjectContext): string => `${c.name} (${c.id}${c.linear ? ', Linear' : ''}${c.backup ? '' : ', no backup'})`;
  if (firstLoad) log(`projects: following ${contexts.length ? contexts.map(describe).join(', ') : 'none (keel project add, in a project folder)'}`);
  // At startup the backfill that follows reads everything; nothing more to do here.
  if (!clock) {
    syncInboxReader();
    return;
  }
  if (!d.added.length && !d.removed.length && !d.changed.length) return;
  if (!firstLoad) {
    log(
      `projects: ${[
        ...d.added.map((id) => `now following ${describe(ctxById(id)!)}`),
        ...d.removed.map((id) => `no longer following ${id}`),
        ...d.changed.map((id) => `${describe(ctxById(id)!)} changed`),
      ].join('; ')}`,
    );
  }
  for (const id of d.removed) dropProject(id);
  // A session file decided "in no project" may be in a project followed now;
  // one decided under a project not followed now (realigned to the store's id,
  // or dropped) is decided again. Both are read once more, so they reach their cards.
  const undecided = [
    ...(d.added.length || d.changed.length ? checkpoints.forgetOutsiders() : []),
    ...checkpoints.forgetUnfollowed(new Set(contexts.map((c) => c.id))),
  ];
  // Only files in folders already watched: a new folder is read whole by the rescan below.
  const reread = undecided.filter((p) => watchedDirs.has(dirname(p)) && existsSync(p));
  syncInboxReader();
  lastDeviceSig = null; // devices/{self}.projects
  rescanWorktreesNow?.(); // watch the new session dirs, read them once
  if (reread.length) {
    void ingestFiles(reread)
      .then((n) => n && log(`sessions: ${n} read again under the projects followed now`))
      .catch((e) => log('sessions: not read again', (e as Error)?.message));
  }
  clock?.kick('stateYaml', Date.now());
  scheduleProjectRecompute();
  void ensureProjectRows().catch((e) => log('projects: rows not checked', (e as Error)?.message));
}

/** A project dropped from the list (removed, board switch off, root gone): stop following it. Its rows stay in the store. */
function dropProject(id: string): void {
  let n = 0;
  for (const [path, u] of units) {
    if (u.projectId !== id) continue;
    units.delete(path);
    stateMtimes.delete(path);
    n++;
  }
  for (const [uid, u] of lastJoined) if (u.projectId === id) lastJoined.delete(uid);
  // Its sessions: the in-memory docs and accumulators (rebuilt from the file if
  // it is followed again), stop-nudges, overlays waiting for them.
  const sids = new Set<string>();
  for (const [sid, pid] of sessionProject) if (pid === id) sids.add(sid);
  for (const [sid, doc] of sessionDocs) if (doc.projectId === id) sids.add(sid);
  for (const sid of sids) {
    // The same folder in a project followed now (the id realigned to the
    // store's): kept and re-tagged now, in memory (the cards' join, peers,
    // backups read it) and in the store on its next write, which is scheduled
    // here rather than left until the file grows again (review round 25 L4).
    const cwd = accs.get(sid)?.cwd;
    const now = cwd ? projectOfCwd(cwd) : null;
    if (now) {
      sessionProject.set(sid, now);
      const doc = sessionDocs.get(sid);
      if (doc && doc.projectId !== now) sessionDocs.set(sid, { ...doc, projectId: now });
      scheduleSessionUpsert(sid);
      continue;
    }
    sessionProject.delete(sid);
    sessionDocs.delete(sid);
    accs.delete(sid);
    stopState.delete(sid);
    pendingOverlays.delete(sid);
    const t = sessionTimers.get(sid);
    if (t) clearTimeout(t);
    sessionTimers.delete(sid);
  }
  // Its cards' per-uid facts (`<id>~<unit>`): Linear, Refresh, the write gate, the foreign and paused sets.
  const mine = (uid: string): boolean => splitUid(uid).projectId === id;
  for (const m of [linearLive, cardRefresh, lastUnitSig] as Array<Map<string, unknown>>) for (const uid of [...m.keys()]) if (mine(uid)) m.delete(uid);
  for (const uid of [...foreignBefore]) if (mine(uid)) foreignBefore.delete(uid);
  for (const uid of [...pausedUids]) if (mine(uid)) pausedUids.delete(uid);
  backupLastAttemptDay.delete(id);
  boardTickets.delete(id);
  confirmedProjects.delete(id);
  problemSolved(`job:linear:${id}`, true);
  problemSolved(`job:backup:${id}`, true);
  log(`projects: ${id} is no longer followed: its cards (${n} state.yaml cop${n === 1 ? 'y' : 'ies'} here) stay in the store, unwritten from now on`);
}

/** The store's project rows apply: device mode, and a store on the data format with projects. */
function projectRowsApply(): boolean {
  return deviceMode && (sharedSettings?.schemaVersion ?? 0) >= PROJECT_MOVE_SCHEMA;
}

/**
 * May this daemon write rows under `projectId`? Followed; meta/settings read
 * once in this run (M2); this device not read-only, on any store (behind on the
 * data format, or waiting for the project move: the PocketBase provider and the
 * outbox drop such writes too); and (where rows apply) its store row confirmed.
 */
function mayWriteProject(projectId: string | null | undefined): boolean {
  const id = followedId(projectId);
  return mayWriteProjectRows({
    followed: !!id,
    settingsRead,
    readOnly: versionStatus.readOnly,
    rowsApply: projectRowsApply(),
    confirmed: !!id && confirmedProjects.has(id),
  });
}

/** The project's row is there under its id: what waited for it is written now (its sessions; its cards on the recompute). */
function confirmProject(id: string): void {
  if (confirmedProjects.has(id)) return;
  confirmedProjects.add(id);
  const docs = [...sessionDocs.values()].filter((d) => d.projectId === id);
  if (docs.length) writer.upsertMany(id, docs).catch((e) => log('projects: sessions not written', (e as Error)?.message));
  scheduleProjectRecompute();
}

/** `keel project <args>` in `cwd` through the login shell; its error's last lines when it fails. */
function runKsProject(args: string[], cwd: string): { ok: true } | { ok: false; error: string } {
  const bin = findKsProject();
  if (!bin) return { ok: false, error: "the keel plugin's scripts/keel-project was not found" };
  const r = spawnSync('/bin/zsh', ['-c', `${LOGIN_PRELUDE} exec "$0" "$@"`, bin, ...args], { cwd, encoding: 'utf8', timeout: 30_000, env: childEnv() });
  if (r.status === 0) return { ok: true };
  const text = `${r.stderr ?? ''}${r.stdout ?? ''}`.trim() || r.error?.message || `exit ${r.status ?? 'signal'}`;
  return { ok: false, error: text.split('\n').slice(-2).join(' ') };
}

let ensuringRows = false;
/**
 * D2, for each followed project whose row is not confirmed yet, with the store
 * on the data format with projects and writable: its `projects/<id>` row is
 * there → confirmed; else a row sharing a git remote under another id → this
 * Mac takes the store's id (`keel project reid <local> <store's>`, the keel
 * plugin's; it failing is a problem `job:project-reid:<local>` and the project
 * stays unwritten); else the row is created (name, the first free colour,
 * remotes). Rows come from the `projects` listener (Firestore) or one read
 * (PocketBase); never on a timer of its own.
 */
async function ensureProjectRows(): Promise<void> {
  if (ensuringRows || !projectRowsApply() || versionStatus.readOnly) return;
  const pending = contexts.filter((c) => !confirmedProjects.has(c.id));
  if (pending.length === 0) return;
  ensuringRows = true;
  let realigned = false;
  try {
    let rows: ProjectDoc[];
    if (live) {
      const got = live.projects.get();
      if (!got) return; // the listener has not delivered yet: its first snapshot calls this again
      rows = got;
    } else rows = await devicesStore.getProjects();
    const used = rows.map((r) => r.colour).filter((c): c is string => typeof c === 'string');
    for (const c of pending) {
      if (rows.some((r) => r.uid === c.id)) {
        confirmProject(c.id);
        continue;
      }
      const match = rowsSharingRemote(rows, c.remotes)
        .filter((r) => r.uid !== c.id)
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0];
      if (match) {
        const key = `job:project-reid:${c.id}`;
        const out = runKsProject(['reid', c.id, match.uid], c.roots[0].root);
        if (out.ok) {
          log(`projects: ${c.name}: this Mac's id ${c.id} is now the store's ${match.uid} (keel project reid)`);
          problemSolved(key);
          realigned = true;
        } else {
          problem(key, `Project id realign (${c.name})`, `keel project reid ${c.id} ${match.uid} failed: ${out.error}. The project is not written to the store until it works`);
        }
        continue;
      }
      const doc: ProjectDoc = {
        uid: c.id,
        name: c.name,
        colour: pickColour(used),
        remotes: c.remotes,
        createdAt: nowIso(),
        createdBy: SELF.deviceId,
        // The unit-id prefix this Mac's registry holds (keel project prefix), if any.
        ...(c.unitPrefix ? { unitPrefix: c.unitPrefix } : {}),
      };
      const created = await devicesStore.createProjectIfAbsent(doc);
      used.push(doc.colour);
      log(created ? `projects: created projects/${c.id} (${c.name}, ${doc.colour})` : `projects: projects/${c.id} is already there`);
      confirmProject(c.id);
    }
  } finally {
    ensuringRows = false;
  }
  void syncUnitPrefixes().catch((e) => log('projects: unit prefixes not checked', (e as Error)?.message));
  // The registry now holds the store's id: load the contexts again (the next tick would too).
  if (realigned) void reloadContexts(true).catch((e) => log('projects: reload after the realign failed', (e as Error)?.message));
}

let publishingSources = false;
/**
 * Each followed project's profile `sources` (keel's scripts/project-context run
 * in its checkout) onto `projects/<id>.sources`, only where the row differs, and
 * by the project's master device (sourcesToPublish).
 * Same gate as the other project-row writes; the rows come from the `projects`
 * listener (Firestore) or one read (PocketBase), never a timed Firestore read.
 */
async function publishProjectSources(): Promise<void> {
  if (publishingSources || !projectRowsApply() || !settingsRead || versionStatus.readOnly || contexts.length === 0) return;
  publishingSources = true;
  try {
    const rows = live ? live.projects.get() : await devicesStore.getProjects();
    if (!rows) return;
    if (!live) pbProjectRows = rows;
    const run = defaultProjectContextRunnerAsync();
    const found = new Map<string, string[]>();
    for (const c of contexts) {
      if (!mayWriteProject(c.id)) continue;
      const root = c.roots.find((r) => existsSync(r.root))?.root;
      if (!root) continue;
      const out = parseProjectContext(await run(root));
      if (out?.listed) {
        found.set(c.id, out.sources);
        foundSources.set(c.id, out.sources);
      }
    }
    for (const m of sourcesToPublish(rows, found, SELF.deviceId, (id) => sharedSettings?.masters?.[id]?.deviceId)) {
      await devicesStore.setProjectSources(m.id, m.sources);
      log(`projects: ${m.id}: sources ${m.sources.join(', ') || '(none)'} put on the row`);
    }
  } finally {
    publishingSources = false;
  }
}

let publishingPlugins = false;
/** The signature of the `devices/<self>.projectPlugins` map this daemon last wrote ('' before its first write). */
let projectPluginsWritten = '';
/**
 * Each followed project's switched-on Keel plugins (its shared list as this Mac applied it,
 * lib/plugin-jobs.ts) onto THIS device's record, `devices/<self>.projectPlugins`
 * (`{ <projectId>: [names] }`, replaced whole like `masters`), only when the map changed. One small JSON
 * file and no store read, so it runs on the plugin rediscovery's cadence. The list is what this Mac applied
 * (`keelPluginsApplied`, per Mac), so it belongs to the device, not to the project's shared row. The board shows a tab for each plugin that
 * has a page, from its own device's entry; other tools read it through `keel board devices --json`.
 */
async function publishProjectPlugins(): Promise<void> {
  if (publishingPlugins || !deviceWritesOpen() || contexts.length === 0) return;
  publishingPlugins = true;
  try {
    await publishApps();
    const loc = pluginLocations();
    const found = new Map<string, string[]>();
    for (const c of contexts) {
      const root = c.roots.find((r) => existsSync(r.root))?.root;
      if (!root) continue;
      found.set(c.id, [...new Set(enabledPluginKeys(root, loc).map((k) => k.slice(0, k.indexOf('@'))))]);
    }
    const { map, sig } = projectPluginsMap(found);
    if (sig === projectPluginsWritten) return;
    await devicesStore.mergeDevice(SELF.deviceId, { projectPlugins: map }, { replace: ['projectPlugins'] });
    projectPluginsWritten = sig;
    log(`devices: plugins per project put on this device's record: ${Object.entries(map).map(([id, p]) => `${id}: ${p.join(', ') || '(none)'}`).join('; ') || '(none)'}`);
  } finally {
    publishingPlugins = false;
  }
}

let readingPluginStatus = false;
/** The files' state at the last look, and when the next one is due whatever they say. */
let pluginStatusFiles = '';
let pluginStatusFullAt = 0;
/** This keel has no `keel setup sync --status` (an older one): not asked again until the daemon restarts. */
let pluginStatusMissing = false;
/** What this daemon last wrote to `devices/<self>.pluginStatus`, without its time. */
let pluginStatusWritten: { sig: string; doc: Omit<PluginStatusDoc, 'at'> } | null = null;
/**
 * What Claude Code and Codex on this Mac have of each project's plugins, from `keel setup sync --status`,
 * onto THIS device's record, replaced whole and only when it changed. For Settings → Plugins on every
 * Mac's board; nothing reads it to decide an install.
 */
async function publishPluginStatus(): Promise<void> {
  if (tryMode() || readingPluginStatus || pluginStatusMissing || pluginSyncRunning || !deviceWritesOpen() || contexts.length === 0) return;
  const now = Date.now();
  const files = statusFilesSig({
    claudeDir: process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
    codexDir: process.env.CODEX_HOME || join(homedir(), '.codex'),
    configDir: dirname(REGISTRY_FILE),
    attempts: join(pluginDir('keel', 'data'), 'plugin-sync.json'),
    roots: contexts.flatMap((c) => c.roots.map((r) => r.root)),
  });
  if (files === pluginStatusFiles && now < pluginStatusFullAt) return;
  readingPluginStatus = true;
  try {
    pluginStatusFiles = files;
    pluginStatusFullAt = now + PLUGIN_SYNC_FULL_MS;
    const r = await execCommandStep({ kind: 'keel', name: 'keel-setup', args: ['sync', '--status', '--json'], cwd: homedir() });
    if (r.code === 2) {
      pluginStatusMissing = true;
      log('plugins: this keel has no `keel setup sync --status` (an older keel): Settings shows no plugin status of this Mac until it updates');
      return;
    }
    const read = r.code === 0 ? parsePluginStatus(r.output) : null;
    const why = read ? undefined : (safeLine(r.output.trim().split('\n').pop()) ?? `exit ${r.code ?? 'by a signal'}`);
    // A look that failed keeps what was known, and says so: another Mac must not take it for the state now.
    const doc = read ?? { ...(pluginStatusWritten?.doc ?? { apps: [], projects: {} }), error: why };
    const sig = JSON.stringify(doc);
    if (sig !== pluginStatusWritten?.sig) {
      await devicesStore.mergeDevice(SELF.deviceId, { pluginStatus: { at: nowIso(), ...doc } }, { replace: ['pluginStatus'] });
      pluginStatusWritten = { sig, doc };
      log("plugins: this Mac's plugin status put on its record (Settings → Plugins)");
    }
    if (!read) throw new Error(`keel setup sync --status: ${why}`);
  } catch (e) {
    pluginStatusFiles = ''; // asked again at the next minute
    throw e;
  } finally {
    readingPluginStatus = false;
  }
}

let addingPlugins = false;
/**
 * keel-messaging and keel-tasks onto the shared list of each project that needs them (messagingDue, tasksDue).
 * From the daemon's own files, no store read; the list then travels and is applied like any other edit. Every
 * Mac may do it: the result is the same. A failure is the job's problem and is tried again.
 */
async function autoPluginsTick(): Promise<void> {
  if (tryMode() || addingPlugins || !deviceWritesOpen()) return;
  const [registry, devices] = [readJsonFile(REGISTRY_FILE), readDevicesCache(DATA_DIR)?.devices ?? []];
  const due = [
    ...messagingDue(registry, devices).map((p) => ({ ...p, key: MESSAGING_KEY, now: 'its sessions can now message each other' })),
    ...tasksDue(registry, devices).map((p) => ({ ...p, key: TASKS_KEY, now: 'Codex now keeps a task list that lasts through a restart' })),
  ];
  if (!due.length) return;
  addingPlugins = true;
  try {
    const failed: string[] = [];
    for (const p of due) {
      const plugin = p.key.replace(/@.*$/, '');
      const r = await defaultKsProjectRun()(['plugins', 'add', p.key, '--project', p.id], homedir());
      if (r.code !== 0) {
        failed.push(`${plugin} in ${p.name}: ${(r.error ?? r.stderr.trim()) || `exit ${r.code}`}`);
        continue;
      }
      log(`plugins: ${plugin} put on the shared list of ${p.name}: ${p.why}`);
      notify(`keel-board-${plugin.replace(/^keel-/, '')}-${p.id}`, `${plugin} is on in ${p.name}`, `Because ${p.why}: ${p.now}. Restart open Codex sessions there.`);
    }
    if (failed.length) throw new Error(`not switched on: ${failed.join('; ')}`);
  } finally {
    addingPlugins = false;
  }
}

/** What this daemon last wrote to `devices/<self>.apps` ('' before its first write). */
let appsWritten = '';
/** The apps this Mac has (keel's lib/apps.mjs, the one answer) onto its record: what Settings → Master offers. Written only when they changed. */
async function publishApps(): Promise<void> {
  const scripts = ksScriptsDir();
  if (!scripts) return;
  const out = await new Promise<string | null>((done) =>
    execFile(process.execPath, [join(scripts, 'lib', 'apps.mjs'), 'present'], { env: childEnv(), timeout: 10_000 }, (e, stdout) => done(e ? null : stdout)),
  );
  if (out === null) return;
  const apps = out.split('\n').filter(Boolean);
  if (apps.join() === appsWritten) return;
  await devicesStore.mergeDevice(SELF.deviceId, { apps }, { replace: ['apps'] });
  appsWritten = apps.join();
}

let syncingPrefixes = false;
const prefixLogged = new Set<string>();
/**
 * The unit ids' shared facts on each project's `projects/<id>` row
 * (lib/unit-prefix-sync.ts): a prefix that reached only this Mac's registry is
 * put on the row; a row whose prefix differs (changed on another Mac) wins and
 * this Mac's registry takes it (`keel project prefix <P> --from-store`, the keel
 * plugin's: the registry is its file); the row's counter is raised to 1 + the
 * highest `<PREFIX>-<n>` seen among the project's cards and unit folders. Runs
 * on every `projects` snapshot, after the rows are confirmed, when the registry
 * is read again, and when the highest unit number seen changes.
 */
async function syncUnitPrefixes(): Promise<void> {
  if (syncingPrefixes || !projectRowsApply() || versionStatus.readOnly || contexts.length === 0) return;
  syncingPrefixes = true;
  let adopted = false;
  try {
    const rows = live ? live.projects.get() : await devicesStore.getProjects();
    if (!rows) return;
    await syncUnitPrefixRows(contexts, rows, {
      store: devicesStore,
      mayWrite: mayWriteProject,
      log,
      problem,
      problemSolved,
      logged: prefixLogged,
      adopt: (c, prefix) => {
        const root = c.roots.find((r) => existsSync(r.root))?.root ?? c.roots[0]?.root ?? homedir();
        const out = runKsProject(['prefix', prefix, '--project', c.id, '--from-store'], root);
        if (out.ok) {
          // In memory now; the registry reload that follows confirms it.
          c.unitPrefix = prefix;
          adopted = true;
        }
        return out;
      },
      unitNames,
    });
    unitNamesSig = unitNamesSignature();
  } finally {
    syncingPrefixes = false;
  }
  if (adopted) void reloadContexts(true).catch((e) => log('projects: reload after the prefix change failed', (e as Error)?.message));
}

/**
 * The unit ids this Mac sees for a project: its cards (this device's, from
 * every state.yaml read; another device's, from the foreign-cards listener) and
 * the folders under each checkout's workflow/<user>/units/.
 */
function unitNames(projectId: string): string[] {
  const out = new Set<string>();
  for (const u of units.values()) if (u.projectId === projectId && u.identifier) out.add(u.identifier);
  for (const f of live?.foreignCards.get() ?? []) {
    const { projectId: p, unit } = splitUid(f.uid);
    if (p === projectId) out.add(unit);
  }
  const ctx = ctxById(projectId);
  if (ctx) {
    for (const root of workflowRoots(ctx)) {
      try {
        for (const name of readdirSync(join(root, 'units'))) out.add(name);
      } catch {
        /* no units folder there */
      }
    }
  }
  return [...out];
}

/** What the last prefix pass saw (each project's highest-looking unit ids), so a recompute calls it again only on a change. */
let unitNamesSig = '';
function unitNamesSignature(): string {
  return contexts.map((c) => `${c.id}:${c.unitPrefix ?? ''}:${unitNames(c.id).filter((n) => /-\d+$/.test(n)).sort().join(',')}`).join('|');
}
/** After a recompute or a foreign-cards change: a new unit number (or prefix) seen → the prefix pass again. */
function maybeSyncUnitCounters(): void {
  if (!projectRowsApply() || versionStatus.readOnly || syncingPrefixes) return;
  if (unitNamesSignature() === unitNamesSig) return;
  void syncUnitPrefixes().catch((e) => log('projects: unit prefixes not checked', (e as Error)?.message));
}

// ── backfill ────────────────────────────────────────────────────────────────
/** Each context's current worktrees (`git worktree list` per root; the main checkout is one), and their union. */
function refreshWorktrees(): void {
  for (const c of contexts) {
    c.worktreePaths = [...new Set(c.roots.flatMap((r) => listWorktrees(r.root).map((w) => w.path)))];
  }
  knownWorktrees = [...new Set(contexts.flatMap((c) => c.worktreePaths))];
}

/** The ~/.claude/projects dirs of every followed project's worktrees (refreshing the worktree lists first). */
function enumerateProjectDirs(): string[] {
  refreshWorktrees();
  const dirs = new Set<string>();
  for (const w of knownWorktrees) {
    const d = join(CLAUDE_PROJECTS_DIR, encodeProjectDir(w));
    if (existsSync(d)) dirs.add(d);
  }
  return [...dirs];
}

/** Read every session file in `dirs` from the start (rebuilding the in-memory docs), then write each followed project's sessions in batches. */
async function ingestDirs(dirs: string[]): Promise<number> {
  const paths: string[] = [];
  for (const dir of dirs) {
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of files) paths.push(join(dir, f));
  }
  return ingestFiles(paths);
}

/** Read these session files (rebuilding a missing in-memory doc), then write each followed project's sessions in batches. */
async function ingestFiles(paths: string[]): Promise<number> {
  const batch = new Map<string, SessionDoc[]>();
  let n = 0;
  for (const path of paths) {
    const projectId = ingestSessionFile(path, true); // rebuild in-memory docs
    if (!projectId) continue;
    const acc = accs.get(sessionIdFromPath(path));
    if (!acc) continue;
    batch.set(projectId, [...(batch.get(projectId) ?? []), snapshot(acc, projectId)]);
    n++;
  }
  checkpoints.flush();
  for (const [projectId, docs] of batch) {
    if (mayWriteProject(projectId)) await writer.upsertMany(projectId, docs);
  }
  return n;
}

async function backfill(): Promise<void> {
  const dirs = enumerateProjectDirs();
  log(`backfill: ${dirs.length} in-project session dir(s) over ${contexts.length} project(s)`);
  const n = await ingestDirs(dirs);
  log(`backfill: ${n} session(s) ingested`);

  // workflow state.yaml backfill — across every project's main checkout AND every worktree
  scanAllStateYaml();
  // Before the first cards are written: without them each restart would take the Codex
  // sessions, and their Inbox questions, off the cards until the next tick.
  codexProcs = readCodexProcesses();
  rescanCodexDocs();
  await recomputeProject();
}

/** Workflow roots to scan for one project: its main checkouts plus each
 * worktree. Each worktree carries its own copy of workflow/** (gitignored;
 * create-worktree copies the main checkout's in), so a ticket's real progress
 * lives in ITS worktree, not the main checkout (which is often a stale stub). */
function workflowRoots(ctx: ProjectContext): string[] {
  const user = workflowUserOf(ctx);
  const roots = new Set<string>(ctx.roots.map((r) => workflowDir(r.root, user)));
  for (const wt of ctx.worktreePaths) roots.add(workflowDir(wt, user));
  return [...roots];
}

function scanAllStateYaml(): void {
  for (const ctx of contexts) for (const root of workflowRoots(ctx)) scanStateYaml(root, ctx);
  const worktrees = new Set(knownWorktrees);
  if (taskLists.scan([...units.values()].filter((u) => u.worktreeDir && worktrees.has(realpathOr(u.worktreeDir))))) scheduleProjectRecompute();
}

/**
 * The project's workflow/<user> folder name, worked out again while it is
 * still unknown: a project added before its first unit has no workflow/ folder
 * yet, and the name taken at load ('unknown') would hide every unit started
 * later (the old one-project code derived it on every scan).
 */
function workflowUserOf(ctx: ProjectContext): string {
  if (!ctx.workflowUser || ctx.workflowUser === 'unknown') ctx.workflowUser = deriveWorkflowUser(ctx.roots[0].root);
  return ctx.workflowUser;
}

/** The project's workflow/<user> folder name: the workflow_user option, else the first folder under its first root's workflow/. */
function deriveWorkflowUser(root: string): string {
  if (cfg.workflowUser) return cfg.workflowUser;
  // best-effort: first segment under workflow/ that exists
  const wfBase = join(root, 'workflow');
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

function scanStateYaml(root: string, ctx: ProjectContext): void {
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
        ingestStateYaml(p, s.mtimeMs, ctx);
      }
    }
  }
}

// Shared memory moved out of keel-board (keel-board 0.25.0): it is two jobs of the
// project's own plugin now (ks-karmasuite's memory-push / memory-pull, run by the
// plugin job runner below). devices/<id>.memoryHead stays in the store, unused.

// ── plugin jobs (lib/plugin-jobs.ts, docs/project-layers.md "Daemon jobs") ───
// The jobs plugins declare in keel-plugin.json, for each followed project where
// the plugin is switched on. Driven from the 15 s clock (`pluginJobs`), the
// devices listener (the `peer` trigger), a full wake and the board's Run now.
function startPluginJobs(): void {
  if (!GATES.jobs) return;
  // One listener per plugin collection some armed `record` job follows (this Mac's records only), kept in the
  // mirror like the others: backoff, quiet while the Mac sleeps, shown on the Processes page.
  const recordFeeds = new RecordFeeds({ mirror, store: devicesStore, deviceId: SELF.deviceId, log, onRecords: (p, c, r) => pluginJobs?.onRecords(p, c, r) });
  pluginJobs = new PluginJobRunner({
    feeds: (wanted) => recordFeeds.sync(wanted),
    paused: () => mirror.isPaused(),
    dataDir: DATA_DIR,
    log,
    followed: () => contexts.map((c) => ({ id: c.id, name: c.name, root: c.roots[0].root })),
    deviceId: SELF.deviceId,
    device: (projectId) => {
      const self = live?.devices.get()?.find((d) => d.deviceId === SELF.deviceId);
      return { label: self?.label || self?.name || SELF.defaultName, isMaster: isMasterDevice(sharedSettings, projectId, SELF.deviceId) };
    },
    canPublish: deviceWritesOpen,
    publishSignal: (key, value) => devicesStore.mergeDevice(SELF.deviceId, { jobSignals: { [key]: value } }),
    problem: (key, title, message) => problem(key, title, message),
    problemSolved: (key) => problemSolved(key),
    changed: daemonStatusSoon,
    // `requires` keel-board: the code this daemon runs (an install fetched but not yet restarted does not count).
    pluginVersion: (name) => (name === 'keel-board' ? BUILD.version : undefined),
  });
  // The first discovery now, so the open problems of these jobs are not closed as dead below.
  pluginJobs.reload();
  const n = pluginJobs.status().length;
  if (n) log(`jobs: ${n} plugin job(s) found in the followed projects`);
}

// ── profile sync (lib/profile-sync.ts, docs/project-layers-contract.md section 7) ──
// Each followed project's profile and settings between its projects.json entry and the store.
// Triggers: the projects listener (when a profile or the row list changed), the settings listener
// (when projectSettings changed), a change to projects.json (watched, and the registry stamp on the
// 15 s clock), the start, a full wake. Every write to projects.json goes through `keel project
// sync-write`; the daemon only reads the file.
let lastProfileRowsSig: string | null = null;
let lastProjectSettingsSig: string | null = null;

function onProjectRows(rows: ProjectDoc[]): void {
  const sig = JSON.stringify(rows.map((r) => [r.uid, r.profile ?? null, r.profileUpdatedAt ?? null, r.profileUpdatedBy ?? null]));
  if (sig === lastProfileRowsSig) return;
  lastProfileRowsSig = sig;
  profileSync?.request('projects');
}

function onProjectSettings(settings: SettingsDoc): void {
  const sig = JSON.stringify(settings.projectSettings ?? null);
  if (sig === lastProjectSettingsSig) return;
  lastProjectSettingsSig = sig;
  profileSync?.request('settings');
}

function startProfileSync(): void {
  if (tryMode()) return; // try mode must never write the real projects.json
  const deviceLabel = (id: string): string => {
    const d = live?.devices.get()?.find((x) => x.deviceId === id);
    return d?.label || d?.name || id.slice(0, 8);
  };
  profileSync = new ProfileSync({
    dataDir: DATA_DIR,
    registryFile: REGISTRY_FILE,
    deviceId: SELF.deviceId,
    store: devicesStore,
    followed: () => contexts.map((c) => ({ id: c.id, name: c.name, root: c.roots[0].root })),
    rows: async () => {
      if (!contextsLoaded) return null; // which projects this Mac follows is not known yet: a pass would list them as not followed
      if (live) return live.projects.live() ? (live.projects.get() ?? null) : null;
      return devicesStore.getProjects(); // PocketBase: a local server, read on a trigger only
    },
    settings: () => (settingsRead ? sharedSettings : null),
    mayWrite: mayWriteProject,
    mayWriteSettings: deviceWritesOpen,
    paused: () => mirror.isPaused(),
    ks: defaultKsProjectRun(),
    deviceLabel,
    problem: (key, title, message) => problem(key, title, message),
    problemSolved: (key) => problemSolved(key),
    notice: (key, title, message) => {
      try {
        recordError(DATA_DIR, { key, title, message });
        openProblems.add(key);
      } catch (e) {
        log('errors: errors.json not written', (e as Error)?.message);
      }
      notify(`keel-board-${key}`, title, message);
    },
    resolveNotice: (key) => {
      if (!openProblems.has(key)) return;
      openProblems.delete(key);
      try {
        resolveError(DATA_DIR, key);
      } catch (e) {
        log('errors: errors.json not written', (e as Error)?.message);
      }
    },
    log,
  });
  profileSync.startWatch();
  profileSync.request('start');
}

/** The board's Run now (an event in events.jsonl): a recent one only, so a press made while the daemon was down does not run later. */
function runJobEvent(ev: Record<string, unknown>): void {
  const job = typeof ev.job === 'string' ? ev.job : '';
  const projectId = typeof ev.projectId === 'string' ? ev.projectId : '';
  const at = typeof ev.ts === 'string' ? Date.parse(ev.ts) : NaN;
  if (!job || !projectId || !(Date.now() - at < 2 * 60_000)) return;
  const r = pluginJobs?.runNow(job, projectId);
  if (!r?.ok) log(`jobs: Run now ${job} (${projectId}) refused: ${r?.error ?? 'plugin jobs are off'}`);
}

// ── watchers ────────────────────────────────────────────────────────────────
function startWatchers(): void {
  const usePoll = process.env.KEEL_BOARD_POLL === '1';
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
    if (cp && cp.projectId && mayWriteProject(cp.projectId)) writer.markArchived(cp.projectId, cp.sessionId).catch(() => {});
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

  // keel's records of the Codex sessions: a start, a turn, a wait and its end show at once,
  // not at the next tick. (The folder is made here: a watch on a missing one sees nothing.)
  try {
    mkdirSync(codexSessionsDir(), { recursive: true });
    const codexWatcher = chokidar.watch(codexSessionsDir(), { ignoreInitial: true, usePolling: usePoll, depth: 0 });
    let codexTimer: NodeJS.Timeout | null = null;
    codexWatcher.on('all', (_event, p) => {
      if (codexTimer || !/\.(live|wait)\.json$/.test(p)) return;
      codexTimer = setTimeout(() => {
        codexTimer = null;
        rescanLiveSessions();
      }, 500);
    });
    codexWatcher.on('error', (e) => log('codex sessions watcher error (continuing):', (e as Error)?.message));
  } catch (e) {
    log('codex sessions: not watched, read every tick only', (e as Error)?.message);
  }

  // The board's "Start master" drops master/<project>/start-request.json: act
  // on it now, not at the master job's next 60 s tick. The job itself reads and
  // removes the file, so a press caught here and by the tick is still one start.
  // depth 1: a project's own dir under master/ (a file straight in master/ is
  // an older release's, no longer read).
  try {
    mkdirSync(MASTER_ROOT, { recursive: true });
    const startWatcher = chokidar.watch(MASTER_ROOT, { ignoreInitial: true, usePolling: usePoll, depth: 1 });
    /** master/<project>/<file> → [project, file]; null for anything else. */
    const masterFile = (p: string): [string, string] | null => {
      const parts = relative(MASTER_ROOT, p).split(sep);
      return parts.length === 2 && parts[0] && parts[0] !== '..' ? [parts[0], parts[1]!] : null;
    };
    startWatcher.on('add', (p) => {
      const f = masterFile(p);
      if (f?.[1] === 'start-request.json') setTimeout(() => superviseMaster(f[0]), 250);
    });
    // The master's own files changed (a start, a pid filled in, a heartbeat):
    // publish its status now rather than at the next 15 s tick.
    const onMasterFile = (p: string): void => {
      const f = masterFile(p);
      if (f && (f[1] === 'session.json' || f[1] === 'heartbeat.json')) scheduleMasterPublish();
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
    // A project followed since the last scan: read its existing session files once (the watcher only sees new lines).
    const newDirs = fresh.filter((d) => !watchedDirs.has(d));
    for (const d of fresh) watchedDirs.add(d);
    if (newDirs.length) {
      void ingestDirs(newDirs)
        .then((n) => n && log(`sessions: ${n} read from ${newDirs.length} new session dir(s)`))
        .catch((e) => log('sessions: new dirs not read', (e as Error)?.message));
    }
    if (knownWorktrees.join('\n') !== before) {
      scheduleProjectRecompute();
      clock?.kick('stateYaml', Date.now());
    }
  };
  for (const d of dirs) watchedDirs.add(d);
  rescanWorktreesNow = rescanWorktrees;

  // Table order is also the order a card's Refresh runs the per-card forms
  // (runFor): worktrees, live Claude processes, state.yaml, then Linear.
  clock = scheduler(
    {
      // One `git worktree list`; per card it is the same call — whether the
      // card's worktree is still live is a property of the whole list. Every tick, so
      // a ticket started in Codex gets its card in about 15 s: no session file of
      // Codex's is watched that would show it sooner.
      worktrees: { every: TICK_MS, run: rescanWorktrees, runFor: rescanWorktrees },

      // Live Claude processes per card: a crashed session leaves its pid file
      // behind, so liveness is re-checked here, not only on watcher events.
      liveSessions: { every: TICK_MS, run: rescanLiveSessions, runFor: rescanLiveSessions },

      // A running session's subagents write to their own transcripts, which the
      // watcher never reads: republish the session when they moved on.
      subagents: { every: TICK_MS, run: subagentTick },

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
        runFor: (uid) => {
          const { projectId, unit } = splitUid(uid);
          const c = ctxById(projectId);
          return c?.linear && /^[A-Z]+-\d+$/.test(unit) ? readLinear(c, [unit]) : undefined;
        },
      },

      // Plannotator Inbox threads per card (lib/inbox): tails its project logs,
      // re-reads inbox.json for the address. One read covers every card, so a
      // card's Refresh runs the same read.
      inbox: { every: TICK_MS, run: pollInbox, runFor: pollInbox },

      // Briefing (docs/briefing.md): stage notices for the items, each master's
      // scheduled requests, and each master's supervisor. Nothing card-specific,
      // so a card's Refresh leaves them out.
      briefingNotices: { every: BRIEFING_TICK_MS, run: briefingNoticeTick },
      // Desk references (KS-D7, KS-D7.2) the items' writers could not give: once per
      // start (it does nothing after); queued writes are handled as the outbox flushes.
      deskRefsAtStart: { every: TICK_MS, run: deskRefsAtStartTick },
      // All three, for each project whose master is on this device (meta/settings.masters).
      briefingSchedule: { every: BRIEFING_TICK_MS, run: briefingScheduleTick },
      master: { every: BRIEFING_TICK_MS, run: masterSuperviseTick },

      // Each master here: its status to devices/{self}.masters (when it
      // changed), and other devices' masterRequests (the listener's fallback).
      masterStatus: { every: TICK_MS, run: masterStatusTick },
      masterRequests: { every: TICK_MS, run: masterRequestsTick },

      // Master handoff files <-> the store (lib/master-handoffs.ts): a scan of each
      // followed project's handoffs folder (readdir + stat); the store is read only
      // through the masterHandoffs listener.
      masterHandoffs: { every: TICK_MS, run: masterHandoffsTick },

      // This device's record (devices/{id}) and the device-mode check.
      devices: { every: DEVICE_HEARTBEAT_MS, run: deviceHeartbeat },

      // The plugins' jobs: the `every`, `watch`, `peer`, `start`, `wake` and manual
      // triggers decided on this clock (lib/plugin-jobs-runner.ts); a run is a
      // child process, so a tick only starts what is due.
      pluginJobs: { every: TICK_MS, run: () => pluginJobs?.tick(Date.now()) },

      // The followed projects (D1): the keel registry file's mtime and size;
      // when they changed, the contexts are loaded again (keel project list).
      // A file stat per tick, no store read.
      projects: { every: TICK_MS, run: () => reloadContexts() },

      // Each followed project's profile `sources` onto its store row (every
      // five minutes; the first run is the clock's first tick). A write only on
      // a change, compared with the rows the `projects` listener holds.
      projectSources: { every: PROJECT_SOURCES_MS, run: publishProjectSources },

      // Each followed project's switched-on plugins onto this device's record (every minute; a write only on a change, no store read).
      projectPlugins: { every: PROJECT_PLUGINS_MS, run: publishProjectPlugins },

      // What each app here has of each project's plugins onto this device's record, for the Plugins table of
      // every Mac's Settings (every minute file stats only; keel is asked when a file changed, and every 15 min).
      pluginStatus: { every: PROJECT_PLUGINS_MS, run: publishPluginStatus },

      // keel-messaging and keel-tasks for the projects that need them (every minute; files only).
      messaging: { every: PROJECT_PLUGINS_MS, run: autoPluginsTick },

      // Each project's shared plugin list, applied on this Mac by keel's `keel setup sync`: a list
      // pulled from the store lands in projects.json, so a tick sees it; a full pass every 15 min
      // (lib/plugin-sync.ts). A child process; the tick only starts it.
      pluginSync: { every: TICK_MS, run: pluginSyncTick },
    },
    (name, e) => {
      log(`${name} failed`, (e as Error)?.message);
      // A card's Refresh (`name (KAR-1)`) shows its own error on the card.
      if (!name.includes(' (')) problem(`job:${name}`, JOB_TITLES[name] ?? `The ${name} job`, (e as Error)?.message ?? String(e));
    },
    (name) => problemSolved(`job:${name}`),
  );
  // A problem left open by an earlier version for a job or listener that is not registered now can never resolve: drop it (no notice).
  for (const key of deadProblemKeys(openProblems, { jobs: [...clock.names(), ...(pluginJobs?.jobIds() ?? []), 'project-reid', 'projects-list'], listeners: mirror.status().map((s) => s.name) })) {
    log(`errors: ${key} belongs to something this version does not have any more: closed`);
    problemSolved(key, true);
  }
  // No tick now: startup has just scanned state.yaml (backfill) and runs its own
  // reminder pass after reconstructStopState() — a reminder tick here would come
  // before the re-arm and use up the startup catch-up. The first tick is at
  // +TICK_MS, when every job runs once.
  // The daemon's one timer: listeners first (a stopped one is attached again),
  // then every job that is due. While the Mac sleeps (paused by lib/power.ts)
  // it does nothing: a DarkWake runs this timer (for seconds, or on power for
  // over an hour), often with the network down, and every job and listener
  // would fail in it. Only a wake notice or the screens waking resumes it: how
  // long the timer has run says nothing, a DarkWake can run it for hours.
  setInterval(() => {
    const now = Date.now();
    saveDaemonStatus();
    if (mirror.isPaused()) return;
    mirror.ensure();
    settingsFallbackTick();
    clock?.tick(now);
  }, TICK_MS);

  log('watching', dirs.length, `session dir(s) + events; one ${TICK_MS / 1000}s clock for the periodic jobs`);
}

function onSession(path: string): void {
  const projectId = ingestSessionFile(path);
  checkpoints.flush();
  const sessionId = sessionIdFromPath(path);
  if (projectId) {
    sessionProject.set(sessionId, projectId);
    scheduleSessionUpsert(sessionId);
  }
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
/** The read-only reason last logged for a held backup (logged once per reason). */
let backupHeldWhy: string | null = null;

/**
 * Why no backup may run now, or null: this device is read-only (behind on the
 * data format, or waiting for the project move, which renames the bucket's
 * objects) or has not read meta/settings yet. Logged once per reason.
 */
function backupBlocked(what: string): string | null {
  const why = versionStatus.readOnly
    ? (readOnlyReason(versionStatus) ?? 'store writes are off on this device')
    : !settingsRead
      ? 'meta/settings not read yet'
      : null;
  if (!why) {
    if (backupHeldWhy) log('backup: allowed again');
    backupHeldWhy = null;
    return null;
  }
  if (why !== backupHeldWhy) log(`backup: ${what} does not run: ${why}`);
  backupHeldWhy = why;
  return why;
}
/** Per project: the day its sweep was last started here (one a day at most). */
const backupLastAttemptDay = new Map<string, string>();

/** Where dist/transcript-backup.js sits relative to dist/daemon.js. */
function backupScriptPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'transcript-backup.js');
}

/** The backup run history; null when the store cannot be read. */
async function backupRuns(): Promise<BackupRun[] | null> {
  if (live) {
    // The backupRuns listener's copy (the newest 100: today's sweep and the
    // catch-up's 24 h are among them); none yet: the check waits for it.
    const docs = live.backupRuns.get();
    if (!docs) return null;
    const ctx = { self: backupSelf() };
    return docs.map((d) => ({ ...d, status: runStatus(d, ctx) })).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }
  try {
    return await listRuns(provider.backups(), ANY_PROJECT, { self: backupSelf() });
  } catch {
    return null; // store down: the sweep it would start reports that itself
  }
}

let backupChecking = false;

// ── backup status for the board (lib/backup-status.ts) ──────────────────────
/** Each bucket root as last listed, and the index/runs signature it was listed for. */
const bucketListings = new Map<string, { sig: string; objects: RemoteObject[]; at: string }>();

/** Changes when the bucket may have: an index entry written, or a run finished (any device's). */
function bucketSig(bucket: string, root: string, units: Array<{ uid: string }>, runs: BackupRun[]): string {
  const h = createHash('sha1');
  h.update(`${bucket}/${root}\n`);
  for (const u of [...units].sort((a, b) => a.uid.localeCompare(b.uid))) h.update(JSON.stringify(u));
  for (const r of runs) if (r.outcome) h.update(`${r.uid}:${r.outcome}:${r.endedAt ?? ''}\n`);
  return h.digest('hex');
}

/**
 * The `backupStatus` job (Firestore): <dataDir>/backup-status.json from the
 * listeners and the cached bucket listing, so the board never reads the store
 * or lists the bucket on its polls. PocketBase: the board runs the CLI as before.
 */
async function backupStatusTick(): Promise<void> {
  if (!live) return;
  const runDocs = live.backupRuns.get();
  const unitDocs = live.backupUnits.get();
  if (!runDocs || !unitDocs) return; // the listeners have not delivered yet
  const self = backupSelf();
  const lastSeen = new Map((live.devices.get() ?? []).map((d) => [d.deviceId, d.lastSeenAt ?? '']));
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
    listedAt: null,
  };
  // Each project its own archive settings (bucket, prefix: lib/projectsettings.ts);
  // one listing per bucket root, kept until that root's index or runs change.
  const units: BackupStatusFile['units'] = [];
  // Shown on the board (each prefixed with its project); only a bucket that can't be
  // read is the job's problem (the Errors page), as before: a device without the
  // GCS key (credentials are per device) just shows the misconfiguration.
  const problems: string[] = [];
  const failures: string[] = [];
  let anyOn = false;
  for (const c of contexts) {
    if (!c.backup) continue;
    const settings = readArchiveSettings(c.id);
    if (!settings.enabled) continue;
    anyOn = true;
    const { config, missing } = resolveGcsConfig(settings);
    if (!config) {
      problems.push(`${c.name}: GCS archive is on but misconfigured: ${missing.join('; ')}`);
      continue;
    }
    const root = bucketRoot(config);
    const sig = bucketSig(config.bucket, root, unitDocs, runs);
    try {
      let listing = bucketListings.get(`${config.bucket}/${root}`);
      if (!listing || listing.sig !== sig) {
        listing = { sig, objects: await listObjects(config, root), at: nowIso() };
        bucketListings.set(`${config.bucket}/${root}`, listing);
      }
      out.listedAt = out.listedAt && out.listedAt < listing.at ? out.listedAt : listing.at;
      // Its checkout and its index rows (a row with no projectId, from before the
      // project move, counts for each). unitStatuses keeps the objects under
      // <prefix>/<projectId>/ (D8).
      const mine = unitDocs.filter((u) => !u.projectId || u.projectId === c.id);
      const index = { units: Object.fromEntries(mine.map(({ uid: _uid, ...u }) => [u.identifier, u])) };
      const statuses = await unitStatuses(c, config, null, c.id, { objects: listing.objects, index });
      units.push(...statuses.map((st) => ({ ...st, projectId: c.id })));
    } catch (e) {
      const msg = `${c.name}: could not read the bucket: ${(e as Error)?.message ?? e}`;
      problems.push(msg);
      failures.push(msg);
    }
  }
  out.units = units;
  if (!anyOn) out.disabled = true;
  if (problems.length) {
    out.ok = false;
    out.error = problems.join('\n');
  }
  if (failures.length) {
    writeBackupStatus(DATA_DIR, out);
    throw new Error(failures.join('\n')); // the job's problem (the Errors page)
  }
  writeBackupStatus(DATA_DIR, out);
}

/** Whose runs count here: this device's in device mode; before the backfill, every run (one device). */
function backupSelf(): string | undefined {
  return deviceMode ? SELF.deviceId : undefined;
}

/**
 * The `backup` job: each followed project with backup on gets its daily sweep
 * (one at a time: the first project not yet swept today starts now, the next
 * one on a later tick). The sweep is the backup CLI run in the project's
 * checkout with `--project <id>` (P3 makes the CLI act on that project).
 */
async function backupTick(): Promise<void> {
  if (backupRunning || backupChecking) return;
  if (backupBlocked('the daily backup')) return;

  const now = new Date();
  const today = dayStr();
  // Each project's own settings (lib/projectsettings.ts): its daily backup on, its
  // archive on, and (try mode) a bucket named in this data folder's own settings.
  const due = contexts.filter(
    (c) =>
      c.backup &&
      backupLastAttemptDay.get(c.id) !== today &&
      backupSettings(c.id).enabled &&
      readArchiveSettings(c.id).enabled &&
      tryBackupAllowed(readArchiveSettings(c.id)),
  );
  // Once per calendar day per project at most, regardless of how the trigger fired.
  if (due.length === 0) return;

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
  for (const c of due) {
    const s = backupSettings(c.id);
    const dueByClock =
      now.getHours() > s.hour || (now.getHours() === s.hour && now.getMinutes() >= s.minute);
    // Today's sweep is any full sweep of THIS device for this project (a run
    // with no projectId, from before the move, counts for each) that started
    // today and did its job — the daily one or a "Back up now". One card's
    // backup is not the project's, and another device's sweep never covers
    // this one's sessions.
    const fullSweeps = doneSweeps(runs ?? [], backupSelf()).filter((r) => !r.projectId || r.projectId === c.id);
    const lastSweptToday = fullSweeps.some((r) => dayStr(new Date(r.startedAt)) === today);
    if (lastSweptToday) {
      backupLastAttemptDay.set(c.id, today);
      continue;
    }
    const lastMs = fullSweeps.length ? Math.max(...fullSweeps.map((r) => Date.parse(r.startedAt))) : NaN;
    // Catch-up: a Mac asleep through the window would otherwise skip the day
    // entirely, which is exactly when transcripts age past the cutoff unwatched.
    const overdue = !Number.isFinite(lastMs) || Date.now() - lastMs >= 86_400_000;
    if (!dueByClock && !overdue) continue;
    startBackupSweep(c, s.sinceHours, today);
    return; // one sweep at a time
  }
}

function startBackupSweep(c: ProjectContext, sinceHours: number, today: string): void {
  backupRunning = true;
  backupLastAttemptDay.set(c.id, today);
  const script = backupScriptPath();
  log(`transcript backup sweep starting for ${c.name} (window ${sinceHours}h)`);
  const child = spawn(process.execPath, [script, '--since-hours', String(sinceHours), '--trigger', 'daily', '--project', c.id], {
    cwd: c.roots[0]?.root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv(),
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
    problem(`job:backup:${c.id}`, `Daily backup (${c.name})`, `failed to start: ${e.message}`);
  });
  child.on('close', (code: number | null) => {
    backupRunning = false;
    const summary = tail.trim().split('\n').slice(-3).join(' | ');
    if (code === 0) {
      log(`transcript backup done for ${c.name}:`, summary || '(no output)');
      problemSolved(`job:backup:${c.id}`);
    } else {
      log(`transcript backup for ${c.name} exited ${code}:`, summary || '(no output)');
      problem(`job:backup:${c.id}`, `Daily backup (${c.name})`, `exited ${code}: ${summary || 'no output'}`);
    }
  });
}

// ── briefing and the masters (docs/briefing.md, "The master" and "Daemon") ──
//
// Every project can have its own master (meta/settings.masters names its
// device), so these jobs run once per project whose master is on this device:
// stage notices for its briefing items (lib/briefing/notices), write its
// scheduled request files, and supervise its master (lib/master). The store
// holds the items; <dataDir>/master/<projectId>/ holds a master's files, and
// daemon-state.json there remembers the last slot handled, the last
// start/restart and the stop across daemon restarts.
const BRIEFING_TICK_MS = 60_000; // 4 ticks
const briefingStore = provider.briefing();
/** Record a master event (lib/master-events), stamped with this device and the project whose master it was. */
function recordEvent(doc: MasterEventDoc, projectId: string, l: (...a: unknown[]) => void = log): Promise<void> {
  // Master events are kept under no project (D4); `projectId` says whose master it was.
  return recordMasterEvent(briefingStore, ANY_PROJECT, { ...doc, projectId, deviceId: SELF.deviceId }, l);
}
const MASTER_ROOT = masterRoot(DATA_DIR);
const masterDirOf = (projectId: string): string => masterDir(DATA_DIR, projectId);
const masterStates = new Map<string, DaemonState>(); // per project, read on first use
const lastMasterWhy = new Map<string, string>(); // the supervisor's last "held" reason, per project (log once)

function masterStateOf(projectId: string): DaemonState {
  let st = masterStates.get(projectId);
  if (!st) {
    st = readDaemonState(masterDirOf(projectId));
    masterStates.set(projectId, st);
  }
  return st;
}

function saveMasterState(projectId: string): void {
  const st = masterStates.get(projectId);
  if (!st) return;
  try {
    writeDaemonState(masterDirOf(projectId), st);
  } catch (e) {
    log(`master ${projectId}: daemon-state.json write failed`, (e as Error)?.message);
  }
}

/** The project's master is stopped on purpose (Settings → Masters, Desk). */
function masterStopped(projectId: string): boolean {
  return sharedSettings?.masters?.[projectId]?.stopped === true;
}

/** The projects as the store has them (the `projects` listener; PocketBase: the last read of publishProjectSources). */
let pbProjectRows: ProjectDoc[] = [];
/** Each followed project's profile sources as this device read them (publishProjectSources), ahead of the row. */
const foundSources = new Map<string, string[]>();

/** The project's profile `sources`: this device's own read, else its row's; null while neither is known. */
function projectSourcesOf(projectId: string): string[] | null {
  const own = foundSources.get(projectId);
  if (own) return own;
  const row = (live ? live.projects.get() ?? [] : pbProjectRows).find((r) => r.uid === projectId);
  return row ? row.sources ?? [] : null;
}

/**
 * Briefing applies to a project when it is on (Settings → Briefing) and it has
 * something to read: a source checked under "Read from" (Slack when never
 * saved) that the project's profile names too (lib/briefing/sources.ts). Null:
 * on, but the project's sources are not known yet (the schedule waits rather
 * than skip a slot).
 */
function briefingApplies(projectId: string): boolean | null {
  const b = briefingSettings(projectId);
  if (!b.enabled) return false;
  const sources = projectSourcesOf(projectId);
  return sources ? briefingReads(b.sources, sources).length > 0 : null;
}

/**
 * The `briefingNotices` job: a notice when an open item first turns hot, one
 * when it turns overdue, and a re-nag for each still-overdue item at every
 * schedule slot. Each project's items are handled by the daemon of the
 * project's master device. Several owed in one tick (the first tick after a
 * start finds everything that crossed while the daemon was down) go out as ONE
 * summary. Muted by the reminders switch and by a paused card (an item's `unit`).
 * What was sent lives in <dataDir>/master/<projectId>/notices.json (the daemon's
 * own file), never in the items: the board and the CLI are the items' only
 * writers, so a notice cannot undo an archive or a due change landing at the
 * same moment. The file is written before the notice is sent, so a failed write
 * never repeats a notice every minute; uids no longer open are pruned from it.
 */
async function briefingNoticeTick(): Promise<void> {
  const projects = masterProjectsHere();
  if (!projects.length) return;
  // The open items listener's copy (Firestore); none yet: next minute.
  const items = live ? live.openItems.get() : await briefingStore.getBriefingItems(ANY_PROJECT, { status: 'open' });
  if (!items) return;
  const now = new Date();
  for (const projectId of projects) {
    const mine = items.filter((i) => i.projectId === projectId);
    const dir = masterDirOf(projectId);
    const sent = readNotices(dir);
    const owed = owedNotices(mine, now, sent, {
      schedule: briefingSettings(projectId).schedule,
      enabled: reminderSettings(projectId).enabled,
      pausedUnits: pausedUnitIds,
    });
    const { map, changed } = recordNotices(sent, owed, new Set(mine.map((i) => i.uid)));
    if (!changed) continue;
    try {
      writeNotices(dir, map);
    } catch (e) {
      log(`briefing ${projectId}: notices.json write failed, not sending`, (e as Error)?.message);
      continue;
    }
    for (const n of composeNotices(owed, now)) notify(n.group, n.subtitle, n.message, n.title);
    if (owed.length) log(`briefing ${projectId}: ${owed.map((o) => `${o.kind} ${o.uid}`).join(', ')}`);
  }
}

/**
 * Desk references that could not be given as an item was written (offline,
 * writes queued, PocketBase from the board, no unit prefix then), and the
 * items from before references existed (lib/briefing/refs-job.ts). No timer:
 * - `deskRefsAtStart` runs once per daemon start, on any Mac that follows the
 *   project: the open items without one (the listener's copy, no extra read);
 * - after each outbox flush, the briefing items it wrote (deskRefsAfterFlush).
 * Each item is claimed in a store transaction (claimBriefingItemRefs), so two
 * Macs never number one item; the card's items are read by groupKey only for
 * an item that needs one.
 */
let deskRefsBusy: Promise<unknown> = Promise.resolve();
let deskRefsStarted = false;
const deskRefsNoPrefix = new Set<string>();
const deskRefsWritten = new Set<string>();

/** One fill-in pass over `items` (open items without a reference), project by project; serialised. False when a followed project could not be written yet (try again). */
function deskRefsFill(items: readonly BriefingItemDoc[]): Promise<boolean> {
  const run = deskRefsBusy.then(async () => {
    const all = [...new Set(items.filter((i) => !i.ref && i.projectId).map((i) => i.projectId))].filter((id) => !!followedId(id));
    const projects = all.filter((id) => mayWriteProject(id));
    for (const projectId of projects) {
      const rows = live ? live.projects.get() ?? [] : pbProjectRows;
      const prefix = rows.find((r) => r.uid === projectId)?.unitPrefix;
      if (!prefix) {
        if (!deskRefsNoPrefix.has(projectId)) log(`desk refs ${projectId}: the project has no unit prefix yet; its items get references once it has one`);
        deskRefsNoPrefix.add(projectId);
        continue;
      }
      await fillDeskRefs(projectId, prefix, items, deskRefsDeps(projectId));
    }
    return projects.length === all.length;
  });
  deskRefsBusy = run.then(
    () => {},
    () => {},
  );
  return run;
}

/** The `deskRefsAtStart` job: once per start, when the store is writable and the open items are known; then it does nothing. */
async function deskRefsAtStartTick(): Promise<void> {
  if (deskRefsStarted || !settingsRead || versionStatus.readOnly) return;
  const items = live ? live.openItems.get() : await briefingStore.getBriefingItems(ANY_PROJECT, { status: 'open' });
  if (!items) return;
  if (await deskRefsFill(items)) deskRefsStarted = true;
}

/** After an outbox flush: the briefing items it wrote that still have no reference (written offline). */
function deskRefsAfterFlush(paths: string[]): void {
  const uids = [...new Set(paths.map((p) => /(?:^|\/)briefingItems\/([^/]+)$/.exec(p)?.[1]).filter((u): u is string => !!u))];
  if (!uids.length) return;
  void (async () => {
    const items = (await Promise.all(uids.map((u) => briefingStore.getBriefingItem(ANY_PROJECT, u).catch(() => null)))).filter(
      (i): i is BriefingItemDoc => !!i && i.status === 'open' && !i.ref,
    );
    if (items.length) await deskRefsFill(items);
  })().catch((e) => log('desk refs after the outbox flush failed', (e as Error)?.message));
}

function deskRefsDeps(projectId: string): FillDeps {
  const file = join(masterDirOf(projectId), 'desk-refs.json');
  return {
    store: briefingStore,
    storeProject: ANY_PROJECT,
    counterProject: projectId,
    nextDesk: (atLeast) => devicesStore.nextDeskNumber(projectId, atLeast),
    remembered: readRememberedRefs(file),
    saveRemembered: (r) => writeRememberedRefs(file, r),
    written: deskRefsWritten,
    log: (m) => log(`desk refs ${projectId}: ${m}`),
  };
}

function readRememberedRefs(file: string): RememberedRefs {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as RememberedRefs) : {};
  } catch {
    return {};
  }
}

function writeRememberedRefs(file: string, refs: RememberedRefs): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(refs, null, 2));
  renameSync(tmp, file);
}

/**
 * The `briefingSchedule` job: for each project whose master is here, at each
 * briefing.schedule slot (local) write a `schedule` request for its master —
 * only where Briefing applies, and none when one is still pending (one per
 * trigger). A slot missed while the daemon was down is written on the first tick
 * if it is at most 6 h old. While the master is stopped nothing is written: the
 * slot is counted (`missedWhileStopped`) for the one catch-up run at Start.
 */
function briefingScheduleTick(): void {
  for (const projectId of masterProjectsHere()) {
    const s = briefingSettings(projectId);
    const applies = briefingApplies(projectId);
    if (applies === null) continue; // its sources are not known yet
    const st = masterStateOf(projectId);
    const d = decideSchedule({
      now: new Date(),
      schedule: s.schedule,
      enabled: applies,
      slotAt: st.slotAt,
      stopped: masterStopped(projectId),
    });
    if (!d.advanceTo) continue;
    if (d.write) {
      const req = writeRequest(masterDirOf(projectId), {
        trigger: 'schedule',
        slot: d.write.slot,
        prompt: schedulePrompt(d.write.slot),
      });
      log(
        req
          ? `briefing ${projectId}: schedule request for the ${d.write.slot} slot written (${req.id})`
          : `briefing ${projectId}: ${d.write.slot} slot — a schedule request is already pending, not writing another`,
      );
      void recordEvent(scheduleRequestEvent(d.write.slot, req), projectId, log);
    } else if (applies) {
      log(`briefing ${projectId}: ${slotLabel(d.advanceTo)} slot not requested (${d.why})`);
    }
    if (d.missed) st.missedWhileStopped = true;
    st.slotAt = d.advanceTo.toISOString();
    saveMasterState(projectId);
  }
}

function slotLabel(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** The master's live process, in the app session.json names: a Claude Code one among the running Claude processes (liveSessions) by session id or pid; else lib/master-live.mjs' answer. */
function liveMaster(session: ReturnType<typeof readSession>): MasterProcess | null {
  if (!session) return null;
  const l = masterApp(session) === 'claude' ? liveSessions.find((x) => x.sessionId === session.sessionId || (session.pid !== null && x.pid === session.pid)) : undefined;
  return l ? { pid: l.pid, busy: null } : masterProcess(session);
}

/**
 * The `master` job: superviseMaster for each project whose master is on this
 * device (and again for one project when its start-request.json appears or its
 * `stopped` flag changes).
 */
function masterSuperviseTick(): void {
  for (const projectId of masterProjectsHere()) superviseMaster(projectId);
}

/**
 * One project's master. First, the `stopped` flag (decideStop): turned on → a
 * `stop` request for the master, and its session ended if it still lives 3 min
 * later; turned off → a start like the board's "Start master" press, plus one
 * `catchup` Briefing run when scheduled runs were missed while stopped. Then,
 * unless stopped, always (Briefing on or off): the board's "Start master" press
 * (start-request.json) launches `keel master start --project <id> --detached`
 * unless a master runs or is starting; no live process for session.json → the
 * same; a request pending > 15 min with a heartbeat older than 5 min →
 * `keel master restart --project <id> --force`. At most one of either
 * per 10 min.
 */
function superviseMaster(projectId: string): void {
  // Another device runs this project's master: no start, no restart here. A
  // master session already running on this device is left as it is.
  if (!masterHere(projectId)) return;
  const dir = masterDirOf(projectId);
  const state = masterStateOf(projectId);
  const session = readSession(dir);
  const proc = liveMaster(session);
  const pid = proc?.pid ?? null;
  const alive = pid !== null;
  const stopped = masterStopped(projectId);
  const now = Date.now();

  const stopAt = state.stopRequestedAt ? Date.parse(state.stopRequestedAt) : NaN;
  const takenAt = state.stopTakenAt ? Date.parse(state.stopTakenAt) : NaN;
  const lastActionMs = state.lastActionAt ? Date.parse(state.lastActionAt) : NaN;
  const heartbeat = masterBeat(session, readHeartbeat(dir), proc, now);
  const sd = decideStop({
    now,
    stopped,
    wasStopped: state.wasStopped,
    alive,
    // A master just launched has no process to see yet: its stop is still written, the mod takes it once loaded.
    starting: masterStarting({ now, session, alive, heartbeat, lastActionAt: Number.isFinite(lastActionMs) ? lastActionMs : null }),
    stopRequestedAt: Number.isFinite(stopAt) ? stopAt : null,
    stopTakenAt: Number.isFinite(takenAt) ? takenAt : null,
    stopPending: pendingRequests(dir).some((r) => r.trigger === 'stop'),
    beat: beatState(now, session, heartbeat),
    missedWhileStopped: state.missedWhileStopped,
    briefingApplies: briefingApplies(projectId),
  });
  if (sd.writeStop) {
    const req = writeRequest(dir, { trigger: 'stop', slot: null, prompt: STOP_PROMPT });
    log(`master ${projectId}: ${sd.why}${req ? '' : ' (a stop request is already pending)'}`);
    void recordEvent(
      masterEvent({
        kind: 'request',
        trigger: 'stop',
        reason: 'Stop master (board)',
        by: 'daemon',
        result: req ? 'ok' : 'dropped',
        detail: req ? `request ${req.id}` : 'a stop request was already pending',
      }),
      projectId,
      log,
    );
  }
  if (sd.kill) {
    const did = endMasterSession(session, pid);
    log(`master ${projectId}: ${sd.why} (${did})`);
    void recordEvent(
      masterEvent({ kind: 'request', trigger: 'stop', reason: 'Stop master: no stop within 3 min', by: 'daemon', result: 'ok', detail: did }),
      projectId,
      log,
    );
  }
  if (sd.dropStop && removePendingRequests(dir, 'stop')) log(`master ${projectId}: started again before the stop request ran: it is removed`);
  if (sd.catchup) {
    const req = writeRequest(dir, { trigger: 'catchup', slot: null, prompt: CATCHUP_PROMPT });
    log(`master ${projectId}: ${sd.why} → ${req ? 'catch-up request written' : 'a catch-up request is already pending'}`);
    void recordEvent(
      masterEvent({
        kind: 'request',
        trigger: 'catchup',
        reason: 'Briefing run missed while stopped',
        by: 'daemon',
        result: req ? 'ok' : 'dropped',
        detail: req ? `request ${req.id}` : 'a catch-up request was already pending',
      }),
      projectId,
      log,
    );
  }
  if (sd.start) writeStartRequest(dir, { by: 'board' });
  const isoOrNull = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
  const next = {
    stopRequestedAt: isoOrNull(sd.next.stopRequestedAt),
    stopTakenAt: isoOrNull(sd.next.stopTakenAt),
    wasStopped: sd.next.wasStopped,
    missedWhileStopped: sd.next.missedWhileStopped,
  };
  if (
    next.stopRequestedAt !== state.stopRequestedAt ||
    next.stopTakenAt !== state.stopTakenAt ||
    next.wasStopped !== state.wasStopped ||
    next.missedWhileStopped !== state.missedWhileStopped
  ) {
    Object.assign(state, next);
    saveMasterState(projectId);
  }

  // A Codex master: the daemon gives it its requests and runs the restart or stop it asks for (lib/master-codex.ts).
  const ask = takeAsk(dir, projectId, session, now);
  if (ask && 'error' in ask) {
    log(`master ${projectId}: refused: ${ask.error}`);
    void recordEvent(masterEvent({ kind: 'request', reason: 'asked by the master', by: 'daemon', result: 'dropped', detail: ask.error }), projectId, log);
    if (!ask.stranger) void tellAskFailed(session!, ask.error, { log });
  } else if (ask) {
    log(`master ${projectId}: ${ask.what} asked by the master itself → ${ask.cmd.join(' ')}`);
    state.lastActionAt = new Date(now).toISOString();
    state.lastAction = ask.what === 'restart' ? 'restart' : state.lastAction;
    saveMasterState(projectId);
    const ev = masterEvent({ kind: ask.what === 'restart' ? 'restart' : 'request', trigger: ask.what, reason: 'asked by the master', by: 'daemon' });
    const recorded = recordEvent(ev, projectId, log);
    runMasterCommand(ask.cmd, dir, log, (outcome) => {
      void recorded.then(() => recordEvent({ ...ev, ...outcome }, projectId, log));
      if (outcome.result === 'failed') void tellAskFailed(session!, `the command failed; the end of ${join(dir, 'launch.log')} says why`, { log });
    });
    return;
  }
  void deliverRequest(dir, session, proc, { now, log }).then(
    (r) => {
      if (r?.error) void recordEvent(masterEvent({ kind: 'request', trigger: r.trigger as MasterTrigger, reason: 'not delivered to the Codex master', by: 'daemon', result: 'failed', detail: r.error }), projectId, log);
    },
    (e) => log(`master ${projectId}: request not delivered:`, (e as Error)?.message),
  );

  const press = takeStartRequest(dir);
  // A press on another device's board (masterRequests) names that device.
  const pressReason = press?.from ? `Start master (board on ${press.from})` : 'Start master (board)';
  if (press) {
    const m = decideManualStart({ now, stopped, session, alive, heartbeat });
    if (!m.start) {
      log(`master ${projectId}: start requested from the board, not starting (${m.why})`);
      void recordEvent(
        masterEvent({ kind: 'start', reason: pressReason, by: 'board', result: 'dropped', detail: m.why }),
        projectId,
        log,
      );
      return;
    }
    const cmd = masterStartCmd(projectId);
    log(`master ${projectId}: start (${m.why}) → ${cmd.join(' ')}`);
    state.lastActionAt = new Date(now).toISOString();
    state.lastAction = 'start';
    saveMasterState(projectId);
    const ev = masterEvent({ kind: 'start', reason: pressReason, by: 'board' });
    const recorded = recordEvent(ev, projectId, log);
    runMasterCommand(cmd, dir, log, (outcome) => {
      void recorded.then(() => recordEvent({ ...ev, ...outcome }, projectId, log));
    });
    return;
  }
  if (stopped) return;
  const pending = pendingRequests(dir);
  const lastAction = state.lastActionAt ? Date.parse(state.lastActionAt) : NaN;
  const d = decideSupervision({
    now,
    session,
    alive,
    heartbeat,
    oldestRequestAt: pending.length ? Math.min(...pending.map((p) => p.createdAt)) : null,
    lastActionAt: Number.isFinite(lastAction) ? lastAction : null,
  });
  if (!d.action) {
    // A held action is logged once, not on every tick of its 10 min.
    if (d.why !== 'ok' && d.why !== lastMasterWhy.get(projectId)) log(`master ${projectId}: ${d.why}`);
    lastMasterWhy.set(projectId, d.why);
    return;
  }
  lastMasterWhy.delete(projectId);
  // Gone (d.action === 'markStopped'): never started again by the daemon; it stays down until Start.
  markMasterStopped(projectId, d.why, now);
}

/** When this daemon last marked each project's master stopped (ms): its listener brings the flag back, so it is written once, not on every tick until then. */
const markedStoppedAt = new Map<string, number>();

/** A master gone on its own (crash, exit, reboot, failed start): set masters[id].stopped, as Stop does, so it stays down until Start. */
function markMasterStopped(projectId: string, why: string, now: number): void {
  const last = markedStoppedAt.get(projectId);
  if (last !== undefined && now - last < 60_000) return;
  markedStoppedAt.set(projectId, now);
  const store = devicesStore;
  if (!store) return;
  const at = new Date(now);
  const change = (cur: SettingsDoc | null): Partial<SettingsDoc> | null => {
    const c = masterStopChange(cur, projectId, true, at);
    return 'patch' in c ? c.patch : null;
  };
  const write = store.raiseVersion
    ? store.raiseVersion(change).then(() => undefined)
    : store.getSettings().then((cur) => {
        const p = change(cur);
        return p ? store.mergeSettings(p) : undefined;
      });
  void write.then(
    () => {
      log(`master ${projectId}: gone (${why}) → marked stopped; it stays down until Start`);
      void recordEvent(
        masterEvent({ kind: 'request', trigger: 'stop', reason: 'master gone: marked stopped (no automatic restart)', by: 'daemon', result: 'ok', detail: why }),
        projectId,
        log,
      );
    },
    (e) => {
      markedStoppedAt.delete(projectId);
      log(`master ${projectId}: gone (${why}), not marked stopped (${(e as Error)?.message}); next tick retries`);
    },
  );
}

// ── the master devices (lib/master-device.ts) ───────────────────────────────
// Each project's master is on the device meta/settings.masters[id].deviceId
// names. Only that device's daemon runs the jobs above for it, publishes its
// status to devices/{self}.masters[id] and takes the masterRequests for it. A
// device with no meta/settings (before the backfill) runs no master.

/** The project's master runs on this device, and this device follows the project (its checkout is where the master starts). */
function masterHere(projectId: string): boolean {
  // Try mode: no master session here, so no supervision, start, restart or request (GATES.master).
  return GATES.master && isMasterDevice(sharedSettings, projectId, SELF.deviceId) && !!ctxById(projectId);
}

/** The projects whose master this device runs. */
function masterProjectsHere(): string[] {
  return GATES.master ? mastersOnDevice(sharedSettings, SELF.deviceId).filter((id) => !!ctxById(id)) : [];
}

/** Store-side master work applies in device mode, and not on PocketBase (one device, the board uses local files). */
function masterStoreSide(): boolean {
  return deviceMode && provider.name !== 'pocketbase';
}

/** The project the one master before projects had their own belonged to (a masterRequests doc without a projectId is for it). */
function legacyMasterProject(): string | null {
  return effectiveMasterProject({
    masterProjectId: sharedSettings?.masterProjectId,
    rootPath: process.env.KEEL_PROJECT_ROOT_PATH ?? null,
    followed: contexts.map((c) => ({ id: c.id, name: c.name, roots: c.roots.map((r) => r.root) })),
    rows: live ? live.projects.get() ?? [] : pbProjectRows,
  });
}

let fillingMasters = false;
/**
 * The one-time `masters`: while meta/settings has none, merge in the old master
 * device for the old master project (lib/master-device mastersFillIn). Waits for
 * the followed projects to be loaded (the project is picked among them), and
 * retries on the status tick until it went through.
 */
async function fillMasters(): Promise<void> {
  const s = sharedSettings;
  if (!s || s.masters != null || fillingMasters || !contextsLoaded || !deviceWritesOpen()) return;
  fillingMasters = true;
  try {
    const rows = live ? live.projects.get() : await devicesStore.getProjects();
    if (!rows) return;
    const ctx = { rootPath: process.env.KEEL_PROJECT_ROOT_PATH ?? null, followed: contexts.map((c) => ({ id: c.id, name: c.name, roots: c.roots.map((r) => r.root) })), rows };
    if (!mastersFillIn(s, SELF.deviceId, ctx)) return; // nothing to fill in yet (waits for the old master device, or a project)
    // Only while `masters` is still absent, checked and written in one transaction
    // (this daemon's copy of the settings may be stale; another device's daemon may
    // have filled it in, or a person set a master, since): never over an existing one.
    const written = await fillMastersOnce(devicesStore, SELF.deviceId, ctx);
    if (written) log(`master: meta/settings.masters filled in from the old master device and project: ${JSON.stringify(written)}`);
    else log('master: meta/settings.masters was set meanwhile (or nothing to fill in): left as it is');
  } finally {
    fillingMasters = false;
  }
}

/** meta/settings named other masters than before: start or stop being a project's master device. `before` undefined: the first read. */
function onMastersChanged(before: SettingsDoc['masters'] | undefined, now: SettingsDoc['masters']): void {
  const self = SELF.deviceId;
  for (const id of new Set([...Object.keys(before ?? {}), ...Object.keys(now ?? {})])) {
    const was = before?.[id];
    const is = now?.[id];
    const wasHere = was?.deviceId === self;
    const isHere = is?.deviceId === self;
    if (before !== undefined) {
      if (isHere && !wasHere) {
        log(`master ${id}: this device is its master device now — its Briefing schedule and supervisor run here`);
        // What an earlier stint here left in daemon-state.json (a stop, a taken request, missed runs) is stale: start from the flag as it is now, so no stop or start fires for it.
        masterStates.set(id, stateOnTakeover(readDaemonState(masterDirOf(id)), is?.stopped === true));
        saveMasterState(id);
        lastMasterWhy.delete(id);
      } else if (wasHere && !isHere) {
        log(`master ${id}: ${is?.deviceId ?? 'no device'} is its master device now — its Briefing schedule and supervisor stop here; a master session still running on this device is left as it is`);
        masterStates.delete(id);
      }
      if (isHere && wasHere && was?.stopped !== is?.stopped) log(`master ${id}: ${is?.stopped ? 'stopped' : 'started again'} on the board`);
    }
    // Act on a Stop or Start now, not at the next 60 s tick.
    if (isHere && (was?.stopped === true) !== (is?.stopped === true)) setTimeout(() => superviseMaster(id), 250);
  }
  syncMasterRequestsListener();
  scheduleMasterPublish();
  // A project's master moved here: its handoffs are written from the store.
  kickHandoffSync();
}

/** Its name for logs and events: name ?? defaultName, else the id. */
async function deviceLabel(deviceId: string): Promise<string> {
  try {
    const d = live ? live.devices.get()?.find((x) => x.deviceId === deviceId) : await devicesStore.getDevice(deviceId);
    return d?.name || d?.defaultName || deviceId;
  } catch {
    return deviceId;
  }
}

// devices/{self}.masters: every master here, always written whole (every
// field, nulls included), on change; `masters: null` once when none is here.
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

/** Projects reported as "master assigned here but not followed" (once each, until followed or moved). */
const unfollowedReported = new Set<string>();

/** Settings put a project's master on this device, but this Mac doesn't follow the project: nothing can run for it, so say so (log once, the Errors page and a notice). */
function reportUnfollowedMasters(): void {
  if (!GATES.master || !contextsLoaded) return;
  const missing = new Set(unfollowedMasters(sharedSettings, SELF.deviceId, new Set(contexts.map((c) => c.id))));
  for (const id of missing) {
    if (unfollowedReported.has(id)) continue;
    unfollowedReported.add(id);
    log(`master ${id}: assigned to this device, but this Mac doesn't follow the project (keel project list) — no master runs for it`);
    const name = (live ? live.projects.get() ?? [] : pbProjectRows).find((r) => r.uid === id)?.name ?? id;
    problem(`master-unfollowed:${id}`, `Master for ${name}`, `master assigned here but this Mac doesn't follow ${name}`);
  }
  for (const id of [...unfollowedReported]) {
    if (missing.has(id)) continue;
    unfollowedReported.delete(id);
    problemSolved(`master-unfollowed:${id}`, true);
  }
}

/**
 * Give each project without its own settings (meta/settings.projectSettings) a
 * copy of the top-level blocks, today's values (lib/projectsettings.ts). Read,
 * checked and written in one transaction, so an entry someone saved meanwhile is
 * never overwritten. Every project row in the store, and every project this
 * device follows.
 */
let seedingProjectSettings = false;
async function seedProjectSettings(): Promise<void> {
  const s = sharedSettings;
  if (!s || seedingProjectSettings || !contextsLoaded || !deviceWritesOpen()) return;
  // Only once the store is at the per-project data format: a dev build (which never
  // raises it) would otherwise seed entries that devices still on 4 never follow.
  if ((s.schemaVersion ?? 0) < SCHEMA_VERSION) return;
  const rows = live ? live.projects.get() : await devicesStore.getProjects();
  const ids = new Set<string>([...(rows ?? []).map((r) => r.uid), ...contexts.map((c) => c.id)]);
  if (!seedPatch(s as unknown as Record<string, unknown>, ids)) return;
  seedingProjectSettings = true;
  try {
    let added: string[] = [];
    const change = (cur: SettingsDoc | null): Partial<SettingsDoc> | null => {
      const p = cur ? seedPatch(cur as unknown as Record<string, unknown>, ids) : null;
      added = p ? Object.keys(p.projectSettings) : [];
      return p as Partial<SettingsDoc> | null;
    };
    if (devicesStore.raiseVersion) {
      // The doc as written: taken at once (PocketBase has no listener to bring it back).
      const next = await devicesStore.raiseVersion(change);
      if (next && added.length) applySettings(next);
    } else {
      const p = change(await devicesStore.getSettings());
      if (p) await devicesStore.mergeSettings(p);
    }
    if (added.length) log(`settings: per-project settings seeded from the shared ones for ${added.join(', ')}`);
  } finally {
    seedingProjectSettings = false;
  }
}

async function masterStatusTick(): Promise<void> {
  reportUnfollowedMasters();
  void fillMasters().catch((e) => log('master: masters not filled in (retried in 15 s):', (e as Error)?.message));
  void seedProjectSettings().catch((e) => log('settings: per-project settings not seeded (retried in 15 s):', (e as Error)?.message));
  if (!deviceWritesOpen() || masterPublishing) return;
  masterPublishing = true;
  try {
    const ids = masterProjectsHere();
    if (!ids.length) {
      if (lastMasterSig === 'null') return;
      await devicesStore.mergeDevice(SELF.deviceId, { masters: null }, { replace: ['masters'] });
      lastMasterSig = 'null';
      return;
    }
    const masters: Record<string, DeviceMasterStatus> = {};
    const sigs: string[] = [];
    for (const id of ids) {
      const st = readMasterStatus(masterDirOf(id), {
        briefing: { enabled: briefingSettings(id).enabled, schedule: briefingSettings(id).schedule, applies: briefingApplies(id) === true },
        stopped: masterStopped(id),
      });
      masters[id] = st as unknown as DeviceMasterStatus;
      sigs.push(`${id}:${masterStatusSig(st)}`);
    }
    const sig = sigs.join('|');
    if (sig === lastMasterSig) return;
    await devicesStore.mergeDevice(SELF.deviceId, { masters }, { replace: ['masters'] });
    lastMasterSig = sig;
  } finally {
    masterPublishing = false;
  }
}

// masterRequests: another device's board asking for a start, a run or a restart.
const BOARD_REASON: Record<'button' | 'restart', string> = {
  button: 'Brief me now',
  restart: 'Restart master',
};

/** The project a masterRequests doc is for (its own, else the old setting's), null when it names none. */
function projectOfRequest(req: MasterRequestDoc): string | null {
  return requestProject(req, req.projectId ? null : legacyMasterProject());
}

/** Turn one request into the local file this device's board would have written, and record it. */
async function handleMasterRequest(req: MasterRequestDoc, expired: boolean): Promise<void> {
  const projectId = projectOfRequest(req);
  if (!projectId) return; // never accepted without one (masterRequests' accepts)
  const dir = masterDirOf(projectId);
  const from = await deviceLabel(req.from);
  const label = req.trigger === 'start' ? 'Start master' : BOARD_REASON[req.trigger];
  const reason = `${label} (board on ${from})`;
  const kind = req.trigger === 'start' ? 'start' : 'request';
  const trigger = req.trigger === 'start' ? undefined : req.trigger;
  const dropped = async (detail: string): Promise<void> => {
    await recordEvent(masterEvent({ kind, trigger, reason, by: 'board', result: 'dropped', detail }), projectId);
  };
  if (expired) {
    const mins = Math.round((Date.now() - Date.parse(req.createdAt)) / 60_000);
    log(`master ${projectId}: ${req.trigger} request from ${from} dropped: ${Number.isFinite(mins) ? `${mins} min old` : 'no time'} (requests expire after 15 min)`);
    await dropped('asked more than 15 min ago');
    return;
  }
  if (req.trigger === 'start') {
    // The master job takes it (and records the event) like a local press.
    writeStartRequest(dir, { by: 'board', from });
    setTimeout(() => superviseMaster(projectId), 250);
    log(`master ${projectId}: start requested from ${from}`);
    return;
  }
  const b = briefingSettings(projectId);
  const applies = briefingApplies(projectId) === true;
  const stopped = masterStopped(projectId);
  const status = readMasterStatus(dir, { briefing: { enabled: b.enabled, schedule: b.schedule, applies }, stopped });
  if (stopped) {
    log(`master ${projectId}: ${req.trigger} request from ${from} dropped: the master is stopped`);
    await dropped('the master is stopped');
    return;
  }
  if (!status.alive) {
    log(`master ${projectId}: ${req.trigger} request from ${from} dropped: no master is running`);
    await dropped('no master is running');
    return;
  }
  if (req.trigger === 'button' && !applies) {
    log(`master ${projectId}: ${req.trigger} request from ${from} dropped: Briefing does not apply to this project`);
    await dropped('Briefing does not apply to this project');
    return;
  }
  const written = writeRequest(dir, { trigger: req.trigger, slot: null, prompt: BOARD_PROMPTS[req.trigger] });
  log(`master ${projectId}: ${req.trigger} request from ${from} ${written ? 'written' : 'dropped (one is already pending)'}`);
  await recordEvent(
    masterEvent({
      kind,
      trigger,
      reason,
      by: 'board',
      result: written ? 'ok' : 'dropped',
      detail: written ? `${written.createdAt}-${req.trigger}.json` : `a ${req.trigger} request was already pending`,
    }),
    projectId,
  );
  scheduleMasterPublish();
}

/** Only requests for a project whose master is here: the other devices' are left for them. */
const masterRequests = new MasterRequestQueue(devicesStore, handleMasterRequest, (m) => log(m), (req) => {
  const projectId = projectOfRequest(req);
  return !!projectId && masterHere(projectId);
});

/** The masterRequests listener runs while this device runs a master (Firestore). */
function syncMasterRequestsListener(): void {
  live && mirror.want('masterRequests', masterStoreSide() && masterProjectsHere().length > 0);
}

/** The `masterRequests` job: keeps the listener on a master device only; PocketBase reads them. */
async function masterRequestsTick(): Promise<void> {
  if (live) {
    syncMasterRequestsListener();
    return;
  }
  if (!masterStoreSide() || !masterProjectsHere().length) return;
  await masterRequests.take();
}

// ── master handoffs through the store (lib/master-handoffs.ts) ──────────────
// <dataDir>/master/<projectId>/handoffs/*.md <-> masterHandoffs/{<projectId>__<file>}.
// Every device uploads (for every followed project, not only the ones whose
// master is here) and keeps the newest ten per project; the project's master
// device also writes the stored files it lacks into its folder. Firestore only.

/** Handoff files already reported as skipped (once each, until they change or go). */
const handoffSkipLogged = new Set<string>();
/** Uploads and deletes made but not yet in the listener's snapshot (offline, or an outbox with a backlog), by doc id: not planned again meanwhile (settleInFlight). */
const handoffInFlight = new Map<string, InFlightEntry>();
let handoffSyncing = false;
let handoffSyncAgain = false;
let handoffKick: ReturnType<typeof setTimeout> | null = null;

/** The listener runs on every device in device mode on a store that has them (Firestore). */
function syncHandoffListener(): void {
  live && mirror.want('masterHandoffs', GATES.master && masterStoreSide());
}

/** The listener changed, or this device became a master device: sync soon (one run for a burst). */
function kickHandoffSync(): void {
  if (handoffKick) return;
  handoffKick = setTimeout(() => {
    handoffKick = null;
    void masterHandoffsTick().catch((e) => log('handoffs: sync failed', (e as Error)?.message));
  }, 1_000);
  handoffKick.unref?.();
}

async function masterHandoffsTick(): Promise<void> {
  syncHandoffListener();
  if (!live || !GATES.master || !masterStoreSide()) return;
  if (handoffSyncing) {
    handoffSyncAgain = true;
    return;
  }
  handoffSyncing = true;
  try {
    do {
      handoffSyncAgain = false;
      await syncMasterHandoffs();
    } while (handoffSyncAgain);
  } finally {
    handoffSyncing = false;
  }
}

async function syncMasterHandoffs(): Promise<void> {
  const stored = live!.masterHandoffs.get();
  if (!stored) return; // the first snapshot has not arrived: nothing is known about the store yet
  const writable = deviceWritesOpen();
  // While the outbox still holds writes, a put or delete not yet in the snapshot is
  // queued, not lost: expire nothing then, or the same upload is queued again.
  const queued = (provider.outbox?.()?.pending() ?? 0) > 0;
  settleInFlight(handoffInFlight, stored.map((d) => d.uid), Date.now(), queued ? Infinity : undefined);
  for (const c of contexts) {
    const dir = join(masterDirOf(c.id), 'handoffs');
    const plan = planHandoffSync({
      local: scanHandoffDir(dir),
      stored: stored.filter((d) => d.projectId === c.id),
      projectId: c.id,
      isMasterHere: masterHere(c.id),
      now: Date.now(),
      inFlight: inFlightOf(handoffInFlight.values(), c.id),
    });
    for (const sk of plan.skipped) {
      const key = `${c.id}/${sk.name}/${sk.reason}`;
      if (sk.reason !== 'too-large' || handoffSkipLogged.has(key)) continue;
      handoffSkipLogged.add(key);
      log(`handoffs: ${c.name}: ${sk.name} is over 512 KB: not uploaded`);
    }
    for (const doc of plan.download) {
      try {
        if (writeHandoffFile(dir, doc)) log(`handoffs: ${c.name}: ${doc.name} written from the store`);
      } catch (e) {
        log(`handoffs: ${c.name}: ${doc.name} not written`, (e as Error)?.message);
      }
    }
    if (!writable) continue;
    for (const f of plan.upload) {
      const doc: MasterHandoffDoc | null = readHandoffDoc(dir, f, c.id, SELF.deviceId);
      if (!doc) {
        log(`handoffs: ${c.name}: ${f.name} not uploaded (unreadable or over 512 KB)`);
        continue;
      }
      await devicesStore.putMasterHandoff?.(doc);
      handoffInFlight.set(doc.uid, { uid: doc.uid, projectId: c.id, name: doc.name, createdAt: doc.createdAt, size: doc.size, kind: 'put', at: Date.now() });
      log(`handoffs: ${c.name}: ${f.name} uploaded`);
    }
    for (const d of plan.prune) {
      await devicesStore.deleteMasterHandoff?.(d.uid);
      handoffInFlight.set(d.uid, { uid: d.uid, projectId: c.id, name: d.name, createdAt: d.createdAt, size: d.size, kind: 'delete', at: Date.now() });
      log(`handoffs: ${c.name}: ${d.name} deleted from the store (outside the newest 10)`);
    }
  }
}

// ── the message board (lib/device-commands.ts) ─────────────────────────────
// Commands for this device (deviceCommands where to == self) arrive through
// the deviceCommands listener; each is checked, taken once and run here, and
// its outcome written back onto its doc (the board's Commands page).

/** Where a command may run: each followed project's checkouts and live worktrees (D13). */
const commandContext: CommandContext = {
  projects: () =>
    contexts.map((c) => ({
      id: c.id,
      name: c.name,
      roots: c.roots.map((r) => r.root).filter((r) => existsSync(r)),
      worktrees: c.worktreePaths,
    })),
  // The `auto` command: the card's live state.yaml (the copy the daemon ingests for it), written here.
  setAuto: async (projectId, unit, on, by) => {
    const card = [...lastJoined.values()].find((u) => u.projectId === projectId && u.unitId.toLowerCase() === unit.toLowerCase());
    const uid = card?.uid ?? '';
    if (!card || !uid) throw new Error(`no card ${unit} in this project on this device`);
    if (isForeign(uid)) throw new Error(`${unit} is another device's card`);
    const bad = statePathProblem(card.stateYamlPath, card.unitId);
    if (bad) throw new Error(`${card.stateYamlPath}: ${bad}`);
    const r = await writeAutoAsync(card.stateYamlPath, { on, by }); // the readiness check of a Codex ticket runs as a child process, never blocking the daemon
    if (r.changed) rescanUnitStateYaml(uid);
    return { message: autoMessage(card.unitId, on, r) };
  },
};

/** A command's longest run (a ticket's worktree with its dependencies can take minutes). */
const COMMAND_TIMEOUT_MS = 15 * 60_000;

/** Run one step through the login shell (the user's PATH: claude, the Keel commands), output captured. */
function execCommandStep(step: Step): Promise<StepResult> {
  return new Promise((resolve) => {
    let script: string;
    if (step.kind === 'backup') script = backupScriptPath();
    else {
      const dir = ksScriptsDir();
      if (!dir) {
        resolve({ code: 127, output: 'plugins/keel/scripts not found (set KEEL_SCRIPTS_DIR)' });
        return;
      }
      script = join(dir, step.name);
    }
    const argv = step.kind === 'backup' ? [process.execPath, script, ...step.args] : [script, ...step.args];
    // The shell string is fixed: the program and its args go in as argv ($0 "$@").
    const prelude = `${LOGIN_PRELUDE} export PATH="$KEEL_BOARD_NODE_DIR:$PATH";`;
    let output = '';
    const keep = (b: Buffer): void => {
      output += b.toString('utf8');
      if (output.length > 200_000) output = output.slice(-100_000);
    };
    let child;
    try {
      child = spawn('/bin/zsh', ['-c', `${prelude} exec "$0" "$@"`, ...argv], {
        cwd: step.cwd ?? checkoutDir() ?? homedir(),
        stdio: ['ignore', 'pipe', 'pipe'],
        // step.env: try mode's variables on the steps that open a session (lib/device-commands.ts tryCarry).
        env: stepEnv(step, dirname(process.execPath)),
      });
    } catch (e) {
      resolve({ code: 127, output: `failed to start: ${(e as Error)?.message}` });
      return;
    }
    const timer = setTimeout(() => {
      output += `\n[keel-board] stopped after ${COMMAND_TIMEOUT_MS / 60_000} min`;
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
  devicesStore,
  (doc) => runCommand(doc, commandContext, execCommandStep, { version: DAEMON_VERSION, device: SELF.defaultName }),
  // The `backup` command waits like the daily sweep while this device is read-only.
  (doc) => {
    const held = doc.command === 'backup' ? backupBlocked('the backup command') : null;
    return held ? `not run: ${held}` : refusal(doc, commandContext);
  },
  (m) => log(m),
);

// ── lifecycle ───────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  checkpoints.load();
  checkpoints.forgetOutsiders(); // the followed projects may have changed while the daemon was down
  log(`data folder ${DATA_DIR}`);
  const tryLine = tryModeLogLine();
  if (tryLine) log(tryLine);
  log(`db_provider=${cfg.dbProvider} firestore_mode=${cfg.firestoreMode}`);
  // Problems left open by the last run, before anything can succeed: the first
  // success of each job or listener resolves its own. (Read later, the first
  // project load below could not close a projects-list problem left by an update,
  // and later loads skip while projects.json is unchanged, so it stayed open.)
  for (const e of openErrors(DATA_DIR)) openProblems.add(e.key);
  // The followed projects (none is fine: no cards, everything else runs).
  await reloadContexts(true);
  // A decision under a project not followed now (realigned or dropped while the daemon was down) is made again.
  if (contextsLoaded) checkpoints.forgetUnfollowed(new Set(contexts.map((c) => c.id)));
  // PocketBase is a local server we own — start it (and its migrations) and
  // wait for health BEFORE any write. Dry-run uses the in-memory provider, so
  // skip it there.
  storeKind = cfg.dbProvider === 'pocketbase' ? 'pocketbase' : 'firestore';
  if (cfg.dbProvider === 'pocketbase' && process.env.KEEL_BOARD_DRYRUN !== '1') {
    pbHandle = await startPocketbase(cfg.pocketbasePort, log);
  }
  // Versioning: publish this build's status first (the write gate reads it), so
  // code still behind on the data format writes nothing before its first read.
  saveVersionStatus();
  log(`Keel ${CODE.version} board (schema ${CODE.schemaVersion}, ${BUILD.mode}${CODE.dev ? `, dev build: ${CODE.devReason}` : ''})${versionStatus.readOnly ? ` — store writes off: ${readOnlyReason(versionStatus) ?? 'read-only'}` : ''}`);
  // Offline mode (Firestore): writes that couldn't reach the store wait in
  // <dataDir>/outbox; the daemon is the one that syncs them.
  const outbox = provider.outbox?.();
  // The flush compares each entry's data format with the store's: unknown
  // until meta/settings is read (nothing flushed), none there counts as 0.
  outbox?.setStoreSchema(() => (settingsRead ? (sharedSettings?.schemaVersion ?? 0) : null));
  if (outbox && process.env.KEEL_BOARD_BACKFILL_ONLY !== '1') startOutboxFlusher(outbox, log, deskRefsAfterFlush);
  eventsOffset = checkpoints.get(EVENTS_PATH)?.byteOffset ?? 0; // resume, don't replay
  ingestEvents(); // catch up overlay offset
  // A leftover events.jsonl from a previous day (daemon was down across midnight)
  // → roll it out now that we've drained it, so today starts a fresh file.
  const evDay = fileDay(EVENTS_PATH);
  if (evDay && evDay !== activeDay) rotateEvents(evDay);
  const running = readLiveProcesses(); // before backfill's first recompute
  liveProcs = running.peers;
  liveSessions = running.terminals.map(toLiveSession);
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
    });
  }
  const idFrom = {
    env: 'from KEEL_DEVICE_ID in the environment',
    config: `stored in ${deviceConfigFile()}`,
    hardware: DEVICE_ID.stored ? `generated, now stored in ${deviceConfigFile()}` : 'generated (not stored)',
    hostname: 'from the host name',
  }[DEVICE_ID.source];
  log(`device ${SELF.deviceId} (${SELF.defaultName}), ${idFrom}`);
  if (deviceIdError) log('devices: WARNING the device id was not stored', deviceIdError);
  if (DEVICE_ID.source === 'hostname') {
    log('devices: WARNING no hardware id on this machine — the device id comes from the host name and is not stored (keel config set keel.KEEL_DEVICE_ID <id> to pin one)');
  }
  if (DEVICE_ID.source === 'config' && DEVICE_ID.hardwareId &&DEVICE_ID.hardwareId !== SELF.deviceId) {
    log(
      `devices: WARNING the device id ${SELF.deviceId} is not this Mac's own (${DEVICE_ID.hardwareId}): ` +
        'the config was copied from another Mac, or the logic board was replaced. If another Mac uses this id, ' +
        'the two fight over the cards: on the copy, keel config unset keel.KEEL_DEVICE_ID and restart keel-board.',
    );
  }
  // The store's listeners (lib/live-mirror.ts); a problem left open by the last run
  // (read at the start of main) is resolved by the first success of each.
  mirror.ensure();
  // Sleep and wake (lib/power.ts): the listeners stop before the Mac sleeps and
  // come back on a full wake, so a DarkWake does not fail them all.
  power = startPowerWatch(join(DATA_DIR, 'cache'), {
    log,
    onSleep: () => {
      if (mirror.isPaused()) return;
      log('power: the Mac is going to sleep: listeners stopped, jobs wait for the wake');
      mirror.pause();
      pausedSince = new Date().toISOString();
      saveDaemonStatus();
    },
    onWake: (how) => {
      if (!mirror.isPaused()) return;
      log(`power: ${how === 'wake' ? 'the Mac woke up' : 'the screens woke up (no wake notice)'}: listeners attached again, jobs run`);
      mirror.resume();
      pluginJobs?.onWake();
      profileSync?.request('wake');
      saveDaemonStatus();
    },
    // Started (again): it can't tell what it missed, so assume awake.
    onReady: () => {
      mirror.resume();
      saveDaemonStatus();
    },
  });
  saveDaemonStatus();
  for (const key of [...openProblems]) {
    // A listener this run doesn't keep (none on PocketBase; masterRequests off this device) can't recover.
    if (key.startsWith('listener:') && !mirror.status().some((s) => `listener:${s.name}` === key && s.state !== 'off')) problemSolved(key);
  }
  if (live) {
    await Promise.race([settingsReady, new Promise<void>((res) => setTimeout(res, 10_000).unref())]);
    // Not delivered: a direct read now when the listener already failed, else at 20 s (M6).
    settingsFallbackTick();
  }
  await Promise.race([
    checkDeviceMode().catch((e) => log('devices: check failed', (e as Error)?.message)),
    new Promise<void>((res) => setTimeout(res, 10_000).unref()),
  ]);
  if (deviceMode) await deviceHeartbeat().catch((e) => log('devices: heartbeat failed', (e as Error)?.message));
  await seedWriteGate();
  // The Inbox before the first cards are written: until its first read the
  // cards carry no threads, and writing them would clear every card's NEEDS
  // YOU sash and Inbox wait on every board until the next tick (each restart,
  // so each update).
  await pollInbox().catch((e) => log('inbox: first read failed', (e as Error)?.message));
  await backfill();
  // Backfill-only mode: ingest once, flush, exit (deterministic verification /
  // one-shot debug). No watchers, no live tailing.
  if (process.env.KEEL_BOARD_BACKFILL_ONLY === '1') {
    log('backfill-only: done, flushing and exiting');
    checkpoints.flush();
    if (writer.close) await writer.close();
    process.exit(0);
  }
  startPluginJobs();
  startProfileSync();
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
  power?.stop();
  pluginJobs?.stop();
  profileSync?.stop();
  mirror.stopAll();
  checkpoints.flush();
  pbHandle?.stop();
  if (writer.close) writer.close().finally(() => process.exit(0));
  else process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

main().catch((e) => {
  console.error('[keel-board] fatal', e);
  process.exit(1);
});
