// lib/plugin-status.ts — this Mac's plugin status for Settings → Plugins on every Mac's board
// (`devices/<self>.pluginStatus`): what `keel setup sync --status` answered, checked, shortened and
// without anything that signs in somewhere. For display only: no Mac decides an install from it.
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One app's side of a plugin. `state`: keel's lib/plugin-status.ts PluginState (a newer keel may know more). */
export interface PluginCell {
  state: string;
  version?: string;
  why?: string;
  fix?: string;
}
export interface PluginStatusRow {
  key: string;
  claude?: PluginCell;
  codex?: PluginCell;
}
/** A plugin or program that isn't Keel's (keel's lib/external.ts ExternalRow); `required`: Keel asks for it. */
export interface ExternalStatusRow extends PluginStatusRow {
  title?: string;
  required?: boolean;
  updates?: boolean;
}
export interface ProjectPluginStatus {
  /** The shared list is the one applied on this Mac; null: the project has no list. */
  applied: boolean | null;
  problem?: { why: string; fix?: string; nextTryAt?: number };
  plugins: PluginStatusRow[];
  /** Absent: an older keel. */
  external?: ExternalStatusRow[];
}
/** `devices/<id>.pluginStatus`. */
export interface PluginStatusDoc {
  /** When it last changed (it is written only then). */
  at: string;
  apps: string[];
  codex?: string;
  /** The last look failed: the rest is from before it. */
  error?: string;
  /** The projects with a checkout on this Mac, by id. */
  projects: Record<string, ProjectPluginStatus>;
  /** Setup steps of Keel's optional plugins, done on this Mac or not, by the step's `check`: yes or no only. Absent: an older keel. */
  setup?: Record<string, boolean>;
}

const MAX_TEXT = 240;
const MAX_ROWS = 80;
/** One short line that may leave this Mac: no credentials, the home folder as `~`. */
export function safeLine(v: unknown, home = homedir()): string | undefined {
  if (typeof v !== 'string') return undefined;
  const line = v
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1')
    .replace(/\b([\w-]*(?:token|secret|password|passwd|api[_-]?key)[\w-]*)(\s*[=:]\s*)[^\s"',;]+/gi, '$1$2…')
    .replace(/\b(Bearer|Basic)\s+\S+/gi, '$1 …')
    .replace(/\b(gh[pousr]_|github_pat_|glpat-|sk-|xox[a-z]-|lin_api_|AKIA|ya29\.|eyJ)[\w.~+/=-]{8,}/g, '…')
    .replace(/\bnpm_[A-Za-z0-9]{20,}/g, '…')
    // Inside double quotes a shell expands $HOME, not ~: a fix is there to be pasted.
    .split(`"${home}`)
    .join('"$HOME')
    .split(home)
    .join('~');
  if (!line) return undefined;
  return line.length > MAX_TEXT ? `${line.slice(0, MAX_TEXT - 1)}…` : line;
}

function cell(v: unknown, home: string): PluginCell | undefined {
  if (!isObj(v) || typeof v.state !== 'string') return undefined;
  const version = typeof v.version === 'string' ? v.version.slice(0, 40) : undefined;
  const why = safeLine(v.why, home);
  const fix = safeLine(v.fix, home);
  return { state: v.state.slice(0, 20), ...(version ? { version } : {}), ...(why ? { why } : {}), ...(fix ? { fix } : {}) };
}

function row(r: unknown, home: string): PluginStatusRow[] {
  if (!isObj(r) || typeof r.key !== 'string') return [];
  const claude = cell(r.claude, home);
  const codex = cell(r.codex, home);
  return [{ key: r.key.slice(0, 120), ...(claude ? { claude } : {}), ...(codex ? { codex } : {}) }];
}

/** keel's answer (its last JSON line with `apps`) as the store keeps it, without `at`; null when there is none. */
export function parsePluginStatus(output: string, home = homedir()): Omit<PluginStatusDoc, 'at'> | null {
  for (const line of output.trim().split('\n').reverse()) {
    let j: unknown;
    try {
      j = JSON.parse(line);
    } catch {
      continue; // a line for a person
    }
    if (!isObj(j) || !Array.isArray(j.apps) || !Array.isArray(j.projects)) continue;
    const projects: Record<string, ProjectPluginStatus> = {};
    for (const p of j.projects) {
      if (!isObj(p) || typeof p.id !== 'string' || !p.id || !Array.isArray(p.plugins)) continue;
      const why = isObj(p.problem) ? safeLine(p.problem.why, home) : undefined;
      const fix = isObj(p.problem) ? safeLine(p.problem.fix, home) : undefined;
      const next = isObj(p.problem) && typeof p.problem.nextTryAt === 'number' ? p.problem.nextTryAt : undefined;
      projects[p.id] = {
        applied: typeof p.applied === 'boolean' ? p.applied : null,
        ...(why ? { problem: { why, ...(fix ? { fix } : {}), ...(next ? { nextTryAt: next } : {}) } } : {}),
        plugins: p.plugins.slice(0, MAX_ROWS).flatMap((r) => row(r, home)),
        ...(Array.isArray(p.external)
          ? {
              external: (p.external as Json[]).slice(0, MAX_ROWS).flatMap((r) =>
                row(r, home).map((x) => ({ ...x, ...(typeof r.title === 'string' ? { title: r.title.slice(0, 60) } : {}), ...(r.required === true ? { required: true } : {}), ...(r.updates === false ? { updates: false } : {}) })),
              ),
            }
          : {}),
      };
    }
    return { apps: j.apps.filter((a): a is string => typeof a === 'string'), ...(typeof j.codex === 'string' ? { codex: j.codex } : {}), projects, ...(isObj(j.setup) ? { setup: Object.fromEntries(Object.entries(j.setup).filter(([k, v]) => k.length <= 120 && typeof v === 'boolean').slice(0, MAX_ROWS)) as Record<string, boolean> } : {}) };
  }
  return null;
}

const mark = (p: string): string => {
  try {
    const s = statSync(p);
    return `${p}:${s.mtimeMs}:${s.size}`;
  } catch {
    return `${p}:-`;
  }
};
const under = (dir: string): string[] => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
  } catch {
    return [];
  }
};
/**
 * The files a status is read from, as one text: while it is the same nobody needs to ask again (asking
 * starts Codex for its hooks). File stats only. Codex notes an approved hook in its config.toml; a
 * plugin's folder in its cache changes with the version it holds.
 */
export function statusFilesSig(o: { claudeDir: string; codexDir: string; configDir: string; attempts: string; roots: readonly string[]; bins?: readonly string[] }): string {
  return [
    join(o.claudeDir, 'plugins', 'installed_plugins.json'),
    join(o.claudeDir, 'settings.json'),
    join(o.configDir, 'projects.json'),
    join(o.configDir, 'apps.json'),
    o.attempts,
    join(dirname(o.attempts), 'external.json'),
    join(o.codexDir, 'config.toml'),
    join(o.codexDir, 'hooks.json'),
    ...under(join(o.codexDir, 'plugins', 'cache')).flatMap(under).sort(),
    // A tool or command put in or taken out; a token saved shows at the next full look.
    ...(o.bins ?? [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']),
    join(o.codexDir, 'rules'),
    ...o.roots.flatMap((r) => [join(r, '.claude', 'settings.json'), join(r, '.claude', 'settings.local.json')]),
  ]
    .map(mark)
    .join('\n');
}
