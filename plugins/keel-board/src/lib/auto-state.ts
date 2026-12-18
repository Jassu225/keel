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
import { isMap, parseDocument, Scalar } from 'yaml';

export interface AutoBlock {
  on: boolean;
  /** ISO 8601: when auto-mode was last turned on or off. */
  since: string;
  /** Who: `you`, `keel-start-ticket`, `board`, or a peer name. */
  by: string;
}

/** Why auto-mode can't be turned on for a ticket of this `app` (state.yaml's top-level agent), or null. Twin of web/lib/agents.ts. */
export function autoRefusal(app: unknown): string | null {
  return app === 'codex' ? "Auto-mode isn't available for a Codex ticket yet." : null;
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
 * whose `app` is `codex` (turning it off always works). This is the one place `auto`
 * is written, so `keel-board auto`, the board's switch and the `auto` command all refuse here.
 */
export function writeAuto(path: string, opts: { on: boolean; by: string; now?: Date }): { changed: boolean; auto: AutoBlock } {
  const by = cleanBy(opts.by);
  if (!by) throw new Error('auto: by is required');
  const doc = parseDocument(readFileSync(path, 'utf8'));
  if (doc.errors.length) throw new Error(`${path} does not parse: ${doc.errors[0].message}`);
  if (!isMap(doc.contents)) throw new Error(`${path} is not a YAML mapping`);
  if (opts.on) {
    const refused = autoRefusal(doc.get('app'));
    if (refused) throw new Error(refused);
  }
  const cur = doc.get('auto', true) as unknown;
  if (isMap(cur) && cur.get('on') === opts.on) {
    const since = cur.get('since');
    const curBy = cur.get('by');
    return { changed: false, auto: { on: opts.on, since: typeof since === 'string' ? since : '', by: typeof curBy === 'string' ? curBy : '' } };
  }
  const auto: AutoBlock = { on: opts.on, since: (opts.now ?? new Date()).toISOString(), by };
  const since = new Scalar(auto.since);
  since.type = 'QUOTE_DOUBLE'; // a string, not a timestamp, for any reader
  doc.set('auto', doc.createNode({ on: auto.on, since, by: auto.by }));
  replaceFile(path, doc.toString());
  return { changed: true, auto };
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
