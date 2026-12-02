// lib/auto-state.ts — auto-mode in a unit's state.yaml (docs/auto-mode-plan.md).
//
// `auto: { on, since, by }` sits at the top level of the card's live state.yaml (the
// worktree copy, the path the daemon ingests for it). This is the one writer the
// keel-board parts share: the `auto` device command (`by` = who asked) and the board's
// switch on this device's card (`by: board`, through auto-cli.ts). It edits through the
// `yaml` package's Document API, so comments and the `# yaml-language-server: $schema=`
// line stay, and writes a temp file next to it and renames it over the file.
//
// Turning auto on also lets the ticket's agent commit and push without a prompt: the
// `git commit` / `git push` Bash rules in the worktree's `.claude/settings.local.json`
// `permissions.ask` are removed (the exact strings are kept in `auto.lifted_ask`), and
// turning it off puts them back. Every other key of that JSON stays as it was.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { isMap, isScalar, isSeq, parseDocument, Scalar } from 'yaml';
import { expandTilde } from './paths.js';

export interface AutoBlock {
  on: boolean;
  /** ISO 8601: when auto-mode was last turned on or off. */
  since: string;
  /** Who: `you`, `keel-start-ticket`, `board`, or a peer name. */
  by: string;
  /** The `permissions.ask` rules removed from the worktree's settings.local.json while auto is on; put back when it goes off. */
  lifted_ask?: string[];
}

/** An ask rule for `git commit` or `git push`: `Bash(git commit:*)`, `Bash(git commit *)`, or the bare `Bash(git commit)`. */
const GIT_ASK_RULE = /^Bash\(git (?:commit|push)(?::\*| \*)?\)$/;
export const isGitAskRule = (rule: unknown): rule is string => typeof rule === 'string' && GIT_ASK_RULE.test(rule);

/** Why `path` is not the state.yaml of `unit`, or null: a `state.yaml` in `workflow/<user>/<tickets|units|…>/<unit>/`. */
export function statePathProblem(path: unknown, unit: string): string | null {
  if (typeof path !== 'string' || !isAbsolute(path)) return 'the state.yaml path must be absolute';
  if (basename(path) !== 'state.yaml') return 'not a state.yaml';
  if (!path.includes(`${sep}workflow${sep}`)) return 'not inside a workflow folder';
  if (basename(dirname(path)).toLowerCase() !== unit.toLowerCase()) return `its folder is not ${unit}'s`;
  if (!existsSync(path)) return 'no such file';
  return null;
}

/** `by` as stored: plain text, at most 64 characters. */
export function cleanBy(by: unknown): string {
  return typeof by === 'string' ? by.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 64) : '';
}


/**
 * The worktree whose settings.local.json auto-mode changes: the state.yaml's `worktree_dir`
 * (`~` expanded) when that folder exists, else the folder above `/workflow/` in the path.
 */
export function worktreeOfState(path: string, worktreeDir: unknown): string | null {
  if (typeof worktreeDir === 'string' && worktreeDir.trim()) {
    const dir = expandTilde(worktreeDir.trim());
    try {
      if (isAbsolute(dir) && statSync(dir).isDirectory()) return dir;
    } catch {
      /* gone: fall back */
    }
  }
  const i = path.lastIndexOf(`${sep}workflow${sep}`);
  return i > 0 ? path.slice(0, i) : null;
}

export const settingsLocalPath = (worktree: string): string => join(worktree, '.claude', 'settings.local.json');

interface SettingsFile {
  path: string;
  /** The file's text, or null when it does not exist. */
  text: string | null;
  json: Record<string, unknown>;
}

function readSettings(worktree: string): SettingsFile {
  const path = settingsLocalPath(worktree);
  if (!existsSync(path)) return { path, text: null, json: {} };
  const text = readFileSync(path, 'utf8');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Error(`${path} does not parse: ${(e as Error).message}`);
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) throw new Error(`${path} is not a JSON object`);
  return { path, text, json: json as Record<string, unknown> };
}

/** The file's text for `json`: the original's indent (2 spaces when unknown) and trailing newline. */
function settingsText(json: Record<string, unknown>, original: string | null): string {
  const indent = original?.match(/^\n?([ \t]+)"/m)?.[1] ?? '  ';
  const end = original === null || original.endsWith('\n') ? '\n' : '';
  return `${JSON.stringify(json, null, indent)}${end}`;
}

function replaceFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* not written */
    }
    throw e;
  }
}

/** `permissions.ask` of the parsed settings, or [] (a value that is not a list of strings counts as none). */
function askRules(json: Record<string, unknown>): string[] {
  const perms = json.permissions;
  const ask = typeof perms === 'object' && perms !== null ? (perms as Record<string, unknown>).ask : undefined;
  return Array.isArray(ask) ? ask.filter((r): r is string => typeof r === 'string') : [];
}

/** Auto on: the git commit / push ask rules out of the settings. `lifted`: the exact strings removed, `text`: the new file text (null: nothing changes). */
export function liftGitAsk(s: SettingsFile): { lifted: string[]; text: string | null } {
  const perms = s.json.permissions;
  if (typeof perms !== 'object' || perms === null || !Array.isArray((perms as Record<string, unknown>).ask)) return { lifted: [], text: null };
  const ask = (perms as { ask: unknown[] }).ask;
  const lifted = ask.filter(isGitAskRule);
  if (!lifted.length) return { lifted, text: null };
  (perms as { ask: unknown[] }).ask = ask.filter((r) => !isGitAskRule(r));
  return { lifted, text: settingsText(s.json, s.text) };
}

/** Auto off: `rules` back into `permissions.ask`, those already there left out (never twice); null when nothing is missing. */
export function restoreGitAsk(s: SettingsFile, rules: readonly string[]): string | null {
  const have = new Set(askRules(s.json));
  const missing = [...new Set(rules)].filter((r) => !have.has(r));
  if (!missing.length) return null;
  const perms = (typeof s.json.permissions === 'object' && s.json.permissions !== null && !Array.isArray(s.json.permissions) ? s.json.permissions : {}) as Record<string, unknown>;
  perms.ask = [...(Array.isArray(perms.ask) ? perms.ask : []), ...missing];
  s.json.permissions = perms;
  return settingsText(s.json, s.text);
}

/** `auto.lifted_ask` of a state.yaml: the strings recorded as removed. */
function liftedOf(cur: unknown): string[] {
  if (!isMap(cur)) return [];
  const l = cur.get('lifted_ask', true);
  return isSeq(l) ? l.items.map((i) => (isScalar(i) ? i.value : i)).filter((r): r is string => typeof r === 'string') : [];
}

/**
 * Set `auto` in the file to `{ on, since: now, by }`. Already that value: nothing is
 * written (`changed: false`, the existing block returned). Throws when the file
 * can't be read or parsed, or is not a mapping.
 */
export function writeAuto(path: string, opts: { on: boolean; by: string; now?: Date }): { changed: boolean; auto: AutoBlock; settings: { path: string; lifted: string[]; restored: string[] } } {
  const by = cleanBy(opts.by);
  if (!by) throw new Error('auto: by is required');
  const original = readFileSync(path, 'utf8');
  const doc = parseDocument(original);
  if (doc.errors.length) throw new Error(`${path} does not parse: ${doc.errors[0].message}`);
  if (!isMap(doc.contents)) throw new Error(`${path} is not a YAML mapping`);
  const cur = doc.get('auto', true) as unknown;
  const curOn = isMap(cur) ? cur.get('on') : undefined;
  const wt = worktreeOfState(path, doc.get('worktree_dir'));
  const noSettings = { path: wt ? settingsLocalPath(wt) : '', lifted: [] as string[], restored: [] as string[] };
  if (curOn === opts.on) {
    const since = isMap(cur) ? cur.get('since') : null;
    const curBy = isMap(cur) ? cur.get('by') : null;
    const lifted = liftedOf(cur);
    return { changed: false, auto: { on: opts.on, since: typeof since === 'string' ? since : '', by: typeof curBy === 'string' ? curBy : '', ...(lifted.length ? { lifted_ask: lifted } : {}) }, settings: noSettings };
  }

  // The settings first (a broken file stops it before auto changes); put back if the state.yaml write fails.
  let lifted: string[] = [];
  let restored: string[] = [];
  let settingsBefore: SettingsFile | null = null;
  let settingsNew: string | null = null;
  if (wt) {
    settingsBefore = readSettings(wt);
    if (opts.on) {
      const lift = liftGitAsk(readSettings(wt));
      lifted = lift.lifted;
      settingsNew = lift.text;
    } else {
      const rules = liftedOf(cur);
      if (rules.length) {
        const have = new Set(askRules(settingsBefore.json));
        restored = [...new Set(rules)].filter((r) => !have.has(r));
        settingsNew = restoreGitAsk(readSettings(wt), rules);
      }
    }
  }
  if (settingsNew !== null && settingsBefore) replaceFile(settingsBefore.path, settingsNew);

  const auto: AutoBlock = { on: opts.on, since: (opts.now ?? new Date()).toISOString(), by, ...(opts.on && lifted.length ? { lifted_ask: lifted } : {}) };
  const since = new Scalar(auto.since);
  since.type = 'QUOTE_DOUBLE'; // a string, not a timestamp, for any reader
  doc.set('auto', doc.createNode({ on: auto.on, since, by: auto.by, ...(auto.lifted_ask ? { lifted_ask: auto.lifted_ask } : {}) }));
  try {
    replaceFile(path, doc.toString());
  } catch (e) {
    if (settingsNew !== null && settingsBefore) {
      try {
        if (settingsBefore.text === null) unlinkSync(settingsBefore.path);
        else replaceFile(settingsBefore.path, settingsBefore.text);
      } catch {
        /* best effort */
      }
    }
    throw e;
  }
  return { changed: true, auto, settings: { path: settingsBefore?.path ?? noSettings.path, lifted, restored } };
}

/** The `auto` block of a state.yaml (off, with no since/by, when it has none). */
export function readAuto(path: string): AutoBlock {
  const doc = parseDocument(readFileSync(path, 'utf8'));
  if (doc.errors.length) throw new Error(`${path} does not parse: ${doc.errors[0].message}`);
  const cur = doc.get('auto', true) as unknown;
  if (!isMap(cur)) return { on: false, since: '', by: '' };
  const since = cur.get('since');
  const by = cur.get('by');
  const lifted = liftedOf(cur);
  return { on: cur.get('on') === true, since: typeof since === 'string' ? since : '', by: typeof by === 'string' ? by : '', ...(lifted.length ? { lifted_ask: lifted } : {}) };
}

/** One line for a writer's outcome: what changed, and the rules lifted or put back. */
export function autoMessage(unit: string, on: boolean, r: ReturnType<typeof writeAuto>): string {
  if (!r.changed) return `auto-mode already ${on ? 'on' : 'off'} for ${unit}`;
  const rules = r.settings.lifted.length
    ? ` (git commit / push ask rules lifted: ${r.settings.lifted.length})`
    : r.settings.restored.length
      ? ` (ask rules put back: ${r.settings.restored.length})`
      : '';
  return `auto-mode ${on ? 'on' : 'off'} for ${unit}${rules}`;
}
