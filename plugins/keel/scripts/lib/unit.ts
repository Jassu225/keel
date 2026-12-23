/**
 * A unit of work that does not come from a tracker: a backlog entry or the
 * user's own words (docs/multi-project-design.md, section 2b). `keel start` makes
 * one: it names the unit, writes its state.yaml and makes its worktree.
 *
 * A unit's state.yaml has a top-level `unit:` block where a Linear ticket's has
 * `ticket:`. Its three shared fields carry the same names (`identifier`,
 * `name`, `url`), so every reader of a ticket's file reads a unit's with one
 * more block name: scripts/workflow-unit, hooks/statusline/workflow.ts,
 * hooks/project/info.ts. keel-board reads a file with neither `ticket:` nor
 * `project:` by its folder name, which is the unit's id. A ticket's file is
 * not changed in any way.
 *
 * The two sources built into the plugin:
 *   backlog   a markdown file in the repository (default docs/backlog.md). An
 *             entry is a top-level list item whose bold lead sentence is its
 *             title; the entry is removed when the work ships.
 *   prompt    what the user says.
 */
import { existsSync, readdirSync, readFileSync } from 'fs';
import * as path from 'path';
import yaml from 'yaml';

import { phasesLast, WORKFLOW_VERSION, type Phase } from './workflow-types.js';

export interface BacklogEntry {
  /** The bold lead sentence, without its closing full stop. */
  title: string;
  /** The whole entry as written, lead sentence included, without the list dash. */
  text: string;
  /** The `## heading` it sits under, if any. */
  section: string | null;
  /** 1-based line of the entry in the file. */
  line: number;
}

/** The entries of a backlog file: top-level `- **Lead sentence.** …` list items. */
export function parseBacklog(markdown: string): BacklogEntry[] {
  const entries: BacklogEntry[] = [];
  let section: string | null = null;
  let current: { entry: BacklogEntry; lines: string[] } | null = null;
  const close = () => {
    if (!current) return;
    current.entry.text = current.lines.join('\n').trim();
    entries.push(current.entry);
    current = null;
  };
  markdown.split('\n').forEach((line, i) => {
    const heading = /^#{1,6}\s+(.*\S)\s*$/.exec(line);
    if (heading) {
      close();
      section = heading[1];
      return;
    }
    const lead = /^[-*]\s+\*\*(.+?)\*\*(.*)$/.exec(line);
    if (lead) {
      close();
      const title = lead[1].trim().replace(/[.:]$/, '');
      current = { entry: { title, text: '', section, line: i + 1 }, lines: [`**${lead[1]}**${lead[2]}`] };
      return;
    }
    // Another top-level item without a bold lead ends the entry; anything else belongs to it.
    if (/^[-*]\s+/.test(line)) {
      close();
      return;
    }
    if (current) current.lines.push(line.replace(/^ {2}/, ''));
  });
  close();
  return entries;
}

/** Lower-case words joined by `-`, cut at a word where it can be. */
export function slugify(text: string, max = 40): string {
  const slug = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length <= max) return slug;
  const cut = slug.slice(0, max + 1);
  const at = cut.lastIndexOf('-');
  return (at >= max / 2 ? cut.slice(0, at) : slug.slice(0, max)).replace(/-+$/, '');
}

/**
 * The backlog entry a person means by `query`: its title (case and a closing
 * full stop do not matter), its slug, or `#3` for the third entry. Null when
 * none matches, or when the words match more than one title.
 */
export function findBacklogEntry(entries: BacklogEntry[], query: string): BacklogEntry | null {
  const q = query.trim();
  const nth = /^#(\d+)$/.exec(q);
  if (nth) return entries[Number(nth[1]) - 1] ?? null;
  const norm = (s: string) => s.trim().toLowerCase().replace(/[.:]$/, '');
  const exact = entries.filter((e) => norm(e.title) === norm(q) || slugify(e.title, 200) === slugify(q, 200));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  const starts = entries.filter((e) => norm(e.title).startsWith(norm(q)) && norm(q).length >= 8);
  return starts.length === 1 ? starts[0] : null;
}

/** A title from the user's words: the first line, cut at a sentence or at 80 characters. */
export function titleOf(words: string): string {
  const first = words.trim().split('\n')[0].trim();
  const sentence = /^(.{12,80}?[.!?])(\s|$)/.exec(first)?.[1] ?? first;
  const cut = sentence.length > 80 ? sentence.slice(0, 80).replace(/\s+\S*$/, '') : sentence;
  return cut.replace(/[.:]$/, '').trim();
}

/** An id for a new unit: the title's slug, with -2, -3… when taken. */
export function newUnitId(title: string, taken: Set<string>): string {
  const base = slugify(title) || 'unit';
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const id = `${base}-${n}`;
    if (!taken.has(id)) return id;
  }
}

/** The ids already used in a checkout's workflow/ tree (every user's units and tickets). */
export function takenUnitIds(checkout: string): Set<string> {
  const taken = new Set<string>();
  const root = path.join(checkout, 'workflow');
  const dirs = (d: string) => {
    try {
      return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
  };
  for (const user of dirs(root)) {
    for (const group of ['units', 'tickets']) {
      for (const id of dirs(path.join(root, user, group))) taken.add(id.toLowerCase());
    }
  }
  return taken;
}

/** The unit folders of a checkout: `workflow/<user>/units/<id>/`, with the state.yaml path each would have. */
export function unitFoldersIn(checkout: string): Array<{ id: string; file: string }> {
  const root = path.join(checkout, 'workflow');
  const dirs = (d: string) => {
    try {
      return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
  };
  const out: Array<{ id: string; file: string }> = [];
  for (const user of dirs(root)) {
    for (const id of dirs(path.join(root, user, 'units'))) out.push({ id, file: path.join(root, user, 'units', id, 'state.yaml') });
  }
  return out;
}

/**
 * The unit already made for `title`, or with the identifier `id` (ignoring
 * case), found in `checkouts` (the main checkout first, then the worktrees): its
 * identifier and the state it was read from. The state is read, so a unit whose
 * name differs is not it.
 */
export function findUnit(checkouts: string[], match: { title?: string; id?: string }): { identifier: string; file: string } | null {
  for (const checkout of checkouts) {
    for (const u of unitFoldersIn(checkout)) {
      const state = readUnitState(u.file);
      if (!state) continue;
      const same = match.id !== undefined ? state.unit.identifier.toLowerCase() === match.id.toLowerCase() || u.id.toLowerCase() === match.id.toLowerCase() : state.unit.name === match.title;
      if (same) return { identifier: state.unit.identifier, file: u.file };
    }
  }
  return null;
}

/**
 * The `workflow/<user>/` folder a new unit goes under: the one this checkout
 * already uses when there is exactly one, else a slug of the name given.
 */
export function workflowUser(checkout: string, name: string): string {
  try {
    const users = readdirSync(path.join(checkout, 'workflow'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    if (users.length === 1) return users[0];
  } catch {
    // no workflow/ yet
  }
  return slugify(name, 30) || 'me';
}

export interface UnitSource {
  /** backlog, prompt, or the name of a source the project's profile describes. */
  kind: string;
  /** What to look up at the source: the backlog file and entry title; null for the user's words. */
  ref: string | null;
  url: string | null;
}

export interface UnitState {
  /** The workflow version the unit was started in (lib/workflow-types.ts); absent = 1. */
  version?: number;
  worktree_dir: string | null;
  unit: {
    identifier: string;
    name: string;
    url: string | null;
    /** What was asked, as given: the backlog entry's text, or the user's words. */
    description: string;
    source: UnitSource;
    created_at: string;
    /** Whose workflow folder it is under, so the workflow is copied back to the same place. */
    whoami: { username: string };
  };
  prs: unknown[];
  phases: Phase[];
  [key: string]: unknown;
}

export function freshUnitState(
  unit: { identifier: string; name: string; description: string; source: UnitSource; username: string },
  now = new Date(),
): UnitState {
  const at = now.toISOString();
  return {
    version: WORKFLOW_VERSION,
    worktree_dir: null,
    unit: {
      identifier: unit.identifier,
      name: unit.name,
      url: unit.source.url,
      description: unit.description,
      source: unit.source,
      created_at: at,
      whoami: { username: unit.username },
    },
    prs: [],
    phases: [{ number: 0, name: 'unit-initialization', status: 'COMPLETED', started_at: at, ended_at: at }],
  };
}

/** The unit state already at `file` (a unit started again), or null. */
export function readUnitState(file: string): UnitState | null {
  if (!existsSync(file)) return null;
  try {
    const doc = yaml.parse(readFileSync(file, 'utf8')) as UnitState | null;
    return doc && typeof doc === 'object' && doc.unit && typeof doc.unit.identifier === 'string' ? doc : null;
  } catch {
    return null;
  }
}

/**
 * state.yaml for a unit. `version` and `worktree_dir` come first at column 0 and the `unit:`
 * fields at two spaces: the readers that scan lines instead of parsing YAML
 * (scripts/workflow-unit, hooks/statusline/workflow.ts) rely on that layout.
 */
export function formatUnitYaml(state: UnitState, schemaFile: string): string {
  const body = yaml.stringify(phasesLast(state), { lineWidth: 0, defaultKeyType: 'PLAIN', defaultStringType: 'QUOTE_DOUBLE' });
  const out = [`# yaml-language-server: $schema=${schemaFile}`, ''];
  for (const line of body.split('\n')) {
    if (line.startsWith('version:')) out.push('# Workflow version (WORKFLOW-VERSIONS.md in the keel plugin)');
    else if (line.startsWith('worktree_dir:')) out.push('# Git worktree directory (updated after worktree creation)');
    else if (line.startsWith('unit:')) out.push('', '# The unit of work, and where it came from');
    else if (line.startsWith('prs:')) out.push('', '# Pull requests');
    else if (line.startsWith('phases:')) out.push('', '# Phases tracking');
    else if (line.startsWith('time_spent:')) out.push('', '# Time spent (written by keel time --write)');
    out.push(line);
  }
  return out.join('\n');
}
