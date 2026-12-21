#!/usr/bin/env node
// keel-copies.mjs — Keel's own copy of its plugins, outside any app
// (docs/app-neutral-setup-plan.md, "Step 3: Keel's own copy").
//
//   ~/.keel/marketplaces/keel.git            a bare clone of the keel marketplace, Keel's alone
//   ~/.keel/plugins/<p>/code/<version>/      one copy per release (git archive), never changed
//   ~/.keel/plugins/<p>/code/current         → <version>, moved per plugin, only upward
//   ~/.keel/plugins/<p>/code/.meta/<v>.json  { version, commit, madeAt, retiredAt }
//   ~/.keel/plugins/<p>/deps/<hash>/         npm ci once per scripts/package-lock.json
//
// Commands (exit 0 done, 1 failed, 2 usage, 3 another run holds the lock):
//   ensure [--json]          a copy for each wanted plugin that has none, from the clone as it is
//                            (made from Claude Code's own copy of the marketplace when missing; never
//                            the network); never moves an existing pointer
//   update [--check] [--json] fetch, then new copies, dependencies, pointers, cleanup
//                            (--check: fetch and compare only); --with <plugin,…> (ensure too):
//                            those as well, by name (a first install asks for keel-board)
//   deps <copy folder>       the copy's CLI dependencies (scripts/node_modules → deps/<hash>)
//   status [--json]          each plugin's current version and copies
//
// Wanted: keel, and each other plugin of the keel marketplace that Claude Code has an
// install record of here, that a listed project's keelPluginsApplied names, or that the shared list of
// a project with a checkout here names, and those asked for with --with (keel-master: never, in stage 1).
// Node built-ins only: it runs before any npm ci. KEEL_NPM_BIN and KEEL_COPIES_URL are for tests.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codeDir, configDir, depsDir, marketplacesDir, pluginDir } from './lib/keel-home.mjs';

export const MARKETPLACE = 'keel';
export const DEFAULT_URL = 'https://github.com/Jassu225/keel.git';
export const RETAIN_MS = 14 * 24 * 3600 * 1000;
export const TMP_MS = 24 * 3600 * 1000;
/** Plugins never copied in stage 1 (the master loads from Claude Code's marketplace clone). */
export const NEVER = new Set(['keel-master']);
/** Plugins every Mac gets. */
export const ALWAYS = new Set(['keel']);

const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=20' };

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
 * keel-board only so, or by name (--with: a first install), never for a board switch: almost every
 * project has the board on, and a copy, once made, is kept.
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
  return offered.filter((p) => !NEVER.has(p) && (ALWAYS.has(p) || installed.has(p) || applied.has(p) || haveCopy.has(p)));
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

/** What the clone's HEAD offers: { commit, plugins: [{ name, path, version }] }. */
export function offered(clone) {
  const c = git(['rev-parse', 'HEAD'], { cwd: clone });
  if (!c.ok) return null;
  const listing = git(['show', 'HEAD:.claude-plugin/marketplace.json'], { cwd: clone });
  let list = [];
  try {
    list = JSON.parse(listing.text).plugins ?? [];
  } catch {
    return null;
  }
  const plugins = [];
  for (const e of list) {
    if (typeof e?.name !== 'string') continue;
    const path = (typeof e.source === 'string' ? e.source : `./plugins/${e.name}`).replace(/^\.\//, '').replace(/\/+$/, '');
    const pj = git(['show', `HEAD:${path}/.claude-plugin/plugin.json`], { cwd: clone });
    let version = null;
    try {
      const j = JSON.parse(pj.text);
      if (j.name === e.name) version = typeof j.version === 'string' ? j.version : null;
    } catch {
      // not a plugin folder at this commit
    }
    if (version) plugins.push({ name: e.name, path, version });
  }
  return { commit: c.text, plugins };
}

/** The version `current` points to, or null. @param {string} plugin @param {string} home */
export function currentVersion(plugin, home) {
  try {
    const t = readlinkSync(join(codeDir(plugin, home), 'current'));
    return t.split('/').filter(Boolean).pop() ?? null;
  } catch {
    return null;
  }
}

/** Make code/<version> from the clone (reused when there). */
function makeCopy(p, plugin, log) {
  const dir = codeDir(plugin.name, p.home);
  const dest = join(dir, plugin.version);
  if (isDir(dest)) return { ok: true, dir: dest };
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.tmp-${plugin.version}-${process.pid}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const a = git(['archive', '--format=tar', 'HEAD', plugin.path], { cwd: p.clone, maxBuffer: 512 * 1024 * 1024 });
  if (!a.ok) {
    rmSync(tmp, { recursive: true, force: true });
    return { ok: false, reason: `git archive ${plugin.path} failed: ${a.err}` };
  }
  const strip = plugin.path.split('/').length;
  const t = spawnSync('tar', ['-x', '-f', '-', '-C', tmp, `--strip-components=${strip}`], { input: a.out, stdio: ['pipe', 'ignore', 'pipe'] });
  if (t.status !== 0) {
    rmSync(tmp, { recursive: true, force: true });
    return { ok: false, reason: `tar failed: ${(t.stderr ?? '').toString()}` };
  }
  const commit = git(['rev-parse', 'HEAD'], { cwd: p.clone }).text;
  writeJson(join(dir, '.meta', `${plugin.version}.json`), { version: plugin.version, commit, madeAt: new Date().toISOString(), retiredAt: null });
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

/** Remove copies retired over 14 days ago, deps no kept copy links to, and stale temp folders. */
export function cleanup(home, now = Date.now(), log = () => {}) {
  const pluginsDir = join(home, '.keel', 'plugins');
  let names = [];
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
      if (v !== cur && Number.isFinite(retired) && now - retired > RETAIN_MS) {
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
 */
export function run(mode, env = process.env, log = (/** @type {string} */ m) => process.stderr.write(`keel-copies: ${m}\n`)) {
  const p = paths(env);
  if (!lock(p.lock)) return { state: 'busy', plugins: [], reason: 'another keel-copies run holds the lock' };
  try {
    return runLocked(mode, p, env, log);
  } finally {
    unlock(p.lock);
  }
}

function runLocked(mode, p, env, log) {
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
    const up = !from || compareVersions(pl.version, from) > 0;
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
  if (mode === 'update') cleanup(p.home, Date.now(), log);
  const reason = errors.length ? errors.join('; ') : null;
  if (mode === 'check') return { state: errors.length && !newer ? 'failed' : newer ? 'available' : 'current', plugins: out, reason };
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
    out.push({ plugin: n, current: currentVersion(n, home), copies: readdirSync(dir).filter((v) => !v.startsWith('.') && v !== 'current').sort(compareVersions) });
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
    const r = run(/** @type {any} */ (mode), env);
    if (json) process.stdout.write(`${JSON.stringify(r)}\n`);
    else {
      for (const x of r.plugins) process.stdout.write(`${x.plugin}: ${x.from ?? '(none)'}${x.to !== x.from ? ` → ${x.to}` : ''}${x.error ? ` (${x.error})` : ''}\n`);
      process.stdout.write(`${r.state}${r.reason ? `: ${r.reason}` : ''}\n`);
    }
    return r.state === 'busy' ? 3 : r.state === 'failed' ? 1 : 0;
  }
  if (cmd === 'deps' && rest[0]) {
    const r = depsFor(resolve(rest[0]), process.env, (m) => process.stderr.write(`keel-copies: ${m}\n`));
    if (!r.ok) process.stderr.write(`keel-copies: ${r.reason}\n`);
    return r.ok ? 0 : r.busy ? 3 : 1;
  }
  if (cmd === 'status') {
    const s = status();
    process.stdout.write(json ? `${JSON.stringify(s)}\n` : s.map((x) => `${x.plugin}: ${x.current ?? '(no current)'} [${x.copies.join(', ')}]`).join('\n') + (s.length ? '\n' : ''));
    return 0;
  }
  process.stderr.write('usage: keel-copies.mjs ensure|update [--check] [--with <plugin,…>] [--json] | deps <copy folder> | status [--json]\n');
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
