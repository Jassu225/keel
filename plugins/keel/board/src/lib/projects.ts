// lib/projects.ts — the projects this Mac's keel-board follows (docs/ks-flow-multi-project-spec.md
// sections 2 and 5). Three parts:
//   - card ids: `<projectId>~<unit>` (D3);
//   - ProjectContext: what the daemon needs of each followed project, built from
//     the keel plugin's registry through `keel project list --json` (never by
//     parsing ~/.keel/config/projects.json here: D1). contextsFromList is pure;
//     loadContexts runs keel project (the daemon calls it at start and whenever
//     the registry file changes: registryStamp);
//   - <dataDir>/tracked.json: `{ "<commonDir>": {id, name, root, backup} }`,
//     the file the hooks and `bin/keel-board` read to tell which project a folder
//     is in (D6).
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { childEnv } from './child-env.js';
import { expandHome } from './ksconfig.js';
import { ksPluginRoot } from './ksroot.js';
import { newestCachedRoot } from './update.js';
import { configDir } from './keel-home.mjs';

// ── project ids and card ids ────────────────────────────────────────────────

/** A project id as `keel project` makes them (plugins/keel/scripts/lib/project.ts ID_RE). */
export const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;

/** "Any project": a store call about the person (Briefing, notes, master events), or a read of every project's rows. Firestore ignores the argument; PocketBase leaves out its projectKey filter. */
export const ANY_PROJECT = '';

export const isProjectId = (id: unknown): id is string => typeof id === 'string' && PROJECT_ID_RE.test(id);

/** Between the project id and the unit in a card id. Never in a project id, never in a unit. */
export const UID_SEPARATOR = '~';

/** `<projectId>~<unit>`. Throws for a project id that is not one, or a unit that is empty or holds a `~`. */
export function cardUid(projectId: string, unit: string): string {
  if (!isProjectId(projectId)) throw new Error(`not a project id: ${JSON.stringify(projectId)}`);
  if (!unit || unit.includes(UID_SEPARATOR)) throw new Error(`not a unit id: ${JSON.stringify(unit)}`);
  return `${projectId}${UID_SEPARATOR}${unit}`;
}

/**
 * Split a card id on its first `~`. A uid with no `~` (a card from before
 * projects), or one whose head is not a project id, has no project:
 * `{projectId: null, unit: uid}`.
 */
export function splitUid(uid: string): { projectId: string | null; unit: string } {
  const i = uid.indexOf(UID_SEPARATOR);
  if (i < 0) return { projectId: null, unit: uid };
  const head = uid.slice(0, i);
  const unit = uid.slice(i + 1);
  if (!isProjectId(head) || !unit) return { projectId: null, unit: uid };
  return { projectId: head, unit };
}

// ── colours ─────────────────────────────────────────────────────────────────

/** Eight mid-tone colours that read on a light and on a dark background. */
export const PROJECT_COLOURS: readonly string[] = [
  '#3b82f6', // blue
  '#10b981', // green
  '#f59e0b', // amber
  '#8b5cf6', // violet
  '#ec4899', // pink
  '#14b8a6', // teal
  '#f97316', // orange
  '#64748b', // slate
];

/** The first colour not in `used` (compared ignoring case); once all are used, cycles by how many are. */
export function pickColour(used: readonly string[]): string {
  const taken = new Set(used.map((c) => c.toLowerCase()));
  const free = PROJECT_COLOURS.find((c) => !taken.has(c));
  return free ?? PROJECT_COLOURS[used.length % PROJECT_COLOURS.length];
}

// ── contexts ────────────────────────────────────────────────────────────────

/** One followed project on this Mac. */
export interface ProjectContext {
  /** The registry id (= projects/<id> in the store). */
  id: string;
  name: string;
  /** Its main checkouts on this Mac that exist and are git repositories (the registry allows two clones). */
  roots: { root: string; commonDir: string }[];
  /** Its current git worktrees (the daemon fills them; [] from contextsFromList). */
  worktreePaths: string[];
  /** The workflow/<user> folder name, when known (the daemon fills it). */
  workflowUser?: string;
  /** Its transcripts go to the backup bucket. */
  backup: boolean;
  /** Its profile has a `linear` source: its ticket ribbon and Linear job apply. */
  linear: boolean;
  /** Its normalised git remotes (host/owner/repo), from the registry: how the store's `projects` row is matched across Macs (D2). */
  remotes: string[];
  /** The prefix of its unit ids (`keel project prefix`), from the registry; copied into a new `projects` row. */
  unitPrefix?: string;
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/**
 * A profile's sources hold a `linear` one. `profile` is what `keel project
 * profile --json` printed (`{dir, file, profile}`, or `{}` for none), or the
 * profile itself; a source is named by `name` (profile.json) or `kind`.
 */
export function hasLinearSource(profile: unknown): boolean {
  const outer = asRecord(profile);
  const p = asRecord(outer?.profile) ?? outer;
  const sources = p?.sources;
  if (!Array.isArray(sources)) return false;
  return sources.some((s) => {
    const o = asRecord(s);
    const label = typeof o?.name === 'string' ? o.name : typeof o?.kind === 'string' ? o.kind : '';
    return label.toLowerCase() === 'linear';
  });
}

/**
 * The projects to follow, from `keel project list --json` (an array of registry
 * entries: id, name, roots in `~/` form, remotes, board, backup). Kept: board
 * not switched off, and a root that exists here and is a git repository
 * (`gitCommonDir` names its common dir; null drops that root). `profiles` is
 * `keel project profile --json` per project id. Pure: nothing here reads a file
 * or runs a command.
 */
export function contextsFromList(
  listJson: unknown,
  profiles: Record<string, unknown>,
  exists: (path: string) => boolean,
  gitCommonDir: (root: string) => string | null,
  home: string = homedir(),
): ProjectContext[] {
  if (!Array.isArray(listJson)) return [];
  const out: ProjectContext[] = [];
  const seen = new Set<string>();
  for (const raw of listJson) {
    const e = asRecord(raw);
    if (!e || !isProjectId(e.id) || seen.has(e.id)) continue;
    if (e.board === false) continue;
    const roots: ProjectContext['roots'] = [];
    for (const r of Array.isArray(e.roots) ? e.roots : []) {
      if (typeof r !== 'string' || !r) continue;
      const root = expandHome(r, home);
      if (roots.some((x) => x.root === root) || !exists(root)) continue;
      const commonDir = gitCommonDir(root);
      if (commonDir) roots.push({ root, commonDir });
    }
    if (roots.length === 0) continue;
    seen.add(e.id);
    out.push({
      id: e.id,
      name: typeof e.name === 'string' && e.name ? e.name : e.id,
      roots,
      worktreePaths: [],
      backup: e.backup !== false,
      linear: hasLinearSource(profiles[e.id]),
      remotes: Array.isArray(e.remotes) ? [...new Set(e.remotes.filter((r): r is string => typeof r === 'string' && !!r))] : [],
      ...(typeof e.unitPrefix === 'string' && /^[A-Z][A-Z0-9]{0,3}$/.test(e.unitPrefix) ? { unitPrefix: e.unitPrefix } : {}),
    });
  }
  return out;
}

/** Runs `keel project <args>` with `cwd`; its stdout, or null when it failed. */
export type KsProjectRunner = (args: string[], cwd: string) => string | null;

const LOGIN_PRELUDE =
  '{ [ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile"; ' +
  '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc"; } 2>/dev/null;';

/** The keel plugin's scripts/keel-project, found as the other keel commands are (lib/ksroot.ts), or null. */
export function findKsProject(): string | null {
  const dir = process.env.KEEL_SCRIPTS_DIR;
  const fromEnv = dir ? join(dir, 'keel-project') : null;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const root = ksPluginRoot('keel') ?? newestCachedRoot('keel', 'keel'); // no copy yet
  const bin = root ? join(root, 'scripts', 'keel-project') : null;
  return bin && existsSync(bin) ? bin : null;
}

/** The real runner: keel project through the login shell's PATH (launchd's has no node). */
export function defaultKsProjectRunner(): KsProjectRunner {
  return (args, cwd) => {
    const bin = findKsProject();
    if (!bin) return null;
    try {
      return execFileSync('/bin/zsh', ['-c', `${LOGIN_PRELUDE} exec "$0" "$@"`, bin, ...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 20_000,
        env: childEnv(),
      });
    } catch {
      return null;
    }
  };
}

/** The repository's common git dir (shared by its worktrees), real path; null when `root` is not one. */
export function gitCommonDirOf(root: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    return out ? realpathSync(out) : null;
  } catch {
    return null;
  }
}

export interface LoadDeps {
  run?: KsProjectRunner;
  exists?: (path: string) => boolean;
  gitCommonDir?: (root: string) => string | null;
  home?: string;
}

/**
 * The followed projects now: `keel project list --json`, then `keel project profile
 * --json` with a root as the cwd, for each project the list keeps. Throws when
 * the list can't be read (keel project missing, or its output is not JSON): the
 * caller keeps its last contexts. A profile that can't be read counts as none.
 */
export function loadContexts(deps: LoadDeps = {}): ProjectContext[] {
  const run = deps.run ?? defaultKsProjectRunner();
  const exists = deps.exists ?? existsSync;
  const gitCommonDir = deps.gitCommonDir ?? gitCommonDirOf;
  const home = deps.home ?? homedir();
  const text = run(['list', '--json'], home);
  if (text == null) throw new Error('keel project list --json failed (is the keel plugin installed?)');
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    throw new Error('keel project list --json did not print JSON');
  }
  // Without profiles first, to learn which projects are kept and where their roots are.
  const kept = contextsFromList(list, {}, exists, gitCommonDir, home);
  const profiles: Record<string, unknown> = {};
  for (const c of kept) {
    const out = run(['profile', '--json'], c.roots[0].root);
    if (out == null) continue;
    try {
      profiles[c.id] = JSON.parse(out);
    } catch {
      // not JSON: no profile
    }
  }
  return contextsFromList(list, profiles, exists, gitCommonDir, home);
}

// ── the same, without blocking (the daemon: lib/daemon reloadContexts) ──────
// loadContexts runs N+1 login shells one after the other and blocks the event
// loop meanwhile; the daemon uses these instead (same commands, same timeouts).

/** `cmd args` in `cwd`: its stdout when it exits 0, else null (a failure, or killed after `timeoutMs`). */
function capture(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs, env: childEnv() });
    } catch {
      resolve(null);
      return;
    }
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => {
      out += d;
    });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? out : null));
  });
}

/** Runs `keel project <args>` with `cwd`; its stdout, or null when it failed. */
export type KsProjectRunnerAsync = (args: string[], cwd: string) => Promise<string | null>;

/** defaultKsProjectRunner without blocking: keel project through the login shell, 20 s at most. */
export function defaultKsProjectRunnerAsync(): KsProjectRunnerAsync {
  return async (args, cwd) => {
    const bin = findKsProject();
    if (!bin) return null;
    return capture('/bin/zsh', ['-c', `${LOGIN_PRELUDE} exec "$0" "$@"`, bin, ...args], cwd, 20_000);
  };
}

/** What `keel project` did: its exit code (null: killed or never started), both outputs, and why it could not start. */
export interface KsProjectResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

/** Runs `keel project <args>` in `cwd` with `stdin` on its standard input; every outcome comes back, none is thrown. */
export type KsProjectRun = (args: string[], cwd: string, stdin?: string) => Promise<KsProjectResult>;

/**
 * `keel project` through the login shell like defaultKsProjectRunnerAsync, but with standard input and
 * both outputs, and an exit code that is not 0 is an answer, not a failure (`profile check` exits 1
 * with its problems on stdout, `profile import` refuses on stderr). 30 s at most.
 */
export function defaultKsProjectRun(timeoutMs = 30_000): KsProjectRun {
  return (args, cwd, stdin) =>
    new Promise((resolve) => {
      const bin = findKsProject();
      if (!bin) return resolve({ code: null, stdout: '', stderr: '', error: "the keel plugin's scripts/keel-project was not found" });
      let out = '';
      let err = '';
      let child;
      try {
        child = spawn('/bin/zsh', ['-c', `${LOGIN_PRELUDE} exec "$0" "$@"`, bin, ...args], { cwd, stdio: ['pipe', 'pipe', 'pipe'], timeout: timeoutMs, env: childEnv() });
      } catch (e) {
        return resolve({ code: null, stdout: '', stderr: '', error: (e as Error)?.message ?? String(e) });
      }
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (d: string) => (out += d));
      child.stderr?.on('data', (d: string) => (err += d));
      child.stdin?.on('error', () => undefined);
      child.on('error', (e) => resolve({ code: null, stdout: out, stderr: err, error: e.message }));
      child.on('close', (code) => resolve({ code, stdout: out, stderr: err }));
      child.stdin?.end(stdin ?? '');
    });
}

/** gitCommonDirOf without blocking (5 s at most). */
export async function gitCommonDirOfAsync(root: string): Promise<string | null> {
  const out = (await capture('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], root, 5000))?.trim();
  if (!out) return null;
  try {
    return realpathSync(out);
  } catch {
    return null;
  }
}

export interface LoadDepsAsync {
  run?: KsProjectRunnerAsync;
  exists?: (path: string) => boolean;
  gitCommonDir?: (root: string) => Promise<string | null>;
  home?: string;
}

/** loadContexts without blocking: the same result and errors; the git and profile calls run side by side. */
export async function loadContextsAsync(deps: LoadDepsAsync = {}): Promise<ProjectContext[]> {
  const run = deps.run ?? defaultKsProjectRunnerAsync();
  const exists = deps.exists ?? existsSync;
  const gitCommonDirAsync = deps.gitCommonDir ?? gitCommonDirOfAsync;
  const home = deps.home ?? homedir();
  const text = await run(['list', '--json'], home);
  if (text == null) throw new Error('keel project list --json failed (is the keel plugin installed?)');
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    throw new Error('keel project list --json did not print JSON');
  }
  // Every root that could be kept, its common dir looked up once (contextsFromList is synchronous).
  const roots = new Set<string>();
  for (const raw of Array.isArray(list) ? list : []) {
    const e = asRecord(raw);
    if (!e || !isProjectId(e.id) || e.board === false) continue;
    for (const r of Array.isArray(e.roots) ? e.roots : []) {
      if (typeof r !== 'string' || !r) continue;
      const root = expandHome(r, home);
      if (exists(root)) roots.add(root);
    }
  }
  const common = new Map<string, string | null>();
  await Promise.all([...roots].map(async (r) => common.set(r, await gitCommonDirAsync(r))));
  const gitCommonDir = (root: string): string | null => common.get(root) ?? null;
  const kept = contextsFromList(list, {}, exists, gitCommonDir, home);
  const profiles: Record<string, unknown> = {};
  await Promise.all(
    kept.map(async (c) => {
      const out = await run(['profile', '--json'], c.roots[0].root);
      if (out == null) return;
      try {
        profiles[c.id] = JSON.parse(out);
      } catch {
        // not JSON: no profile
      }
    }),
  );
  return contextsFromList(list, profiles, exists, gitCommonDir, home);
}

// ── may the daemon write a project's rows (lib/daemon mayWriteProject) ──────

/**
 * The daemon may write rows under a project (its cards, sessions, meta/project)
 * only when all hold: the project is followed; meta/settings has been read
 * once in this run, whatever the last status file said (M2); this device is
 * not read-only (behind on the data format, or waiting for the project move;
 * any store: H3); and, where the store keeps project rows (device mode on
 * data format 2), the project's row is confirmed (D2).
 */
export function mayWriteProjectRows(s: { followed: boolean; settingsRead: boolean; readOnly: boolean; rowsApply: boolean; confirmed: boolean }): boolean {
  if (!s.followed || !s.settingsRead || s.readOnly) return false;
  return !s.rowsApply || s.confirmed;
}

// ── the unit prefix on the project's row (spec 8.10) ────────────────────────

/**
 * What the daemon does about a project's unit prefix, from this Mac's registry
 * entry and the store's row:
 *   set      the row has none and the registry does: put it on the row (the
 *            transaction refuses another project's prefix);
 *   differs  both have one and they differ: leave the row alone (a person
 *            changes it with `keel project prefix`);
 *   none     nothing to do (equal, or this Mac has none).
 */
export function unitPrefixAction(registryPrefix: string | undefined, rowPrefix: string | undefined): 'set' | 'differs' | 'none' {
  if (!registryPrefix) return 'none';
  if (!rowPrefix) return 'set';
  return rowPrefix.toUpperCase() === registryPrefix.toUpperCase() ? 'none' : 'differs';
}

// ── tracked.json ────────────────────────────────────────────────────────────

export const TRACKED_FILE = 'tracked.json';

/** One entry of tracked.json, keyed by a root's common git dir. */
export interface TrackedEntry {
  id: string;
  name: string;
  root: string;
  backup: boolean;
}

export type Tracked = Record<string, TrackedEntry>;

/** tracked.json's content for these contexts: one key per root's commonDir. */
export function trackedFrom(contexts: readonly ProjectContext[]): Tracked {
  const out: Tracked = {};
  for (const c of contexts) {
    for (const r of c.roots) out[r.commonDir] = { id: c.id, name: c.name, root: r.root, backup: c.backup };
  }
  return out;
}

/**
 * How long after a failed read of `keel project list` it is tried again: 5
 * minutes while the last good contexts serve, 30 seconds while there are none
 * (no read worked since the start), because nothing is followed until one does.
 */
export function registryRetryMs(everLoaded: boolean): number {
  return everLoaded ? 5 * 60_000 : 30_000;
}

/**
 * tracked.json after a failed first read: the one from the last run stays (the
 * hooks and `keel board update` go by it; an empty one had update refuse as "the
 * checkout is unknown", while updating was the repair). Written, empty, only
 * when there is none.
 */
export function keepTracked(dataDir: string): void {
  if (!existsSync(join(dataDir, TRACKED_FILE))) writeTracked(dataDir, []);
}

/** Write <dataDir>/tracked.json atomically (tmp + rename). */
export function writeTracked(dataDir: string, contexts: readonly ProjectContext[]): void {
  const path = join(dataDir, TRACKED_FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(trackedFrom(contexts), null, 2)}\n`);
  renameSync(tmp, path);
}

/** The first followed project's root on this Mac (tracked.json, registry order), or null: where the CLIs run keel setup from. */
export function firstTrackedRoot(dataDir: string): string | null {
  for (const e of Object.values(readTracked(dataDir))) if (existsSync(e.root)) return e.root;
  return null;
}

/** Read <dataDir>/tracked.json; `{}` when it is missing or not what writeTracked writes. Bad entries are dropped. */
export function readTracked(dataDir: string): Tracked {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dataDir, TRACKED_FILE), 'utf8'));
  } catch {
    return {};
  }
  const o = asRecord(raw);
  if (!o) return {};
  const out: Tracked = {};
  for (const [commonDir, v] of Object.entries(o)) {
    const e = asRecord(v);
    if (!e || !isProjectId(e.id) || typeof e.name !== 'string' || typeof e.root !== 'string') continue;
    out[commonDir] = { id: e.id, name: e.name, root: e.root, backup: e.backup !== false };
  }
  return out;
}

// ── the registry file (D1: re-read when it changes) ─────────────────────────

/** The keel plugin's registry file: projects.json in the shared config folder. Only its stamp is read here, never its content. */
export function registryFile(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return join(configDir(env, home), 'projects.json');
}

/** `<mtimeMs>:<size>` of the registry file, or 'none' when it is missing: a change means "load the contexts again". */
export function registryStamp(file: string, stat: (p: string) => { mtimeMs: number; size: number } = statSync): string {
  try {
    const st = stat(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'none';
  }
}

/** What changed between two context lists: ids added, removed, and kept but changed (roots, name, switches, remotes). */
export function diffContexts(
  prev: readonly ProjectContext[],
  next: readonly ProjectContext[],
): { added: string[]; removed: string[]; changed: string[] } {
  const sig = (c: ProjectContext): string =>
    JSON.stringify([c.name, c.roots, c.backup, c.linear, [...c.remotes].sort()]);
  const before = new Map(prev.map((c) => [c.id, sig(c)]));
  const after = new Map(next.map((c) => [c.id, sig(c)]));
  return {
    added: [...after.keys()].filter((id) => !before.has(id)),
    removed: [...before.keys()].filter((id) => !after.has(id)),
    changed: [...after.keys()].filter((id) => before.has(id) && before.get(id) !== after.get(id)),
  };
}

/**
 * The project a folder belongs to, among the followed contexts: the one with a
 * root whose common git dir is the folder's; when the folder is gone or not a
 * repository (`commonDir` null), the one whose last known worktrees hold it.
 * Null: no followed project.
 */
export function projectOfFolder(
  cwd: string,
  commonDir: string | null,
  contexts: readonly Pick<ProjectContext, 'id' | 'roots' | 'worktreePaths'>[],
): string | null {
  if (commonDir !== null) {
    for (const c of contexts) if (c.roots.some((r) => r.commonDir === commonDir)) return c.id;
    return null;
  }
  for (const c of contexts) {
    if (c.worktreePaths.some((w) => cwd === w || cwd.startsWith(`${w}/`))) return c.id;
  }
  return null;
}

/** A card id, or null when the project id or the unit can't make one (never throws). */
export function safeCardUid(projectId: string | null | undefined, unit: string | null | undefined): string | null {
  try {
    return projectId && unit ? cardUid(projectId, unit) : null;
  } catch {
    return null;
  }
}

// ── remotes (D2: a store row is the same project when a remote matches) ─────

/**
 * One form for a git remote (as the keel plugin's normalizeRemote): `host/path`,
 * lower case, no user, port, `.git` or trailing slash. An address already in
 * that form is kept as it is (lower-cased). Null for a local path or nothing.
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
    const m = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(raw);
    if (raw.startsWith('.') || raw.startsWith('/')) return null;
    if (m) {
      host = m[1];
      rest = m[2];
    } else {
      // already host/path
      const i = raw.indexOf('/');
      if (i <= 0) return null;
      host = raw.slice(0, i);
      rest = raw.slice(i + 1);
    }
  }
  rest = rest.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!rest) return null;
  return `${host}/${rest}`.toLowerCase();
}

/** The one row `keel project add` joins: the oldest store row sharing a remote (`keel board projects find`), or null. */
export function findProjectByRemotes<T extends { remotes?: string[]; createdAt?: string }>(rows: readonly T[], remotes: readonly string[]): T | null {
  return [...rowsSharingRemote(rows, remotes)].sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))[0] ?? null;
}

/** The store's project rows that share a remote with `remotes` (each side normalised). */
export function rowsSharingRemote<T extends { remotes?: string[] }>(rows: readonly T[], remotes: readonly string[]): T[] {
  const want = new Set(remotes.map(normalizeRemote).filter((r): r is string => !!r));
  if (want.size === 0) return [];
  return rows.filter((r) => (r.remotes ?? []).some((x) => want.has(normalizeRemote(x) ?? '')));
}

// ── which project a CLI call is about (D6) ──────────────────────────────────

/** Something a project argument can name: a tracked.json entry or a store `projects` row. */
export interface NamedProject {
  id: string;
  name: string;
}

/**
 * `--project <id or name>`: an exact id first, then a name (ignoring case).
 * Null: nothing matches, or a name matches more than one project.
 */
export function resolveProjectArg(arg: string, known: readonly NamedProject[]): NamedProject | null {
  const k = arg.trim();
  if (!k) return null;
  const byId = known.find((p) => p.id === k);
  if (byId) return byId;
  const ids = new Set(known.filter((p) => p.name.toLowerCase() === k.toLowerCase()).map((p) => p.id));
  if (ids.size !== 1) return null;
  return known.find((p) => p.id === [...ids][0]) ?? null;
}

/** tracked.json's projects, one per id. */
export function trackedProjects(tracked: Tracked): NamedProject[] {
  const out = new Map<string, NamedProject>();
  for (const e of Object.values(tracked)) if (!out.has(e.id)) out.set(e.id, { id: e.id, name: e.name });
  return [...out.values()];
}

/**
 * The project a CLI call is about: `--project` (an id or name among
 * tracked.json and `rows`), else the cwd's (its common git dir in
 * tracked.json), else the only project this Mac follows. `{error}` says why
 * none could be chosen.
 */
export function projectForCli(opts: {
  arg?: string | null;
  cwdCommonDir: string | null;
  tracked: Tracked;
  rows?: readonly NamedProject[];
}): { id: string; name: string; why: string } | { error: string } {
  const local = trackedProjects(opts.tracked);
  if (opts.arg) {
    const all = [...local, ...(opts.rows ?? []).filter((r) => !local.some((l) => l.id === r.id))];
    const p = resolveProjectArg(opts.arg, all);
    return p ? { ...p, why: '--project' } : { error: `no project "${opts.arg}" (known: ${all.map((x) => `${x.name} (${x.id})`).join(', ') || 'none'})` };
  }
  if (opts.cwdCommonDir) {
    const e = opts.tracked[opts.cwdCommonDir];
    if (e) return { id: e.id, name: e.name, why: 'the current folder' };
  }
  if (local.length === 1) return { ...local[0], why: 'the only project this Mac follows' };
  return {
    error:
      local.length === 0
        ? 'this Mac follows no project (keel project add, in the project folder); or name one with --project <id or name>'
        : `this folder is in none of the projects this Mac follows (${local.map((p) => p.name).join(', ')}): run it in the project's folder, or name one with --project <id or name>`,
  };
}
