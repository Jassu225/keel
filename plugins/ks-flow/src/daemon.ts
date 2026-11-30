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
import { startOutboxFlusher } from './lib/db/outbox-flusher.js';
import type {
  DeviceDoc,
  DeviceMasterStatus,
  LiveSession,
  MasterEventDoc,
  MasterRequestDoc,
  ReminderDoc,
  SessionDoc,
  SessionWriter,
  SettingsDoc,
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
import { isMasterDevice, MasterRequestQueue } from './lib/master-device.js';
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
import { pendingSettingsWrite, syncSharedSettings } from './lib/sharedsettings.js';
import { pruneFired, readFired, recordFired, shouldFire, writeFired } from './lib/reminders-fired.js';
import { CardOwners } from './lib/ownership.js';
import { activeRun, doneSweeps, lastSweepAt, listRuns, runStatus, type BackupRun } from './lib/backup-runs.js';
import { createHash } from 'node:crypto';
import { listObjects, readArchiveSettings, resolveGcsConfig, type RemoteObject } from './lib/archive-core.js';
import { bucketRoot, unitStatuses } from './lib/transcript-archive.js';
import { writeBackupStatus, type BackupStatusFile } from './lib/backup-status.js';
import { notify, terminalNotifierAvailable } from './lib/notify.js';
import { ksPluginRoot, liveRoot, rootContext } from './lib/ksroot.js';
import { parseKsSetup } from './lib/update.js';
import { cloneState, detectBuild, realGit } from './lib/build-info.js';
import { announcePatch, marketplaceVersions, newerAnnounced } from './lib/release-announce.js';
import {
  currentRelease,
  decideRelease,
  updateTarget,
  decideVersion,
  newInRelease,
  raisePatch,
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
import {
  currentPhase,
  derivePhaseModel,
  projectWorkflowType,
  unitCompleted,
} from './lib/phasemodel.js';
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
import { liveSources } from './lib/live-sources.js';
import { deadProblemKeys, openErrors, recordError, resolveError } from './lib/errors-log.js';
import { DeviceCommandQueue, refusal, runCommand, type Step, type StepResult } from './lib/device-commands.js';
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
const provider = createProvider(cfg);
const writer: SessionWriter = provider.writer();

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
const SELF = { deviceId: DEVICE_ID.deviceId, defaultName: defaultDeviceName() };
const devicesStore = provider.devices();
/** The command that sets a store up for devices (scripts/one-off/backfill-devices.ts),
 * ready to paste: the ks-flow plugin's own folder and this daemon's data dir. */
function backfillCmd(): string {
  const root = ksPluginRoot('ks-flow');
  const q = (p: string) => `'${p.replace(/'/g, `'\\''`)}'`;
  const src = root ? q(join(root, 'src')) : 'plugins/ks-flow/src';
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
let backfillAsked = false; // "run the backfill" logged once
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

/**
 * This device's version status (<dataDir>/version-status.json): what the board,
 * the SessionStart hook, `ks-setup doctor` and every store writer of this device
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

/** Compare this code with meta/settings (null: not read / no meta/settings), then notice, gate and update. */
function versionTick(settings: SettingsDoc | null): void {
  const wasReadOnly = versionStatus.readOnly;
  const d = decideVersion({
    prev: versionStatus,
    settings,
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
// The store's version only moves when another device runs something newer;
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
/** A newer release was announced in meta/settings.releases: the next releaseTick checks at once. */
let releaseForce = false;

// ── release announcements (lib/release-announce.ts) ─────────────────────────
/** The announced map last acted on (so one announcement starts one check). */
let releasesSeen: string | null = null;
/** meta/settings changed: a release newer than what is installed here → check now. */
function onReleasesAnnounced(settings: SettingsDoc): void {
  const sig = JSON.stringify(settings.releases ?? {});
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
      versionTick(sharedSettings);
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
    return sharedBlocks(JSON.parse(readFileSync(join(DATA_DIR, 'board-settings.json'), 'utf8')));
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
    // The listener's copy (it applies each change itself); none yet: wait for it.
    settings = live.settings.get();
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
    await devicesStore.createSettings({
      ...localSharedSettings(),
      masterDeviceId: SELF.deviceId,
      sharedUpdatedAt: nowIso(),
    });
    settings = await devicesStore.getSettings();
    log('devices: created meta/settings in PocketBase (this device is the master device)');
  }
  if (!settings) {
    if (!backfillAsked) {
      backfillAsked = true;
      log(`devices: no meta/settings in the store — run the one-time backfill on this device: ${backfillCmd()} (see its header). Until then this daemon keeps writing meta/project and no device data.`);
    }
    return;
  }
  if (!live) applySettings(settings);
  await maybeRaiseVersion().catch((e) => log('version: raise failed (retried next minute):', (e as Error)?.message));
  if (!deviceMode) {
    deviceMode = true;
    log(`devices: meta/settings found — device mode on (this device ${SELF.deviceId}, master device ${settings.masterDeviceId})`);
    await onDeviceModeOn();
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

function problem(key: string, title: string, message: string, retryAt: number | null = null): void {
  try {
    const { entry } = recordError(DATA_DIR, { key, title, message, retryAt: retryAt ? new Date(retryAt).toISOString() : null });
    openProblems.add(key);
    if (entry.count === noticeAfter(key)) {
      log(`errors: ${title}: ${message}`);
      notify(`ks-flow-problem-${key}`, `${title} is failing`, `${message}${retryAt ? ' — retrying on its own' : ''}. See the board's Errors page.`);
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
        }),
      ),
      // Each change rewrites devices.json at once (peers, the board's master status).
      devices: mirror.add(
        tap(LIVE.devices, (list) => {
          saveDevicesCache(list);
          onDevicesMemory(list);
        }),
      ),
      foreignCards: mirror.add(tap(LIVE.foreignCards, (list) => onForeignCards(list))),
      reminders: mirror.add(LIVE.reminders),
      openItems: mirror.add(LIVE.openItems),
      // A run or an index entry changed: the board's backup status follows in ~5 s.
      backupRuns: mirror.add(tap(LIVE.backupRuns, () => kickBackupStatus())),
      backupUnits: mirror.add(tap(LIVE.backupUnits, () => kickBackupStatus())),
      // The message board (lib/device-commands.ts): commands for this device.
      deviceCommands: mirror.add(tap(LIVE.deviceCommands, (list) => void commandQueue.take(list))),
      // Only on the master device (syncMasterRequestsListener).
      masterRequests: mirror.add(
        tap(LIVE.masterRequests, (list) => {
          if (list.length) void masterRequests.take(list);
        }),
        false,
      ),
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
  const before = sharedSettings?.masterDeviceId;
  sharedSettings = settings;
  onReleasesAnnounced(settings);
  // First: a newer data format in the store turns this device's writes off
  // before anything else here writes.
  versionTick(settings);
  // masterDeviceId is followed whatever sharedUpdatedAt says: Settings →
  // Devices changes it alone, without a stamp (the stamp guards the blocks only).
  if (before !== settings.masterDeviceId) onMasterDeviceChanged(before ?? null, settings.masterDeviceId);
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
// kept current by the store's listener (another device's card-move).
const owners = new CardOwners(
  SELF.deviceId,
  async (unitId) => {
    const card = await devicesStore.getWorkUnit(unitId);
    return { exists: !!card, deviceId: card?.deviceId ?? null };
  },
  (msg) => log(`ownership: ${msg}`),
);

/** The card is known to belong to another device. */
function isForeign(unitId: string): boolean {
  const o = owners.known(unitId);
  return !!o && o !== SELF.deviceId;
}

/** The cards other devices owned at the last snapshot. */
let foreignBefore = new Set<string>();

/**
 * The foreignCards listener: the cards other devices own. One that leaves the
 * list was moved to this device (ks-flow card-move) or deleted: written here
 * again when this device has its worktree. One that joins it is left alone.
 */
function onForeignCards(list: Array<{ unitId: string; deviceId: string }>): void {
  const now = new Set<string>();
  let movedHere = false;
  for (const { unitId, deviceId } of list) {
    now.add(unitId);
    if (owners.known(unitId) !== deviceId) owners.set(unitId, deviceId);
  }
  for (const unitId of foreignBefore) {
    if (now.has(unitId)) continue;
    owners.set(unitId, SELF.deviceId);
    lastUnitSig.delete(unitId); // its content is the other device's: write ours
    movedHere = true;
  }
  foreignBefore = now;
  if (movedHere) scheduleProjectRecompute();
}

/** The `devices` job: device mode check, then this device's heartbeat (merge; never `name`), then its label. */
async function deviceHeartbeat(): Promise<void> {
  await checkDeviceMode();
  // Every minute: an update's outcome (update-state.json) reaches the status file and the notice.
  versionTick(sharedSettings);
  // And the release check, when it is due (at most hourly).
  releaseTick();
  if (!deviceMode) return;
  const beat: Partial<DeviceDoc> = {
    defaultName: SELF.defaultName,
    platform: process.platform,
    daemonVersion: DAEMON_VERSION,
    schemaVersion: SCHEMA_VERSION,
    devBuild: BUILD.dev,
    devReason: BUILD.devReason,
    lastSeenAt: nowIso(),
    projectPath,
    commonDir: PROJECT_COMMON_DIR,
  };
  await devicesStore.mergeDevice(SELF.deviceId, beat);
  await refreshDeviceLabel();
  await maybeAnnounceRelease().catch((e) => log('version: release announcement failed', (e as Error)?.message));
}

// ── this device's label (lib/device-label.ts) and the devices cache ─────────
// Read every device each heartbeat: give this one a label when it has none (or
// loses a duplicate), keep <dataDir>/device.json's label, name and deviceCount
// current for the CLIs and the session names (`B:KAR-123`), and cache every
// device (with its published sessions) in <dataDir>/devices.json for
// `ks-flow devices` and `ks-flow peers` offline (lib/device-list.ts).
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

/** <dataDir>/devices.json: every device (sessions, master status) for `ks-flow peers` and the board. */
function saveDevicesCache(devices: DeviceDoc[]): void {
  try {
    writeDevicesCache(DATA_DIR, {
      updatedAt: nowIso(),
      self: SELF.deviceId,
      devices: listDevices(devices, SELF.deviceId, sharedSettings?.masterDeviceId ?? null, Date.now()),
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
let lastProjectSig: string | null = null; // last-written meta/project signature (legacy mode write gate)
let lastDeviceSig: string | null = null; // last-written devices/{self} facts signature (write gate)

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
        deviceMode ? Promise.resolve(null) : source.getProject(projectId),
        deviceMode ? devicesStore.getDevice(SELF.deviceId) : Promise.resolve(null),
        source.getWorkUnits(projectId),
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
  briefingSchedule: 'Briefing schedule',
  master: 'Master supervisor',
  masterStatus: 'Master status',
  masterRequests: 'Master requests',
  devices: 'Device heartbeat',
  memory: 'Shared memory sync',
};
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
  const failed = await clock.runFor(unitId);
  catchUpUnitSessions(unitId);
  cardRefresh.set(unitId, {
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
    const sig = docSig(facts);
    if (sig === lastDeviceSig) return;
    // Kept only once the write worked: a failed one is tried again by the next recompute.
    try {
      await devicesStore.mergeDevice(SELF.deviceId, facts);
      lastDeviceSig = sig;
    } catch (e) {
      log('devices: facts not written', (e as Error)?.message);
    }
    return;
  }
  const projectDoc = {
    projectId,
    projectPath,
    commonDir: PROJECT_COMMON_DIR,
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
  await recomputeDevice(joined, deduped);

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
// devices/{self}.sessions: written only when something in them changed (a
// session started or ended, busy/idle, a wait, its card), so at most once per
// 15 s tick. The card match uses the cards as last computed: a new session's
// card shows up on the next tick after its recompute.
let lastPeerSig: string | null = null;
function publishPeerSessions(): void {
  if (!deviceMode) return;
  const sessions = peerSessions(liveProcs, [...lastJoined.values()], (id) => sessionDocs.get(id));
  const sig = peerSessionsSig(sessions);
  if (sig === lastPeerSig) return;
  lastPeerSig = sig;
  devicesStore.mergeDevice(SELF.deviceId, { sessions }).catch((e) => {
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
    // A card's Refresh (the board appends this): bring that card up to date now.
    if (kind === 'RefreshCard') {
      if (typeof ev.unitId === 'string') {
        const unitId = ev.unitId;
        refreshCard(unitId).catch((e) => log(`refresh ${unitId} failed`, (e as Error)?.message));
      }
      continue;
    }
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
      reminders = await writer.getReminders(projectId);
    } catch (e) {
      log('getReminders failed', (e as { message?: string })?.message);
      return; // transient — retry next tick
    }
  }
  const settings = reminderSettings();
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
        if (pauseRec) await writer.deleteReminder(projectId, pauseRec.uid).catch((e) => log('reminders: pause record not deleted', (e as Error)?.message));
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
/** HEAD after the last sync, and the one last written to devices/{self}. */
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
  if (deviceMode && memoryHead && memoryHead !== memoryHeadPublished) {
    await devicesStore.mergeDevice(SELF.deviceId, { memoryHead, memoryAt: new Date().toISOString() });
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
      // Both only on the master device (meta/settings.masterDeviceId).
      briefingSchedule: { every: BRIEFING_TICK_MS, run: briefingScheduleTick },
      master: { every: BRIEFING_TICK_MS, run: masterSuperviseTick },

      // The master device: its master's status to devices/{self}.master (when
      // it changed), and other devices' masterRequests (the listener's fallback).
      masterStatus: { every: TICK_MS, run: masterStatusTick },
      masterRequests: { every: TICK_MS, run: masterRequestsTick },

      // This device's record (devices/{id}) and the device-mode check.
      devices: { every: DEVICE_HEARTBEAT_MS, run: deviceHeartbeat },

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
    // The backupRuns listener's copy (the newest 100: today's sweep and the
    // catch-up's 24 h are among them); none yet: the check waits for it.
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

/** Whose runs count here: this device's in device mode; before the backfill, every run (one device). */
function backupSelf(): string | undefined {
  return deviceMode ? SELF.deviceId : undefined;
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
/** Record a master event (lib/master-events), stamped with this device. */
function recordEvent(doc: MasterEventDoc, l: (...a: unknown[]) => void = log): Promise<void> {
  return recordMasterEvent(briefingStore, projectId, { ...doc, deviceId: SELF.deviceId }, l);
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
  // The open items listener's copy (Firestore); none yet: next minute.
  const items = live ? live.openItems.get() : await briefingStore.getBriefingItems(projectId, { status: 'open' });
  if (!items) return;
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
// One master, on the device meta/settings.masterDeviceId names. Only its
// daemon runs the two jobs above, publishes the master's status to
// devices/{self}.master and takes other devices' masterRequests. Before the
// device backfill every device is its own master (as before).

/** This device runs the master. */
function masterHere(): boolean {
  return isMasterDevice(sharedSettings, SELF.deviceId, deviceMode);
}

/** Store-side master work applies in device mode, and not on PocketBase (one device, the board uses local files). */
function masterStoreSide(): boolean {
  return deviceMode && provider.name !== 'pocketbase';
}


/** meta/settings named a (new) master device: start or stop being it. */
function onMasterDeviceChanged(before: string | null, now: string): void {
  const self = SELF.deviceId;
  if (before !== null) log(`devices: master device is now ${now}${now === self ? ' (this device)' : ''}`);
  if (now === self) {
    if (before !== null && before !== self) log('master: this device is the master device now — the Briefing schedule and the master supervisor run here');
  } else if (before === self) {
    log(`master: ${now} is the master device now — the Briefing schedule and the master supervisor stop here; a master session still running on this device is left as it is`);
  }
  syncMasterRequestsListener();
  scheduleMasterPublish();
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

// devices/{self}.master: always written whole (every field, nulls included),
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
  if (!deviceMode || masterPublishing) return;
  masterPublishing = true;
  try {
    if (!masterHere()) {
      if (lastMasterSig === 'null') return;
      await devicesStore.mergeDevice(SELF.deviceId, { master: null });
      lastMasterSig = 'null';
      return;
    }
    const b = briefingSettings();
    const st = readMasterStatus(MASTER_DIR, { briefing: { enabled: b.enabled, schedule: b.schedule } });
    const sig = masterStatusSig(st);
    if (sig === lastMasterSig) return;
    await devicesStore.mergeDevice(SELF.deviceId, { master: st as unknown as DeviceMasterStatus });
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

const masterRequests = new MasterRequestQueue(devicesStore, handleMasterRequest, (m) => log(m));

/** The masterRequests listener runs while this is the master device (Firestore). */
function syncMasterRequestsListener(): void {
  live && mirror.want('masterRequests', masterStoreSide() && masterHere());
}

/** The `masterRequests` job: keeps the listener on the master device only; PocketBase reads them. */
async function masterRequestsTick(): Promise<void> {
  if (live) {
    syncMasterRequestsListener();
    return;
  }
  if (!masterStoreSide() || !masterHere()) return;
  await masterRequests.take();
}

// ── the message board (lib/device-commands.ts) ─────────────────────────────
// Commands for this device (deviceCommands where to == self) arrive through
// the deviceCommands listener; each is checked, taken once and run here, and
// its outcome written back onto its doc (the board's Commands page).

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
  devicesStore,
  (doc) => runCommand(doc, commandContext, execCommandStep, { version: DAEMON_VERSION, device: SELF.defaultName }),
  (doc) => refusal(doc, commandContext),
  (m) => log(m),
);

// ── lifecycle ───────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  checkpoints.load();
  log(`project ${projectId} (${projectPath}) common-dir ${PROJECT_COMMON_DIR}`);
  log(`db_provider=${cfg.dbProvider} firestore_mode=${cfg.firestoreMode}`);
  // PocketBase is a local server we own — start it (and its migrations) and
  // wait for health BEFORE any write. Dry-run uses the in-memory provider, so
  // skip it there.
  if (cfg.dbProvider === 'pocketbase' && process.env.KS_FLOW_DRYRUN !== '1') {
    pbHandle = await startPocketbase(cfg.pocketbasePort, log);
  }
  // Versioning: publish this build's status first (the write gate reads it), so
  // code still behind on the data format writes nothing before its first read.
  saveVersionStatus();
  log(`ks-flow ${CODE.version} (schema ${CODE.schemaVersion}, ${BUILD.mode}${CODE.dev ? `, dev build: ${CODE.devReason}` : ''})${versionStatus.readOnly ? ' — still behind on the data format: store writes off' : ''}`);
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
  mirror.ensure();
  for (const key of [...openProblems]) {
    // A listener this run doesn't keep (none on PocketBase; masterRequests off this device) can't recover.
    if (key.startsWith('listener:') && !mirror.status().some((s) => `listener:${s.name}` === key && s.state !== 'off')) problemSolved(key);
  }
  if (live) {
    await Promise.race([settingsReady, new Promise<void>((res) => setTimeout(res, 10_000).unref())]);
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
  if (process.env.KS_FLOW_BACKFILL_ONLY === '1') {
    log('backfill-only: done, flushing and exiting');
    checkpoints.flush();
    if (writer.close) await writer.close();
    process.exit(0);
  }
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
  if (writer.close) writer.close().finally(() => process.exit(0));
  else process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

main().catch((e) => {
  console.error('[ks-flow] fatal', e);
  process.exit(1);
});
