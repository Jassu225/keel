// lib/auto-state.ts — auto-mode in a unit's state.yaml (docs/auto-mode-plan.md).
//
// `auto: { on, since, by }` sits at the top level of the card's live state.yaml (the
// worktree copy, the path the daemon ingests for it). This is the one writer the
// keel-board parts share: the `auto` device command (`by` = who asked) and the board's
// switch on this device's card (`by: board`, through auto-cli.ts). It edits through the
// `yaml` package's Document API, so comments and the `# yaml-language-server: $schema=`
// line stay, and writes a temp file next to it and renames it over the file.
//
// Auto-mode changes no permission settings: Claude Code applies the main checkout's
// .claude/settings.local.json to every worktree, so a worktree's own copy can't lift
// an ask rule. (The `lifted_ask` this writer used to keep is gone: an old state.yaml's
// is dropped at its next auto change.)
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { isMap, isScalar, parseDocument, Scalar } from 'yaml';
import { dirOfState, keelAutoReady, keelAutoReadyAsync, type AutoReadyCheck, type AutoReadyCheckAsync } from './auto-ready.js';

export interface AutoBlock {
  on: boolean;
  /** ISO 8601: when auto-mode was last turned on or off. */
  since: string;
  /** Who: `you`, `keel-start-ticket`, `board`, or a peer name. */
  by: string;
}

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

/** A ticket's `app` that is not Claude Code. */
const isOtherApp = (app: unknown): app is string => typeof app === 'string' && app !== '' && app !== 'claude';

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

/**
 * Set `auto` in the file to `{ on, since: now, by }`. Already that value: nothing is
 * written (`changed: false`, the existing block returned). Throws when the file
 * can't be read or parsed, or is not a mapping, and for turning it ON in a ticket
 * whose `app` is not Claude Code, unless `keel auto-ready` says its session can reach the master
 * (`ready`, injectable; a Claude Code ticket, one with no `app`, never runs it,
 * so its switch works beside an older keel; turning it off always works). This is the one place
 * `auto` is written, so `keel board auto`, the board's switch and the `auto` command all refuse here.
 */
export function writeAuto(path: string, opts: { on: boolean; by: string; now?: Date; ready?: AutoReadyCheck }): { changed: boolean; auto: AutoBlock } {
  const by = cleanBy(opts.by);
  if (!by) throw new Error('auto: by is required');
  const doc = parseDocument(readFileSync(path, 'utf8'));
  if (doc.errors.length) throw new Error(`${path} does not parse: ${doc.errors[0].message}`);
  if (!isMap(doc.contents)) throw new Error(`${path} is not a YAML mapping`);
  const cur = doc.get('auto', true) as unknown;
  if (isMap(cur) && cur.get('on') === opts.on) {
    const since = cur.get('since');
    const curBy = cur.get('by');
    return { changed: false, auto: { on: opts.on, since: typeof since === 'string' ? since : '', by: typeof curBy === 'string' ? curBy : '' } };
  }
  if (opts.on) {
    const app = doc.get('app');
    // Any other agent is checked (keel auto-ready refuses one it doesn't know); an absent `app` is Claude Code.
    if (isOtherApp(app)) {
      const dir = dirOfState(path);
      const r = dir ? (opts.ready ?? keelAutoReady)(dir, app) : { ok: false as const, reason: `can't find the checkout of ${path}` };
      if (!r.ok) throw new Error(r.reason);
    }
  }
  const auto: AutoBlock = { on: opts.on, since: (opts.now ?? new Date()).toISOString(), by };
  const since = new Scalar(auto.since);
  since.type = 'QUOTE_DOUBLE'; // a string, not a timestamp, for any reader
  doc.set('auto', doc.createNode({ on: auto.on, since, by: auto.by }));
  // `phases` stays the last key: an agent appends the next phase to the end of the file.
  const keys = doc.contents.items;
  const at = keys.findIndex((p) => (isScalar(p.key) ? p.key.value : p.key) === 'phases');
  if (at >= 0) keys.push(...keys.splice(at, 1));
  replaceFile(path, doc.toString());
  return { changed: true, auto };
}

/**
 * What turning auto-mode `on` here has to have checked first: `{ dir, app }` of a ticket that is not a Claude Code one and
 * is not already on (`dir` null when its checkout can't be found); null when nothing needs checking.
 */
function readyNeeded(path: string, on: boolean): { dir: string | null; app: string } | null {
  if (!on) return null;
  const doc = parseDocument(readFileSync(path, 'utf8'));
  if (doc.errors.length || !isMap(doc.contents)) return null; // writeAuto says what is wrong
  const cur = doc.get('auto', true) as unknown;
  if (isMap(cur) && cur.get('on') === true) return null;
  const app = doc.get('app');
  return isOtherApp(app) ? { dir: dirOfState(path), app } : null;
}

/**
 * writeAuto for the daemon: the `keel auto-ready` check of a non-Claude ticket runs as a child process the
 * event loop does not wait for (it can take seconds, 30 at most), then the file is written as writeAuto does.
 */
export async function writeAutoAsync(path: string, opts: { on: boolean; by: string; now?: Date; ready?: AutoReadyCheckAsync }): Promise<{ changed: boolean; auto: AutoBlock }> {
  const need = readyNeeded(path, opts.on);
  if (need) {
    const r = need.dir ? await (opts.ready ?? keelAutoReadyAsync)(need.dir, need.app) : { ok: false as const, reason: `can't find the checkout of ${path}` };
    if (!r.ok) throw new Error(r.reason);
  }
  // Read again now: the check took a while. It has passed, so the write itself runs no check.
  return writeAuto(path, { on: opts.on, by: opts.by, now: opts.now, ready: () => ({ ok: true }) });
}

/** The `auto` block of a state.yaml (off, with no since/by, when it has none). */
export function readAuto(path: string): AutoBlock {
  const doc = parseDocument(readFileSync(path, 'utf8'));
  if (doc.errors.length) throw new Error(`${path} does not parse: ${doc.errors[0].message}`);
  const cur = doc.get('auto', true) as unknown;
  if (!isMap(cur)) return { on: false, since: '', by: '' };
  const since = cur.get('since');
  const by = cur.get('by');
  return { on: cur.get('on') === true, since: typeof since === 'string' ? since : '', by: typeof by === 'string' ? by : '' };
}

/** One line for a writer's outcome. */
export function autoMessage(unit: string, on: boolean, r: ReturnType<typeof writeAuto>): string {
  return r.changed ? `auto-mode ${on ? 'on' : 'off'} for ${unit}` : `auto-mode already ${on ? 'on' : 'off'} for ${unit}`;
}
