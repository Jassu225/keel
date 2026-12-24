/**
 * What a plugin repository on GitHub (or any git address) offers: its marketplace's name, its plugins, and which of
 * them Codex can load. Read from a throwaway bare clone of its newest commit, so nothing of it is checked out or run.
 */
import { spawnSync } from 'child_process';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { homedir, tmpdir } from 'os';
import * as path from 'path';

import { cloneUrl, urlTries, withoutSignIn } from './market-source.mjs';
import { KEY_RE, dependsOnKeel } from './plugin-list-edit.js';

export interface RepoPlugin {
  /** `<name>@<marketplace>`, as Claude Code names it. */
  key: string;
  /** As Codex names it (its own list can have another marketplace name); null: no Codex form. */
  codex: string | null;
  onKeel: boolean;
  /** The folder Codex loads, in the repository ('' is the root); null: somewhere else. */
  dir: string | null;
  /** What git calls that folder's content now; absent when it is somewhere else: whether it changed isn't known then. */
  rev?: string;
}
/** `names`: every plugin it lists; `plugin`: the one asked for, or the only one. */
export type Repo = { names: string[]; plugin: RepoPlugin | null } | { problem: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `read(path)`: a file of the repository, or null. Split from the clone for the tests. */
export function offers(read: (file: string) => string | null, name?: string): Repo {
  const list = (file: string) => {
    try {
      const j = JSON.parse(read(file) ?? '') as unknown;
      if (!isObj(j) || typeof j.name !== 'string' || !Array.isArray(j.plugins)) return null;
      return { market: j.name, plugins: j.plugins.filter((p): p is Record<string, unknown> & { name: string } => isObj(p) && typeof p.name === 'string') };
    } catch {
      return null;
    }
  };
  /** Where a plugin sits in the repository; null when it is somewhere else. */
  const folder = (source: unknown): string | null => {
    const rel = typeof source === 'string' ? source : isObj(source) && !source.url && !source.repo && typeof source.path === 'string' ? source.path : null;
    if (rel === null || path.isAbsolute(rel)) return null;
    const norm = path.posix.normalize(rel).replace(/\/$/, '');
    return norm.startsWith('..') ? null : norm === '.' ? '' : `${norm}/`;
  };
  const claude = list('.claude-plugin/marketplace.json');
  if (!claude) return { problem: 'it has no plugin list (.claude-plugin/marketplace.json)' };
  const own = list('.agents/plugins/marketplace.json');
  const all = claude.plugins.filter((p) => KEY_RE.test(`${p.name}@${claude.market}`));
  if (!all.length) return { problem: 'its plugin list is empty' };
  const p = name === undefined ? (all.length === 1 ? all[0] : undefined) : all.find((x) => x.name === name);
  let plugin: RepoPlugin | null = null;
  if (p) {
    const key = `${p.name}@${claude.market}`;
    const dir = folder(p.source);
    let manifest: unknown = null;
    try {
      manifest = dir === null ? null : JSON.parse(read(`${dir}.claude-plugin/plugin.json`) ?? 'null');
    } catch {
      /* not JSON: nothing known of it */
    }
    const form = dir !== null && ['.codex-plugin/plugin.json', 'plugin.json'].some((f) => read(`${dir}${f}`) !== null);
    // Codex reads .agents/plugins/marketplace.json where there is one, else Claude Code's.
    const theirs = own?.plugins.find((x) => x.name === p.name);
    const codex = own ? (theirs ? `${p.name}@${own.market}` : null) : form ? key : null;
    plugin = { key, codex: codex && KEY_RE.test(codex) ? codex : null, onKeel: dependsOnKeel(manifest) || dependsOnKeel(p), dir: theirs ? folder(theirs.source) : dir };
  }
  return { names: all.map((x) => x.name), plugin };
}

const ghBin = () => ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', ...(process.env.PATH ?? '').split(':').map((d) => path.join(d, 'gh'))].find((p) => existsSync(p)) ?? null;

export function readRepo(source: unknown, name?: string, timeout = 60_000): Repo {
  const url = cloneUrl(source);
  if (!url) return { problem: 'it is not a git or GitHub address' };
  const dir = mkdtempSync(path.join(tmpdir(), 'keel-repo-'));
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes', HOME: process.env.HOME || homedir() };
  try {
    let why = '';
    for (const [i, t] of urlTries(url, ghBin()).entries()) {
      const clone = path.join(dir, `${i}.git`);
      const r = spawnSync('git', [...t.args, 'clone', '--bare', '--quiet', '--depth', '1', '--', t.url, clone], { encoding: 'utf8', timeout, env });
      if (r.status !== 0) {
        why ||= (r.error?.message ?? r.stderr ?? '').trim().split('\n').pop() ?? '';
        continue;
      }
      const git = (...a: string[]) => {
        const s = spawnSync('git', a, { cwd: clone, encoding: 'utf8', timeout: 20_000, env });
        return s.status === 0 ? s.stdout : null;
      };
      const repo = offers((file) => git('show', `HEAD:${file}`), name);
      const at = 'plugin' in repo ? repo.plugin : null;
      if (at && at.dir !== null) at.rev = git('rev-parse', `HEAD:${at.dir.replace(/\/$/, '')}`)?.trim();
      return repo;
    }
    return { problem: `it can't be read (${withoutSignIn(why) || 'git failed'})` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
