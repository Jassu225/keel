/** Codex in `keel setup sync`: codex-setup.mjs does the work (`sync-state`, `sync-add`, `sync-switch`). */
import { spawnSync } from 'child_process';
import * as path from 'path';

import { appBin } from '../apps.mjs';
import type { CodexStatus } from '../plugin-status.js';
import type { CodexState } from '../plugin-sync-plan.js';
import { describe, tail, tilde } from './text.js';
import type { AppAdapter } from './types.js';

export interface CodexApp extends AppAdapter<'codex', CodexState> {
  /** The projects' own plugins at the version this Mac runs (one an open session uses waits); a line for each thing said. */
  level(): string[];
  /** What Codex has of each listed plugin, its hooks' approval too; null when it didn't say. */
  status(): CodexStatus | null;
  /** A plugin of a repository that isn't Keel's: installed when missing, brought to its newest with `update`. */
  external(id: string, from: unknown, update: boolean): { did?: string; held?: string };
  hasPlugin(id: string): boolean;
}

export function codexApp(scripts: string, env: NodeJS.ProcessEnv, timeout: number): CodexApp {
  const setup = (args: string[], ms: number) => spawnSync(process.execPath, [path.join(scripts, 'codex-setup.mjs'), ...args], { encoding: 'utf8', timeout: ms, env });
  return {
    present: () => !!appBin('codex'),
    loaded(folders) {
      let s: { setUp?: boolean; has?: string[] | null; manifests?: string[]; worktrees?: Record<string, Record<string, boolean>> };
      try {
        s = JSON.parse(setup(['sync-state', ...folders], 60_000).stdout);
      } catch {
        return null;
      }
      if (!s.setUp || !Array.isArray(s.has)) return null;
      const manifests = new Set(s.manifests ?? []);
      return {
        has: new Set(s.has),
        hasManifest: (id) => manifests.has(id),
        worktrees: Object.entries(s.worktrees ?? {}).map(([dir, enabled]) => ({ dir, enabled })),
      };
    },
    install(a) {
      const r = setup(['sync-add', a.key], timeout);
      if (r.status !== 0) throw new Error(`Codex: installing ${a.key}: ${tail(r)}`);
      return `Codex: ${a.key} installed (off for the user)`;
    },
    switch(a) {
      const r = setup(['sync-switch', a.dir, ...Object.entries(a.set).map(([k, v]) => `${k}=${v}`)], 60_000);
      if (r.status !== 0) throw new Error(`Codex: ${tilde(a.dir)}: ${tail(r)}`);
      return `Codex: ${tilde(path.join(a.dir, '.codex/config.toml'))}: ${describe(a.set)}`;
    },
    status() {
      try {
        const s = JSON.parse(setup(['plugin-status'], 90_000).stdout) as CodexStatus;
        return typeof s?.plugins === 'object' && typeof s?.hooks === 'object' ? s : null;
      } catch {
        return null;
      }
    },
    external(id, from, update) {
      const r = setup(['external', id, JSON.stringify(from), ...(update ? ['--update'] : [])], timeout);
      if (r.status !== 0) throw new Error(`Codex: ${id}: ${tail(r)}`);
      return JSON.parse(r.stdout.trim().split('\n').pop()!) as { did?: string; held?: string };
    },
    hasPlugin: (id) => setup(['has', id], 60_000).status === 0,
    level: () => (setup(['update-others'], timeout).stdout ?? '').split('\n').filter(Boolean),
  };
}
