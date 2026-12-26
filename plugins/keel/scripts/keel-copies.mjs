#!/usr/bin/env node
// keel-copies.mjs — Keel's own copy of its plugins, outside any app
// (docs/app-neutral-setup-plan.md, "Step 3: Keel's own copy").
//
//   ~/.keel/marketplaces/keel.git            a bare clone of the keel marketplace, Keel's alone
//   ~/.keel/marketplaces/<mk>.git            the same for another marketplace ("Step 5b", below)
//   ~/.keel/plugins/<p>/code/<version>/      one copy per release (git archive), never changed
//   ~/.keel/plugins/<p>/code/current         → <version>, moved per plugin, only upward
//   ~/.keel/plugins/<p>/code/.meta/<v>.json  { version, commit, madeAt, retiredAt, marketplace? (none: keel) }
//   ~/.keel/plugins/<p>/code/.meta/hold.json { version, left, at }: a person's `use`, until a release after `left`
//   ~/.keel/plugins/<p>/deps/<hash>/         npm ci once per scripts/package-lock.json
//   ~/.keel/plugins/keel-board/code/current  → ../../keel/code/current/board (the board is part of keel)
//
// Commands (exit 0 done, 1 failed, 2 usage, 3 another run holds the lock):
//   ensure [--json]          a copy for each wanted plugin that has none, from the clone as it is
//                            (made from Claude Code's own copy of the marketplace when missing; never
//                            the network); never moves an existing pointer
//   update [--check] [--json] fetch, then new copies, dependencies, pointers, cleanup
//                            (--check: fetch and compare only); --with <plugin,…> (ensure too):
//                            those as well, by name
//   deps <copy folder>       the copy's CLI dependencies (scripts/node_modules → deps/<hash>)
//   use <plugin> <version>   point `current` at a copy that is still here, older or newer (a rollback):
//                            held there until a release newer than the one left (.meta/hold.json)
//   status [--json]          each plugin's current version and copies, and what holds it
//   link-board               keel-board's `current` → keel's board/ (ensure, update and use do it too)
//   --only keel|others       (ensure, update) the keel marketplace's plugins, or the other marketplaces'
//
// Wanted: keel, and each other plugin of the keel marketplace that Claude Code has an
// install record of here, that a listed project's keelPluginsApplied names, or that the shared list of
// a project with a checkout here names, and those asked for with --with; keel-master wherever keel is.
// Never keel-board (docs/keel-board-merge-plan.md).
//
// Other marketplaces ("Step 5b: copies from other marketplaces"), only on a Mac without Claude Code, whose
// own install serves both apps where it is: the plugins that depend on keel and that a project here lists,
// from the source its list names (settings.keelMarketplaces). `ensure` goes to the network for these when it
// must, waiting longer after each failure (data/marketplaces.json, which also says why a plugin is held).
//
// Node built-ins only: it runs before any npm ci. KEEL_NPM_BIN, KEEL_COPIES_URL and KEEL_COPIES_URLS
// ({ "<marketplace>": "<url>" }) are for tests. KEEL_COPIES_VERSIONS ({ "<plugin>": "x.y.z" }): what
// this `keel update` run brings, for a plugin's `requires`.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appsPresent, extraDirs } from './lib/apps.mjs';
import { codeDir, configDir, copyMarketplace, depsDir, devPluginRoot, keelCopyRoot, marketplacesDir, pluginDir } from './lib/keel-home.mjs';
import { cloneUrl, repoKey, urlTries, withoutSignIn } from './lib/market-source.mjs';

export const MARKETPLACE = 'keel';
export const DEFAULT_URL = 'https://github.com/Jassu225/keel.git';
export const RETAIN_MS = 14 * 24 * 3600 * 1000;
export const TMP_MS = 24 * 3600 * 1000;
/**
 * Plugins copied exactly where another one is (docs/app-neutral-setup-plan.md, "Step 8"): keel-master is never
 * installed or listed, its launcher loads it from its copy.
 */
export const WITH = new Map([['keel-master', 'keel']]);
/** Plugins every Mac gets. */
export const ALWAYS = new Set(['keel']);
/**
 * keel-board is part of keel (docs/keel-board-merge-plan.md): keel's board/ folder, never copied from the
 * marketplace. Its old `current` is a link to it, so what a Mac already has ends up in keel's board.
 */
export const BOARD = 'keel-board';
export const BOARD_LINK = '../../keel/code/current/board';
/** The first keel with the board inside. */
export const BOARD_SINCE = '2.54.0';

// No prompt of any kind: nobody watches most runs.
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=20' };

/** `<plugin>@<marketplace>`, as the shared list has it (lib/plugin-list-edit.ts KEY_RE). */
const KEY_RE = /^([A-Za-z0-9][A-Za-z0-9._-]*)@([A-Za-z0-9][A-Za-z0-9._-]*)$/;
/** A version that can be a folder name. */
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+.][\w.+-]*)?$/;
/** A plugin's folder in its repository: plain segments, none that git could read as an option. */
const PATH_RE = /^[A-Za-z0-9_][\w.-]*(?:\/[A-Za-z0-9_][\w.-]*)*$/;

/** @param {string} p */
const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};
/** @param {string} p @param {unknown} v */
const writeJson = (p, v) => {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(v, null, 2)}\n`);
  renameSync(tmp, p);
};
/** @param {string} p */
const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
/** @param {string} p */
const isLink = (p) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

/** Compare two versions by their first three numeric parts (as keel-root.sh). @param {string} a @param {string} b */
export function compareVersions(a, b) {
  const parts = (/** @type {string} */ v) => [...String(v).split(/[.+-]/).map((x) => Number(x) || 0), 0, 0, 0].slice(0, 3);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

/** The environment's paths. @param {Record<string, string | undefined>} [env] */
export function paths(env = process.env) {
  const home = env.HOME || homedir();
  const claude = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  return {
    home,
    claude,
    config: configDir(env, home),
    clone: join(marketplacesDir(home), `${MARKETPLACE}.git`),
    lock: join(pluginDir('keel', 'data', home), 'copies.lock'),
    markets: join(pluginDir('keel', 'data', home), 'marketplaces.json'),
  };
}

/** The plugins Claude Code has an install record of from the keel marketplace. @param {string} claude */
export function claudeInstalled(claude) {
  const ip = readJson(join(claude, 'plugins', 'installed_plugins.json'));
  const out = new Set();
  for (const [key, v] of Object.entries(ip?.plugins ?? {})) {
    const at = key.lastIndexOf('@');
    if (at > 0 && key.slice(at + 1) === MARKETPLACE && (Array.isArray(v) ? v.length : v)) out.add(key.slice(0, at));
  }
  return out;
}

/** A project entry's root, `~/` expanded. @param {string} r @param {string} home */
const expandRoot = (r, home) => (r === '~' ? home : r.startsWith('~/') ? join(home, r.slice(2)) : r.replace(/^\$\{?HOME\}?(?=\/|$)/, home));

/**
 * The keel-marketplace plugins named in any project's applied list, and in the shared list
 * (`settings.keelPlugins`) of each project with a checkout on this Mac: a listed plugin needs a copy
 * before `keel setup sync` can install it in Codex (docs/app-neutral-setup-plan.md, "Step 5").
 * @param {string} config @param {string} [home]
 */
export function appliedPlugins(config, home = homedir()) {
  const projects = readJson(join(config, 'projects.json'))?.projects ?? {};
  const out = new Set();
  for (const e of Object.values(projects)) {
    const here = Array.isArray(e?.roots) && e.roots.some((r) => typeof r === 'string' && isDir(expandRoot(r, home)));
    const shared = here && Array.isArray(e?.settings?.keelPlugins) ? e.settings.keelPlugins : [];
    for (const k of [...(Array.isArray(e?.keelPluginsApplied) ? e.keelPluginsApplied : []), ...shared]) {
      if (typeof k !== 'string') continue;
      const at = k.lastIndexOf('@');
      if (at < 0) out.add(k);
      else if (k.slice(at + 1) === MARKETPLACE) out.add(k.slice(0, at));
    }
  }
  return out;
}

/**
 * Which of the marketplace's plugins get a copy (pure).
 * @param {string[]} offered the marketplace's plugin names
 * @param {Set<string>} installed Claude Code's install records
 * @param {Set<string>} applied names in projects' applied lists
 * @param {Set<string>} haveCopy plugins that already have a `current`
 */
export function wantedPlugins(offered, installed, applied, haveCopy) {
  const own = (/** @type {string} */ p) => ALWAYS.has(p) || installed.has(p) || applied.has(p) || haveCopy.has(p);
  return offered.filter((p) => {
    if (p === BOARD) return false;
    const other = WITH.get(p);
    return other ? haveCopy.has(p) || (offered.includes(other) && own(other)) : own(p);
  });
}

/** Run git; { ok, out }. @param {string[]} args @param {{ cwd?: string, input?: Buffer, maxBuffer?: number, timeout?: number }} [o] */
function git(args, o = {}) {
  const r = spawnSync('git', args, {
    cwd: o.cwd,
    env: { ...process.env, ...GIT_ENV },
    timeout: o.timeout ?? 120_000,
    maxBuffer: o.maxBuffer ?? 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = r.stdout ?? Buffer.alloc(0);
  return { ok: r.status === 0, out, text: out.toString('utf8').trim(), err: `${r.error?.message ?? ''}${(r.stderr ?? '').toString('utf8')}`.trim() };
}

/** Claude Code's own clone of the keel marketplace (a git work tree), or null. @param {string} claude */
export function claudeMarketplaceClone(claude) {
  const km = readJson(join(claude, 'plugins', 'known_marketplaces.json'));
  const m = km?.[MARKETPLACE];
  if (!m || m.source?.source === 'directory') return null;
  const dir = m.installLocation || join(claude, 'plugins', 'marketplaces', MARKETPLACE);
  return isDir(join(dir, '.git')) || isDir(join(dir, 'objects')) ? dir : null;
}

/** The URL the clone fetches from: this Mac's Claude Code source when it is an https one, else Keel's. @param {string} claude */
export function originUrl(claude, env = process.env) {
  if (env.KEEL_COPIES_URL) return env.KEEL_COPIES_URL;
  const km = readJson(join(claude, 'plugins', 'known_marketplaces.json'));
  const s = km?.[MARKETPLACE]?.source;
  if (s?.source === 'github' && typeof s.repo === 'string') return `https://github.com/${s.repo}.git`;
  if (s?.source === 'git' && typeof s.url === 'string' && /^https:\/\//.test(s.url)) return s.url;
  const m = typeof s?.url === 'string' ? /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(s.url) : null;
  return m ? `https://github.com/${m[1]}.git` : DEFAULT_URL;
}

/** The clone, made when missing (from Claude Code's clone when there is one, else the URL, unless
 * `localOnly`: `ensure` never goes to the network); { ok, cloned } or { ok: false, reason }. */
function ensureClone(p, env, log, localOnly = false) {
  if (git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: p.clone }).ok) return { ok: true };
  if (existsSync(p.clone)) {
    log(`the clone ${p.clone} can't be read: cloning it again`);
    rmSync(p.clone, { recursive: true, force: true });
  }
  mkdirSync(dirname(p.clone), { recursive: true });
  const local = claudeMarketplaceClone(p.claude);
  const url = originUrl(p.claude, env);
  if (!local && localOnly) return { ok: false, reason: "no clone yet and Claude Code has no copy of the keel marketplace here: keel setup copies update fetches it" };
  const tmp = `${p.clone}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  const from = local ?? url;
  log(`cloning ${from} into ${p.clone}`);
  const c = git(['clone', '--bare', '--quiet', from, tmp], { timeout: 600_000 });
  if (!c.ok) {
    rmSync(tmp, { recursive: true, force: true });
    return { ok: false, reason: `git clone ${from} failed: ${c.err.split('\n').slice(-2).join(' ')}` };
  }
  if (local) git(['remote', 'set-url', 'origin', url], { cwd: tmp });
  renameSync(tmp, p.clone);
  return { ok: true, cloned: true };
}

/** Fetch origin's branches into the bare clone (its HEAD names the default one). */
function fetchClone(p, log) {
  const f = git(['fetch', '--quiet', '--prune', 'origin', '+refs/heads/*:refs/heads/*'], { cwd: p.clone, timeout: 300_000 });
  if (f.ok) return { ok: true };
  log(`git fetch failed: ${f.err}`);
  return { ok: false, reason: `git fetch failed: ${f.err.split('\n').slice(-2).join(' ')}` };
}

/**
 * What the clone's HEAD offers: { commit, name, plugins: [{ name, path, version, manifest }], bad }.
 * `bad`: a listed plugin that can't be copied, and why.
 */
export function offered(clone) {
  const c = git(['rev-parse', 'HEAD'], { cwd: clone });
  if (!c.ok) return null;
  const listing = git(['show', 'HEAD:.claude-plugin/marketplace.json'], { cwd: clone });
  let j;
  try {
    j = JSON.parse(listing.text);
  } catch {
    return null;
  }
  const plugins = [];
  /** @type {Record<string, string>} */
  const bad = {};
  for (const e of Array.isArray(j?.plugins) ? j.plugins : []) {
    if (typeof e?.name !== 'string') continue;
    if (e.source !== undefined && typeof e.source !== 'string') {
      bad[e.name] = 'it is not a folder of its marketplace';
      continue;
    }
    const path = (e.source ?? `./plugins/${e.name}`).replace(/^\.\/?/, '').replace(/\/+$/, '');
    if (path && !PATH_RE.test(path)) {
      bad[e.name] = `its folder ${JSON.stringify(e.source)} is not a plain path`;
      continue;
    }
    const pj = git(['show', `HEAD:${path ? `${path}/` : ''}.claude-plugin/plugin.json`], { cwd: clone });
    let manifest = null;
    try {
      manifest = JSON.parse(pj.text);
    } catch {
      // not a plugin folder at this commit
    }
    if (manifest?.name !== e.name || typeof manifest.version !== 'string') bad[e.name] = 'it has no plugin.json with its name and a version';
    else if (!VERSION_RE.test(manifest.version)) bad[e.name] = `its version ${JSON.stringify(manifest.version)} is not x.y.z`;
    else plugins.push({ name: e.name, path, version: manifest.version, manifest });
  }
  return { commit: c.text, name: typeof j?.name === 'string' ? j.name : null, plugins, bad };
}

/** The version `current` points to, or null (keel-board's link to keel's board/ is not one). @param {string} plugin @param {string} home */
export function currentVersion(plugin, home) {
  try {
    const v = readlinkSync(join(codeDir(plugin, home), 'current')).split('/').filter(Boolean).pop() ?? '';
    return VERSION_RE.test(v) ? v : null;
  } catch {
    return null;
  }
}

/** Make code/<version> from the marketplace's clone (reused when there and that marketplace's). */
function makeCopy(p, plugin, log, clone = p.clone, marketplace = MARKETPLACE) {
  const dir = codeDir(plugin.name, p.home);
  const dest = join(dir, plugin.version);
  if (isDir(dest)) {
    const mk = copyMarketplace(dest);
    return mk === marketplace ? { ok: true, dir: dest } : { ok: false, reason: `${dest} is marketplace ${mk}'s` };
  }
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.tmp-${plugin.version}-${process.pid}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const a = git(['archive', '--format=tar', 'HEAD', ...(plugin.path ? ['--', plugin.path] : [])], { cwd: clone, maxBuffer: 512 * 1024 * 1024 });
  if (!a.ok) {
    rmSync(tmp, { recursive: true, force: true });
    return { ok: false, reason: `git archive ${plugin.path} failed: ${a.err}` };
  }
  const strip = plugin.path ? plugin.path.split('/').length : 0;
  const t = spawnSync('tar', ['-x', '-f', '-', '-C', tmp, `--strip-components=${strip}`], { input: a.out, stdio: ['pipe', 'ignore', 'pipe'] });
  if (t.status !== 0) {
    rmSync(tmp, { recursive: true, force: true });
    return { ok: false, reason: `tar failed: ${(t.stderr ?? '').toString()}` };
  }
  const commit = git(['rev-parse', 'HEAD'], { cwd: clone }).text;
  writeJson(join(dir, '.meta', `${plugin.version}.json`), {
    version: plugin.version, commit, madeAt: new Date().toISOString(), retiredAt: null, ...(marketplace === MARKETPLACE ? {} : { marketplace }),
  });
  renameSync(tmp, dest);
  log(`${plugin.name} ${plugin.version}: copy made`);
  return { ok: true, dir: dest, made: true };
}

/** The lock hash of a copy's scripts/package-lock.json, or null when it has none. @param {string} root */
export function lockHash(root) {
  try {
    return createHash('sha256').update(readFileSync(join(root, 'scripts', 'package-lock.json'))).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

/**
 * A copy's CLI dependencies: npm ci once per lock hash into deps/<hash> (a temp folder renamed in),
 * then scripts/node_modules → deps/<hash>/node_modules. A copy without scripts/package-lock.json: nothing.
 * @param {string} root a copy folder @param {string} plugin @param {string} home
 */
export function ensureDeps(root, plugin, home, log = () => {}, env = process.env) {
  const h = lockHash(root);
  if (!h) return { ok: true };
  const base = depsDir(plugin, home);
  const dest = join(base, h);
  const link = join(root, 'scripts', 'node_modules');
  if (!isDir(join(dest, 'node_modules'))) {
    mkdirSync(base, { recursive: true });
    const tmp = join(base, `.tmp-${h}-${process.pid}`);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, 'package.json'), readFileSync(join(root, 'scripts', 'package.json')));
    writeFileSync(join(tmp, 'package-lock.json'), readFileSync(join(root, 'scripts', 'package-lock.json')));
    log(`${plugin}: npm ci for its CLI (${h})`);
    const npm = env.KEEL_NPM_BIN || 'npm';
    const r = spawnSync(npm, ['ci', '--no-audit', '--no-fund'], { cwd: tmp, env, timeout: 900_000, stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.status !== 0 || !isDir(join(tmp, 'node_modules'))) {
      const why = `${r.error?.message ?? ''}${(r.stderr ?? '').toString().split('\n').slice(-3).join(' ')}`.trim();
      rmSync(tmp, { recursive: true, force: true });
      return { ok: false, reason: `npm ci failed for ${plugin}${why ? `: ${why}` : ''}` };
    }
    if (isDir(dest)) rmSync(tmp, { recursive: true, force: true }); // another run made it meanwhile
    else renameSync(tmp, dest);
  }
  if (!existsSync(link) && !isLink(link)) symlinkSync(join(dest, 'node_modules'), link);
  else if (isLink(link) && resolve(dirname(link), readlinkSync(link)) !== join(dest, 'node_modules')) {
    rmSync(link);
    symlinkSync(join(dest, 'node_modules'), link);
  }
  return { ok: true };
}

/** Point `current` at <version> (a rename: readers never see it missing); keeps .meta's retiredAt right. */
export function setCurrent(plugin, version, home, now = new Date()) {
  const dir = codeDir(plugin, home);
  const before = currentVersion(plugin, home);
  const tmp = join(dir, `.current-${process.pid}`);
  rmSync(tmp, { force: true });
  symlinkSync(version, tmp);
  renameSync(tmp, join(dir, 'current'));
  const meta = (/** @type {string} */ v) => join(dir, '.meta', `${v}.json`);
  const m = readJson(meta(version));
  if (m && m.retiredAt) writeJson(meta(version), { ...m, retiredAt: null });
  if (before && before !== version) {
    const o = readJson(meta(before)) ?? { version: before };
    writeJson(meta(before), { ...o, retiredAt: now.toISOString() });
  }
}

/** @param {string} plugin @param {string} home */
const holdFile = (plugin, home) => join(codeDir(plugin, home), '.meta', 'hold.json');

/** Whether keel-board's `current` is the link to keel's board/. @param {string} home */
function boardLinked(home) {
  try {
    return readlinkSync(join(codeDir(BOARD, home), 'current')) === BOARD_LINK;
  } catch {
    return false;
  }
}
/** Whether keel's copy in use has the board inside. @param {string} home */
const keelHasBoard = (home) => readJson(join(codeDir('keel', home), 'current', 'board', '.claude-plugin', 'plugin.json'))?.name === BOARD;
/** keel-board's own copies still here, oldest first. @param {string} home */
function boardCopies(home) {
  const dir = codeDir(BOARD, home);
  try {
    return readdirSync(dir).filter((v) => VERSION_RE.test(v) && isDir(join(dir, v))).sort(compareVersions);
  } catch {
    return [];
  }
}

/**
 * Put keel-board's `current` where keel's copy says: the link while it has the board (keel-board's own copies are
 * retired then, and its hold goes: the board is held with keel), else back on keel-board's newest own copy (a person
 * went back to a keel from before), or gone when none is left. Repeating it changes nothing. The caller holds the lock.
 */
export function linkBoard(home, now = new Date(), log = () => {}) {
  const dir = codeDir(BOARD, home);
  const current = join(dir, 'current');
  if (keelHasBoard(home)) {
    if (!boardLinked(home)) {
      mkdirSync(dir, { recursive: true });
      const tmp = join(dir, `.current-${process.pid}`);
      rmSync(tmp, { force: true });
      symlinkSync(BOARD_LINK, tmp);
      renameSync(tmp, current);
      log(`${BOARD}: part of keel now: current → ${BOARD_LINK}`);
    }
    rmSync(holdFile(BOARD, home), { force: true });
    for (const v of boardCopies(home)) {
      const file = join(dir, '.meta', `${v}.json`);
      const m = readJson(file) ?? { version: v };
      if (!m.retiredAt) writeJson(file, { ...m, retiredAt: now.toISOString() });
    }
    return;
  }
  if (!boardLinked(home)) return;
  const own = boardCopies(home).at(-1);
  if (own) setCurrent(BOARD, own, home, now);
  else rmSync(current, { force: true });
  log(`${BOARD}: keel's copy has no board: ${own ? `current → ${own}` : 'no copy of it left here'}`);
}

/** linkBoard for a run that has other things to finish: a failure is only said. */
function tryLinkBoard(home, log) {
  try {
    linkBoard(home, new Date(), log);
  } catch (e) {
    log(`${BOARD}: its link was not made: ${/** @type {Error} */ (e).message}`);
  }
}

/**
 * The release a person went back from (`use`), or null: until a newer one is out, no update moves the
 * plugin. A hold counts only while `current` is where the person put it.
 * @param {string} plugin @param {string} home @returns {string | null}
 */
export function heldFrom(plugin, home) {
  const h = readJson(holdFile(plugin, home));
  return typeof h?.left === 'string' && h.version === currentVersion(plugin, home) ? h.left : null;
}

/** Whether a release is one to move to: newer than the current version, and than the one a person left. */
const isNewer = (/** @type {string} */ plugin, /** @type {string} */ version, /** @type {string} */ from, /** @type {string} */ home) =>
  compareVersions(version, from) > 0 && compareVersions(version, heldFrom(plugin, home) ?? from) > 0;

/** The first releases that know a hold: an older keel moves every plugin on again; an older keel-board tries to update every hour. */
export const HOLD_SINCE = { keel: '2.39.0', 'keel-board': '0.45.0' };

/** The board after `use keel`: moved with it, and what a person has to know. @returns {string | null} */
function useBoard(home, had, older, log) {
  tryLinkBoard(home, log);
  if (keelHasBoard(home)) return older ? 'to run its board: KEEL_BOARD_ALLOW_OLDER=1 keel board restart' : null;
  if (!had) return null; // neither side of this `use` had the board inside keel
  const own = currentVersion(BOARD, home);
  return own
    ? `this keel has no board inside, so keel-board is on its own copy ${own} (to run it: KEEL_BOARD_ALLOW_OLDER=1 keel-board restart)`
    : "this keel has no board inside, and no copy of keel-board is left here: this version's board isn't on this Mac until keel is newer again";
}

/**
 * `use`: point a plugin at a copy that is still here.
 * @param {string} plugin @param {string} version
 * @returns {{ ok: true, from: string, to: string, held: string | null, warning?: string, board?: string } | { ok: false, busy?: boolean, reason: string }}
 */
export function use(plugin, version, env = process.env, log = () => {}) {
  const p = paths(env);
  if (!KEY_RE.test(`${plugin}@x`)) return { ok: false, reason: `${JSON.stringify(plugin)} is not a plugin's name` };
  if (!VERSION_RE.test(version)) return { ok: false, reason: `${JSON.stringify(version)} is not a version (x.y.z)` };
  if (!lock(p.lock)) return { ok: false, busy: true, reason: 'another keel-copies run holds the lock' };
  try {
    const from = currentVersion(plugin, p.home);
    if (!from && plugin === BOARD && boardLinked(p.home)) return { ok: false, reason: `${BOARD} is part of keel now: keel setup copies use keel <version>` };
    if (!from) return { ok: false, reason: `Keel has no copy of ${plugin} in use here` };
    const dir = join(codeDir(plugin, p.home), version);
    const kept = status(env).find((x) => x.plugin === plugin)?.copies ?? [];
    if (!kept.includes(version)) return { ok: false, reason: `no copy of ${plugin} ${version} here (there are: ${kept.join(', ')}); one is kept 14 days after it was last used` };
    const [mine, theirs] = [join(codeDir(plugin, p.home), from), dir].map((d) => copyMarketplace(d));
    if (mine !== theirs) return { ok: false, reason: `${plugin} ${version} is marketplace ${theirs}'s copy, and the one in use is ${mine}'s` };
    const deps = ensureDeps(dir, plugin, p.home, log, env);
    if (!deps.ok) return { ok: false, reason: deps.reason ?? 'its dependencies could not be installed' };
    // Going back twice: still held from the newest one left.
    const was = heldFrom(plugin, p.home);
    const newest = was && compareVersions(was, from) > 0 ? was : from;
    const held = compareVersions(version, newest) < 0 ? newest : null;
    const hadBoard = plugin === 'keel' && (boardLinked(p.home) || keelHasBoard(p.home));
    if (version !== from) setCurrent(plugin, version, p.home);
    if (held) writeJson(holdFile(plugin, p.home), { version, left: held, at: new Date().toISOString() });
    else rmSync(holdFile(plugin, p.home), { force: true });
    const board = plugin === 'keel' ? useBoard(p.home, hadBoard, compareVersions(version, from) < 0, log) : null;
    const forgets = held && HOLD_SINCE[plugin] && compareVersions(version, HOLD_SINCE[plugin]) < 0;
    const warning = plugin === 'keel'
      ? `keel ${version} does not know this hold: its own next update (keel-board's daemon runs one within the hour) moves every plugin to the newest release again`
      : `keel-board ${version} does not know this hold: where another Mac runs a newer one, it tries to update, and restarts, every hour`;
    return { ok: true, from, to: version, held, ...(forgets ? { warning } : {}), ...(board ? { board } : {}) };
  } finally {
    unlock(p.lock);
  }
}

/** Take `current` away (Claude Code's install serves the plugin now); the folder stays the usual 14 days. */
export function dropCurrent(plugin, home, now = new Date()) {
  const dir = codeDir(plugin, home);
  const version = currentVersion(plugin, home);
  rmSync(join(dir, 'current'), { force: true });
  if (!version) return;
  const meta = join(dir, '.meta', `${version}.json`);
  writeJson(meta, { ...(readJson(meta) ?? { version }), retiredAt: now.toISOString() });
}

/** Remove copies retired over 14 days ago, deps no kept copy links to, and stale temp folders. */
export function cleanup(home, now = Date.now(), log = () => {}) {
  const pluginsDir = join(home, '.keel', 'plugins');
  let names = [];
  try {
    for (const f of readdirSync(marketplacesDir(home))) {
      const full = join(marketplacesDir(home), f);
      if (/\.git\.tmp-\d+$/.test(f) && now - lstatSync(full).mtimeMs > TMP_MS) rmSync(full, { recursive: true, force: true });
    }
  } catch {
    // none
  }
  try {
    names = readdirSync(pluginsDir);
  } catch {
    return;
  }
  const old = (/** @type {string} */ p, /** @type {number} */ ms) => {
    try {
      return now - lstatSync(p).mtimeMs > ms;
    } catch {
      return false;
    }
  };
  for (const plugin of names) {
    const dir = codeDir(plugin, home);
    if (!isDir(dir)) continue;
    const cur = currentVersion(plugin, home);
    const left = heldFrom(plugin, home); // the way out of a hold
    const kept = new Set();
    for (const v of readdirSync(dir)) {
      const full = join(dir, v);
      if (v.startsWith('.tmp-') || v.startsWith('.current-')) {
        if (old(full, TMP_MS)) rmSync(full, { recursive: true, force: true });
        continue;
      }
      if (v === 'current' || v === '.meta') continue;
      const m = readJson(join(dir, '.meta', `${v}.json`));
      const retired = m?.retiredAt ? Date.parse(m.retiredAt) : NaN;
      if (v !== cur && v !== left && Number.isFinite(retired) && now - retired > RETAIN_MS) {
        log(`${plugin} ${v}: removed (retired ${m.retiredAt})`);
        rmSync(full, { recursive: true, force: true });
        rmSync(join(dir, '.meta', `${v}.json`), { force: true });
        continue;
      }
      kept.add(full);
    }
    const deps = depsDir(plugin, home);
    if (!isDir(deps)) continue;
    const used = new Set();
    for (const k of kept) {
      try {
        used.add(resolve(join(k, 'scripts'), dirname(readlinkSync(join(k, 'scripts', 'node_modules')))));
      } catch {
        // no link
      }
    }
    for (const h of readdirSync(deps)) {
      const full = join(deps, h);
      if (h.startsWith('.tmp-')) {
        if (old(full, TMP_MS)) rmSync(full, { recursive: true, force: true });
      } else if (!used.has(full)) {
        log(`${plugin}: dependencies ${h} removed (no copy uses them)`);
        rmSync(full, { recursive: true, force: true });
      }
    }
  }
}

/** Take the lock (a folder with the holder's pid; a dead holder's is taken over). @returns {boolean} */
export function lock(file) {
  mkdirSync(dirname(file), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      mkdirSync(file);
      writeFileSync(join(file, 'pid'), String(process.pid));
      return true;
    } catch {
      let text = '';
      try {
        text = readFileSync(join(file, 'pid'), 'utf8').trim();
      } catch {
        // not written yet
      }
      const pid = Number(text);
      let alive = false;
      // A lock folder whose pid isn't written yet is being taken right now.
      if (!text) {
        try {
          alive = Date.now() - statSync(file).mtimeMs < 10_000;
        } catch {
          alive = false;
        }
      }
      if (!alive && pid > 0) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch (e) {
          alive = /** @type {NodeJS.ErrnoException} */ (e).code === 'EPERM';
        }
      }
      if (alive) return false;
      // Moved aside before it is removed: two runs that both found it dead can't both take it
      // (the second one's rename fails, or moves the first one's new lock, which it then sees).
      const aside = `${file}.stale-${process.pid}`;
      try {
        renameSync(file, aside);
      } catch {
        continue;
      }
      let movedPid = '';
      try {
        movedPid = readFileSync(join(aside, 'pid'), 'utf8').trim();
      } catch {
        // none
      }
      if (movedPid && movedPid !== text) {
        // We moved a live run's fresh lock: put it back and give up.
        try {
          renameSync(aside, file);
        } catch {
          // it made another meanwhile
        }
        return false;
      }
      rmSync(aside, { recursive: true, force: true });
    }
  }
  return false;
}
export function unlock(file) {
  try {
    if (readFileSync(join(file, 'pid'), 'utf8').trim() === String(process.pid)) rmSync(file, { recursive: true, force: true });
  } catch {
    // not ours
  }
}

/**
 * ensure / update / check. Returns { state, plugins: [{ plugin, from, to, error? }], reason }:
 * state updated (a pointer moved), current, available (--check), failed (nothing moved and something
 * failed), busy.
 * @param {'ensure' | 'update' | 'check'} mode
 * @param {'both' | 'keel' | 'others'} [only] the keel marketplace's plugins, the other marketplaces', or both
 */
export function run(mode, env = process.env, log = (/** @type {string} */ m) => process.stderr.write(`keel-copies: ${m}\n`), only = 'both') {
  const p = paths(env);
  if (!lock(p.lock)) return { state: 'busy', plugins: [], reason: 'another keel-copies run holds the lock' };
  try {
    const parts = [];
    if (only !== 'others') parts.push(runKeel(mode, p, env, log));
    // Even when nothing moved: an older updater moves keel's copy, then runs this one's `keel setup shims` (ensure).
    if (only !== 'others' && mode !== 'check') tryLinkBoard(p.home, log);
    if (only !== 'keel') parts.push(runOthers(mode, p, env, log));
    if (mode === 'update') cleanup(p.home, Date.now(), log);
    const first = ['updated', 'failed', 'available', 'current'].find((s) => parts.some((x) => x.state === s)) ?? 'current';
    return { state: first, plugins: parts.flatMap((x) => x.plugins), reason: parts.map((x) => x.reason).filter(Boolean).join('; ') || null };
  } finally {
    unlock(p.lock);
  }
}

function runKeel(mode, p, env, log) {
  const c = ensureClone(p, env, log, mode === 'ensure');
  if (!c.ok) return { state: 'failed', plugins: [], reason: c.reason };
  let fetchErr = null;
  // ensure: no network, but never older than Claude Code's own clone (a fetch from that folder).
  const local = mode === 'ensure' && !c.cloned ? claudeMarketplaceClone(p.claude) : null;
  if (local) {
    // Fast-forward only: a clone already ahead (fetched from origin) is never moved back.
    const lf = git(['fetch', '--quiet', local, 'refs/heads/*:refs/heads/*'], { cwd: p.clone, timeout: 120_000 });
    if (!lf.ok && !/non-fast-forward|rejected/.test(lf.err)) log(`fetch from ${local} failed: ${lf.err}`);
  }
  if (mode !== 'ensure' && !c.cloned) {
    let f = fetchClone(p, log);
    if (!f.ok && !git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: p.clone }).ok) {
      rmSync(p.clone, { recursive: true, force: true });
      const again = ensureClone(p, env, log);
      f = again.ok ? fetchClone(p, log) : { ok: false, reason: again.reason };
    }
    if (!f.ok) fetchErr = f.reason;
  }
  if (mode !== 'ensure' && c.cloned) {
    const f = fetchClone(p, log);
    if (!f.ok) fetchErr = f.reason;
  }
  const head = offered(p.clone);
  if (!head) return { state: 'failed', plugins: [], reason: fetchErr ?? `the clone ${p.clone} has no readable marketplace` };
  const haveCopy = new Set(head.plugins.map((x) => x.name).filter((n) => currentVersion(n, p.home)));
  // --with <plugin,…> (KEEL_COPIES_WITH): asked for by name, as `init` asks for keel-board.
  const asked = (env.KEEL_COPIES_WITH ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const named = new Set([...appliedPlugins(p.config, p.home), ...asked]);
  const want = new Set(wantedPlugins(head.plugins.map((x) => x.name), claudeInstalled(p.claude), named, haveCopy));
  const list = head.plugins.filter((x) => want.has(x.name)).sort((a, b) => (a.name === 'keel') - (b.name === 'keel'));
  const out = [];
  let moved = false;
  let newer = false;
  const errors = fetchErr ? [fetchErr] : [];
  for (const pl of list) {
    const from = currentVersion(pl.name, p.home);
    const up = !from || isNewer(pl.name, pl.version, from, p.home);
    if (mode === 'check') {
      if (up) newer = true;
      out.push({ plugin: pl.name, from, to: up ? pl.version : from });
      continue;
    }
    if (!up || (mode === 'ensure' && from)) {
      out.push({ plugin: pl.name, from, to: from });
      continue;
    }
    const made = makeCopy(p, pl, log);
    const deps = made.ok ? ensureDeps(made.dir, pl.name, p.home, log, env) : made;
    if (!deps.ok) {
      errors.push(`${pl.name}: ${deps.reason}`);
      out.push({ plugin: pl.name, from, to: from, error: deps.reason });
      continue;
    }
    setCurrent(pl.name, pl.version, p.home);
    moved = true;
    log(`${pl.name}: current ${from ?? '(none)'} → ${pl.version}`);
    out.push({ plugin: pl.name, from, to: pl.version });
  }
  const reason = errors.length ? errors.join('; ') : null;
  if (mode === 'check') return { state: errors.length && !newer ? 'failed' : newer ? 'available' : 'current', plugins: out, reason };
  return { state: moved ? 'updated' : errors.length ? 'failed' : 'current', plugins: out, reason };
}

// ── other marketplaces ("Step 5b") ──────────────────────────────────────────

/** How long one run's network calls may take together: keel-board's daemon ends a sync after 5 min and a check
 * after 10. Not less: a repository with recordings in it is tens of MB, and a try cut off starts from zero. */
const NET_MS = { ensure: 240_000, update: 480_000, check: 480_000 };
const BACKOFF_FIRST_MS = 15 * 60_000;
const BACKOFF_MAX_MS = 6 * 3600_000;

/** Every copy in use that is another marketplace's: [{ name, marketplace, version }]. @param {string} home */
export function otherCopies(home) {
  const out = [];
  let names = [];
  try {
    names = readdirSync(join(home, '.keel', 'plugins'));
  } catch {
    // none
  }
  for (const name of names) {
    const version = currentVersion(name, home);
    if (!version) continue;
    const marketplace = copyMarketplace(join(codeDir(name, home), version));
    if (marketplace !== MARKETPLACE) out.push({ name, marketplace, version });
  }
  return out;
}

/**
 * The other marketplaces' plugins the projects with a checkout here list (applied or shared), and the sources
 * their lists name: marketplace → { names, sources }. With them the master-only plugins a project's profile names
 * (`master.plugins`), once the copy of a listed plugin declares one (`masterPlugins`): from that plugin's marketplace.
 * @param {string} config @param {string} home @returns {Map<string, { names: Set<string>, sources: unknown[] }>}
 */
export function listedOthers(config, home) {
  const out = new Map();
  for (const e of Object.values(readJson(join(config, 'projects.json'))?.projects ?? {})) {
    if (!Array.isArray(e?.roots) || !e.roots.some((r) => typeof r === 'string' && isDir(expandRoot(r, home)))) continue;
    const list = (/** @type {unknown} */ v) => (Array.isArray(v) ? v : []);
    for (const k of [...list(e.keelPluginsApplied), ...list(e.settings?.keelPlugins)]) {
      const m = typeof k === 'string' ? KEY_RE.exec(k) : null;
      if (!m || m[2] === MARKETPLACE) continue;
      if (!out.has(m[2])) out.set(m[2], { names: new Set(), sources: [] });
      const o = out.get(m[2]);
      o.names.add(m[1]);
      const src = e.settings?.keelMarketplaces?.[m[2]];
      if (src && !o.sources.includes(src)) o.sources.push(src);
      const version = currentVersion(m[1], home);
      const declared = version ? list(readJson(join(codeDir(m[1], home), version, 'keel-plugin.json'))?.masterPlugins) : [];
      for (const n of list(e.keelProfile?.master?.plugins)) if (declared.includes(n) && KEY_RE.test(`${n}@${m[2]}`)) o.names.add(n);
    }
  }
  return out;
}

/** `<plugin>@<marketplace>` of each Claude Code install record whose folder is there. @param {string} claude */
function claudeLive(claude) {
  const out = new Set();
  for (const [key, v] of Object.entries(readJson(join(claude, 'plugins', 'installed_plugins.json'))?.plugins ?? {})) {
    if ([v].flat().some((e) => typeof e?.installPath === 'string' && isDir(e.installPath))) out.add(key);
  }
  return out;
}

/** Whether a plugin's manifest says it depends on keel (lib/plugin-list-edit.ts dependsOnKeel). */
const dependsOnKeel = (manifest) => Array.isArray(manifest?.dependencies) && manifest.dependencies.some((d) => d === 'keel' || d === `keel@${MARKETPLACE}`);

/** Why a name can't have a copy from marketplace `mk`, or null: ~/.keel/plugins/<name> is one marketplace's. */
function nameTaken(name, mk, home) {
  if (/^keel($|-)/i.test(name) || mk.toLowerCase() === MARKETPLACE) return `the name ${name} is the keel marketplace's`;
  let there = null;
  try {
    there = readdirSync(join(home, '.keel', 'plugins')).find((n) => n.toLowerCase() === name.toLowerCase()) ?? null;
  } catch {
    // none
  }
  if (!there) return null;
  if (there !== name && isDir(codeDir(there, home))) return `Keel has a copy of ${there} already (the same folder here)`;
  const v = currentVersion(name, home);
  const owner = v ? copyMarketplace(join(codeDir(name, home), v)) : mk;
  return owner === mk ? null : `Keel's copy of ${name} is from marketplace ${owner} (to change over, remove ${codeDir(name, home)})`;
}

/** Why the offered release's `requires` holds it back, or null (as keel setup's dep_held_why). */
function requiresHeld(requires, versionOf) {
  if (requires === undefined || requires === null) return null;
  if (typeof requires !== 'object' || Array.isArray(requires)) return '"requires" in its keel-plugin.json is not an object';
  for (const [n, spec] of Object.entries(requires)) {
    const min = /^>=\s*(\d+\.\d+\.\d+)$/.exec(String(spec).trim());
    if (!min) return `it requires ${n} "${spec}", and only ">=x.y.z" is understood`;
    const have = versionOf(n);
    if (!have) return `it requires ${n} ${spec}, which Keel has no copy of here`;
    if (compareVersions(have, min[1]) < 0) return `it requires ${n} ${spec}, and this Mac has ${have}`;
  }
  return null;
}

/** The gh command, or null. @param {Record<string, string | undefined>} env @param {string} home */
function ghBin(env, home) {
  return [...(env.PATH ?? '').split(':'), ...extraDirs(home)].filter(Boolean).map((d) => join(d, 'gh')).find((f) => existsSync(f)) ?? null;
}

/** What went wrong, from git's messages: for SSH the last line is only advice. No sign-in from a URL in it. @param {string} err */
function whyFailed(err) {
  const lines = err.split('\n').map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /permission denied|could not resolve|timed out|repository not found|authentication failed|could not read Username/i.test(l)) ?? lines.find((l) => /^(fatal|error):/i.test(l)) ?? lines.at(-1);
  return withoutSignIn(line ?? 'failed, or took too long');
}

/**
 * Clone `url` into `clone`, or fetch into it when `there`; each way in turn, until `deadline`. Only the newest
 * commit of the repository's default branch, into the clone's own branch whatever that one is called now.
 * { ok } or { ok: false, reason }.
 */
function reach(clone, there, url, p, env, log, deadline) {
  const whys = [];
  const branch = there ? git(['symbolic-ref', 'HEAD'], { cwd: clone }).text : '';
  const tmp = `${clone}.tmp-${process.pid}`;
  for (const t of urlTries(url, ghBin(env, p.home))) {
    if (!there) {
      mkdirSync(dirname(clone), { recursive: true });
      rmSync(tmp, { recursive: true, force: true });
    }
    const timeout = deadline - Date.now();
    if (timeout < 1000) {
      whys.push(`${t.how}: no time left in this run`);
      break;
    }
    log(`${there ? 'fetching' : 'cloning'} ${withoutSignIn(t.url)} (${t.how})`);
    const r = there
      ? git([...t.args, 'fetch', '--quiet', '--depth', '1', '--no-tags', '--', t.url, `+HEAD:${branch}`], { cwd: clone, timeout })
      : git([...t.args, 'clone', '--bare', '--quiet', '--depth', '1', '--', t.url, tmp], { timeout });
    if (r.ok) {
      if (!there) {
        git(['remote', 'set-url', 'origin', url], { cwd: tmp });
        rmSync(clone, { recursive: true, force: true });
        renameSync(tmp, clone);
      }
      return { ok: true };
    }
    whys.push(`${t.how}: ${whyFailed(r.err)}`);
  }
  rmSync(tmp, { recursive: true, force: true });
  return { ok: false, reason: `${withoutSignIn(url)} can't be read (${whys.join('; ')})` };
}

/**
 * The other marketplaces' plugins. One function decides for check, ensure and update: a check must never
 * offer what an update won't do (keel-board would rebuild and restart every hour). A plugin left as it is on
 * purpose has `held` (why) and from === to.
 */
function runOthers(mode, p, env, log) {
  const claude = appsPresent(env).includes('claude');
  const listed = claude ? new Map() : listedOthers(p.config, p.home);
  const live = claude ? claudeLive(p.claude) : new Set();
  for (const c of otherCopies(p.home)) {
    if (live.has(`${c.name}@${c.marketplace}`)) {
      if (mode === 'check') continue;
      dropCurrent(c.name, p.home);
      log(`${c.name}: Claude Code has it installed and serves it now; Keel's copy is not used any more`);
      continue;
    }
    if (!listed.has(c.marketplace)) listed.set(c.marketplace, { names: new Set(), sources: [] });
    listed.get(c.marketplace).names.add(c.name);
  }
  const was = readJson(p.markets) ?? {};
  const state = { markets: { ...was.markets }, held: /** @type {Record<string, string>} */ ({}) };
  const save = () => {
    if (listed.size || existsSync(p.markets)) writeJson(p.markets, state);
  };
  const asked = new Set((env.KEEL_COPIES_WITH ?? '').split(',').map((x) => x.trim()).filter(Boolean));
  let brings = {};
  let urls = {};
  try {
    brings = JSON.parse(env.KEEL_COPIES_VERSIONS || '{}') ?? {};
    urls = JSON.parse(env.KEEL_COPIES_URLS || '{}') ?? {};
  } catch {
    // not JSON: neither
  }
  const versionOf = (/** @type {string} */ n) => {
    if (typeof brings[n] === 'string') return brings[n];
    // keel-board's version is keel's since the merge; its board/ (or, before, its own copy) says it.
    if (n === BOARD && typeof brings.keel === 'string' && compareVersions(brings.keel, BOARD_SINCE) >= 0) return brings.keel;
    const root = devPluginRoot(n, env, p.home) ?? (n === BOARD ? keelCopyRoot(n, p.home) : null);
    return root ? (readJson(join(root, '.claude-plugin', 'plugin.json'))?.version ?? null) : currentVersion(n, p.home);
  };
  const out = [];
  const errors = [];
  let moved = false;
  let newer = false;
  const deadline = Date.now() + NET_MS[mode];
  for (const [mk, { names, sources }] of [...listed].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const add = (/** @type {string} */ name, /** @type {object} */ more = {}) => {
      const from = currentVersion(name, p.home);
      out.push({ plugin: name, marketplace: mk, dependent: true, from, to: from, ...more });
    };
    const hold = (/** @type {string} */ name, /** @type {string} */ why, /** @type {string | undefined} */ offer = undefined) => {
      state.held[`${name}@${mk}`] = why;
      log(`${name}@${mk}: ${offer ? `${offer} ` : ''}held back: ${why}`);
      add(name, { held: why, ...(offer ? { offered: offer } : {}) });
    };
    const want = [...names].sort().filter((n) => {
      const why = nameTaken(n, mk, p.home);
      if (why) hold(n, why);
      return !why;
    });
    const missing = want.filter((n) => !currentVersion(n, p.home));
    // `ensure` looks only at what has no copy: why an update held one back stays as it was recorded.
    if (mode === 'ensure') for (const n of want) if (!missing.includes(n) && was.held?.[`${n}@${mk}`]) state.held[`${n}@${mk}`] = was.held[`${n}@${mk}`];
    if (!want.length || (mode === 'ensure' && !missing.length)) continue;

    const clone = join(marketplacesDir(p.home), `${mk}.git`);
    const there = git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: clone }).ok;
    let url = there ? git(['remote', 'get-url', 'origin'], { cwd: clone }).text : '';
    if (!url) {
      const from = urls[mk] ? [urls[mk]] : sources.map(cloneUrl).filter(Boolean);
      if (new Set(from.map(repoKey)).size > 1) {
        for (const n of want) hold(n, `the projects here name different repositories for marketplace ${mk} (${from.map(withoutSignIn).join(', ')})`);
        continue;
      }
      url = from[0] ?? '';
    }
    if (!url) {
      for (const n of want) hold(n, `no list here names a git or GitHub source for marketplace ${mk}`);
      continue;
    }

    let head = there ? offered(clone) : null;
    const needNet = mode !== 'ensure' || !head || missing.some((n) => !head?.plugins.some((x) => x.name === n) && !head?.bad[n]);
    const prev = state.markets[mk];
    let failed = null;
    if (needNet && mode === 'ensure' && prev && Date.now() < prev.nextTryAt) failed = prev.reason;
    else if (needNet) {
      // Written before the try: a run that is ended half-way waits its turn too.
      const failures = (prev?.failures ?? 0) + 1;
      const wait = Math.min(BACKOFF_FIRST_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
      state.markets[mk] = { failures, nextTryAt: Date.now() + wait, reason: `the last try to read ${withoutSignIn(url)} did not finish` };
      save();
      const r = reach(clone, there, url, p, env, log, deadline);
      if (r.ok) {
        delete state.markets[mk];
        head = offered(clone);
        if (head?.name !== mk) {
          const why = `${withoutSignIn(url)} is not marketplace ${mk} (its marketplace.json ${head?.name ? `says ${head.name}` : "can't be read"})`;
          if (!there) rmSync(clone, { recursive: true, force: true });
          if (mode === 'ensure') state.markets[mk] = { failures, nextTryAt: Date.now() + wait, reason: why };
          for (const n of want) hold(n, why);
          continue;
        }
      } else {
        failed = r.reason;
        state.markets[mk].reason = failed;
        errors.push(`marketplace ${mk}: ${failed}`);
      }
    }
    if (!head) {
      for (const n of want) {
        state.held[`${n}@${mk}`] = failed ?? 'its marketplace could not be read';
        add(n, { error: failed });
      }
      continue;
    }
    if (head.name !== mk) {
      for (const n of want) hold(n, `${withoutSignIn(url)} is not marketplace ${mk}`);
      continue;
    }

    const todo = mode === 'ensure' ? missing : want;
    for (const n of todo) {
      const from = currentVersion(n, p.home);
      const pl = head.plugins.find((x) => x.name === n);
      if (!pl) {
        hold(n, head.bad[n] ?? failed ?? `marketplace ${mk} has no plugin ${n}`);
        continue;
      }
      if (!dependsOnKeel(pl.manifest)) {
        hold(n, 'it does not depend on keel');
        continue;
      }
      const opted = asked.has(n) || (from && readJson(join(codeDir(n, p.home), from, 'keel-plugin.json'))?.autoUpdate === true);
      const up = !from || (opted && isNewer(n, pl.version, from, p.home));
      if (!up) {
        add(n);
        continue;
      }
      // A retired copy of this version may be another marketplace's: makeCopy would refuse it.
      const kept = join(codeDir(n, p.home), pl.version);
      if (isDir(kept) && copyMarketplace(kept) !== mk) {
        hold(n, `${kept} is marketplace ${copyMarketplace(kept)}'s copy (it goes 14 days after it was last used)`, pl.version);
        continue;
      }
      let decl = null;
      try {
        decl = JSON.parse(git(['show', `HEAD:${pl.path ? `${pl.path}/` : ''}keel-plugin.json`], { cwd: clone }).text);
      } catch {
        // none: it requires nothing
      }
      const why = requiresHeld(decl?.requires, versionOf);
      if (why) {
        hold(n, why, pl.version);
        continue;
      }
      if (mode === 'check') {
        newer = true;
        add(n, { to: pl.version });
        continue;
      }
      const made = makeCopy(p, pl, log, clone, mk);
      const deps = made.ok ? ensureDeps(made.dir, n, p.home, log, env) : made;
      if (!deps.ok) {
        errors.push(`${n}: ${deps.reason}`);
        state.held[`${n}@${mk}`] = deps.reason;
        add(n, { error: deps.reason });
        continue;
      }
      add(n, { to: pl.version });
      setCurrent(n, pl.version, p.home);
      moved = true;
      log(`${n}: current ${from ?? '(none)'} → ${pl.version} (marketplace ${mk})`);
      // The new copy may declare a master-only plugin a profile here names: that one too, now.
      for (const x of listedOthers(p.config, p.home).get(mk)?.names ?? []) {
        if (names.has(x) || todo.includes(x)) continue;
        const why = nameTaken(x, mk, p.home);
        if (why) hold(x, why);
        else todo.push(x);
      }
    }
  }
  save();
  const reason = errors.length ? errors.join('; ') : null;
  if (mode === 'check') return { state: newer ? 'available' : errors.length ? 'failed' : 'current', plugins: out, reason };
  return { state: moved ? 'updated' : errors.length ? 'failed' : 'current', plugins: out, reason };
}

/** keel-copies deps <folder>: a copy's dependencies. */
export function depsFor(root, env = process.env, log = () => {}) {
  const home = env.HOME || homedir();
  const m = /\/plugins\/([^/]+)\/code\/[^/]+\/?$/.exec(root);
  if (!m) return { ok: false, reason: `${root} is not one of Keel's copies` };
  const p = paths(env);
  if (!lock(p.lock)) return { ok: false, busy: true, reason: 'another keel-copies run holds the lock' };
  try {
    return ensureDeps(root, m[1], home, log, env);
  } finally {
    unlock(p.lock);
  }
}

export function status(env = process.env) {
  const home = env.HOME || homedir();
  const out = [];
  let names = [];
  try {
    names = readdirSync(join(home, '.keel', 'plugins'));
  } catch {
    // none
  }
  for (const n of names.sort()) {
    const dir = codeDir(n, home);
    if (!isDir(dir)) continue;
    const current = currentVersion(n, home);
    const mk = current ? copyMarketplace(join(dir, current)) : MARKETPLACE;
    const held = heldFrom(n, home);
    out.push({ plugin: n, ...(mk === MARKETPLACE ? {} : { marketplace: mk }), current, ...(n === BOARD && boardLinked(home) ? { partOf: 'keel' } : {}), ...(held ? { heldFrom: held } : {}), copies: readdirSync(dir).filter((v) => !v.startsWith('.') && v !== 'current').sort(compareVersions) });
  }
  return out;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const json = rest.includes('--json');
  if (cmd === 'ensure' || cmd === 'update') {
    const mode = cmd === 'update' && rest.includes('--check') ? 'check' : cmd;
    const w = rest.indexOf('--with');
    const env = w >= 0 && rest[w + 1] ? { ...process.env, KEEL_COPIES_WITH: [process.env.KEEL_COPIES_WITH, rest[w + 1]].filter(Boolean).join(',') } : process.env;
    const o = rest.indexOf('--only');
    const only = o >= 0 ? rest[o + 1] : 'both';
    if (!['both', 'keel', 'others'].includes(only)) {
      process.stderr.write('keel-copies: --only takes keel or others\n');
      return 2;
    }
    const r = run(/** @type {any} */ (mode), env, undefined, /** @type {any} */ (only));
    if (json) process.stdout.write(`${JSON.stringify(r)}\n`);
    else {
      for (const x of r.plugins) process.stdout.write(`${x.plugin}: ${x.from ?? '(none)'}${x.to !== x.from ? ` → ${x.to}` : ''}${x.error ?? x.held ? ` (${x.error ?? `held back: ${x.held}`})` : ''}\n`);
      process.stdout.write(`${r.state}${r.reason ? `: ${r.reason}` : ''}\n`);
    }
    return r.state === 'busy' ? 3 : r.state === 'failed' ? 1 : 0;
  }
  if (cmd === 'deps' && rest[0]) {
    const r = depsFor(resolve(rest[0]), process.env, (m) => process.stderr.write(`keel-copies: ${m}\n`));
    if (!r.ok) process.stderr.write(`keel-copies: ${r.reason}\n`);
    return r.ok ? 0 : r.busy ? 3 : 1;
  }
  if (cmd === 'use') {
    const [plugin, version, ...more] = rest.filter((a) => a !== '--json');
    if (!plugin || !version || more.length) {
      process.stderr.write('usage: keel-copies.mjs use <plugin> <version> [--json]\n');
      return 2;
    }
    const r = use(plugin, version, process.env, (m) => process.stderr.write(`keel-copies: ${m}\n`));
    if (json) process.stdout.write(`${JSON.stringify(r)}\n`);
    else if (!r.ok) process.stderr.write(`keel-copies: ${r.reason}\n`);
    else {
      process.stdout.write(`${plugin}: ${r.from === r.to ? `on ${r.to} already` : `${r.from} → ${r.to}`}${r.held ? `, held until a release newer than ${r.held}` : ''}\n`);
      if (r.board) process.stdout.write(`${r.board}\n`);
      if (r.warning) process.stdout.write(`warning: ${r.warning}\n`);
    }
    return r.ok ? 0 : r.busy ? 3 : 1;
  }
  if (cmd === 'link-board') {
    const p = paths();
    if (!lock(p.lock)) {
      process.stderr.write('keel-copies: another keel-copies run holds the lock\n');
      return 3;
    }
    try {
      linkBoard(p.home, new Date(), (m) => process.stderr.write(`keel-copies: ${m}\n`));
      return 0;
    } catch (e) {
      process.stderr.write(`keel-copies: ${/** @type {Error} */ (e).message}\n`);
      return 1;
    } finally {
      unlock(p.lock);
    }
  }
  if (cmd === 'status') {
    const s = status();
    process.stdout.write(json ? `${JSON.stringify(s)}\n` : s.map((x) => `${x.plugin}${x.marketplace ? `@${x.marketplace}` : ''}: ${x.partOf ? `part of ${x.partOf}` : (x.current ?? '(no current)')} [${x.copies.join(', ')}]${x.heldFrom ? ` held until a release newer than ${x.heldFrom}` : ''}`).join('\n') + (s.length ? '\n' : ''));
    return 0;
  }
  process.stderr.write('usage: keel-copies.mjs ensure|update [--check] [--only keel|others] [--with <plugin,…>] [--json] | use <plugin> <version> [--json] | deps <copy folder> | status [--json] | link-board\n');
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
