/**
 * The project's shared plugin list, `settings.keelPlugins` (docs/app-neutral-setup-plan.md, section 2),
 * and where its marketplaces come from, `settings.keelMarketplaces`: the pure part of `keel project plugins`.
 *
 * The list holds only plugins Keel tracks: the keel marketplace's, and any other marketplace's plugin
 * whose manifest declares a dependency on keel (`dependencies` naming `keel` or `keel@keel`). Everything
 * else stays each Mac's own. Each entry is `<name>@<marketplace>`; a marketplace other than keel is
 * recorded once with its source (from Claude Code's known_marketplaces.json, when the list is seeded),
 * so a Mac that lacks it can add it.
 */
import { readFileSync } from 'fs';
import { homedir } from 'os';
import * as path from 'path';

export const KEY_RE = /^([A-Za-z0-9][A-Za-z0-9._-]*)@([A-Za-z0-9][A-Za-z0-9._-]*)$/;
export const KEEL_MARKET = 'keel';
/** Plugins never listed: keel is always on, keel-master is loaded by its launcher, keel-board is part of keel. */
export const NEVER_LISTED = new Set(['keel', 'keel-master', 'keel-board']);

/**
 * An entry for a plugin that is part of keel now (docs/keel-board-merge-plan.md). A shared list may still hold it, for a
 * Mac on an older keel: here it counts as not listed (never installed, switched off where it is on) and stays on the list.
 */
export const inKeel = (key: string): boolean => key === `keel-board@${KEEL_MARKET}`;

export type MarketSource = Record<string, unknown>;
export interface Seed {
  plugins: string[];
  marketplaces: Record<string, MarketSource>;
  /** Claude Code switches left out, with why. */
  skipped: { key: string; why: string }[];
}

const json = (p: string): unknown => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A problem with `key` as a list entry, or null. */
export function keyProblem(key: string): string | null {
  const m = KEY_RE.exec(key);
  if (!m) return `"${key}" is not <plugin>@<marketplace>`;
  if (m[1] === 'keel-board') return 'keel-board is part of keel now: there is nothing to add';
  if (NEVER_LISTED.has(m[1])) return m[1] === 'keel' ? 'keel is always on; it is never listed' : 'keel-master is loaded by its launcher; it is never listed';
  return null;
}

/** Whether a plugin's manifest says it depends on keel. */
export function dependsOnKeel(manifest: unknown): boolean {
  const deps = isObj(manifest) ? manifest.dependencies : null;
  return Array.isArray(deps) && deps.some((d) => d === 'keel' || d === `keel@${KEEL_MARKET}`);
}

export interface SeedOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** The folder of plugin `name` (to read its manifest), or null. */
  pluginRoot: (name: string) => string | null;
}

/**
 * What the list starts as, from Claude Code's switches of the project at main checkout `root`: only its
 * project-scope files (`.claude/settings.local.json`, `.claude/settings.json`; never ~/.claude/settings.json,
 * which holds the person's own plugins), only plugins Keel tracks.
 */
export function seedFromClaude(root: string, opts: SeedOptions): Seed {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const on = new Map<string, boolean>();
  // settings.json first, then settings.local.json: the more specific file wins.
  for (const f of ['settings.json', 'settings.local.json']) {
    const ep = (json(path.join(root, '.claude', f)) as { enabledPlugins?: unknown } | null)?.enabledPlugins;
    if (!isObj(ep)) continue;
    for (const [k, v] of Object.entries(ep)) if (typeof v === 'boolean') on.set(k, v);
  }
  const known = json(path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'plugins', 'known_marketplaces.json'));
  const seed: Seed = { plugins: [], marketplaces: {}, skipped: [] };
  for (const [key, v] of [...on].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!v) continue;
    const m = KEY_RE.exec(key);
    if (!m) {
      seed.skipped.push({ key, why: 'not <plugin>@<marketplace>' });
      continue;
    }
    const [, name, market] = m;
    if (NEVER_LISTED.has(name)) continue;
    if (market !== KEEL_MARKET) {
      const folder = opts.pluginRoot(name);
      const manifest = folder ? json(path.join(folder, '.claude-plugin', 'plugin.json')) : null;
      if (!folder || !manifest) {
        seed.skipped.push({ key, why: 'its folder was not found, so whether it depends on keel is unknown' });
        continue;
      }
      if (!dependsOnKeel(manifest)) {
        seed.skipped.push({ key, why: 'it does not depend on keel (it stays this Mac\'s own)' });
        continue;
      }
      const src = isObj(known) && isObj(known[market]) ? known[market].source : null;
      if (isObj(src)) seed.marketplaces[market] = src;
      else {
        seed.skipped.push({ key, why: `Claude Code does not say where marketplace ${market} comes from` });
        continue;
      }
    }
    seed.plugins.push(key);
  }
  return seed;
}

/** The list after adding or removing; `name` alone removes it whatever its marketplace. */
export function withPlugin(list: string[], key: string): string[] {
  const name = key.replace(/@.*$/, '');
  return [...new Set([...list.filter((k) => k.replace(/@.*$/, '') !== name), key])].sort();
}
export function withoutPlugin(list: string[], nameOrKey: string): string[] {
  const name = nameOrKey.replace(/@.*$/, '');
  return list.filter((k) => k.replace(/@.*$/, '') !== name);
}

/** The names a manifest's `dependencies` give, each as `<name>@<marketplace>` (a bare name: the plugin's own marketplace). */
function depKeys(manifest: unknown, market: string): string[] {
  const deps = isObj(manifest) && Array.isArray(manifest.dependencies) ? manifest.dependencies : [];
  return deps.filter((d): d is string => typeof d === 'string').map((d) => (d.includes('@') ? d : `${d}@${market}`));
}

/**
 * The list with the tracked dependencies of its plugins added (Claude Code switches a plugin's dependencies on
 * with it, so a list without them could never be honoured there). `manifestOf(key)` gives a plugin's manifest or
 * null; `isTracked(key)` whether Keel tracks it. keel and keel-master are never added.
 */
export function withDependencies(list: string[], manifestOf: (key: string) => unknown, isTracked: (key: string) => boolean): { list: string[]; added: string[] } {
  const out = new Set(list);
  const names = () => new Set([...out].map((k) => k.replace(/@.*$/, '')));
  const added: string[] = [];
  for (let changed = true; changed; ) {
    changed = false;
    for (const key of [...out]) {
      for (const dep of depKeys(manifestOf(key), key.replace(/^[^@]*@/, ''))) {
        const name = dep.replace(/@.*$/, '');
        if (NEVER_LISTED.has(name) || names().has(name) || !isTracked(dep)) continue;
        out.add(dep);
        added.push(dep);
        changed = true;
      }
    }
  }
  return { list: [...out].sort(), added };
}

/** The listed plugins whose manifest names plugin `name` as a dependency. */
export function neededBy(list: string[], name: string, manifestOf: (key: string) => unknown): string[] {
  const bare = name.replace(/@.*$/, '');
  return list.filter((k) => k.replace(/@.*$/, '') !== bare && depKeys(manifestOf(k), k.replace(/^[^@]*@/, '')).some((d) => d.replace(/@.*$/, '') === bare));
}
