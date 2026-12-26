/**
 * The decisions of `keel setup sync` (docs/app-neutral-setup-plan.md, "Step 2: `keel setup sync`"), with
 * no I/O: given a project's shared plugin list and what this Mac's apps have, what to do. plugin-sync.ts
 * reads the state, runs the actions and calls this again between the phases.
 *
 * Phase 1 installs (marketplaces, then plugins); phase 2 switches (Claude Code's settings files, Codex's
 * worktree configs). Nothing is ever uninstalled. A conflict (a listed plugin needs a tracked one that
 * isn't listed) or a plugin that can't be checked stops the project before anything is done.
 *
 * Claude Code installs per checkout (`--scope local`) until the Mac has moved ("Step 7"), then once for
 * the whole user (`ClaudeState.userScope`): `userKeys` and `mayTurnOn` say what the move installs and
 * which user switches each install has to put back.
 */
import { marketplaceArg } from './market-source.mjs';
import { KEEL_MARKET, NEVER_LISTED, dependsOnKeel, inKeel, keyProblem } from './plugin-list-edit.js';

export { marketplaceArg };

export interface Manifest {
  name?: string;
  dependencies?: unknown;
}

export interface ClaudeState {
  /** Marketplace names Claude Code knows (known_marketplaces.json). */
  markets: Set<string>;
  /** Whether `key` (`<name>@<marketplace>`) has an install record serving the main checkout `root`. */
  installedFor: (key: string, root: string) => boolean;
  /** Every plugin key with an install record serving the main checkout `root`. */
  installedKeys: (root: string) => string[];
  /** The `enabledPlugins` of a settings file, or null when the file has none (or can't be read). */
  enabled: (file: string) => Record<string, unknown> | null;
  /** This Mac has moved (or is moving) to installs for the whole user. */
  userScope?: boolean;
  /**
   * Whether the keel Claude Code loads in folder `dir` is from before the board was part of it (2.54.0): the board's
   * hooks are then still in the keel-board plugin, which stays as it is until that keel is updated.
   */
  boardApart?: (dir: string) => boolean;
}

export interface CodexState {
  /** The plugins Codex has installed (`<name>@<marketplace>`): the keel marketplace's, and the listed ones of others. */
  has: Set<string>;
  /** Whether plugin `key` has a Codex manifest here (codex-setup.mjs hasForm). */
  hasManifest: (key: string) => boolean;
  /** Worktrees of the project with Keel's .codex/config.toml: their folder and the `[plugins."<id>"] enabled` values. */
  worktrees: { dir: string; enabled: Record<string, boolean> }[];
}

export interface ProjectInput {
  id: string;
  /** Main checkouts on this Mac, absolute. */
  roots: string[];
  /** Worktree folders of those checkouts (absolute), whose own .claude/settings.local.json may name a plugin. */
  worktrees: string[];
  list: string[];
  /** settings.keelMarketplaces */
  markets: Record<string, unknown>;
  /** Plugins never switched off here: the profile's masterPlugins (keel-master never is either). */
  keep: string[];
}

export interface MacInput {
  claude: ClaudeState | null;
  codex: CodexState | null;
  /** The Claude Code manifest of `name` from marketplace `market` on this Mac, or null when its copy isn't here. */
  manifest: (name: string, market: string) => Manifest | null;
  /** Names of the keel marketplace's plugins (every one is tracked). */
  keelPlugins: Set<string>;
}

export type Action =
  | { app: 'claude'; kind: 'marketplace'; market: string; source: MarketplaceArg }
  /** `scope: 'user'` once the Mac has moved: `mayOn` are the keys the install may switch on for the user; `root` is then only the first checkout that lacks it. */
  | { app: 'claude'; kind: 'install'; key: string; root: string; scope?: 'user'; mayOn?: string[] }
  | { app: 'codex'; kind: 'install'; key: string }
  | { app: 'claude'; kind: 'switch'; file: string; set: Record<string, boolean> }
  | { app: 'codex'; kind: 'switch'; dir: string; set: Record<string, boolean> };

/** What `claude plugin marketplace add` gets: the argument, and an HTTPS form to try when an SSH one fails. */
export interface MarketplaceArg {
  arg: string;
  https: string | null;
}

export interface Plan {
  /** Why nothing is done for the project (a bad list, a conflict, a plugin that can't be checked yet). */
  problems: string[];
  /** Things left out on purpose, said once. */
  notes: string[];
  actions: Action[];
  /** Keys a switch action turns from true to false. */
  turnsOff: string[];
}

const nameOf = (key: string) => key.replace(/@.*$/, '');
const marketOf = (key: string) => key.replace(/^[^@]*@/, '');
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const KEEL_KEY = `keel@${KEEL_MARKET}`;
/** The list's entries that count: one that is part of keel now is as if not there. */
const entries = (p: ProjectInput): string[] => p.list.filter((k) => !inKeel(k));

/** Marketplaces the list needs that Claude Code lacks: phase 0, before the plugins can be read. */
export function marketplaceActions(p: ProjectInput, mac: MacInput): { actions: Action[]; problems: string[] } {
  const actions: Action[] = [];
  const problems: string[] = [];
  if (!mac.claude) return { actions, problems };
  // keel's own: keel@keel is installed for every checkout even with an empty list.
  const needed = new Set([KEEL_MARKET, ...entries(p).map(marketOf)]);
  for (const market of [...needed].sort()) {
    if (mac.claude.markets.has(market)) continue; // a name this Mac knows is never re-pointed
    const source = market === KEEL_MARKET ? { source: 'git', url: 'https://github.com/Jassu225/keel.git' } : p.markets[market];
    const arg = marketplaceArg(source);
    if (!arg) problems.push(`marketplace ${market}: the list has no git or GitHub source for it, so it can't be added here`);
    else actions.push({ app: 'claude', kind: 'marketplace', market, source: arg });
  }
  return { actions, problems };
}

/** Whether plugin key `key` is one Keel tracks on this Mac: the keel marketplace's, or one whose manifest depends on keel. */
function tracked(key: string, mac: MacInput): boolean {
  const name = nameOf(key);
  if (marketOf(key) === KEEL_MARKET) return true;
  return dependsOnKeel(mac.manifest(name, marketOf(key)));
}

/** One thing wrong with the list here. `missing`: its plugin or manifest isn't in this Mac's marketplace copy (a refresh may fix it). */
export interface ListIssue {
  key: string;
  text: string;
  missing: boolean;
}

/** The entries that aren't `<plugin>@<marketplace>` (or are keel or keel-master): checked before anything else. */
export function badEntries(p: ProjectInput): string[] {
  return entries(p).map(keyProblem).filter((x): x is string => !!x);
}

/** The list's checks: entries, scope, dependencies. Issues stop the project. */
export function listIssues(p: ProjectInput, mac: MacInput): ListIssue[] {
  const issues: ListIssue[] = [];
  const listedNames = new Set(entries(p).map(nameOf));
  for (const key of entries(p)) {
    const bad = keyProblem(key);
    if (bad) {
      issues.push({ key, text: bad, missing: false });
      continue;
    }
    const name = nameOf(key);
    const market = marketOf(key);
    if (market === KEEL_MARKET && !mac.keelPlugins.has(name)) {
      issues.push({ key, text: `${key}: the keel marketplace here has no plugin ${name} (an older copy?)`, missing: true });
      continue;
    }
    const manifest = mac.manifest(name, market);
    if (!manifest) {
      // Without Claude Code, another marketplace's plugin is Keel's own copy or nothing: no copy (its repository can't be
      // read here, say) must not keep the rest of the list off; plugin-sync.ts says why in a note.
      if (market !== KEEL_MARKET && !mac.claude) continue;
      issues.push({ key, text: `${key}: its manifest isn't on this Mac, so what it needs can't be checked`, missing: true });
      continue;
    }
    if (market !== KEEL_MARKET && !dependsOnKeel(manifest)) {
      issues.push({ key, text: `${key}: it does not depend on keel, so Keel does not install it (it stays each Mac's own)`, missing: false });
      continue;
    }
    // Claude Code switches a plugin's dependencies on with it; nothing else does.
    if (market !== KEEL_MARKET && !mac.claude) continue;
    const deps = Array.isArray(manifest.dependencies) ? manifest.dependencies.filter((d): d is string => typeof d === 'string') : [];
    for (const dep of deps) {
      const dn = nameOf(dep);
      if (NEVER_LISTED.has(dn) || listedNames.has(dn)) continue;
      const depKey = dep.includes('@') ? dep : `${dn}@${market}`;
      if (tracked(depKey, mac)) issues.push({ key, text: `${key} needs ${dn}, which is not on the list: Claude Code would switch it on anyway (add it, or take ${name} off)`, missing: false });
    }
  }
  return issues;
}
export const listProblems = (p: ProjectInput, mac: MacInput): string[] => listIssues(p, mac).map((i) => i.text);

/**
 * The keys an install of `key` may switch on for the user: itself and, through their manifests, the tracked plugins it
 * depends on. Never keel-master or a `keep` name (a profile's masterPlugins): those stay as they are.
 */
export function mayTurnOn(key: string, mac: MacInput, keep: string[] = []): string[] {
  const never = new Set(['keel-master', ...keep]);
  const seen = new Set<string>();
  const queue = [key];
  for (let k = queue.shift(); k !== undefined; k = queue.shift()) {
    if (seen.has(k) || never.has(nameOf(k))) continue;
    seen.add(k);
    const deps = mac.manifest(nameOf(k), marketOf(k))?.dependencies;
    for (const dep of Array.isArray(deps) ? deps : []) {
      if (typeof dep !== 'string') continue;
      const dn = nameOf(dep);
      const depKey = dn === 'keel' ? KEEL_KEY : dep.includes('@') ? dep : `${dn}@${marketOf(k)}`;
      if (tracked(depKey, mac)) queue.push(depKey);
    }
  }
  return [...seen].sort();
}

/**
 * What has one install for the whole user once a Mac has moved: keel, and each plugin the lists of `projects` (those with
 * a checkout here) name. Never keel-master or a masterPlugins; a listed plugin of another marketplace that does not
 * depend on keel is not Keel's to install, said in `notes`.
 */
export function userKeys(projects: ProjectInput[], mac: MacInput): { keys: string[]; notes: string[] } {
  const never = new Set(['keel-master', ...projects.flatMap((p) => p.keep)]);
  const keys = new Set<string>();
  const notes: string[] = [];
  for (const key of [...new Set(projects.flatMap(entries))].sort()) {
    if (keyProblem(key) || never.has(nameOf(key))) continue;
    const manifest = mac.manifest(nameOf(key), marketOf(key));
    if (marketOf(key) !== KEEL_MARKET && manifest && !dependsOnKeel(manifest)) {
      notes.push(`${key}: it does not depend on keel, so Keel does not install it (it stays each Mac's own)`);
      continue;
    }
    keys.add(key);
  }
  return { keys: [KEEL_KEY, ...keys], notes };
}

/** Phase 1: the installs each app lacks. */
export function installActions(p: ProjectInput, mac: MacInput): Plan {
  const plan: Plan = { problems: listProblems(p, mac), notes: [], actions: [], turnsOff: [] };
  if (plan.problems.length) return plan;
  if (mac.claude?.userScope) {
    for (const key of [KEEL_KEY, ...entries(p)]) {
      const root = p.roots.find((r) => !mac.claude!.installedFor(key, r));
      if (root) plan.actions.push({ app: 'claude', kind: 'install', key, root, scope: 'user', mayOn: mayTurnOn(key, mac, p.keep) });
    }
  } else if (mac.claude) {
    for (const root of p.roots) {
      for (const key of [KEEL_KEY, ...entries(p)]) {
        if (!mac.claude.installedFor(key, root)) plan.actions.push({ app: 'claude', kind: 'install', key, root });
      }
    }
  }
  if (mac.codex) {
    for (const key of entries(p)) {
      if (!mac.codex.hasManifest(key)) {
        // No Codex form (yet): nothing to install there.
        if (marketOf(key) !== KEEL_MARKET) plan.notes.push(`${key}: not in Codex: it has no Codex form (.codex-plugin/plugin.json); Keel runs its rules, worktree setup and jobs`);
        continue;
      }
      if (!mac.codex.has.has(key)) plan.actions.push({ app: 'codex', kind: 'install', key });
    }
  }
  return plan;
}

const join = (dir: string, ...parts: string[]) => [dir.replace(/\/+$/, ''), ...parts].join('/');

/** Phase 2: the switches that differ from the list. Run after phase 1 has nothing left to do. */
export function switchActions(p: ProjectInput, mac: MacInput): Plan {
  const plan: Plan = { problems: listProblems(p, mac), notes: [], actions: [], turnsOff: [] };
  if (plan.problems.length) return plan;
  const listed = new Set(entries(p));
  const keep = new Set(['keel-master', ...p.keep]);
  /** `dirs`: the folders whose sessions read the switch (Claude Code's). */
  const want = (key: string, dirs: string[] = []): boolean | undefined => {
    if (key === KEEL_KEY || listed.has(key)) return true;
    if (keep.has(nameOf(key))) return undefined;
    if (inKeel(key) && dirs.some((d) => mac.claude?.boardApart?.(d))) return undefined;
    return tracked(key, mac) ? false : undefined;
  };
  const off = new Set<string>();
  if (mac.claude) {
    const claude = mac.claude;
    // A checkout's file is read in its worktrees too, and a worktree can have an install of its own.
    const files: { file: string; root: string | null; dirs: string[] }[] = [
      ...p.roots.map((root) => ({ file: join(root, '.claude', 'settings.local.json'), root, dirs: [root, ...p.worktrees] })),
      ...p.worktrees.map((dir) => ({ file: join(dir, '.claude', 'settings.local.json'), root: null, dirs: [dir, ...p.roots] })),
    ];
    for (const { file, root, dirs } of files) {
      const now = claude.enabled(file) ?? {};
      const set: Record<string, boolean> = {};
      if (root) {
        // The checkout's file: every listed plugin and keel on; a tracked plugin it names, or one installed for it, off.
        for (const key of [KEEL_KEY, ...entries(p)]) if (now[key] !== true) set[key] = true;
        // A tracked plugin the file names, or one installed for this checkout (a user-scope `true` would win otherwise), off.
        const candidates = new Set([...Object.keys(now), ...claude.installedKeys(root)]);
        for (const key of candidates) {
          const w = want(key, dirs);
          if (w === false && now[key] !== false) set[key] = false;
        }
      } else {
        // A worktree's own file: only the tracked plugins it already names get the list's value.
        for (const key of Object.keys(now)) {
          const w = want(key, dirs);
          if (w !== undefined && now[key] !== w) set[key] = w;
        }
      }
      for (const [k, v] of Object.entries(set)) if (v === false && now[k] !== false) off.add(k);
      if (Object.keys(set).length) plan.actions.push({ app: 'claude', kind: 'switch', file, set });
    }
  }
  if (mac.codex) {
    for (const wt of mac.codex.worktrees) {
      const set: Record<string, boolean> = {};
      const ids = new Set([...Object.keys(wt.enabled), ...entries(p).filter((k) => mac.codex!.has.has(k)), KEEL_KEY]);
      for (const id of ids) {
        const w = want(id);
        if (w === undefined) continue;
        if (w && !mac.codex.has.has(id) && id !== KEEL_KEY) continue; // not in Codex: switching it on would only warn
        if (wt.enabled[id] !== w) set[id] = w;
      }
      for (const [k, v] of Object.entries(set)) if (v === false && wt.enabled[k] === true) off.add(k);
      if (Object.keys(set).length) plan.actions.push({ app: 'codex', kind: 'switch', dir: wt.dir, set });
    }
  }
  plan.turnsOff = [...off].sort();
  return plan;
}

/** A short stable hash of a list (and its marketplaces), for the attempts file. */
export function listStamp(list: string[], markets: Record<string, unknown>): string {
  const text = JSON.stringify([[...list].sort(), Object.keys(markets).sort().map((k) => [k, markets[k]])]);
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, '0');
}

/** Whether two lists hold the same entries. */
export function sameList(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  const x = [...a].sort();
  const y = [...b].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

export const BACKOFF_FIRST_MS = 15 * 60_000;
export const BACKOFF_MAX_MS = 6 * 60 * 60_000;

export interface Attempt {
  stamp: string;
  /** The list tried (sorted): keel-board's daemon compares it with the list now, so a new list runs at once. */
  list?: string[];
  ok: boolean;
  at: number;
  failures: number;
  nextTryAt: number;
  /** The stamp a notice was last raised for, so one list gets one notice. */
  noticed?: string;
  problems?: string[];
}

/** The attempt record after a run: a failure backs off (15 min doubling to 6 h), a new list starts over. */
export function nextAttempt(prev: Attempt | undefined, stamp: string, ok: boolean, now: number, problems: string[] = []): Attempt {
  if (ok) return { stamp, ok, at: now, failures: 0, nextTryAt: 0 };
  const failures = prev && prev.stamp === stamp && !prev.ok ? prev.failures + 1 : 1;
  const wait = Math.min(BACKOFF_FIRST_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
  return { stamp, ok, at: now, failures, nextTryAt: now + wait, noticed: prev?.stamp === stamp ? prev.noticed : undefined, problems };
}

/** Whether a run for this list may start now: a new list always; the same failed list only once its wait is over. */
export function mayTry(prev: Attempt | undefined, stamp: string, now: number): boolean {
  return !prev || prev.stamp !== stamp || prev.ok || now >= prev.nextTryAt;
}
