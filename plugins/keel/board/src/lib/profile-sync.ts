// lib/profile-sync.ts — the profile and settings of each project, kept in step between this
// Mac's `~/.keel/config/projects.json` and the store (docs/project-layers-contract.md sections 6-8,
// docs/project-layers.md "Syncing between Macs").
//
// Three copies per followed project are compared:
//   F  this Mac's entry in projects.json: `keelProfile` and `settings` (read here, NEVER written
//      here: every write goes through `keel project sync-write`, so keel's lock and merge apply);
//   S  <dataDir>/projects.synced.json: what was last synced (the common ancestor);
//   T  the store: `projects/<id>.profile` with `profileUpdatedAt` (the STORE's clock,
//      lib/db/server-time.ts) and `meta/settings.projectSettings[<id>]`.
//
// The decision table (decideProfile; "F changed" = F differs from S, "T newer" = T's stamp is later
// than S's):
//   F == T                              converge: S := T and the file's keelProfileUpdatedAt/By := T's
//                                       (an acknowledged push, a crash between a file write and S, two
//                                       Macs that imported the same profile: never a conflict)
//   pushed and queued offline, F same   wait for the snapshot that shows it (an hour at most)
//   no F, no T                          a legacy profile.json found → `keel project profile import`
//                                       (refused until every reference resolves: the Errors page, tried
//                                       again on the next trigger); else nothing (a project may have none)
//   F, no T                             push F
//   T, no F                             pull T
//   both, F not changed, T newer        pull T
//   both, F not changed, T not newer    push F (the store is older than what was synced: it lost it)
//   both, F changed, T not newer        push F
//   both, F changed, T newer            T wins: F is saved as a profileVersions row (replaced: true), T
//                                       goes into the file and S, and a notice says who replaced the edit
// A profile that arrives from the store is checked for its SHAPE first (lib/profile-shape.ts: contract section 2, no
// reference resolved): one that fails is not written, the Errors page says why (`profile-pull:<id>`), and the next
// pass looks at it again. Every write of the file says which profile it was decided against (`expectKeelProfile`
// on `keel project sync-write`: the file's `keelProfile` now must equal it, else keel project writes nothing and
// exits 3): a hand edit that lands between the read and the write is never overwritten, the pass decides again on
// the next trigger. Whenever a pull replaces a profile in the file, that profile is first kept as a profileVersions
// row (`replaced` only when it was an unsynced edit; the notice too). The store's push is one transaction
// (stamp check + write + the version of what it replaces).
// A push is checked first (`keel project profile check --json`: a profile with problems is never
// sent, the problems go to the Errors page and projects-sync.json); the store keeps what it replaces
// (profileVersions, the newest 10); the stamp it gets is written back to the file on the ack.
// A profile that arrives from the store is written even when its references do not resolve here:
// that is reported, not refused (the shape is another matter, see above).
//
// Settings: the store's `projectSettings[<id>]` is mirrored into the entry's `settings`; a hand edit
// to the file's `settings` merge-writes only the top-level keys that changed (and a fresh `updatedAt`,
// as the board's save does) into the store; when both changed, the store wins. A key taken out by hand
// comes back from the store, except a plain-value one (REMOVABLE_SETTINGS: `agent`), whose field is deleted there.
//
// The daemon runs a pass on the projects listener, the settings listener, a change to projects.json
// (1 s debounce), at start and at a full wake; never while the Mac sleeps. A broken projects.json
// pushes nothing (the Errors page names the line); every parse that works is copied to
// <dataDir>/projects.last-good.json, which keel reads while the file is broken. After each pass that
// read the store, <dataDir>/projects-sync.json lists every project of the file (keel's warnings read it).
import { mkdirSync, readFileSync, renameSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { profileVersionId, stampMs } from './db/devicestore.js';
import { applyMerge, pathName } from './db/merge.js';
import type { DeviceStore, ProfileVersionDoc, ProjectDoc, SettingsDoc } from './db/types.js';
import { PROFILE_KEEP } from './db/types.js';
import { sameJson } from './json-equal.js';
import { profileShapeProblems } from './profile-shape.js';
import type { KsProjectRun } from './projects.js';

export type Json = Record<string, unknown>;

export const SYNCED_FILE = 'projects.synced.json';
export const LAST_GOOD_FILE = 'projects.last-good.json';
export const SYNC_STATUS_FILE = 'projects-sync.json';
/** A push that waits in the offline outbox is not pushed again for this long. */
export const PENDING_MS = 60 * 60_000;
/** A hand edit to projects.json is picked up this long after the last change to the file. */
export const FILE_DEBOUNCE_MS = 1000;
/** `keel project profile import` is tried again at most this often by the passes that are not start or wake. */
export const IMPORT_RETRY_MS = 60_000;
/** `keel project sync-write` exit code: the entry's keelProfile is not the one `expectKeelProfile` named; nothing written. */
export const STALE_EXIT = 3;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Json | undefined => (isObj(v) ? v : undefined);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

// ── projects.json ───────────────────────────────────────────────────────────

export type RegistryParse = { ok: true; projects: Record<string, Json> } | { ok: false; message: string; line?: number; column?: number };

/** Where in `raw` the JSON parser stopped (1-based), when its message says. */
export function jsonErrorPlace(raw: string, e: unknown): { line: number; column: number } | undefined {
  const message = e instanceof Error ? e.message : '';
  const lc = /line (\d+) column (\d+)/.exec(message);
  if (lc) return { line: Number(lc[1]), column: Number(lc[2]) };
  const m = /position (\d+)/.exec(message);
  if (!m) return undefined;
  const pos = Math.min(Number(m[1]), raw.length);
  const before = raw.slice(0, pos);
  return { line: before.split('\n').length, column: pos - (before.lastIndexOf('\n') + 1) + 1 };
}

/** projects.json's text as a registry (`{"v":1,"projects":{…}}`), or why it is not one. An empty file is a registry with no project. */
export function parseRegistryText(raw: string, file: string): RegistryParse {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    const at = jsonErrorPlace(raw, e);
    return { ok: false, message: `${file} is not valid JSON${at ? ` (line ${at.line}, column ${at.column})` : ''}`, ...(at ?? {}) };
  }
  if (!isObj(data) || data.v !== 1 || !isObj(data.projects)) return { ok: false, message: `${file} is not a project registry (expected {"v":1,"projects":{…}})` };
  const projects: Record<string, Json> = {};
  for (const [id, e] of Object.entries(data.projects)) if (isObj(e)) projects[id] = e;
  return { ok: true, projects };
}

/** A JSON object in a command's output, which a login shell's startup files may have written other lines around. */
export function jsonObjectIn(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const a = text.indexOf('{');
    const b = text.lastIndexOf('}');
    if (a < 0 || b <= a) throw new Error('no JSON in the output');
    return JSON.parse(text.slice(a, b + 1));
  }
}

// ── the decisions (pure) ────────────────────────────────────────────────────

/** What was last synced for a project (projects.synced.json). */
export interface SyncedProject {
  /** The profile last synced, and the store's stamp and device of that version. */
  profile?: Json;
  at?: string;
  by?: string;
  /** A push this Mac sent that is still in the offline outbox, and since when (ISO). */
  pending?: Json;
  pendingSince?: string;
  /** The project's settings last synced. */
  settings?: Json;
  /** The store's entry a settings push replaced: until a snapshot shows something else, the push has not arrived and the store's entry is not news. */
  settingsWas?: Json;
}

export interface StoreProfile {
  profile?: Json;
  at?: string;
  by?: string;
}

/** Is the store's profile later than the synced one? Stamps are the store's own times; equal stamps with different content count as newer. */
export function tNewer(t: StoreProfile, s: SyncedProject | undefined): boolean {
  if (!t.profile) return false;
  const tm = stampMs(t.at);
  const sm = stampMs(s?.at);
  return tm > sm || (tm === sm && !sameJson(t.profile, s?.profile));
}

export type ProfileAction = 'none' | 'converge' | 'wait' | 'import' | 'push' | 'pull' | 'pull-replacing';

export function decideProfile(i: { f?: Json; s?: SyncedProject; t: StoreProfile; legacy: boolean; now?: number }): ProfileAction {
  const { f, s, t } = i;
  if (f && t.profile && sameJson(f, t.profile)) return 'converge';
  if (f && s?.pending && sameJson(f, s.pending) && (i.now ?? Date.now()) - stampMs(s.pendingSince) < PENDING_MS) return 'wait';
  if (!f && !t.profile) return i.legacy ? 'import' : 'none';
  if (f && !t.profile) return 'push';
  if (!f && t.profile) return 'pull';
  const fChanged = !sameJson(f, s?.profile);
  const newer = tNewer(t, s);
  if (!fChanged) return newer ? 'pull' : 'push';
  return newer ? 'pull-replacing' : 'push';
}

/** The top-level keys of `f` that differ from `s` (`updatedAt` is the store's stamp of the entry, not an edit). */
export function changedKeys(f: Json, s: Json | undefined): string[] {
  return Object.keys(f).filter((k) => k !== 'updatedAt' && f[k] !== undefined && !sameJson(f[k], s?.[k]));
}

/** Does `after` lack a key `before` had, at any depth (both maps)? A merge-write can't remove it; replacing the field whole can. */
export function removesKeys(before: unknown, after: unknown): boolean {
  if (!isObj(before) || !isObj(after)) return false;
  return Object.keys(before).some((k) => !(k in after) || removesKeys(before[k], after[k]));
}

/**
 * Top-level keys of a project's settings that are one plain value, not a block, so a hand edit that takes
 * the key out (`keel project agent default`) can be applied to the store: that field alone is deleted there.
 * Any other key taken out by hand comes back from the store (a merge can't remove it).
 */
export const REMOVABLE_SETTINGS: readonly string[] = ['agent'];

export type SettingsAction =
  | { action: 'none' }
  | { action: 'adopt' }
  | { action: 'pull'; replaced: boolean }
  | { action: 'push'; keys: string[]; /** REMOVABLE_SETTINGS keys the hand edit took out, still in the store. */ removed?: string[] };

/** What to do with a project's `settings` given the file's (f), the last synced (s) and the store's (t). */
export function decideSettings(i: { f?: Json; s?: Json; t?: Json }): SettingsAction {
  const fChanged = !sameJson(i.f, i.s);
  const tChanged = !!i.t && !sameJson(i.t, i.s);
  if (tChanged) return { action: 'pull', replaced: fChanged }; // the store wins, also over a hand edit
  if (!fChanged) return { action: 'none' };
  const keys = i.f ? changedKeys(i.f, i.s) : [];
  const f = i.f;
  const removed = f && i.s && i.t ? REMOVABLE_SETTINGS.filter((k) => k in i.s! && !(k in f) && k in i.t!) : [];
  if (keys.length === 0 && removed.length === 0) return i.t ? { action: 'pull', replaced: false } : { action: 'adopt' }; // a removal can't be merged: the store's copy comes back
  return { action: 'push', keys, ...(removed.length ? { removed } : {}) };
}

// ── the sync ────────────────────────────────────────────────────────────────

interface SyncedFile {
  v: 1;
  projects: Record<string, SyncedProject>;
}

export interface ProjectStatus {
  hasProfile: boolean;
  problems: string[];
}

export type SyncReason = 'start' | 'wake' | 'file' | 'projects' | 'settings';

export interface ProfileSyncDeps {
  dataDir: string;
  /** ~/.keel/config/projects.json (KEEL_CONFIG_DIR honoured: lib/projects.ts registryFile). */
  registryFile: string;
  /** This device's id (`profileUpdatedBy`). */
  deviceId: string;
  store: Pick<DeviceStore, 'pushProjectProfile' | 'saveProfileVersion' | 'mergeSettings'>;
  /** The projects this Mac follows (board on, a checkout here). */
  followed(): Array<{ id: string; name: string; root: string }>;
  /** The store's project rows now, or null while they are not current (listener down, nothing read yet). */
  rows(): Promise<ProjectDoc[] | null>;
  /** meta/settings as read, or null before it was. */
  settings(): SettingsDoc | null;
  /** May this daemon write under the project (its row confirmed, writes open)? */
  mayWrite(id: string): boolean;
  /** May it write meta/settings? */
  mayWriteSettings(): boolean;
  /** The Mac is going to sleep or sleeping: nothing runs. */
  paused(): boolean;
  /** keel project with stdin and both outputs. */
  ks: KsProjectRun;
  /** A device's name for a notice. */
  deviceLabel(deviceId: string): string;
  problem(key: string, title: string, message: string): void;
  problemSolved(key: string): void;
  /** A notice that stays on the Errors page until the profile is edited again (`resolveNotice`) and goes to macOS at once. */
  notice(key: string, title: string, message: string): void;
  resolveNotice(key: string): void;
  log(msg: string): void;
  now?: () => number;
  /** Tests: where the file is watched (default fs.watch on the registry's folder). */
  watchDir?: (dir: string, onChange: (name: string | null) => void) => { close(): void };
  /** Tests: the debounce of a change to the file. */
  debounceMs?: number;
}

export interface PassSummary {
  /** Why nothing ran, when so. */
  skipped?: string;
  /** Whether the store was read (a pass that did writes projects-sync.json). */
  readStore: boolean;
  /** What was done per project id. */
  actions: Record<string, string[]>;
}

export class ProfileSync {
  private synced: SyncedFile | null = null;
  private running = false;
  private again = false;
  private force = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private watcher: { close(): void } | null = null;
  /** Check results by project, for the profile they were run on. */
  private checks = new Map<string, { sig: string; problems: string[] }>();
  private legacy = new Map<string, boolean>();
  private importTried = new Map<string, number>();
  /** What each Errors-page key was last given, so an unchanged problem does not rewrite errors.json. */
  private reported = new Map<string, string>();
  private current: Promise<unknown> = Promise.resolve();
  /** The status lines of projects this daemon synced (kept while a later pass can't redo them), and the last projects-sync.json (read once). */
  private lastStatus = new Map<string, ProjectStatus>();
  private fileStatus: Record<string, ProjectStatus> | null = null;

  constructor(private deps: ProfileSyncDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  // ── triggers ──

  /** Ask for a pass soon (several asks make one). `start` and `wake` also look again at what was settled before (legacy profiles, checks, imports). */
  request(reason: SyncReason): void {
    if (reason === 'start' || reason === 'wake') this.force = true;
    if (reason === 'file') {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.timer) return;
    const delay = reason === 'file' ? (this.deps.debounceMs ?? FILE_DEBOUNCE_MS) : 250;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.drain();
    }, delay);
    this.timer.unref?.();
  }

  /** Watch the registry's folder (keel writes a temp file and renames it over projects.json, which ends a watch on the file itself). */
  startWatch(): void {
    if (this.watcher) return;
    const dir = dirname(this.deps.registryFile);
    const name = basename(this.deps.registryFile);
    const onChange = (changed: string | null): void => {
      if (changed === null || changed === name) this.request('file');
    };
    try {
      this.watcher = this.deps.watchDir
        ? this.deps.watchDir(dir, onChange)
        : (() => {
            const w: FSWatcher = watch(dir, (_ev, file) => onChange(file === null ? null : String(file)));
            w.on('error', (e) => this.deps.log(`profiles: the watch on ${dir} stopped: ${e.message}`));
            return w;
          })();
    } catch (e) {
      this.deps.log(`profiles: ${dir} is not watched (${(e as Error)?.message}); a change to projects.json is seen on the next trigger`);
    }
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.watcher?.close();
    this.watcher = null;
  }

  /** Resolves when the pass running now (and one asked for meanwhile) is done. */
  idle(): Promise<unknown> {
    return this.current;
  }

  private drain(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.current as Promise<void>;
    }
    this.running = true;
    const run = (async () => {
      try {
        do {
          this.again = false;
          const force = this.force;
          this.force = false;
          try {
            const r = await this.pass(force);
            if (!r.readStore) this.force ||= force; // not looked at yet: still owed
          } catch (e) {
            this.force ||= force;
            this.deps.log(`profiles: pass failed: ${(e as Error)?.message ?? e}`);
          }
        } while (this.again);
      } finally {
        this.running = false;
      }
    })();
    this.current = run;
    return run;
  }

  // ── files ──

  private path(name: string): string {
    return join(this.deps.dataDir, name);
  }

  private atomic(name: string, text: string): void {
    mkdirSync(this.deps.dataDir, { recursive: true });
    const path = this.path(name);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  }

  private loadSynced(): SyncedFile {
    if (this.synced) return this.synced;
    let projects: Record<string, SyncedProject> = {};
    try {
      const j = JSON.parse(readFileSync(this.path(SYNCED_FILE), 'utf8')) as unknown;
      if (isObj(j) && isObj(j.projects)) for (const [id, e] of Object.entries(j.projects)) if (isObj(e)) projects[id] = e as SyncedProject;
    } catch {
      projects = {}; // none yet, or unreadable: every project looks as if it was never synced
    }
    this.synced = { v: 1, projects };
    return this.synced;
  }

  private saveSynced(): void {
    if (this.synced) this.atomic(SYNCED_FILE, `${JSON.stringify(this.synced, null, 2)}\n`);
  }

  /** Keep a verbatim copy of the registry while it parses (what keel's readers use when it breaks). */
  private keepLastGood(raw: string): void {
    try {
      if (readFileSync(this.path(LAST_GOOD_FILE), 'utf8') === raw) return;
    } catch {
      // none yet
    }
    this.atomic(LAST_GOOD_FILE, raw);
  }

  private readRegistry(): RegistryParse {
    let raw: string;
    try {
      raw = readFileSync(this.deps.registryFile, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, projects: {} };
      throw e;
    }
    const r = parseRegistryText(raw, this.deps.registryFile);
    if (r.ok) {
      this.keepLastGood(raw);
      this.solved('projects-file');
    }
    return r;
  }

  // ── Errors page, without rewriting what did not change ──

  private raise(key: string, title: string, message: string): void {
    if (this.reported.get(key) === message) return;
    this.reported.set(key, message);
    this.deps.problem(key, title, message);
  }

  /** Resolve `key` (also one a run before this one left open: the log tells, nothing happens when it is not open). */
  private solved(key: string): void {
    this.reported.delete(key);
    this.deps.problemSolved(key);
  }

  // ── keel project ──

  private async ks(args: string[], cwd: string, stdin?: string) {
    return this.deps.ks(args, cwd, stdin);
  }

  /**
   * `keel project sync-write`: merges these fields into the project's entry under keel's lock.
   * `against`: the `keelProfile` this write was decided on (undefined: none): when the file's differs by
   * now, keel project writes nothing and exits 3, and this returns false (decide again next pass).
   */
  private async syncWrite(id: string, root: string, fields: Json, against?: { profile: Json | undefined }): Promise<boolean> {
    const body: Json = { id, ...fields };
    if (against) body.expectKeelProfile = against.profile ?? null;
    const r = await this.ks(['sync-write'], root, JSON.stringify(body));
    if (r.code === STALE_EXIT) {
      this.deps.log(`profiles: ${id}: projects.json changed while it was being decided on; nothing written, decided again on the next pass`);
      return false;
    }
    if (r.code !== 0) throw new Error(`keel project sync-write failed: ${(r.error || r.stderr || r.stdout || `exit ${r.code}`).trim().split('\n').slice(-2).join(' ')}`);
    return true;
  }

  private async checkProblems(id: string, root: string, f: Json, fresh: boolean): Promise<string[]> {
    const sig = JSON.stringify(f);
    const hit = this.checks.get(id);
    if (!fresh && hit && hit.sig === sig) return hit.problems;
    const r = await this.ks(['profile', 'check', '--json', '--project', id], root);
    try {
      const j = jsonObjectIn(r.stdout) as { problems?: unknown };
      const problems = Array.isArray(j.problems) ? j.problems.filter((p): p is string => typeof p === 'string') : [];
      this.checks.set(id, { sig, problems });
      return problems;
    } catch {
      // not run (keel project missing, crashed): never counts as good, and is asked again next time
      this.checks.delete(id);
      return [`the profile could not be checked: ${(r.error || r.stderr || r.stdout || `keel project exit ${r.code}`).trim().split('\n').slice(-1)[0]}`];
    }
  }

  private async hasLegacy(id: string, root: string, force: boolean): Promise<boolean> {
    if (!force && this.legacy.has(id)) return this.legacy.get(id)!;
    const r = await this.ks(['profile', 'show', '--json', '--project', id], root);
    let legacy = false;
    try {
      legacy = (jsonObjectIn(r.stdout) as { kind?: unknown }).kind === 'legacy';
    } catch {
      legacy = false;
    }
    this.legacy.set(id, legacy);
    return legacy;
  }

  /** Lines of a refusal: the problems keel project listed, else its last line. */
  private refusal(text: string): string {
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    const listed = lines.filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
    return (listed.length ? listed.join('; ') : lines.slice(-1)[0] ?? 'refused').slice(0, 600);
  }

  // ── a pass ──

  async pass(force = false): Promise<PassSummary> {
    const summary: PassSummary = { readStore: false, actions: {} };
    if (this.deps.paused()) return { ...summary, skipped: 'asleep' };
    const reg = this.readRegistry();
    if (!reg.ok) {
      this.raise('projects-file', 'The project list (projects.json)', `${reg.message}. Nothing is synced until it is fixed; keel reads keel-board's last good copy meanwhile.`);
      return { ...summary, skipped: 'projects.json is broken' };
    }
    const rows = await this.deps.rows().catch(() => null);
    if (!rows) return { ...summary, skipped: 'store not read' };
    summary.readStore = true;
    if (force) {
      this.checks.clear();
      this.legacy.clear();
    }
    const synced = this.loadSynced();
    const followed = new Map(this.deps.followed().map((c) => [c.id, c]));
    const status: Record<string, ProjectStatus> = {};
    // A pass that can't redo a project (lock busy, a failed write, its row not read) keeps what was said of it before:
    // the line is dropped only when the project leaves the file. For a project this daemon has not synced yet the
    // previous file's line counts only when the project is followed here (it was written by a sync).
    const previous = (id: string, followedHere: boolean): ProjectStatus | undefined => this.lastStatus.get(id) ?? (followedHere ? this.previousFileStatus()[id] : undefined);
    for (const [id, entry] of Object.entries(reg.projects)) {
      const ctx = followed.get(id);
      const actions: string[] = [];
      summary.actions[id] = actions;
      if (!ctx) {
        // Not followed here (yet): described from the file only when the project is off the board; otherwise left out until
        // it is followed and its row was read, so a profile still in the store is never reported as "synced, no profile".
        if (entry.board === false) status[id] = { hasProfile: entry.keelProfile !== undefined, problems: [] };
        else {
          const kept = this.lastStatus.get(id);
          if (kept) status[id] = kept;
        }
        continue;
      }
      const row = rows.find((r) => r.uid === id);
      if (!row) {
        // its row is not in the store yet: not synced, so not listed (keel keeps saying so) unless it was synced before
        const kept = previous(id, true);
        if (kept) status[id] = kept;
        continue;
      }
      try {
        const st = await this.syncProject({ id, name: ctx.name, root: ctx.root, entry, row, force, actions });
        if (st) {
          status[id] = st;
          this.lastStatus.set(id, st);
        } else {
          const kept = previous(id, true);
          if (kept) status[id] = kept;
        }
        this.solved(`profile-sync:${id}`);
      } catch (e) {
        const message = (e as Error)?.message ?? String(e);
        this.deps.log(`profiles: ${ctx.name}: ${message}`);
        this.raise(`profile-sync:${id}`, `Profile sync (${ctx.name})`, message);
        // Transient: the line of the last good pass stays (none: keel says this Mac has not synced the project and stops `create-worktree`).
        const kept = previous(id, true);
        if (kept) status[id] = kept;
      }
    }
    // A project no longer in the file starts again if it comes back.
    let dropped = false;
    for (const id of Object.keys(synced.projects)) {
      if (!(id in reg.projects)) {
        delete synced.projects[id];
        dropped = true;
      }
    }
    for (const id of [...this.lastStatus.keys()]) if (!(id in reg.projects)) this.lastStatus.delete(id);
    if (dropped) this.saveSynced();
    this.readRegistry(); // the writes above changed the file: its last good copy follows
    this.atomic(SYNC_STATUS_FILE, `${JSON.stringify({ lastSyncAt: new Date(this.now()).toISOString(), projects: status }, null, 2)}\n`);
    return summary;
  }

  /** One project: its profile, then its settings. Returns its status line (null: leave it out). */
  private async syncProject(c: { id: string; name: string; root: string; entry: Json; row: ProjectDoc; force: boolean; actions: string[] }): Promise<ProjectStatus | null> {
    const { id, name, root, force, actions } = c;
    let entry = c.entry;
    let row = c.row;
    const synced = this.loadSynced();
    const sp: SyncedProject = (synced.projects[id] ??= {});
    const problems: string[] = [];
    let legacy = false;
    let pullRefused = false;

    if (entry.keelProfile !== undefined && !isObj(entry.keelProfile)) {
      return { hasProfile: true, problems: ['keelProfile is not an object'] };
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const f = obj(entry.keelProfile);
      const t: StoreProfile = { profile: obj(row.profile), at: str(row.profileUpdatedAt), by: str(row.profileUpdatedBy) };
      legacy = !f && !t.profile ? await this.hasLegacy(id, root, force) : false;
      const action = decideProfile({ f, s: sp, t, legacy, now: this.now() });
      if (action === 'none' || action === 'wait') {
        if (action === 'wait') actions.push('wait');
        break;
      }

      if (action === 'converge') {
        const stamps = t.at && (str(entry.keelProfileUpdatedAt) !== t.at || str(entry.keelProfileUpdatedBy) !== t.by);
        if (stamps && !(await this.syncWrite(id, root, { keelProfileUpdatedAt: t.at, ...(t.by ? { keelProfileUpdatedBy: t.by } : {}) }, { profile: f }))) {
          actions.push('stale-file');
          break; // the file changed meanwhile: S is not advanced, the next pass decides again
        }
        if (!sameJson(sp.profile, t.profile) || sp.at !== t.at || sp.by !== t.by || sp.pending) {
          sp.profile = t.profile;
          sp.at = t.at;
          sp.by = t.by;
          delete sp.pending;
          delete sp.pendingSince;
          this.saveSynced();
        }
        if (stamps) actions.push('converge');
        break;
      }

      if (action === 'pull' || action === 'pull-replacing') {
        // Only a profile of the right shape goes into the file every keel script reads.
        const shape = profileShapeProblems(t.profile);
        if (shape.length) {
          pullRefused = true;
          const why = shape.join('; ');
          this.raise(`profile-pull:${id}`, `Profile of ${name}`, `The profile in the store is not written to this Mac's projects.json (its shape is wrong): ${why}`);
          problems.push(...shape.map((p) => `the profile in the store: ${p}`));
          actions.push('pull-refused');
          break;
        }
        // Whatever the file holds is replaced: keep it as a version first ("replaced" when it was an edit that was never sent).
        if (f && !sameJson(f, t.profile)) {
          const replacing = action === 'pull-replacing';
          if (!this.deps.mayWrite(id)) {
            if (replacing) {
              actions.push('blocked');
              break; // this edit must be saved before it is replaced: wait until writes are open
            }
            // a plain pull replaces what was synced, which the store's own history (the push that replaced it) already holds
          } else {
            const nowIso = new Date(this.now()).toISOString();
            const version: ProfileVersionDoc = replacing
              ? { uid: `${id}-${this.now()}`, projectId: id, profile: f, updatedAt: nowIso, updatedBy: this.deps.deviceId, replaced: true }
              : { uid: sp.at ? profileVersionId(id, stampMs(sp.at)) : `${id}-${this.now()}`, projectId: id, profile: f, updatedAt: sp.at || nowIso, updatedBy: sp.by || this.deps.deviceId };
            try {
              await this.deps.store.saveProfileVersion(version, PROFILE_KEEP);
            } catch (e) {
              if (replacing) throw e; // an edit is never replaced unsaved
              this.deps.log(`profiles: ${name}: the replaced profile was not kept as a version (${(e as Error)?.message})`);
            }
          }
        }
        const written = await this.syncWrite(
          id,
          root,
          { keelProfile: t.profile, ...(t.at ? { keelProfileUpdatedAt: t.at } : {}), ...(t.by ? { keelProfileUpdatedBy: t.by } : {}) },
          { profile: f },
        );
        if (!written) {
          actions.push('stale-file');
          break; // the file changed meanwhile: nothing was overwritten, S is not advanced, the next pass decides again
        }
        sp.profile = t.profile;
        sp.at = t.at;
        sp.by = t.by;
        delete sp.pending;
        delete sp.pendingSince;
        this.saveSynced();
        actions.push(action);
        entry = { ...entry, keelProfile: t.profile };
        if (action === 'pull-replacing') {
          const who = t.by ? this.deps.deviceLabel(t.by) : 'Another device';
          this.deps.log(`profiles: ${name}: ${who}'s profile replaced this Mac's edit (saved as a profile version, replaced)`);
          this.deps.notice(`profile-replaced:${id}`, `Profile of ${name}`, `${who} replaced your edit to the profile of ${name}. Your version is saved: the board can restore it.`);
        }
        break;
      }

      if (action === 'import') {
        const last = this.importTried.get(id) ?? 0;
        if (!force && this.now() - last < IMPORT_RETRY_MS) {
          actions.push('import-later');
          break;
        }
        this.importTried.set(id, this.now());
        const r = await this.ks(['profile', 'import', '--project', id], root);
        if (r.code !== 0) {
          const why = this.refusal(r.error || r.stderr || r.stdout);
          this.raise(`profile-import:${id}`, `Profile import (${name})`, `keel project profile import is refused: ${why}`);
          problems.push(`profile import refused: ${why}`);
          actions.push('import-refused');
          break;
        }
        this.solved(`profile-import:${id}`);
        actions.push('import');
        const again = this.readEntry(id);
        if (!again) break;
        entry = again; // now F is set and T is not: the next round pushes it
        continue;
      }

      // push
      if (!this.deps.mayWrite(id)) {
        actions.push('blocked');
        break;
      }
      const bad = await this.checkProblems(id, root, f!, true);
      if (bad.length) {
        this.raise(`profile-check:${id}`, `Profile of ${name}`, `The profile is not sent to the store: ${bad.join('; ')}`);
        problems.push(...bad);
        actions.push('push-refused');
        break;
      }
      this.solved(`profile-check:${id}`);
      let res;
      try {
        res = await this.deps.store.pushProjectProfile({ id, profile: f!, by: this.deps.deviceId, expectUpdatedAt: t.at || null, base: row, keep: PROFILE_KEEP });
      } catch (e) {
        this.deps.log(`profiles: ${name}: not pushed (${(e as Error)?.message}); the next trigger tries again`);
        actions.push('push-failed');
        break;
      }
      if (res.status === 'stale') {
        row = res.row; // another device wrote meanwhile: decide again on what is there now
        actions.push('stale');
        continue;
      }
      if (res.status === 'ok') {
        // The push happened: S follows it even when the file changed meanwhile (its stamps then wait; the next pass sends the new edit).
        if (!(await this.syncWrite(id, root, { keelProfileUpdatedAt: res.updatedAt, keelProfileUpdatedBy: this.deps.deviceId }, { profile: f }))) actions.push('stale-file');
        sp.profile = f;
        sp.at = res.updatedAt;
        sp.by = this.deps.deviceId;
        delete sp.pending;
        delete sp.pendingSince;
        actions.push('push');
      } else {
        sp.pending = f;
        sp.pendingSince = new Date(this.now()).toISOString();
        actions.push('push-queued');
      }
      this.saveSynced();
      this.deps.resolveNotice(`profile-replaced:${id}`); // the person has edited it again
      break;
    }

    if (!pullRefused) this.solved(`profile-pull:${id}`);
    const fNow = obj(entry.keelProfile);
    if (fNow) {
      const found = await this.checkProblems(id, root, fNow, force);
      if (found.length) {
        this.raise(`profile-check:${id}`, `Profile of ${name}`, found.join('; '));
        for (const p of found) if (!problems.includes(p)) problems.push(p);
      } else this.solved(`profile-check:${id}`);
    } else this.solved(`profile-check:${id}`);

    await this.syncSettings({ id, name, root, entry, actions, sp });
    // A profile in the file, one still in the store (a pull that is waiting), or a legacy profile.json here.
    return { hasProfile: !!fNow || !!obj(row.profile) || legacy, problems };
  }

  private previousFileStatus(): Record<string, ProjectStatus> {
    if (this.fileStatus) return this.fileStatus;
    this.fileStatus = {};
    try {
      const j = JSON.parse(readFileSync(this.path(SYNC_STATUS_FILE), 'utf8')) as { projects?: unknown };
      if (isObj(j.projects)) {
        for (const [id, v] of Object.entries(j.projects)) {
          if (isObj(v) && typeof v.hasProfile === 'boolean' && Array.isArray(v.problems)) this.fileStatus[id] = { hasProfile: v.hasProfile, problems: v.problems.filter((p): p is string => typeof p === 'string') };
        }
      }
    } catch {
      // none yet, or unreadable
    }
    return this.fileStatus;
  }

  private readEntry(id: string): Json | null {
    try {
      const r = parseRegistryText(readFileSync(this.deps.registryFile, 'utf8'), this.deps.registryFile);
      return r.ok ? (r.projects[id] ?? null) : null;
    } catch {
      return null;
    }
  }

  private async syncSettings(c: { id: string; name: string; root: string; entry: Json; actions: string[]; sp: SyncedProject }): Promise<void> {
    const { id, name, root, entry, actions, sp } = c;
    const all = this.deps.settings();
    if (!all) return; // meta/settings not read yet
    let t = obj(obj(all.projectSettings)?.[id]);
    if (sp.settingsWas) {
      if (t && sameJson(t, sp.settingsWas)) t = sp.settings; // our push is not in the snapshot yet
      else {
        delete sp.settingsWas;
        this.saveSynced();
      }
    }
    const f = obj(entry.settings);
    const d = decideSettings({ f, s: sp.settings, t });
    if (d.action === 'none') return;
    if (d.action === 'adopt') {
      sp.settings = f;
      this.saveSynced();
      return;
    }
    if (d.action === 'pull') {
      await this.syncWrite(id, root, { settings: t });
      if (d.replaced) {
        this.deps.log(`profiles: ${name}: a settings change from the store replaced this Mac's hand edit to the entry's settings`);
        this.deps.notice(`profile-settings-replaced:${id}`, `Settings of ${name}`, `A newer settings change replaced your edit to the settings of ${name}.`);
      }
      sp.settings = t;
      this.saveSynced();
      actions.push(d.replaced ? 'settings-pull-replacing' : 'settings-pull');
      return;
    }
    // push: only the keys that changed, with a fresh updatedAt (the board's save stamps it the same way)
    if (!this.deps.mayWriteSettings()) {
      actions.push('settings-blocked');
      return;
    }
    const patch: Json = {};
    for (const k of d.keys) patch[k] = f![k];
    const updatedAt = new Date(this.now()).toISOString();
    // A key the hand edit took out from INSIDE a changed top-level key would stay in the store under a deep merge:
    // that top-level key is replaced whole instead (like the profile), so the removal sticks.
    const replaceKeys = d.keys.filter((k) => removesKeys(sp.settings?.[k], f![k]));
    const replace = replaceKeys.map((k) => pathName('projectSettings', id, k));
    if (replace.some((r) => r === null)) this.deps.log(`profiles: ${name}: a settings key with a dot in its name (or the project id) can't be replaced whole; the removal in it is merged, not applied`);
    // A removable key taken out by hand: its field is replaced by nothing, so the store drops it.
    const removed = d.removed ?? [];
    const removedNames = removed.map((k) => pathName('projectSettings', id, k)).filter((r): r is string => r !== null);
    const named = [...replace.filter((r): r is string => r !== null), ...removedNames];
    await this.deps.store.mergeSettings({ projectSettings: { [id]: { ...patch, updatedAt } } } as Partial<SettingsDoc>, named.length ? { replace: named } : undefined);
    // What the store holds after the merge: its entry (or the file's last synced one) with these keys over it.
    const merged: Json = applyMerge(t ?? sp.settings ?? {}, { data: { ...patch, updatedAt }, replace: [...replaceKeys.filter((k) => pathName('projectSettings', id, k) !== null), ...removed] });
    await this.syncWrite(id, root, { settings: merged });
    sp.settings = merged;
    if (t) sp.settingsWas = t;
    this.saveSynced();
    actions.push(`settings-push:${[...d.keys, ...removed.map((k) => `-${k}`)].join(',')}`);
  }
}
