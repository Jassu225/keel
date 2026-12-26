// lib/session-plugins.ts — the plugins switched on for a running session, for
// `keel board peers` (PeerSession.plugins: names without `@marketplace`).
//
// Claude Code: `enabledPlugins` in the settings files of the project's main checkout
// (a worktree reads its main checkout's .claude/settings.local.json), plus the session's
// own folder's file when a worktree has one, plus ~/.claude/settings.json
// (plugin-jobs.ts claudePluginKeys: what Claude Code loads, not the project's shared list). Codex: `[plugins."<name>@<market>"]` with
// `enabled = true` in the worktree's own .codex/config.toml.
//
// Runs every 15 s tick for every session, so nothing is spawned or re-read: each answer is
// cached against the size and mtime of the files it came from.
import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claudePluginKeys, type Locations } from './plugin-jobs.js';
import { realFs, type RootFs } from './ksroot.js';

/** The plugin names of `name@marketplace` keys, sorted, once each. */
export function pluginNames(keys: Iterable<string>): string[] {
  return [...new Set([...keys].map((k) => (k.includes('@') ? k.slice(0, k.indexOf('@')) : k)))].sort();
}

/** The `<name>@<market>` ids of [plugins."…"] tables that set `enabled = true` (a minimal TOML read, as codex-setup.mjs's). */
export function codexEnabledKeys(toml: string): string[] {
  const on: string[] = [];
  let id: string | null = null;
  let value = false;
  const flush = (): void => {
    if (id && value) on.push(id);
  };
  for (const raw of toml.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (/^\[/.test(line)) {
      flush();
      const m = /^\[plugins\."([^"]+)"\]$/.exec(line);
      id = m ? m[1] : null;
      value = false;
    } else if (id) {
      const m = /^enabled\s*=\s*(true|false)\b/.exec(line);
      if (m) value = m[1] === 'true';
    }
  }
  flush();
  return on;
}

export interface SessionPluginsDeps {
  fs?: RootFs;
  /** `size:mtimeMs` of a file; null when it isn't there. */
  stamp?: (path: string) => string | null;
}

const realStamp = (p: string): string | null => {
  try {
    const s = statSync(p);
    return `${s.size}:${s.mtimeMs}`;
  } catch {
    return null;
  }
};

export class SessionPlugins {
  private readonly fs: RootFs;
  private readonly stamp: (path: string) => string | null;
  private readonly cache = new Map<string, { sig: string; names: string[] }>();

  constructor(
    private readonly loc: Locations,
    deps: SessionPluginsDeps = {},
  ) {
    this.fs = deps.fs ?? realFs;
    this.stamp = deps.stamp ?? realStamp;
  }

  private cached(key: string, files: string[], compute: () => string[]): string[] {
    const sig = files.map((f) => `${f}=${this.stamp(f)}`).join('|');
    const hit = this.cache.get(key);
    if (hit && hit.sig === sig) return hit.names;
    const names = compute();
    this.cache.set(key, { sig, names });
    return names;
  }

  /**
   * A Claude Code session's plugins. `projectRoot`: the main checkout of the followed
   * project its folder is in (null: none, so none are listed). The session's own folder
   * counts too when a `.claude/settings.local.json` is there or above it (a worktree's own file).
   */
  claude(cwd: string, projectRoot: string | null): string[] {
    if (!projectRoot) return [];
    const own = this.nearestDir(cwd, join('.claude', 'settings.local.json'));
    const roots = [...new Set([projectRoot, ...(own ? [own] : [])])];
    const files = [
      ...roots.flatMap((r) => [join(r, '.claude', 'settings.local.json'), join(r, '.claude', 'settings.json')]),
      join(this.loc.claudeDir, 'settings.json'),
    ];
    return this.cached(`claude:${roots.join('\n')}`, files, () => pluginNames(roots.flatMap((r) => claudePluginKeys(r, this.loc, this.fs))));
  }

  /** A Codex session's plugins, from the nearest `.codex/config.toml` at or above its folder. */
  codex(cwd: string): string[] {
    const dir = this.nearestDir(cwd, join('.codex', 'config.toml'));
    if (!dir) return [];
    const file = join(dir, '.codex', 'config.toml');
    return this.cached(`codex:${file}`, [file], () => pluginNames(codexEnabledKeys(this.fs.read(file) ?? '')));
  }

  /** The folder at or above `cwd` holding `rel`, never above the home folder; null when none. */
  private nearestDir(cwd: string, rel: string): string | null {
    for (let d = cwd; ; d = dirname(d)) {
      if (d === this.loc.home || d === dirname(d)) return null;
      if (this.stamp(join(d, rel)) !== null) return d;
    }
  }
}
