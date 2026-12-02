// lib/auto-find.ts — which state.yaml `keel-board auto` acts on: the live copy of a unit in
// a worktree (docs/auto-mode-plan.md). Every worktree carries the whole workflow/ folder, so
// a unit's copy in another unit's worktree is stale; the live one is the copy whose
// `worktree_dir` is the worktree it lies in (the file the daemon ingests for the card).
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { expandTilde } from './paths.js';

export interface StateCandidate {
  path: string;
  /** The unit's folder name (a ticket's lower-case id, a unit id, a project slug). */
  folder: string;
  /** Its identifier from the file (`ticket.identifier`, `unit.identifier`), else the folder. */
  identifier: string;
  /** `worktree_dir`, expanded and resolved; null when none. */
  worktree: string | null;
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

const dirs = (p: string): string[] => {
  try {
    return readdirSync(p).filter((n) => !n.startsWith('.') && statSync(join(p, n)).isDirectory());
  } catch {
    return [];
  }
};

/** Every `workflow/<user>/…/<unit>/state.yaml` under `root` (a ticket or unit folder under tickets/ or units/, or a project's own). */
export function stateFilesUnder(root: string): StateCandidate[] {
  const out: StateCandidate[] = [];
  const add = (folderPath: string, folder: string): boolean => {
    const path = join(folderPath, 'state.yaml');
    let doc: Record<string, unknown> | null = null;
    try {
      doc = parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
    } catch {
      return false;
    }
    if (typeof doc !== 'object' || doc === null) return false;
    const entity = (doc.ticket ?? doc.unit ?? doc.project) as Record<string, unknown> | undefined;
    const id = typeof entity?.identifier === 'string' && entity.identifier ? entity.identifier : folder;
    const wd = typeof doc.worktree_dir === 'string' && doc.worktree_dir.trim() ? real(expandTilde(doc.worktree_dir.trim())) : null;
    out.push({ path, folder, identifier: id, worktree: wd });
    return true;
  };
  const wf = join(root, 'workflow');
  for (const user of dirs(wf)) {
    for (const a of dirs(join(wf, user))) {
      if (add(join(wf, user, a), a)) continue;
      for (const b of dirs(join(wf, user, a))) add(join(wf, user, a, b), b);
    }
  }
  return out;
}

export type FindResult = { ok: true; path: string; identifier: string } | { ok: false; error: string };

const sameUnit = (c: StateCandidate, unit: string): boolean => {
  const u = unit.toLowerCase();
  return c.folder.toLowerCase() === u || c.identifier.toLowerCase() === u;
};

/**
 * The live state.yaml: among the copies found in `roots` (the current worktree first, then the
 * project's other worktrees), the one whose `worktree_dir` is the worktree holding it. With a
 * `unit`, that unit's; without, the one whose worktree is `here`.
 */
export function findLiveState(roots: readonly string[], here: string, unit?: string): FindResult {
  const seen = new Set<string>();
  const live: StateCandidate[] = [];
  for (const raw of roots) {
    const root = real(raw);
    if (seen.has(root)) continue;
    seen.add(root);
    for (const c of stateFilesUnder(root)) if (c.worktree === root) live.push(c);
  }
  const hereReal = real(here);
  if (unit) {
    const mine = live.filter((c) => sameUnit(c, unit));
    if (mine.length === 1) return { ok: true, path: mine[0].path, identifier: mine[0].identifier };
    if (mine.length > 1) {
      const inHere = mine.find((c) => c.worktree === hereReal);
      if (inHere) return { ok: true, path: inHere.path, identifier: inHere.identifier };
      return { ok: false, error: `${unit} has live copies in several worktrees: ${mine.map((c) => c.worktree).join(', ')}` };
    }
    return { ok: false, error: `no live state.yaml for ${unit} in this project's worktrees (a unit has one once its worktree exists; a unit on another device is changed there)` };
  }
  const here1 = live.filter((c) => c.worktree === hereReal);
  if (here1.length === 1) return { ok: true, path: here1[0].path, identifier: here1[0].identifier };
  if (here1.length > 1) return { ok: false, error: `several units claim this worktree (${here1.map((c) => c.identifier).join(', ')}): name one with --unit` };
  return { ok: false, error: 'no unit has this folder as its worktree: run it in a unit’s worktree, or name the unit with --unit' };
}
