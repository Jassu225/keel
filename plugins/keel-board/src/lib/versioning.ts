// lib/versioning.ts — which keel-board every device runs, against the store's
// (README "Versioning"). Pure, plus the local status file.
//
// meta/settings holds two numbers:
//   schemaVersion  an integer, raised only by a change that breaks older code
//                  (SCHEMA_VERSION below). A device whose code is older is
//                  BEHIND ON THE DATA FORMAT: its daemon drops every store write
//                  (never queued: replaying old-format writes after the update
//                  would undo the new format) and its board goes read-only.
//   version        the release: keel-board's plugin.json version (semver). A device
//                  behind only on this keeps working, shows a banner and updates.
// plus versionBy (deviceId) and versionAt. A daemon running newer code raises
// them on start, in a transaction, only upward; a dev build (a clone not on
// main, or with uncommitted changes) never does.
//
// <dataDir>/version-status.json is this device's view, written by its daemon:
// the board (read-only flag, banner), the SessionStart hook, `keel setup doctor`
// and every store writer in this device's processes (the write gate) read it.
//
// The store only says another device runs something newer. A new Keel release
// is found by the daemon itself: at most hourly (decideRelease) it runs keel's
// `keel setup update --check --json`, keeps the answer in
// <dataDir>/release-check.json, and when it says "available" starts the same
// `keel-board update` it starts for a store that is ahead.
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The data format this code writes. Raise it only for a change older code would break.
 * 5: settings per project (meta/settings.projectSettings): older code would keep
 * applying the top-level blocks to every project (a backup the person turned off).
 */
export const SCHEMA_VERSION = 5;

/**
 * The first data format with projects (`<projectId>~<unit>` card ids, a
 * projectId on every project row). A store below it is raised by nothing but
 * `keel-board migrate-projects` (raisePatch never does), and every device on code
 * at or past it waits read-only until then (Standing.needsProjectMove).
 */
export const PROJECT_MOVE_SCHEMA = 2;

/** The collections whose rows the project move rewrites (spec section 3, D4). */
export const PROJECT_ROW_COLLECTIONS = ['workUnits', 'sessions', 'backupUnits', 'backupRuns'] as const;

/**
 * The `schemaVersion` a new `meta/settings` gets (spec section 3, "Rule for
 * every place that creates meta/settings"): PROJECT_MOVE_SCHEMA when the store
 * holds no row of PROJECT_ROW_COLLECTIONS (nothing to move), else 1 (the old
 * rows still need `keel-board migrate-projects`). `counts` maps a collection to
 * how many rows it holds; a missing one counts as none.
 */
export function initialSchemaVersion(counts: Partial<Record<string, number>>): number {
  const any = PROJECT_ROW_COLLECTIONS.some((c) => (counts[c] ?? 0) > 0);
  return any ? 1 : PROJECT_MOVE_SCHEMA;
}

/** version-status.json's `readOnlyWhy`: why store writes are off here. */
export type ReadOnlyWhy = 'schema-behind' | 'needs-project-move' | 'settings-unread';
export const NEEDS_PROJECT_MOVE: ReadOnlyWhy = 'needs-project-move';
/**
 * New code (a release or data format other than the last status file's, or no
 * file) has not read meta/settings in this run yet: it does not know whether
 * the store is ahead of it or waits for the project move, so it writes nothing
 * until the first read (found, or found missing) clears this (review round 25 M3).
 */
export const SETTINGS_UNREAD: ReadOnlyWhy = 'settings-unread';
export const SETTINGS_UNREAD_MESSAGE = "keel-board is starting: waiting for the store's settings";
/** The board's banner while `settings-unread` (web/lib/versioning.ts says the same; round 26 M6). */
export const SETTINGS_UNREAD_BANNER = "keel-board is starting and has not reached the store's settings yet; your changes wait and are sent once it does";

/** The message for a device waiting on the one-time project move (board banner, notice, doctor, 409). */
export const NEEDS_PROJECT_MOVE_MESSAGE =
  'Your data needs the one-time project move: run `keel-board migrate-projects` in a terminal on one Mac.';

export const VERSION_STATUS_FILE = 'version-status.json';
export const UPDATE_STATE_FILE = 'update-state.json';
/** Auto-update tries at most this often. */
export const UPDATE_RETRY_MS = 60 * 60_000;
/** After "busy" (another update held keel setup's lock), the next try waits this long. */
export const UPDATE_BUSY_RETRY_MS = 10 * 60_000;
export const RELEASE_CHECK_FILE = 'release-check.json';
/** The release check runs at most this often. */
export const RELEASE_CHECK_MS = 60 * 60_000;
/** After a check that found keel setup busy, the next one waits this long. */
export const RELEASE_BUSY_RETRY_MS = 10 * 60_000;

// ── semver ──────────────────────────────────────────────────────────────────

interface Semver {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

export function parseSemver(v: unknown): Semver | null {
  if (typeof v !== 'string') return null;
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] };
}

/** -1, 0 or 1, by semver precedence (a pre-release sorts before its release).
 * Something that isn't semver sorts before any version; two such are equal. */
export function compareSemver(a: unknown, b: unknown): number {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (const k of ['major', 'minor', 'patch'] as const) {
    if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  }
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

// ── code vs store ───────────────────────────────────────────────────────────

/** What this device runs. */
export interface CodeVersion {
  version: string;
  schemaVersion: number;
  /** A clone not on main, or with uncommitted changes: never raises, never auto-updates. */
  dev: boolean;
  devReason: string | null;
}

/** meta/settings' version fields. */
export interface StoreVersion {
  schemaVersion?: number | null;
  version?: string | null;
  versionBy?: string | null;
  versionAt?: string | null;
  /** `keel-board migrate-projects`' claim: while it is `running`, code past the move waits (Standing.needsProjectMove). */
  projectMove?: { state?: string | null } | null;
}

const storeSchema = (s: StoreVersion | null | undefined): number =>
  typeof s?.schemaVersion === 'number' && Number.isFinite(s.schemaVersion) ? s.schemaVersion : 0;

/**
 * The merge that raises meta/settings to this code, or null: only upward,
 * never from a dev build, and never onto a store with no meta/settings (that
 * is the device backfill's to create).
 */
export function raisePatch(store: StoreVersion | null, code: CodeVersion, by: string, at: string): Omit<StoreVersion, 'projectMove'> | null {
  if (code.dev || !store) return null;
  const patch: Omit<StoreVersion, 'projectMove'> = {};
  // Never from before the project move (1 → 2): only `keel-board migrate-projects` raises that.
  const was = storeSchema(store);
  if (code.schemaVersion > was && !(was < PROJECT_MOVE_SCHEMA && code.schemaVersion >= PROJECT_MOVE_SCHEMA)) {
    patch.schemaVersion = code.schemaVersion;
  }
  if (parseSemver(code.version) && compareSemver(code.version, store.version) > 0) patch.version = code.version;
  if (Object.keys(patch).length === 0) return null;
  return { ...patch, versionBy: by, versionAt: at };
}

export interface Standing {
  storeVersion: string | null;
  storeSchemaVersion: number;
  /** The store's release is newer than this code's. */
  versionBehind: boolean;
  /** The store's data format is newer than this code's: no store writes here. */
  schemaBehind: boolean;
  /**
   * meta/settings exists but its data format is below the project move's while
   * this code's is at or past it: the data is still in the one-project shape,
   * so no store writes here either, until `keel-board migrate-projects` ran.
   * Also true, whatever the data format, while that move is running
   * (`meta/settings.projectMove.state === 'running'`): it raises the format
   * first and moves the rows after. Never true without a meta/settings (a new
   * board has nothing to move).
   */
  needsProjectMove: boolean;
}

export function standing(store: StoreVersion | null, code: CodeVersion): Standing {
  const storeVersion = typeof store?.version === 'string' && store.version ? store.version : null;
  const storeSchemaVersion = storeSchema(store);
  const moving = store?.projectMove?.state === 'running';
  return {
    storeVersion,
    storeSchemaVersion,
    versionBehind: !!storeVersion && compareSemver(storeVersion, code.version) > 0,
    schemaBehind: storeSchemaVersion > code.schemaVersion,
    needsProjectMove: !!store && code.schemaVersion >= PROJECT_MOVE_SCHEMA && (storeSchemaVersion < PROJECT_MOVE_SCHEMA || moving),
  };
}

// ── the update's own record (written by `keel-board update`) ───────────────────

export interface UpdateState {
  /** busy: another update held keel setup's lock, nothing was done (retried after UPDATE_BUSY_RETRY_MS). */
  state: 'running' | 'ok' | 'failed' | 'refused' | 'busy';
  startedAt: string;
  endedAt?: string | null;
  from?: string | null;
  to?: string | null;
  /** Why it failed or was refused. */
  reason?: string | null;
  pid?: number | null;
  /** auto: started by the daemon; manual: `keel-board update` by hand. */
  by?: 'auto' | 'manual';
  /** What the update aimed at (updateTarget: the store's version, or the new
   * release), so a target that appears later isn't held by the hourly limit. */
  target?: string | null;
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

export function readUpdateState(dataDir: string): UpdateState | null {
  return readJson<UpdateState>(join(dataDir, UPDATE_STATE_FILE));
}

export function writeUpdateState(dataDir: string, s: UpdateState): void {
  writeJsonAtomic(join(dataDir, UPDATE_STATE_FILE), s);
}

/**
 * May the daemon start `keel-board update` now? Not while one runs (its pid is
 * alive), and not within an hour of the last try, whatever its outcome; after
 * "busy" (another update held the lock), ten minutes after it.
 */
export function mayAutoUpdate(
  last: UpdateState | null,
  now: number,
  alive: (pid: number) => boolean,
  target: string | null = null,
): boolean {
  if (!last) return true;
  if (last.state === 'running' && last.pid && alive(last.pid)) return false;
  if (last.state === 'busy') {
    const b = Date.parse(last.endedAt ?? last.startedAt);
    return !Number.isFinite(b) || now - b >= UPDATE_BUSY_RETRY_MS;
  }
  // The hourly limit stops a loop on a target an update already tried (and
  // didn't reach); a newer target, e.g. a release out since the last update,
  // goes ahead now. A record with no target (a manual or older update) never
  // aimed at this one.
  if (target && (last.target ?? null) !== target) return true;
  const t = Date.parse(last.startedAt);
  return !Number.isFinite(t) || now - t >= UPDATE_RETRY_MS;
}

// ── the release check (`keel setup update --check --json`, run by the daemon) ─

/** One Keel plugin as the check saw it: the oldest installed copy and the newest release. */
export interface ReleasePlugin {
  plugin: string;
  installed: string | null;
  latest: string | null;
}

/** VersionStatus.release: the last check's answer (`keel setup doctor`'s keel-board:release line reads it). */
export interface ReleaseStatus {
  checkedAt: string;
  state: 'available' | 'current' | 'failed' | 'refused';
  plugins: ReleasePlugin[];
  /** Why it failed or was refused. */
  reason: string | null;
}

/** <dataDir>/release-check.json: the last answer, plus when keel setup was last found busy. */
export interface ReleaseCheck {
  /** null: no answer yet (only "busy" so far). */
  checkedAt: string | null;
  state: ReleaseStatus['state'] | 'busy';
  plugins: ReleasePlugin[];
  reason: string | null;
  /** The last try found another update holding keel setup's lock (the answer above is kept). */
  busyAt?: string | null;
}

export function readReleaseCheck(dataDir: string): ReleaseCheck | null {
  return readJson<ReleaseCheck>(join(dataDir, RELEASE_CHECK_FILE));
}

export function writeReleaseCheck(dataDir: string, c: ReleaseCheck): void {
  writeJsonAtomic(join(dataDir, RELEASE_CHECK_FILE), c);
}

const updateRunning = (u: UpdateState | null, alive: (pid: number) => boolean): boolean =>
  u?.state === 'running' && !!u.pid && alive(u.pid);

/**
 * The check's answer no longer holds (re-checked at once): an update finished
 * after it, or a plugin's installed version now differs from the one it
 * recorded (a `keel setup update` run by hand, or by another keel-board, leaves no
 * update record here).
 */
function checkOutdated(c: ReleaseCheck, update: UpdateState | null, installed: Record<string, string | null> = {}): boolean {
  for (const p of c.plugins ?? []) {
    const now = installed[p.plugin];
    if (now && p.installed && now !== p.installed) return true;
  }
  if (update?.state !== 'ok') return false;
  const ended = Date.parse(update.endedAt ?? '');
  const at = Date.parse(c.checkedAt ?? '');
  return Number.isFinite(ended) && Number.isFinite(at) && ended > at;
}

/**
 * Run the release check now? Never from a dev build (it never updates
 * itself), never while an update runs; at most hourly, but at once after an
 * update succeeded (the last answer is out of date), and ten minutes after
 * keel setup was found busy.
 */
export function decideRelease(
  prev: ReleaseCheck | null,
  now: number,
  code: CodeVersion,
  update: UpdateState | null,
  alive: (pid: number) => boolean = () => true,
  /** Each plugin's installed version now (plugin → version), to spot an update made elsewhere. */
  installed: Record<string, string | null> = {},
  /** A newer release was announced in the store (lib/release-announce.ts): check now. */
  force = false,
): boolean {
  if (code.dev) return false;
  if (updateRunning(update, alive)) return false;
  if (!prev) return true;
  const busy = Date.parse(prev.busyAt ?? '');
  if (Number.isFinite(busy) && now - busy < RELEASE_BUSY_RETRY_MS) return false;
  if (force) return true;
  const at = Date.parse(prev.checkedAt ?? '');
  if (!Number.isFinite(at)) return true;
  if (checkOutdated(prev, update, installed)) return true;
  return now - at >= RELEASE_CHECK_MS;
}

/** What `keel setup update --check --json` printed (its JSON line, parsed), as the record to keep. */
export function releaseCheckFrom(
  r: { code: number; json: { state?: string; plugins?: { plugin?: string; from?: string | null; to?: string | null }[]; reason?: string | null } | null; out: string },
  prev: ReleaseCheck | null,
  now: string,
): ReleaseCheck {
  const j = r.json;
  if (r.code === 3 || j?.state === 'busy') {
    return { ...(prev ?? { checkedAt: null, state: 'busy', plugins: [], reason: j?.reason ?? 'another update is running' }), busyAt: now };
  }
  const plugins: ReleasePlugin[] = (j?.plugins ?? [])
    .filter((p) => typeof p?.plugin === 'string' && p.plugin)
    .map((p) => ({ plugin: p.plugin as string, installed: p.from ?? null, latest: p.to ?? null }));
  const known = j?.state === 'available' || j?.state === 'current' || j?.state === 'failed' || j?.state === 'refused';
  if (j && known) return { checkedAt: now, state: j.state as ReleaseStatus['state'], plugins, reason: j.reason ?? null };
  const tail = r.out.trim().split('\n').slice(-2).join(' | ').slice(-300);
  const reason =
    r.code === 2
      ? 'this keel has no `keel setup update --check` (an older keel)'
      : `keel setup update --check gave no result (exit ${r.code})${tail ? `: ${tail}` : ''}`;
  return { checkedAt: now, state: r.code === 2 ? 'refused' : 'failed', plugins, reason };
}

/** The plugins the release brings: newer than the copy installed. */
export function newInRelease(r: Pick<ReleaseStatus, 'plugins'> | null | undefined): ReleasePlugin[] {
  return (r?.plugins ?? []).filter((p) => p.latest && compareSemver(p.latest, p.installed) > 0);
}

/**
 * The release status this device shows: the last answer, or null (no answer
 * yet, a dev build, or an update succeeded since: the answer is out of date).
 */
export function currentRelease(c: ReleaseCheck | null, update: UpdateState | null, code: Pick<CodeVersion, 'dev'>): ReleaseStatus | null {
  if (!c || code.dev || !c.checkedAt || c.state === 'busy') return null;
  if (checkOutdated(c, update)) return null;
  return { checkedAt: c.checkedAt, state: c.state, plugins: c.plugins ?? [], reason: c.reason ?? null };
}

// ── this device's status file ───────────────────────────────────────────────

export interface VersionStatus {
  deviceId: string;
  deviceName: string;
  /** This code's release and data format. */
  version: string;
  schemaVersion: number;
  dev: boolean;
  devReason: string | null;
  /** How this keel-board was installed: the update's path. */
  mode: 'keel' | 'marketplace' | 'clone' | 'unknown';
  /** meta/settings' numbers (null / 0 before the device backfill, or before the first read). */
  storeVersion: string | null;
  storeSchemaVersion: number;
  versionBehind: boolean;
  schemaBehind: boolean;
  /** Waiting for the one-time project move (see Standing); absent from a file an older daemon wrote. */
  needsProjectMove?: boolean;
  /** No store writes from this device (its daemon drops them; its board answers 409). */
  readOnly: boolean;
  /** Why it is read-only (null/absent when it is not). */
  readOnlyWhy?: ReadOnlyWhy | null;
  update: UpdateState | null;
  /** The daemon's last release check (`keel setup update --check`); null: none, out of date, or a dev build. */
  release: ReleaseStatus | null;
  /** Behind on purpose: the release a person went back from (keel setup copies use); absent from an older daemon's file. */
  heldFrom?: string | null;
  /** The notice last sent for this state (so a restart doesn't repeat it). */
  notified?: string | null;
  updatedAt: string;
}

export function readVersionStatus(dataDir: string): VersionStatus | null {
  return readJson<VersionStatus>(join(dataDir, VERSION_STATUS_FILE));
}

export function writeVersionStatus(dataDir: string, s: VersionStatus): void {
  writeJsonAtomic(join(dataDir, VERSION_STATUS_FILE), s);
  blockCache.delete(dataDir);
}

/** The reason store writes are off on this device, for a log line or a 409. */
export function readOnlyReason(
  s: (Pick<VersionStatus, 'readOnly' | 'schemaVersion' | 'storeSchemaVersion' | 'needsProjectMove'> & { readOnlyWhy?: ReadOnlyWhy | null }) | null,
): string | null {
  if (!s?.readOnly) return null;
  if (s.needsProjectMove) return NEEDS_PROJECT_MOVE_MESSAGE;
  if (s.readOnlyWhy === SETTINGS_UNREAD) return SETTINGS_UNREAD_MESSAGE;
  return `keel-board on this device is behind on the data format (schema ${s.schemaVersion} < ${s.storeSchemaVersion}): store writes are off until it updates (keel-board update)`;
}

/** Why store writes are off (the same order as readOnlyReason), or null. */
function readOnlyWhyFrom(s: (Pick<VersionStatus, 'readOnly' | 'needsProjectMove'> & { readOnlyWhy?: ReadOnlyWhy | null }) | null): ReadOnlyWhy | null {
  if (!s?.readOnly) return null;
  if (s.needsProjectMove) return NEEDS_PROJECT_MOVE;
  return s.readOnlyWhy === SETTINGS_UNREAD ? SETTINGS_UNREAD : 'schema-behind';
}

const blockCache = new Map<string, { mtimeMs: number; reason: string | null; why: ReadOnlyWhy | null }>();

function blockOf(dataDir: string): { reason: string | null; why: ReadOnlyWhy | null } {
  const path = join(dataDir, VERSION_STATUS_FILE);
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    blockCache.delete(dataDir);
    return { reason: null, why: null };
  }
  const hit = blockCache.get(dataDir);
  if (hit && hit.mtimeMs === mtimeMs) return hit;
  const s = readVersionStatus(dataDir);
  const entry = { mtimeMs, reason: readOnlyReason(s), why: readOnlyWhyFrom(s) };
  blockCache.set(dataDir, entry);
  return entry;
}

/**
 * The write gate: why this device may not write the store now, or null. Read
 * from the status file (cached on its mtime, so a writer may call it on every
 * write), so every process of this device — daemon, backup CLI, Briefing CLI —
 * stops together.
 */
export function storeWriteBlock(dataDir: string): string | null {
  return blockOf(dataDir).reason;
}

/**
 * The write gate only waits: this device's daemon (new code) has not read
 * meta/settings yet (`settings-unread`). An outbox QUEUES its writes then (the
 * flush waits for the read, and parks an entry below the store's data format);
 * behind on the data format or waiting for the project move, writes are
 * DROPPED. Direct writes (create, transactions) are refused either way, but
 * PocketBase's meta/settings create, which is that first read's outcome.
 */
export function storeWriteWaits(dataDir: string): boolean {
  return blockOf(dataDir).why === SETTINGS_UNREAD;
}

/**
 * The status a daemon starts with, before it has read meta/settings. The last
 * file is kept only while the code is the same (its read-only flag and reason
 * included: still behind, still waiting for the move, or still never read).
 * New code (another release or data format, or no file) starts READ-ONLY,
 * `settings-unread`, until its first read of meta/settings in this run (found,
 * or found missing): the board, its outbox, the CLIs and the daemon's own
 * store writers all read this file, so nothing is written in a format the store
 * may have left behind (review round 25 M3; decideVersion clears it). Writes
 * that go through an outbox are queued meanwhile, not dropped (storeWriteWaits,
 * round 26 M6); the flush waits for the read.
 */
export function startupStatus(prev: VersionStatus | null, base: Omit<VersionStatus, 'storeVersion' | 'storeSchemaVersion' | 'versionBehind' | 'schemaBehind' | 'needsProjectMove' | 'readOnly' | 'readOnlyWhy' | 'updatedAt'>, now: string): VersionStatus {
  const same = !!prev && prev.version === base.version && prev.schemaVersion === base.schemaVersion;
  const keep = same && prev ? prev : null;
  const st = keep ? standing({ version: keep.storeVersion, schemaVersion: keep.storeSchemaVersion }, base) : null;
  // Not recomputed: a status that never read the store records schema 0, which is not "needs the move".
  const needsMove = keep?.needsProjectMove ?? false;
  const schemaBehind = st?.schemaBehind ?? false;
  const unread = !keep || keep.readOnlyWhy === SETTINGS_UNREAD;
  return {
    ...base,
    storeVersion: keep?.storeVersion ?? null,
    storeSchemaVersion: keep?.storeSchemaVersion ?? 0,
    versionBehind: st?.versionBehind ?? false,
    schemaBehind,
    needsProjectMove: needsMove,
    readOnly: schemaBehind || needsMove || unread,
    readOnlyWhy: readOnlyWhyOf(schemaBehind, needsMove, unread),
    notified: keep?.notified ?? null,
    updatedAt: now,
  };
}

/** Why writes are off: the data format ahead of this code first, else the move still to do, else meta/settings not read yet. */
export function readOnlyWhyOf(schemaBehind: boolean, needsProjectMove: boolean, settingsUnread = false): ReadOnlyWhy | null {
  return schemaBehind ? 'schema-behind' : needsProjectMove ? NEEDS_PROJECT_MOVE : settingsUnread ? SETTINGS_UNREAD : null;
}

/** What an update now would aim at: the store's version when behind it, else the
 * new release (its plugins and versions), else null. */
export function updateTarget(s: Pick<VersionStatus, 'versionBehind' | 'schemaBehind' | 'storeVersion'> & { release?: ReleaseStatus | null }): string | null {
  if ((s.versionBehind || s.schemaBehind) && s.storeVersion) return `store ${s.storeVersion}`;
  const fresh = s.release?.state === 'available' ? newInRelease(s.release) : [];
  return fresh.length ? `release ${fresh.map((p) => `${p.plugin} ${p.latest}`).join(', ')}` : null;
}

/** One line on this device's state, or null when it is up to date (macOS notice, SessionStart, doctor). */
export function behindMessage(
  s: Pick<VersionStatus, 'deviceName' | 'version' | 'storeVersion' | 'schemaVersion' | 'storeSchemaVersion' | 'versionBehind' | 'schemaBehind' | 'dev' | 'devReason' | 'update'> & {
    needsProjectMove?: boolean;
    release?: ReleaseStatus | null;
    heldFrom?: string | null;
  },
  willUpdate: boolean,
): string | null {
  // An update does not help (this code is new enough): only the move does.
  if (s.needsProjectMove && !s.schemaBehind && !s.versionBehind) return NEEDS_PROJECT_MOVE_MESSAGE;
  const failed = s.update && (s.update.state === 'failed' || s.update.state === 'refused') ? (s.update.reason ?? 'see update.log') : null;
  // Another update holds keel setup's lock: this device is being updated.
  const updating = willUpdate || (!s.dev && s.update?.state === 'busy');
  const fresh = s.release?.state === 'available' ? newInRelease(s.release) : [];
  if (!s.versionBehind && !s.schemaBehind) {
    if (fresh.length) {
      // The target is in the head (before ": "), so a newer release is a new notice.
      const what = `a new Keel release on ${s.deviceName} (${fresh.map((p) => `${p.plugin} ${p.latest}`).join(', ')})`;
      if (updating) return `${what}: updating`;
      const why = failed ?? (s.update?.state === 'ok' ? 'the last update did not bring it up to date' : 'update by hand');
      return `${what}: run \`keel setup update\` (${why})`;
    }
    if (failed) return `keel-board on ${s.deviceName} could not update: run \`keel-board update\` (${failed})`;
    return null;
  }
  const what = s.versionBehind
    ? `is behind (${s.version} → ${s.storeVersion})`
    : `is behind on the data format (schema ${s.schemaVersion} → ${s.storeSchemaVersion})`;
  const ro = s.schemaBehind ? '; its board is read-only' : '';
  if (updating) return `keel-board on ${s.deviceName} ${what}${ro}: updating`;
  if (s.heldFrom) return `keel-board on ${s.deviceName} ${what}${ro}: held by \`keel setup copies use\` until a release newer than ${s.heldFrom}`;
  const reason = s.dev
    ? `dev build: ${s.devReason ?? 'not a release'}`
    : (failed ?? (s.update?.state === 'ok' ? 'the last update did not bring it up to date' : 'update by hand'));
  return `keel-board on ${s.deviceName} ${what}${ro}: run \`keel-board update\` (${reason})`;
}

/** What the daemon does with a fresh read of meta/settings (or its heartbeat). */
export interface VersionDecision {
  status: VersionStatus;
  /** A macOS notice to send now (a new state), or null. */
  notice: string | null;
  /** Start `keel-board update` now. */
  launchUpdate: boolean;
}

export function decideVersion(input: {
  prev: VersionStatus;
  settings: StoreVersion | null;
  code: CodeVersion;
  mode: VersionStatus['mode'];
  update: UpdateState | null;
  /** The daemon's last release check (release-check.json); absent: none. */
  release?: ReleaseCheck | null;
  /** The release a person went back from on this Mac (heldRelease): up to it, an update would move nothing. */
  held?: string | null;
  now: number;
  alive: (pid: number) => boolean;
  /**
   * meta/settings has been read in this run (found, or found missing). False
   * (with `settings` null) keeps a `settings-unread` start read-only; absent
   * counts as read. A non-null `settings` is a read.
   */
  settingsRead?: boolean;
}): VersionDecision {
  const { prev, code, mode, update, now, alive } = input;
  const release = currentRelease(input.release ?? null, update, code);
  // No meta/settings yet (before the backfill, or not read): keep what is known.
  const st = input.settings
    ? standing(input.settings, code)
    : {
        storeVersion: prev.storeVersion,
        storeSchemaVersion: prev.storeSchemaVersion,
        versionBehind: prev.versionBehind,
        schemaBehind: prev.schemaBehind,
        needsProjectMove: prev.needsProjectMove ?? false,
      };
  // Behind the store, or a new release the check found.
  const held = input.held && (st.versionBehind || st.schemaBehind) && (!st.storeVersion || compareSemver(st.storeVersion, input.held) <= 0) ? input.held : null;
  const behind = (!held && (st.versionBehind || st.schemaBehind)) || (release?.state === 'available' && newInRelease(release).length > 0);
  // A dev build never updates itself; nor does a folder that is neither a clone nor an install.
  const canAuto = behind && !code.dev && mode !== 'unknown';
  const running = updateRunning(update, alive);
  const target = updateTarget({ ...st, release });
  const launchUpdate = canAuto && !running && mayAutoUpdate(update, now, alive, target);
  // Still waiting for the first read: a start's `settings-unread` stays.
  const unread = !input.settings && input.settingsRead === false && prev.readOnlyWhy === SETTINGS_UNREAD;
  const status: VersionStatus = {
    ...prev,
    version: code.version,
    schemaVersion: code.schemaVersion,
    dev: code.dev,
    devReason: code.devReason,
    mode,
    ...st,
    readOnly: st.schemaBehind || st.needsProjectMove || unread,
    readOnlyWhy: readOnlyWhyOf(st.schemaBehind, st.needsProjectMove, unread),
    update,
    release,
    heldFrom: held,
    updatedAt: new Date(now).toISOString(),
  };
  const msg = behindMessage(status, launchUpdate || running);
  // One notice per state: "updating" once per target (an hourly retry after a
  // failure says nothing new), and each different failure once.
  const head = (m: string): string => m.split(': ')[0];
  let notice: string | null = null;
  let notified = prev.notified ?? null;
  if (!msg) notified = null;
  else if (msg.endsWith(': updating')) {
    if (!notified || head(notified) !== head(msg)) notice = notified = msg;
  } else if (msg !== notified) notice = notified = msg;
  status.notified = notified;
  return { status, notice, launchUpdate };
}
