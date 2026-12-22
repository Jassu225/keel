/** Codex in `keel setup sync`: codex-setup.mjs does the work (`sync-state`, `sync-add`, `sync-switch`). */
import { spawnSync } from 'child_process';
import * as path from 'path';

import { appBin } from '../apps.mjs';
import type { CodexState } from '../plugin-sync-plan.js';
import { describe, tail, tilde } from './text.js';
import type { AppAdapter } from './types.js';

export function codexApp(scripts: string, env: NodeJS.ProcessEnv, timeout: number): AppAdapter<'codex', CodexState> {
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
        hasManifest: (n) => manifests.has(n),
        worktrees: Object.entries(s.worktrees ?? {}).map(([dir, enabled]) => ({ dir, enabled })),
      };
    },
    install(a) {
      const r = setup(['sync-add', a.name], timeout);
      if (r.status !== 0) throw new Error(`Codex: installing ${a.name}: ${tail(r)}`);
      return `Codex: ${a.name} installed (off for the user)`;
    },
    switch(a) {
      const r = setup(['sync-switch', a.dir, ...Object.entries(a.set).map(([k, v]) => `${k}=${v}`)], 60_000);
      if (r.status !== 0) throw new Error(`Codex: ${tilde(a.dir)}: ${tail(r)}`);
      return `Codex: ${tilde(path.join(a.dir, '.codex/config.toml'))}: ${describe(a.set)}`;
    },
  };
}
