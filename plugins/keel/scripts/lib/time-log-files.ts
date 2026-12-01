/**
 * Where the time logs are (docs/ks-flow-multi-project-spec.md, D9).
 *
 * time-log.sh writes `<dir>/<project id>/<unit>.jsonl`, where <dir> is
 * KEEL_TIME_DIR, else ~/.claude/keel-time. A log from before projects sits at
 * `<dir>/<unit>.jsonl` until time-log.sh moves it into its project's folder the
 * first time it writes for that unit, so readers (`keel-time`) look in the
 * project's folder first and then at the old name. Pure file lookups, no
 * registry: callers pass the project id.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import * as path from 'path';

export function timeLogDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.KEEL_TIME_DIR || path.join(env.HOME || homedir(), '.claude', 'keel-time');
}

/** The rule time-log.sh and keel-board's safeId() apply to a file name. */
export function safeId(identifier: string): string {
  return identifier.replace(/[^A-Za-z0-9._-]/g, '_');
}

export function projectLogFile(dir: string, projectId: string, unit: string): string {
  return path.join(dir, projectId, `${safeId(unit)}.jsonl`);
}

export function oldLogFile(dir: string, unit: string): string {
  return path.join(dir, `${safeId(unit)}.jsonl`);
}

/** One log file found on disk. `projectId` is null for a log from before projects (a file directly in the folder). */
export interface LogEntry {
  projectId: string | null;
  /** The file's unit name (object-name safe, as written). */
  unit: string;
  file: string;
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Every project folder under `dir` (a folder that does not start with a dot: `.sessions` is the hook's cache). */
function projectFolders(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name);
}

/** Every log: each project folder's files, then the old files at the root. */
export function listLogs(dir: string): LogEntry[] {
  const out: LogEntry[] = [];
  for (const projectId of projectFolders(dir)) {
    for (const f of readdirSync(path.join(dir, projectId))) {
      if (f.endsWith('.jsonl')) out.push({ projectId, unit: f.slice(0, -'.jsonl'.length), file: path.join(dir, projectId, f) });
    }
  }
  if (existsSync(dir)) {
    for (const f of readdirSync(dir)) {
      if (f.endsWith('.jsonl') && isFile(path.join(dir, f))) out.push({ projectId: null, unit: f.slice(0, -'.jsonl'.length), file: path.join(dir, f) });
    }
  }
  return out;
}

export type LogLookup =
  | { kind: 'found'; entry: LogEntry }
  | { kind: 'none' }
  /** The unit has a log in more than one project folder (or one there and an old one) and nothing said which. */
  | { kind: 'ambiguous'; entries: LogEntry[] };

/**
 * The log of `unit`. With the cwd's project id: its folder, else the old file
 * (a log from before projects, which time-log.sh would move there), else the
 * same search as with no project. With none, or when that project has none:
 * every project folder that has one and the old file; one match is the answer,
 * several are ambiguous.
 */
export function findLog(dir: string, unit: string, projectId: string | null): LogLookup {
  const safe = safeId(unit);
  if (projectId) {
    const own = projectLogFile(dir, projectId, unit);
    if (isFile(own)) return { kind: 'found', entry: { projectId, unit: safe, file: own } };
    const old = oldLogFile(dir, unit);
    if (isFile(old)) return { kind: 'found', entry: { projectId: null, unit: safe, file: old } };
  }
  const matches = listLogs(dir).filter((e) => e.unit === safe && e.projectId !== projectId);
  if (matches.length === 0) return { kind: 'none' };
  if (matches.length > 1) return { kind: 'ambiguous', entries: matches };
  return { kind: 'found', entry: matches[0] };
}

export interface MoveResult {
  /** renamed: the whole folder moved; merged: file by file; none: there was nothing to move. */
  how: 'renamed' | 'merged' | 'none';
  moved: string[];
  /** Files left in the old folder because the new one already had that name. */
  kept: string[];
}

/**
 * `keel-project reid`: the project's logs follow its new id. The old folder is
 * renamed when the new one does not exist; otherwise its files are moved one by
 * one, never over a file already there (those stay in the old folder, which is
 * removed only once empty).
 */
export function moveProjectLogs(dir: string, oldId: string, newId: string): MoveResult {
  const from = path.join(dir, oldId);
  const to = path.join(dir, newId);
  if (oldId === newId || !existsSync(from)) return { how: 'none', moved: [], kept: [] };
  if (!existsSync(to)) {
    renameSync(from, to);
    return { how: 'renamed', moved: readdirSync(to), kept: [] };
  }
  const moved: string[] = [];
  const kept: string[] = [];
  for (const f of readdirSync(from)) {
    const target = path.join(to, f);
    if (existsSync(target)) {
      kept.push(f);
      continue;
    }
    mkdirSync(to, { recursive: true });
    renameSync(path.join(from, f), target);
    moved.push(f);
  }
  if (kept.length === 0) {
    try {
      rmdirSync(from);
    } catch {
      /* not empty: leave it */
    }
  }
  return { how: 'merged', moved, kept };
}

/**
 * `keel-project reid`: time-log.sh's per-session cache (`<dir>/.sessions/<session>`,
 * one line: unit, state.yaml path, project id, TAB-separated) names the project
 * by its id. A line whose project is `oldId` gets `newId`, so a session already
 * running keeps writing under the new folder. Other lines and files are left
 * as they are. Returns how many files changed.
 */
export function renameSessionCache(dir: string, oldId: string, newId: string): number {
  const cache = path.join(dir, '.sessions');
  if (oldId === newId || !existsSync(cache)) return 0;
  let changed = 0;
  for (const name of readdirSync(cache)) {
    const file = path.join(cache, name);
    if (!isFile(file)) continue;
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    let touched = false;
    const lines = text.split('\n').map((line) => {
      const cols = line.split('\t');
      if (cols.length >= 3 && cols[2] === oldId) {
        cols[2] = newId;
        touched = true;
        return cols.join('\t');
      }
      return line;
    });
    if (!touched) continue;
    // A temp file and a rename: time-log.sh never reads half a line.
    const tmp = `${file}.tmp.${process.pid}`;
    writeFileSync(tmp, lines.join('\n'));
    renameSync(tmp, file);
    changed++;
  }
  return changed;
}
