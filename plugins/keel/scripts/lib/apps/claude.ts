/**
 * Claude Code in `keel setup sync`: its marketplaces, install records and `enabledPlugins`, and this Mac's yes to
 * installs for the whole user (docs/app-neutral-setup-plan.md, "Step 7").
 *
 * ~/.keel/config/apps.json, this Mac's, never synced: { "claude": { "installs": "moving" | "user", "since",
 * "switchOff"?: [<key>…] } }. `switchOff` is the note around one `claude plugin install --scope user`: the tracked keys
 * that were not on for the user before it. An install switches on the plugin and what it depends on, so they are
 * written `false` after it; a note left by a stopped run is finished before anything else. Nothing else in the user's
 * settings is Keel's: a plugin the person switched on there stays on.
 */
import { spawnSync } from 'child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import * as path from 'path';

import { appBin } from '../apps.mjs';
import { configDir, pluginDir } from '../keel-home.mjs';
import type { ClaudeState } from '../plugin-sync-plan.js';
import { describe, tail, tilde } from './text.js';
import type { AppAdapter } from './types.js';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const json = (p: string): unknown => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

export interface ClaudeMarker {
  installs?: 'moving' | 'user';
  since?: string;
  switchOff?: string[];
}

interface Install {
  scope?: string;
  projectPath?: string;
  installPath?: string;
  version?: string;
  auto?: boolean;
}

/**
 * Write `enabledPlugins` values into a settings file (null: take the key out): read again just before the rename,
 * nothing else touched, only when a value differs; the file keeps its mode. `strict` (the user's own settings): a
 * link is written through, and an `enabledPlugins` that is not an object is refused rather than replaced.
 */
export function writeSwitches(file: string, set: Record<string, boolean | null>, strict = false): void {
  const apply = (base: Record<string, unknown>) => {
    if (strict && base.enabledPlugins !== undefined && !isObj(base.enabledPlugins)) throw new Error(`${file}: its enabledPlugins is not an object: left alone`);
    const ep = isObj(base.enabledPlugins) ? { ...base.enabledPlugins } : {};
    let changed = false;
    for (const [k, v] of Object.entries(set)) {
      if (v === null ? !(k in ep) : ep[k] === v) continue;
      if (v === null) delete ep[k];
      else ep[k] = v;
      changed = true;
    }
    return changed ? `${JSON.stringify({ ...base, enabledPlugins: ep }, null, 2)}\n` : null;
  };
  const target = strict && existsSync(file) ? real(file) : file;
  const now = existsSync(target) ? json(target) : {};
  if (!isObj(now)) throw new Error(`${file} is not a JSON object: left alone`);
  let text = apply(now);
  if (text === null) return;
  mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.keel-sync.${process.pid}`;
  try {
    // Claude Code or another Keel command may have written it meanwhile: start over from that.
    const again = existsSync(target) ? json(target) : {};
    if (JSON.stringify(again) !== JSON.stringify(now)) {
      if (!isObj(again)) throw new Error(`${file} changed to something that is not a JSON object: left alone`);
      text = apply(again);
      if (text === null) return;
    }
    writeFileSync(tmp, text, { mode: existsSync(target) ? statSync(target).mode & 0o777 : 0o644 });
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export interface ClaudeApp extends AppAdapter<'claude', ClaudeState> {
  /** The folder of marketplace `market` in Claude Code's copy, or null. */
  marketDir(market: string): string | null;
  refresh(market: string): void;
  /** Where Claude Code has marketplace `market` from, or null when it doesn't know it. */
  knownSource(market: string): unknown;
  /** The newest version of an installed plugin, for the user or in the given checkouts; a line for each change. */
  update(key: string, roots: string[]): string[];
  marker(): ClaudeMarker;
  setMarker(installs: 'moving' | 'user'): void;
  /** Put back what a stopped run's install may have switched on; the keys, when there was a note. */
  finishNote(): string[];
  /** The user's `enabledPlugins`; throws when the file is there and isn't a JSON object with one. */
  userEnabled(): Record<string, unknown>;
  /** installed_plugins.json's plugins; null when the file is there and can't be read. */
  records(): Record<string, unknown> | null;
  /** Whether `key` has an install for the user that was asked for (not only as a dependency) and whose folder is there. */
  userRecord(key: string): boolean;
  /** `key` in the main checkout `root`: the version a session there loads (null: not installed) and whether it is on. */
  status(key: string, root: string): { version: string | null; on: boolean };
  /** A copy of the files a move changes; the folder it was put in. */
  backup(): string;
}

export function claudeApp(home: string, env: NodeJS.ProcessEnv, timeout: number): ClaudeApp {
  const bin = appBin('claude');
  const dir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const known = path.join(dir, 'plugins', 'known_marketplaces.json');
  const installed = path.join(dir, 'plugins', 'installed_plugins.json');
  const settings = path.join(dir, 'settings.json');
  const appsFile = path.join(configDir(env, home), 'apps.json');
  const run = (argv: string[], cwd?: string) => spawnSync(bin!, argv, { encoding: 'utf8', timeout, cwd, env });
  const refreshed = new Set<string>();

  const records = (): Record<string, unknown> | null => {
    if (!existsSync(installed)) return {};
    const plugins = (json(installed) as { plugins?: unknown } | null)?.plugins;
    return isObj(plugins) ? plugins : null;
  };
  const entries = (all: Record<string, unknown>, key: string): Install[] => ([] as unknown[]).concat(all[key] ?? []).filter(isObj) as Install[];

  const marker = (): ClaudeMarker => {
    const c = (json(appsFile) as { claude?: unknown } | null)?.claude;
    return isObj(c) ? (c as ClaudeMarker) : {};
  };
  const writeMarker = (change: (c: Record<string, unknown>) => void) => {
    const all = existsSync(appsFile) ? json(appsFile) : {};
    if (!isObj(all)) throw new Error(`${tilde(appsFile)} is not a JSON object: left alone`);
    const claude = isObj(all.claude) ? { ...all.claude } : {};
    change(claude);
    mkdirSync(path.dirname(appsFile), { recursive: true });
    const tmp = `${appsFile}.${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify({ ...all, claude }, null, 2)}\n`);
    renameSync(tmp, appsFile);
  };
  const userEnabled = (): Record<string, unknown> => {
    if (!existsSync(settings)) return {};
    const s = json(settings);
    if (!isObj(s)) throw new Error(`${tilde(settings)} is not a JSON object: left alone`);
    if (s.enabledPlugins !== undefined && !isObj(s.enabledPlugins)) throw new Error(`${tilde(settings)}: its enabledPlugins is not an object: left alone`);
    return isObj(s.enabledPlugins) ? s.enabledPlugins : {};
  };
  const finishNote = (): string[] => {
    const keys = marker().switchOff;
    if (!Array.isArray(keys) || !keys.length) return [];
    writeSwitches(settings, Object.fromEntries(keys.map((k) => [k, false])), true);
    writeMarker((c) => delete c.switchOff);
    return keys;
  };

  /** One `claude plugin install --scope user`, with the note around it: failed or not, what it switched on goes off again. */
  const installForUser = (key: string, mayOn: string[]) => {
    finishNote();
    const on = userEnabled();
    const off = mayOn.filter((k) => on[k] !== true);
    if (off.length) writeMarker((c) => (c.switchOff = off));
    try {
      return run(['plugin', 'install', key, '--scope', 'user'], home);
    } finally {
      finishNote();
    }
  };

  const refresh = (market: string) => {
    if (refreshed.has(market) || !bin) return;
    refreshed.add(market);
    run(['plugin', 'marketplace', 'update', market]);
  };

  return {
    present: () => !!bin,
    loaded() {
      if (!bin) return null;
      const markets = json(known);
      const all = records() ?? {};
      const moved = !!marker().installs;
      let on: Record<string, unknown> = {};
      try {
        on = moved ? userEnabled() : {};
      } catch {
        /* said where something would be written */
      }
      const serves = (e: Install, root: string) =>
        e.scope === 'user' || e.scope === 'managed' || (typeof e.projectPath === 'string' && real(e.projectPath) === real(root));
      // Once moved every plugin has a user record, so one counts for a checkout's "installed, not listed: off" only
      // where the person's settings don't say it is off already.
      const counts = (key: string, root: string) =>
        entries(all, key).some((e) => serves(e, root) && (!moved || (e.scope !== 'user' && e.scope !== 'managed') || on[key] !== false));
      return {
        markets: new Set(isObj(markets) ? Object.keys(markets) : []),
        installedFor: (key, root) => entries(all, key).some((e) => serves(e, root)),
        installedKeys: (root) => Object.keys(all).filter((k) => counts(k, root)),
        enabled: (file) => {
          const ep = (json(file) as { enabledPlugins?: unknown } | null)?.enabledPlugins;
          return isObj(ep) ? ep : null;
        },
        ...(moved ? { userScope: true } : {}),
        boardApart: (dir) => {
          const own = entries(all, 'keel@keel');
          const e = own.find((x) => typeof x.projectPath === 'string' && real(x.projectPath) === real(dir)) ?? own.find((x) => x.scope === 'user' || x.scope === 'managed');
          if (!e || typeof e.installPath !== 'string' || !existsSync(e.installPath)) return false;
          // A clone as the marketplace is read in place, whatever the record's folder holds.
          const m = isObj(markets) && isObj(markets.keel) ? markets.keel : null;
          const inPlace = m && isObj(m.source) && m.source.source === 'directory' && typeof m.installLocation === 'string' ? path.join(m.installLocation, 'plugins', 'keel') : null;
          return !existsSync(path.join(inPlace ?? e.installPath, 'board', 'bin', 'keel-board'));
        },
      };
    },
    marketDir(market) {
      const all = json(known);
      const m = isObj(all) && isObj(all[market]) ? all[market] : null;
      const loc = m && typeof m.installLocation === 'string' ? m.installLocation : null;
      return loc && existsSync(loc) ? loc : null;
    },
    refresh,
    knownSource(market) {
      const all = json(known);
      return isObj(all) && isObj(all[market]) ? all[market].source : null;
    },
    update(key, roots) {
      const did: string[] = [];
      const version = (e: Install) => entries(records() ?? {}, key).find((x) => x.scope === e.scope && x.projectPath === e.projectPath)?.version;
      for (const e of entries(records() ?? {}, key)) {
        const root = e.scope === 'user' ? home : e.scope === 'local' && typeof e.projectPath === 'string' ? roots.find((r) => real(r) === real(e.projectPath!)) : undefined;
        if (!root) continue;
        const r = run(['plugin', 'update', key, '--scope', e.scope!], root);
        if (r.status !== 0) throw new Error(`claude plugin update ${key}: ${tail(r)}`);
        const now = version(e);
        if (now !== e.version) did.push(`Claude Code: ${key} ${e.version ?? '?'} → ${now ?? '?'}`);
      }
      return did;
    },
    marketplace(a) {
      let r = run(['plugin', 'marketplace', 'add', a.source.arg]);
      let used = a.source.arg;
      if (r.status !== 0 && a.source.https) {
        r = run(['plugin', 'marketplace', 'add', a.source.https]);
        used = a.source.https;
      }
      if (r.status !== 0) throw new Error(`claude plugin marketplace add ${used}: ${tail(r)}`);
      const all = json(known);
      if (!isObj(all) || !isObj(all[a.market])) throw new Error(`claude plugin marketplace add ${used} did not register a marketplace named ${a.market}`);
      return `Claude Code: marketplace ${a.market} added (${used})`;
    },
    install(a) {
      const market = a.key.replace(/^[^@]*@/, '');
      const once = () => (a.scope === 'user' ? installForUser(a.key, a.mayOn ?? [a.key]) : run(['plugin', 'install', a.key, '--scope', 'local'], a.root));
      const where = a.scope === 'user' ? 'for the user' : `for ${tilde(a.root)}`;
      let r = once();
      if (r.status !== 0) {
        refresh(market); // a plugin listed since this Mac's copy was fetched
        r = once();
      }
      if (r.status !== 0) throw new Error(`claude plugin install ${a.key} (${a.scope === 'user' ? '--scope user' : `in ${tilde(a.root)}`}): ${tail(r)}`);
      return `Claude Code: ${a.key} installed ${where}`;
    },
    switch(a) {
      writeSwitches(a.file, a.set);
      return `Claude Code: ${tilde(a.file)}: ${describe(a.set)}`;
    },
    marker,
    setMarker(installs) {
      writeMarker((c) => {
        c.installs = installs;
        c.since ??= new Date().toISOString();
      });
    },
    finishNote,
    userEnabled,
    records,
    status(key, root) {
      const all = entries(records() ?? {}, key);
      // The checkout's own record before the user's, as Claude Code and `keel root` take them.
      const e = all.find((x) => typeof x.projectPath === 'string' && real(x.projectPath) === real(root)) ?? all.find((x) => x.scope === 'user' || x.scope === 'managed');
      const files = [path.join(root, '.claude', 'settings.local.json'), path.join(root, '.claude', 'settings.json'), settings];
      const said = files.map((f) => (json(f) as { enabledPlugins?: Record<string, unknown> } | null)?.enabledPlugins?.[key]).find((v) => typeof v === 'boolean');
      return { version: e ? (e.version ?? '?') : null, on: said === true };
    },
    userRecord: (key) =>
      entries(records() ?? {}, key).some((e) => (e.scope === 'user' || e.scope === 'managed') && !e.auto && typeof e.installPath === 'string' && existsSync(e.installPath)),
    backup() {
      const base = path.join(pluginDir('keel', 'data', home), 'claude-installs-backup');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      let to = path.join(base, stamp);
      for (let n = 2; existsSync(to); n++) to = path.join(base, `${stamp}-${n}`);
      mkdirSync(to, { recursive: true, mode: 0o700 });
      for (const f of [installed, settings]) if (existsSync(f)) copyFileSync(f, path.join(to, path.basename(f)));
      return to;
    },
  };
}
