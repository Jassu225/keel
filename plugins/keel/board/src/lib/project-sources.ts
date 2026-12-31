// lib/project-sources.ts — the profile `sources` of each followed project, put on
// its store row (`projects/<id>.sources`) so a Mac that does not follow the
// project still knows what it uses (the Desk shows Slack only where the
// project's profile names it).
//
// The names come from keel's `scripts/project-context` (the same profile lookup
// as the status line): one JSON line, {"listed":true,"id","root","sources"} or
// {"listed":false}. This file is the pure part (parse, decide) plus the runner.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { childEnv } from './child-env.js';
import type { ProjectDoc } from './db/types.js';
import { ksScriptsDir } from './master.js';

export interface ProjectContextResult {
  listed: boolean;
  id?: string;
  root?: string;
  sources: string[];
}

/** Runs `project-context` for a folder; the printed text, or null when it could not run. */
export type ProjectContextRunner = (cwd: string) => string | null;

/** Parse project-context's line. Null for anything that is not one. */
export function parseProjectContext(text: string | null): ProjectContextResult | null {
  if (!text) return null;
  const line = text.trim().split('\n').filter(Boolean).pop();
  if (!line) return null;
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (o.listed !== true) return { listed: false, sources: [] };
  const sources = Array.isArray(o.sources) ? [...new Set(o.sources.filter((s): s is string => typeof s === 'string' && s !== ''))].sort() : [];
  return {
    listed: true,
    ...(typeof o.id === 'string' ? { id: o.id } : {}),
    ...(typeof o.root === 'string' ? { root: o.root } : {}),
    sources,
  };
}

const LOGIN_PRELUDE =
  '{ [ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile"; ' +
  '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc"; } 2>/dev/null;';

/** The real runner: keel's scripts/project-context with `cwd` (through the login shell's PATH, as the script needs jq (launchd's PATH has none)). */
export function defaultProjectContextRunner(scriptsDir: () => string | null = ksScriptsDir): ProjectContextRunner {
  return (cwd) => {
    const dir = scriptsDir();
    const bin = dir ? join(dir, 'project-context') : null;
    if (!bin || !existsSync(bin)) return null;
    try {
      return execFileSync('/bin/zsh', ['-c', `${LOGIN_PRELUDE} exec "$0" "$@"`, bin, cwd], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000, env: childEnv() });
    } catch {
      return null;
    }
  };
}

/** The async form for the daemon (never blocks its event loop). */
export type ProjectContextRunnerAsync = (cwd: string) => Promise<string | null>;

/** The daemon's runner: the same command through the login shell, as a promise. */
export function defaultProjectContextRunnerAsync(scriptsDir: () => string | null = ksScriptsDir): ProjectContextRunnerAsync {
  return (cwd) =>
    new Promise((resolve) => {
      const dir = scriptsDir();
      const bin = dir ? join(dir, 'project-context') : null;
      if (!bin || !existsSync(bin)) return resolve(null);
      execFile('/bin/zsh', ['-c', `${LOGIN_PRELUDE} exec "$0" "$@"`, bin, cwd], { cwd, encoding: 'utf8', timeout: 15_000, env: childEnv() }, (err, stdout) => resolve(err ? null : stdout));
    });
}

/** The current folder's project, for the Briefing CLI. Null outside a listed project. */
export function currentProject(cwd: string, run: ProjectContextRunner = defaultProjectContextRunner()): { id: string; root: string; sources: string[] } | null {
  const r = parseProjectContext(run(cwd));
  if (!r || !r.listed || !r.id) return null;
  return { id: r.id, root: r.root ?? cwd, sources: r.sources };
}

export interface SourcesMerge {
  id: string;
  sources: string[];
}

const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * What to write: for each followed project (`found`: its id → the sources its
 * profile names; absent when project-context could not be read or did not list
 * it, which leaves the row alone) a merge when the row exists and its `sources`
 * differ (an absent field counts as none, so an empty list is written once).
 * A project with no row yet is skipped (ensureProjectRows creates it first).
 * The sources depend on what each Mac has installed, and the row is shared: only
 * the project's master device (`masterOf`) changes it, so two Macs that differ
 * don't rewrite it back and forth. Any Mac may fill a row that has none yet, or
 * write where the project names no master device.
 */
export function sourcesToPublish(
  rows: Pick<ProjectDoc, 'uid' | 'sources'>[],
  found: Map<string, string[]>,
  self: string,
  masterOf: (projectId: string) => string | null | undefined,
): SourcesMerge[] {
  const out: SourcesMerge[] = [];
  for (const row of rows) {
    const next = found.get(row.uid);
    if (!next) continue;
    const sorted = [...new Set(next)].sort();
    const cur = row.sources === undefined ? undefined : [...row.sources].sort();
    const master = masterOf(row.uid);
    if (cur !== undefined && master && master !== self) continue;
    if (cur === undefined ? true : !same(cur, sorted)) out.push({ id: row.uid, sources: sorted });
  }
  return out;
}

/**
 * `devices/<self>.projectPlugins` as this Mac's switched-on lists are found: each list de-duplicated and
 * sorted, projects in id order, and `sig` (a stable text) to compare with what was last written. A Mac
 * writes only when its own map changed, and the map lives on its own device record, so Macs that differ
 * never overwrite each other.
 */
export function projectPluginsMap(found: Map<string, string[]>): { map: Record<string, string[]>; sig: string } {
  const map: Record<string, string[]> = {};
  for (const id of [...found.keys()].sort()) map[id] = [...new Set(found.get(id)!)].sort();
  return { map, sig: JSON.stringify(map) };
}
