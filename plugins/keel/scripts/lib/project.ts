/**
 * Projects: which folders on this Mac the Keel plugins work in, and which project
 * each one is.
 *
 * A folder is a project only after `keel project add` was run in it, once per Mac
 * (docs/multi-project-design.md, section 1a). Nothing registers by itself.
 *
 * Identity and location are kept apart:
 *   - the id is generated once and never derived from a path or a remote, so it
 *     survives a moved folder, a renamed repo and a changed remote;
 *   - `remotes` are the addresses the project is known by, used only to
 *     recognise it (a second clone, another Mac), never as its identity;
 *   - `roots` are where its main checkouts sit on THIS Mac. Worktrees belong to
 *     the checkout they were made from.
 *
 * The registry is one file, <config dir>/projects.json, read first by every
 * caller, so a Mac with no projects costs one file read and no git call.
 */
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';

import { PREFIX_RE } from './unit-prefix.js';

export interface ProjectEntry {
  id: string;
  /** What a person calls it; shown in peer names and on the board. Free to change. */
  name: string;
  /** Main checkouts on this Mac, stored as ~/… when under the home folder. */
  roots: string[];
  /** Normalised remote addresses (host/owner/repo), see normalizeRemote. */
  remotes: string[];
  /** Cards for this project go to the board's store. */
  board: boolean;
  /** Transcripts of this project go to the backup bucket. */
  backup: boolean;
  /**
   * The folder of this project's profile (lib/profile.ts), when a person gave
   * it one by hand; stored as ~/… when under the home folder. Without it the
   * profile is found by the project's remotes. Never inside the project.
   */
  profile?: string;
  /**
   * The prefix of this project's unit ids (`AGW` → `AGW-1`, `AGW-2`, …; lib/unit-prefix.ts):
   * 1–4 letters or digits, upper case, starting with a letter; unique across
   * projects. Set by `keel project add`/`prefix` or the first `keel start`; also
   * on the board's `projects/<id>` row, which every Mac joining the project
   * takes it from.
   */
  unitPrefix?: string;
  /**
   * The project's profile in the new shape (docs/project-layers-contract.md,
   * sections 1 and 2): plain values and references, never a command or prompt
   * text. Shared between Macs through the board's store. When it is an object it
   * is the project's profile and `profile` (the folder of a profile plugin) is
   * not read. A different key from `profile` on purpose: older code reads
   * `profile` as a folder.
   */
  keelProfile?: KeelProfile;
  /** The store's server time of the version of `keelProfile` in this file. Written by keel-board's daemon only. */
  keelProfileUpdatedAt?: string;
  /** The device that wrote that version. Written by keel-board's daemon only. */
  keelProfileUpdatedBy?: string;
  /** A copy of the store's `meta/settings.projectSettings[<id>]` (master, backup, Reminders, Briefing, `plugins.<plugin>.…`). */
  settings?: Record<string, unknown>;
  /**
   * This Mac's own values, dotted keys: `worktree.dir`, `knowledge.path` (paths) and
   * `plugins.<plugin>.<key…>` (a plugin's settings). Never leaves this Mac.
   */
  overrides?: Record<string, string>;
  addedAt: string;
}

/** The profile of the new shape (contract section 2). Any other key is a problem (lib/profile-check.ts). */
export interface KeelProfile {
  ticketPrefixes?: string[];
  worktree?: { dir?: string; ticket_names?: boolean; copy?: string[] };
  /** `<plugin>:<path>`: .md files loaded in every session of the project. */
  rules?: string[];
  /** `start`: `<plugin>:<command>`, a command the plugin declares in its keel-plugin.json. */
  sources?: { name: string; can?: string[]; recognises?: string; start?: string }[];
  /** `rules`: `<plugin>:<path>`, loaded in the master session only. */
  master?: { plugins?: string[]; rules?: string[] };
  review?: { loop?: string; rerequest?: string };
  knowledge?: { path?: string };
}

export interface Registry {
  v: 1;
  projects: Record<string, ProjectEntry>;
  /**
   * When the checkout named by KEEL_PROJECT_ROOT_PATH was brought onto the list
   * (importLegacy). Its presence is what makes that happen only once.
   */
  legacyImported?: string;
}

export interface GitRoot {
  /** The main checkout (never a linked worktree), real path. */
  root: string;
  /** Its git dir, shared by every worktree, real path. */
  commonDir: string;
}

/** Runs git in `cwd`; returns trimmed stdout, or null when git fails. */
export type GitRunner = (args: string[], cwd: string) => string | null;

export const runGit: GitRunner = (args, cwd) => {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
  } catch {
    return null;
  }
};

const ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;

export function isValidId(id: string): boolean {
  return ID_RE.test(id);
}

/**
 * One form for every way a remote can be written, so ssh and https addresses of
 * the same repository compare equal: `host/path`, lower case, no user, port,
 * `.git` or trailing slash. A local path or file:// URL is not a remote address
 * another Mac could share: null.
 */
export function normalizeRemote(url: string): string | null {
  const raw = url.trim();
  if (!raw) return null;
  let host: string;
  let rest: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return null;
    }
    if (u.protocol === 'file:' || !u.hostname) return null;
    host = u.hostname;
    rest = u.pathname;
  } else {
    // scp form: [user@]host:path (a path starting with / or . is a local path)
    const m = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(raw);
    if (!m || raw.startsWith('.') || raw.startsWith('/')) return null;
    host = m[1];
    rest = m[2];
  }
  rest = rest.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!rest) return null;
  return `${host}/${rest}`.toLowerCase();
}

/** The main checkout that `cwd` belongs to; null outside a repository or in a bare one. */
export function mainRoot(cwd: string, git: GitRunner = runGit): GitRoot | null {
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
  if (!common) return null;
  let commonDir: string;
  try {
    commonDir = realpathSync(common);
  } catch {
    return null;
  }
  // The usual layout: <main checkout>/.git
  if (path.basename(commonDir) === '.git') return { root: path.dirname(commonDir), commonDir };
  // A git dir kept somewhere else (--separate-git-dir, a submodule) or a bare
  // repository. In its main worktree the git dir is the common dir, and git
  // names the folder itself; a bare repository has no such folder.
  const gitDir = git(['rev-parse', '--path-format=absolute', '--git-dir'], cwd);
  try {
    if (gitDir && realpathSync(gitDir) === commonDir) {
      const top = git(['rev-parse', '--show-toplevel'], cwd);
      return top ? { root: realpathSync(top), commonDir } : null;
    }
  } catch {
    return null;
  }
  // A linked worktree of such a repository: git lists the main worktree first.
  const list = git(['worktree', 'list', '--porcelain'], cwd);
  if (!list) return null;
  const first = list.split('\n\n')[0].split('\n');
  if (first.includes('bare')) return null;
  const line = first.find((l) => l.startsWith('worktree '));
  if (!line) return null;
  try {
    return { root: realpathSync(line.slice('worktree '.length)), commonDir };
  } catch {
    return null;
  }
}

/** Every remote address of the repository at `cwd`, normalised, without duplicates, sorted. */
export function remotesOf(cwd: string, git: GitRunner = runGit): string[] {
  const out = git(['remote', '-v'], cwd);
  if (!out) return [];
  const set = new Set<string>();
  for (const line of out.split('\n')) {
    const url = line.split('\t')[1]?.replace(/\s+\((fetch|push)\)$/, '');
    const n = url ? normalizeRemote(url) : null;
    if (n) set.add(n);
  }
  return [...set].sort();
}

export function configDir(): string {
  return process.env.KEEL_CONFIG_DIR || path.join(homedir(), '.config', 'keel');
}

export function registryPath(dir = configDir()): string {
  return path.join(dir, 'projects.json');
}

/** keel-board's data folder on this Mac: one per Mac; KEEL_BOARD_DATA overrides it (lib/project.sh ksp_flow_data_dir, keel-board's datadir.mjs). */
export function flowDataDir(env: NodeJS.ProcessEnv = process.env): string {
  // KEEL_TRY=1 (try mode): keel-board's own try folder, never the normal one.
  return env.KEEL_BOARD_DATA || path.join(env.HOME || homedir(), '.claude', 'plugins', 'data', 'keel-board', env.KEEL_TRY === '1' ? 'try' : 'mac');
}

/**
 * The last copy of projects.json that parsed, kept by keel-board's daemon (it
 * writes it every time the file parses; docs/project-layers-contract.md, section 1).
 * Readers use it while the file itself is broken.
 */
export function lastGoodPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(flowDataDir(env), 'projects.last-good.json');
}

/** projects.json is there but is not JSON. Names the file and, when the parser says where, the line. */
export class BrokenRegistryError extends Error {
  constructor(
    readonly file: string,
    readonly line?: number,
    readonly column?: number,
  ) {
    super(`${file} is not valid JSON${line ? ` (line ${line}, column ${column})` : ''}; fix or remove it`);
    this.name = 'BrokenRegistryError';
  }
}

/** Where in `raw` the JSON parser stopped, as a 1-based line and column; undefined when it does not say. */
function jsonErrorPlace(raw: string, e: unknown): { line: number; column: number } | undefined {
  const m = /position (\d+)/.exec(e instanceof Error ? e.message : '');
  if (!m) return undefined;
  const pos = Math.min(Number(m[1]), raw.length);
  const before = raw.slice(0, pos);
  return { line: before.split('\n').length, column: pos - (before.lastIndexOf('\n') + 1) + 1 };
}

function parseRegistry(raw: string, file: string): Registry {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    const at = jsonErrorPlace(raw, e);
    throw new BrokenRegistryError(file, at?.line, at?.column);
  }
  const reg = data as Partial<Registry>;
  if (!reg || reg.v !== 1 || typeof reg.projects !== 'object' || reg.projects === null) {
    throw new Error(`${file} is not a KarmaSuite project registry (expected {"v":1,"projects":{…}})`);
  }
  return reg as Registry;
}

export interface ReadRegistryOptions {
  /**
   * The copy to read while the file does not parse: a path, or null for none.
   * Default: keel-board's projects.last-good.json, for the real registry file only
   * (a registry at any other path has no daemon keeping a copy of it).
   */
  lastGood?: string | null;
}

export interface RegistryRead {
  registry: Registry;
  /** file: as it is; missing: no file (empty); last-good: the file is broken and the daemon's last good copy was read instead. */
  source: 'file' | 'missing' | 'last-good';
  /** Why the file was not used (source last-good). */
  problem?: string;
  /** The copy that was read (source last-good). */
  lastGood?: string;
}

/** What each registry handed out was when it was read: writeRegistry merges only what its caller changed since. */
const readAs = new WeakMap<Registry, Registry>();

function remember(reg: Registry): Registry {
  readAs.set(reg, structuredClone(reg));
  return reg;
}

function lastGoodFor(file: string, opts: ReadRegistryOptions): string | null {
  if (opts.lastGood !== undefined) return opts.lastGood;
  return file === registryPath() ? lastGoodPath() : null;
}

/** The registry as it is on disk, strictly: missing is empty; a broken file throws (BrokenRegistryError); no copy is read in its place. */
function readRegistryStrict(file: string): Registry {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { v: 1, projects: {} };
    throw e;
  }
  return parseRegistry(raw, file);
}

/**
 * The registry, and where it came from. A file that is there but is not JSON is
 * read from the daemon's last good copy when there is one (readers keep working);
 * with none it throws. Writers never take that copy: writeRegistry and
 * updateProject refuse a broken file.
 */
export function readRegistryDetailed(file = registryPath(), opts: ReadRegistryOptions = {}): RegistryRead {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { registry: remember({ v: 1, projects: {} }), source: 'missing' };
    throw e;
  }
  try {
    return { registry: remember(parseRegistry(raw, file)), source: 'file' };
  } catch (e) {
    const copy = lastGoodFor(file, opts);
    if (!(e instanceof BrokenRegistryError) || !copy) throw e;
    try {
      return { registry: remember(parseRegistry(readFileSync(copy, 'utf8'), copy)), source: 'last-good', problem: e.message, lastGood: copy };
    } catch {
      throw e; // no usable copy: the file's own problem
    }
  }
}

/**
 * The registry; empty when the file is missing. A file that is there but is not
 * a registry throws: silently treating it as empty would let the next `add`
 * write over it. A file that does not parse is read from keel-board's last good
 * copy when there is one (readRegistryDetailed says so).
 */
export function readRegistry(file = registryPath(), opts: ReadRegistryOptions = {}): Registry {
  return readRegistryDetailed(file, opts).registry;
}

const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 30_000;
/** The file inside the lock folder that says whose it is: `<pid>-<random>`. */
const LOCK_OWNER = 'owner';

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface LockOptions {
  waitMs?: number;
  staleMs?: number;
}

/** Whose lock folder `dir` is, or null (a lock from older code has no owner file; a writer that has just made it has not written it yet). */
function lockOwner(dir: string): string | null {
  try {
    return readFileSync(path.join(dir, LOCK_OWNER), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/**
 * Breaks the lock `lock` that was seen stale, owned by `seen`. It is renamed to a
 * name of its own (of several writers that find it stale, only one rename works),
 * and only then looked at again: if what was renamed is not the stale lock that
 * was seen (another writer broke it and made a fresh one between the look and the
 * rename), it is put back, never deleted. A holder whose lock was broken does not
 * remove a lock that is not its own (the owner token, checked on release), so the
 * worst case is one writer losing its wait, never one deleting another's lock.
 */
function breakStaleLock(lock: string, seen: string | null, staleMs: number): void {
  const gone = `${lock}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    renameSync(lock, gone);
  } catch {
    return; // another writer broke it, or it was released
  }
  let age: number;
  try {
    age = Date.now() - statSync(gone).mtimeMs;
  } catch {
    return;
  }
  if (lockOwner(gone) === seen && age > staleMs) {
    rmSync(gone, { recursive: true, force: true });
    return;
  }
  // A fresh lock of another writer was taken by mistake: put it back.
  try {
    renameSync(gone, lock);
  } catch {
    // A new lock exists meanwhile (the rename of a folder onto a full one fails). Drop the copy; its holder's release
    // finds a lock that is not its own and leaves it.
    rmSync(gone, { recursive: true, force: true });
  }
}

/**
 * Runs `body` holding the registry's lock (docs/project-layers-contract.md,
 * section 1): `mkdir <file>.lock` with an owner token (`<pid>-<random>`) inside,
 * waiting up to 15 s for another writer, breaking a lock older than 30 s (a
 * writer that died). Released afterwards, also when `body` throws, and only when
 * the token in it is still ours.
 */
export function withRegistryLock<T>(file: string, body: () => T, opts: LockOptions = {}): T {
  const lock = `${file}.lock`;
  const waitMs = opts.waitMs ?? LOCK_WAIT_MS;
  const staleMs = opts.staleMs ?? LOCK_STALE_MS;
  const token = `${process.pid}-${randomBytes(8).toString('hex')}`;
  mkdirSync(path.dirname(file), { recursive: true });
  const start = Date.now();
  for (;;) {
    try {
      mkdirSync(lock);
      try {
        writeFileSync(path.join(lock, LOCK_OWNER), token + '\n');
      } catch (e) {
        rmSync(lock, { recursive: true, force: true });
        throw e;
      }
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    let age = 0;
    try {
      age = Date.now() - statSync(lock).mtimeMs;
    } catch {
      continue; // released between the two calls: take it
    }
    if (age > staleMs) {
      breakStaleLock(lock, lockOwner(lock), staleMs);
      continue;
    }
    if (Date.now() - start >= waitMs) throw new Error(`${file} is locked by another writer (${lock}); try again in a moment`);
    sleepMs(25);
  }
  try {
    return body();
  } finally {
    // Only a lock that is still ours: a writer slower than the stale time may have had its lock broken and another made.
    if (lockOwner(lock) === token) rmSync(lock, { recursive: true, force: true });
  }
}

type Fields = Record<string, unknown>;

/**
 * Three-way merge of one object, field by field: a field `mine` set, changed or
 * removed since `base` is mine; every other field is what `theirs` (the file
 * now) has.
 */
function mergeFields(base: Fields, mine: Fields, theirs: Fields, skip: string[] = []): Fields {
  const out: Fields = {};
  for (const k of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
    if (skip.includes(k)) continue;
    const inMine = k in mine;
    const changedByMe = inMine ? !(k in base && isDeepStrictEqual(mine[k], base[k])) : k in base;
    if (changedByMe) {
      if (inMine) out[k] = mine[k];
    } else if (k in theirs) out[k] = theirs[k];
  }
  return out;
}

/** `mine` (what a caller changed since it read `base`) laid over `theirs` (the file now): only the fields it changed. */
function mergeRegistry(base: Registry, mine: Registry, theirs: Registry, dropped: string[]): Registry {
  const top = mergeFields(base as unknown as Fields, mine as unknown as Fields, theirs as unknown as Fields, ['projects']);
  const projects: Record<string, ProjectEntry> = {};
  for (const id of Object.keys(mine.projects)) {
    const now = theirs.projects[id];
    const was = base.projects[id];
    if (!now && was) {
      // Gone since I read it (another writer removed it). I changed nothing: it stays gone. I changed something: a partial
      // entry made of only my fields would be worse than none, so the change is dropped and reported.
      if (!isDeepStrictEqual(mine.projects[id], was)) dropped.push(id);
      continue;
    }
    projects[id] = mergeFields((was ?? {}) as unknown as Fields, mine.projects[id] as unknown as Fields, (now ?? {}) as unknown as Fields) as unknown as ProjectEntry;
  }
  // Added by another writer since: kept. (One I removed is in `base`, not here.)
  for (const [id, p] of Object.entries(theirs.projects)) {
    if (!(id in mine.projects) && !(id in base.projects)) projects[id] = p;
  }
  return { ...(top as unknown as Registry), projects };
}

/** Written whole through a temp file and a rename, so a reader never sees half of it. */
function writeRegistryFile(reg: Registry, file: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(reg, null, 2) + '\n');
  renameSync(tmp, file);
}

/**
 * Saves a registry (docs/project-layers-contract.md, section 1): under the lock,
 * the file is read again and only the fields this caller changed since it read
 * the registry are written over what is there now (so the daemon's write of a
 * profile, or another `keel project`, is not undone); a temp file and a rename.
 * A registry built from nothing (not read from the file) is written whole.
 * Refuses a file that is broken: the daemon's last good copy is for readers.
 * `reg` is updated to what was written. Returns the ids of projects this caller
 * changed that another writer removed meanwhile: their changes were dropped (a
 * partial entry is never written back), and the caller says so.
 */
export function writeRegistry(reg: Registry, file = registryPath()): string[] {
  const dropped: string[] = [];
  withRegistryLock(file, () => {
    const current = readRegistryStrict(file);
    const base = readAs.get(reg);
    const out = base && existsSync(file) ? mergeRegistry(base, reg, current, dropped) : reg;
    writeRegistryFile(out, file);
    if (out !== reg) {
      for (const k of Object.keys(reg)) delete (reg as unknown as Fields)[k];
      Object.assign(reg, out);
    }
    remember(reg);
  });
  return dropped;
}

/**
 * Read-modify-write one project's entry under the lock: the file is read, `change`
 * edits (or returns a replacement for) the entry, and it is written back with
 * nothing else touched. Returns the written entry. Refuses a broken file and an
 * unknown id. Throws what `change` throws, writing nothing.
 */
export function updateProject(
  id: string,
  change: (entry: ProjectEntry) => ProjectEntry | void,
  file = registryPath(),
  opts: LockOptions = {},
): ProjectEntry {
  return withRegistryLock(
    file,
    () => {
      const reg = readRegistryStrict(file);
      const entry = reg.projects[id];
      if (!entry) throw new Error(`No project ${id} on this Mac.`);
      const next = change(entry) ?? entry;
      reg.projects[id] = next;
      writeRegistryFile(reg, file);
      return next;
    },
    opts,
  );
}

/** `~/…` for a path in the home folder: the same text on every Mac, whatever the user name. */
export function tildePath(p: string, home = homedir()): string {
  if (p === home) return '~';
  return p.startsWith(home + '/') ? '~' + p.slice(home.length) : p;
}

function untilde(p: string, home = homedir()): string {
  if (p === '~') return home;
  return p.startsWith('~/') ? home + p.slice(1) : p;
}

/** A stored root as a real path when it exists, else as written. */
function realRoot(stored: string, home = homedir()): string {
  const abs = untilde(stored, home);
  try {
    return realpathSync(abs);
  } catch {
    return path.resolve(abs);
  }
}

export function findByRoot(reg: Registry, root: string, home = homedir()): ProjectEntry | null {
  for (const p of Object.values(reg.projects)) {
    if (p.roots.some((r) => realRoot(r, home) === root)) return p;
  }
  return null;
}

export function findByRemotes(reg: Registry, remotes: string[]): ProjectEntry[] {
  const want = new Set(remotes);
  return Object.values(reg.projects).filter((p) => p.remotes.some((r) => want.has(r)));
}

/** A readable start plus 6 random characters: `karmasuite-k3f9x2`. The start is only for people. */
export function newProjectId(name: string, taken: Set<string>, rand: () => string = randomSuffix): string {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24)
      .replace(/-+$/, '') || 'project';
  for (;;) {
    const id = `${slug}-${rand()}`;
    if (!taken.has(id)) return id;
  }
}

function randomSuffix(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  return [...randomBytes(6)].map((b) => alphabet[b % 32]).join('');
}

export interface Resolved {
  project: ProjectEntry;
  root: string;
  commonDir: string;
}

export interface ResolveOptions {
  file?: string;
  home?: string;
  git?: GitRunner;
}

/** The registered project `cwd` is in (its main checkout or any of its worktrees), or null. */
export function resolveProject(cwd: string, opts: ResolveOptions = {}): Resolved | null {
  const reg = readRegistry(opts.file);
  if (Object.keys(reg.projects).length === 0) return null;
  const at = mainRoot(cwd, opts.git);
  if (!at) return null;
  const project = findByRoot(reg, at.root, opts.home);
  return project ? { project, root: at.root, commonDir: at.commonDir } : null;
}

export interface AddOptions extends ResolveOptions {
  name?: string;
  /** Join the project that has this id on another Mac, or reuse it here. */
  id?: string;
  board?: boolean;
  backup?: boolean;
  /** The unit prefix of a project this call creates (already checked for clashes by the caller). */
  unitPrefix?: string;
  now?: () => Date;
  rand?: () => string;
}

export interface AddResult {
  /** added: a new project; joined: this folder was added to a known project; already: nothing to do. */
  outcome: 'added' | 'joined' | 'already';
  project: ProjectEntry;
  root: string;
  registry: Registry;
}

/**
 * What `add` would do for `cwd`, without writing: the caller shows it, asks, and
 * then saves `registry` with writeRegistry.
 */
export function planAdd(cwd: string, opts: AddOptions = {}): AddResult {
  const home = opts.home ?? homedir();
  const at = mainRoot(cwd, opts.git);
  if (!at) throw new Error('Not inside a git repository (or it is a bare one): a project is a repository.');
  if (at.root === home || at.root === '/') throw new Error(`${at.root} cannot be a project.`);
  if (opts.id !== undefined && !isValidId(opts.id)) {
    throw new Error(`"${opts.id}" is not a project id (lower-case letters, digits and "-", 2 to 64 characters).`);
  }
  const reg = readRegistry(opts.file);
  const remotes = remotesOf(cwd, opts.git);
  const flags = (p: ProjectEntry) => {
    if (opts.board !== undefined) p.board = opts.board;
    if (opts.backup !== undefined) p.backup = opts.backup;
  };

  const here = findByRoot(reg, at.root, home);
  if (here) {
    if (opts.id !== undefined && opts.id !== here.id) {
      throw new Error(`This folder is already project ${here.id}. Remove it first to add it as ${opts.id}.`);
    }
    flags(here);
    here.remotes = [...new Set([...here.remotes, ...remotes])].sort();
    return { outcome: 'already', project: here, root: at.root, registry: reg };
  }

  let known: ProjectEntry | undefined;
  if (opts.id !== undefined) {
    known = reg.projects[opts.id];
  } else {
    const matches = findByRemotes(reg, remotes);
    if (matches.length > 1) {
      const ids = matches.map((m) => m.id).join(', ');
      throw new Error(`This repository's remotes match more than one project (${ids}). Say which: --id <id>.`);
    }
    known = matches[0];
  }
  if (known) {
    known.roots = [...known.roots, tildePath(at.root, home)];
    known.remotes = [...new Set([...known.remotes, ...remotes])].sort();
    flags(known);
    return { outcome: 'joined', project: known, root: at.root, registry: reg };
  }

  const name = opts.name?.trim() || path.basename(at.root);
  const id = opts.id ?? newProjectId(name, new Set(Object.keys(reg.projects)), opts.rand);
  const project: ProjectEntry = {
    id,
    name,
    roots: [tildePath(at.root, home)],
    remotes,
    board: opts.board ?? true,
    backup: opts.backup ?? true,
    ...(opts.unitPrefix ? { unitPrefix: opts.unitPrefix } : {}),
    addedAt: (opts.now?.() ?? new Date()).toISOString(),
  };
  reg.projects[id] = project;
  return { outcome: 'added', project, root: at.root, registry: reg };
}

export interface ImportResult {
  /** imported: the folder was added; listed: it already was; done: the import ran before. */
  outcome: 'imported' | 'listed' | 'done';
  project: ProjectEntry | null;
  registry: Registry;
}

/**
 * The one case where a folder becomes a project without `add`: the checkout the
 * single-project setup named by hand (KEEL_PROJECT_ROOT_PATH) comes onto the list
 * by itself, with the board and the backup on as they were. Each Mac updates the
 * plugins on its own, so without this its hooks would stop without a word.
 *
 * Once per Mac: the registry is marked, so the folder does not come back after
 * `keel project remove`, and a project added by hand first does not keep it out.
 * The caller saves `registry` unless the outcome is `done`.
 */
export function planImportLegacy(folder: string, opts: AddOptions = {}): ImportResult {
  const reg = readRegistry(opts.file);
  if (reg.legacyImported) return { outcome: 'done', project: null, registry: reg };
  const added = planAdd(folder, { ...opts, id: undefined, board: undefined, backup: undefined });
  added.registry.legacyImported = (opts.now?.() ?? new Date()).toISOString();
  return {
    outcome: added.outcome === 'already' ? 'listed' : 'imported',
    project: added.project,
    registry: added.registry,
  };
}

export interface RemoveResult {
  /** project: the whole project left this Mac; root: one of its folders did, others remain. */
  outcome: 'project' | 'root';
  project: ProjectEntry;
  registry: Registry;
}

/**
 * Stop tracking on this Mac. With an id: the whole project. Without: the folder
 * `cwd` is in, and the project with it when that was its last folder. Nothing in
 * the board's store or the backup bucket is touched.
 */
export function planRemove(cwd: string, id: string | undefined, opts: ResolveOptions = {}): RemoveResult {
  const home = opts.home ?? homedir();
  const reg = readRegistry(opts.file);
  if (id !== undefined) {
    const project = reg.projects[id];
    if (!project) throw new Error(`No project ${id} on this Mac.`);
    delete reg.projects[id];
    return { outcome: 'project', project, registry: reg };
  }
  const at = mainRoot(cwd, opts.git);
  const project = at ? findByRoot(reg, at.root, home) : null;
  if (!at || !project) throw new Error('This folder is not a project on this Mac.');
  project.roots = project.roots.filter((r) => realRoot(r, home) !== at.root);
  if (project.roots.length > 0) return { outcome: 'root', project, registry: reg };
  delete reg.projects[project.id];
  return { outcome: 'project', project, registry: reg };
}

/** Whether a stored root is still on disk (a moved or deleted checkout shows in `list`). */
export function rootExists(stored: string, home = homedir()): boolean {
  return existsSync(untilde(stored, home));
}

/** A stored path as an absolute one (`~/…` expanded). */
export function expandStored(stored: string, home = homedir()): string {
  return untilde(stored, home);
}

/**
 * Give the project `cwd` is in a profile folder by hand, or take it away
 * (`folder` null). The folder must hold a profile.json and must not be inside
 * the project: a profile's commands are run by hooks, so one read from the
 * repository being worked on would let any cloned repository run commands.
 */
export function planSetProfile(cwd: string, folder: string | null, opts: ResolveOptions = {}): { project: ProjectEntry; registry: Registry } {
  const home = opts.home ?? homedir();
  const reg = readRegistry(opts.file);
  const at = mainRoot(cwd, opts.git);
  const project = at ? findByRoot(reg, at.root, home) : null;
  if (!at || !project) throw new Error('This folder is not a project on this Mac. Add it first: keel project add');
  if (folder === null) {
    delete project.profile;
    return { project, registry: reg };
  }
  let dir: string;
  try {
    dir = realpathSync(path.resolve(cwd, untilde(folder, home)));
  } catch {
    throw new Error(`${folder} is not a folder.`);
  }
  if (!existsSync(path.join(dir, 'profile.json'))) throw new Error(`${dir} has no profile.json.`);
  try {
    const data = JSON.parse(readFileSync(path.join(dir, 'profile.json'), 'utf8')) as unknown;
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('it must hold one JSON object');
  } catch (e) {
    throw new Error(`${path.join(dir, 'profile.json')} cannot be used: ${e instanceof Error ? e.message : String(e)}`);
  }
  const inside = (root: string) => dir === root || dir.startsWith(root + '/');
  if (inside(at.root) || project.roots.some((r) => inside(realRoot(r, home)))) {
    throw new Error("A profile cannot be kept inside the project itself: its commands are run by the Keel hooks, and they must not come from the repository being worked on.");
  }
  project.profile = tildePath(dir, home);
  return { project, registry: reg };
}

export interface ReidResult {
  /** renamed: the entry took the new id; merged: it was folded into an existing project with the same remotes; already: nothing to do. */
  outcome: 'renamed' | 'merged' | 'already';
  /** The project that has the new id afterwards. */
  project: ProjectEntry;
  registry: Registry;
}

function sameRemotes(a: string[], b: string[]): boolean {
  const x = [...new Set(a)].sort();
  const y = [...new Set(b)].sort();
  // No remote on either side says nothing about being one repository.
  return x.length > 0 && x.length === y.length && x.every((r, i) => r === y[i]);
}

/**
 * `keel project reid <old> <new>` (docs/ks-flow-multi-project-spec.md D2): this
 * Mac's project `old` takes the id `new`, the one the board's store already has
 * for the same repository. The daemon runs it before its first write for the
 * project.
 *
 * - `new` must be a valid id; `old` must be on the list unless `new` is (then
 *   it was done already: outcome `already`, nothing changes);
 * - `new` not on the list: the entry is renamed (key and `id`, its place in the
 *   list kept);
 * - `new` on the list with the same remotes (and at least one): the two are one
 *   project, so the roots are merged and the earliest `addedAt` kept; with
 *   different remotes, or none to compare, it is refused (two projects must not
 *   be folded together by an id).
 * The caller saves `registry` and moves the time logs (lib/time-log-files.ts).
 */
export function planReid(oldId: string, newId: string, opts: ResolveOptions = {}): ReidResult {
  const home = opts.home ?? homedir();
  if (!isValidId(newId)) {
    throw new Error(`"${newId}" is not a project id (lower-case letters, digits and "-", 2 to 64 characters).`);
  }
  const reg = readRegistry(opts.file);
  const old = reg.projects[oldId];
  const existing = reg.projects[newId];
  if (oldId === newId) {
    if (!existing) throw new Error(`No project ${oldId} on this Mac.`);
    return { outcome: 'already', project: existing, registry: reg };
  }
  if (!old) {
    if (existing) return { outcome: 'already', project: existing, registry: reg };
    throw new Error(`No project ${oldId} on this Mac.`);
  }
  if (existing) {
    if (!sameRemotes(old.remotes, existing.remotes)) {
      throw new Error(
        `Project ${newId} is already on this Mac with other remotes (${existing.remotes.join(', ') || 'none'}) than ${oldId} (${old.remotes.join(', ') || 'none'}); not merging them.`,
      );
    }
    const seen = new Set(existing.roots.map((r) => realRoot(r, home)));
    for (const r of old.roots) {
      if (!seen.has(realRoot(r, home))) {
        existing.roots.push(r);
        seen.add(realRoot(r, home));
      }
    }
    if (old.addedAt < existing.addedAt) existing.addedAt = old.addedAt;
    delete reg.projects[oldId];
    return { outcome: 'merged', project: existing, registry: reg };
  }
  const renamed: ProjectEntry = { ...old, id: newId };
  const projects: Record<string, ProjectEntry> = {};
  for (const [key, value] of Object.entries(reg.projects)) {
    if (key === oldId) projects[newId] = renamed;
    else projects[key] = value;
  }
  reg.projects = projects;
  return { outcome: 'renamed', project: renamed, registry: reg };
}

/** `keel project set <id> board|backup on|off`: one switch of a project. The caller saves `registry`. */
export function planSet(id: string, key: string, value: string, opts: ResolveOptions = {}): { project: ProjectEntry; registry: Registry } {
  if (key !== 'board' && key !== 'backup') throw new Error(`"${key}" is not a switch: board or backup.`);
  if (value !== 'on' && value !== 'off') throw new Error(`"${value}" is not on or off.`);
  const reg = readRegistry(opts.file);
  const project = reg.projects[id];
  if (!project) throw new Error(`No project ${id} on this Mac.`);
  project[key] = value === 'on';
  return { project, registry: reg };
}

/**
 * `keel project prefix <P> [--project <id>]`: the project `id` (else the one
 * `cwd` is in) gets the unit prefix `prefix`. Refuses a prefix that is not
 * 1–4 letters or digits starting with a letter, and one another project on this
 * Mac has (the board's store is checked by the caller). The caller saves `registry`.
 */
export function planSetPrefix(
  cwd: string,
  prefix: string,
  id: string | undefined,
  opts: ResolveOptions = {},
): { project: ProjectEntry; registry: Registry; changed: boolean } {
  const home = opts.home ?? homedir();
  if (!PREFIX_RE.test(prefix)) throw new Error(`"${prefix}" is not a unit prefix: 1 to 4 letters or digits, starting with a letter.`);
  const reg = readRegistry(opts.file);
  let project: ProjectEntry | null | undefined;
  if (id !== undefined) project = reg.projects[id];
  else {
    const at = mainRoot(cwd, opts.git);
    project = at ? findByRoot(reg, at.root, home) : null;
  }
  if (!project) throw new Error(id !== undefined ? `No project ${id} on this Mac.` : 'This folder is not a project on this Mac. Add it first: keel project add');
  const other = Object.values(reg.projects).find((p) => p.id !== project!.id && p.unitPrefix?.toUpperCase() === prefix);
  if (other) throw new Error(`The prefix ${prefix} is already used by project ${other.id} (${other.name}) on this Mac.`);
  const changed = project.unitPrefix !== prefix;
  project.unitPrefix = prefix;
  return { project, registry: reg, changed };
}
