// lib/stateyaml.ts — parse a keel workflow state.yaml into a (partial) WorkUnitDoc.
//
// Tolerant by design: keel may be mid-write, so a parse failure must not crash
// the daemon — the caller keeps the last good doc and retries on the next
// change event.
import { readFileSync } from 'node:fs';
import { basename, dirname, sep } from 'node:path';
import { parse } from 'yaml';
import type { PhaseEntry, PhaseStatus, PrRef, WorkUnitDoc } from './db/types.js';
import { expandTilde } from './paths.js';

const PHASE_STATUSES: ReadonlySet<string> = new Set([
  'NOT_STARTED',
  'IN_PROGRESS',
  'COMPLETED',
  'SKIPPED',
  'REVISITING',
  'INVALIDATED',
]);

function asStatus(v: unknown): PhaseStatus {
  return typeof v === 'string' && PHASE_STATUSES.has(v) ? (v as PhaseStatus) : 'NOT_STARTED';
}

/**
 * The number a phase is stored and shown under. Version 2 of the workflow
 * (`version: 2`; keel's WORKFLOW-VERSIONS.md) numbers the plan 3 and the
 * implementation 4; the store keeps version 1's 9 and 10 for both, so every
 * ticket shares the same columns and a board from before version 2 on another
 * Mac reads the card right. Told by the name, the same in both versions, whatever
 * number the file gives it; by the number only for another name in a version 2 file.
 */
function storedNumber(number: number, name: string, version: number): number {
  if (name === 'implementation-plan-creation') return 9;
  if (name === 'implementation') return 10;
  if (version >= 2 && (number === 3 || number === 4)) return number + 6;
  return number;
}

function mapPhases(raw: unknown, version: number): PhaseEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: PhaseEntry[] = [];
  for (const p of raw) {
    if (typeof p !== 'object' || p === null) continue;
    const o = p as Record<string, unknown>;
    if (typeof o.number !== 'number' || typeof o.name !== 'string') continue;
    const iterations = Array.isArray(o.iterations)
      ? o.iterations.map((it) => {
          const i = (it ?? {}) as Record<string, unknown>;
          return {
            startedAt: (i.started_at as string) ?? null,
            endedAt: (i.ended_at as string) ?? null,
          };
        })
      : undefined;
    const entry: PhaseEntry = {
      number: storedNumber(o.number, o.name, version),
      name: o.name,
      status: asStatus(o.status),
      startedAt: (o.started_at as string) ?? null,
      endedAt: (o.ended_at as string) ?? null,
      ...(iterations ? { iterations } : {}),
    };
    // The plan (or the implementation) written twice, under both versions'
    // numbers: one phase, with the later entry's status (the earlier one's when
    // the later has none) and both's iterations.
    const at = entry.number >= 9 ? out.findIndex((e) => e.number === entry.number) : -1;
    if (at < 0) {
      out.push(entry);
      continue;
    }
    const both = [...(out[at].iterations ?? []), ...(entry.iterations ?? [])];
    const status = entry.status === 'NOT_STARTED' ? out[at].status : entry.status;
    out[at] = { ...entry, status, ...(both.length ? { iterations: both } : {}) };
  }
  return out.sort((a, b) => a.number - b.number);
}

function prRefFromUrl(url: unknown): PrRef | null {
  if (typeof url !== 'string' || !url) return null;
  const m = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  return {
    url,
    number: m ? Number(m[2]) : null,
    repo: m ? m[1] : null,
  };
}

// PRs are recorded in the top-level `prs[]` array at PR-creation time
// (latest entry wins); older state files only have the deprecated
// `slack.pr_review_threads[]`, kept as a read fallback.
function prFromDoc(doc: Record<string, unknown>): PrRef | null {
  const prs = doc.prs;
  if (Array.isArray(prs)) {
    for (let i = prs.length - 1; i >= 0; i--) {
      const ref = prRefFromUrl((prs[i] as Record<string, unknown>)?.url);
      if (ref) return ref;
    }
  }
  const slack = doc.slack;
  if (typeof slack !== 'object' || slack === null) return null;
  const threads = (slack as Record<string, unknown>).pr_review_threads;
  if (!Array.isArray(threads)) return null;
  for (const t of threads) {
    const ref = prRefFromUrl((t as Record<string, unknown>)?.pr_url);
    if (ref) return ref;
  }
  return null;
}

/** The "source" Slack thread permalink (slack.project_thread.url). */
function slackThreadUrl(slack: unknown): string | null {
  if (typeof slack !== 'object' || slack === null) return null;
  const t = (slack as Record<string, unknown>).project_thread;
  if (typeof t !== 'object' || t === null) return null;
  const url = (t as Record<string, unknown>).url;
  return typeof url === 'string' && url ? url : null;
}

/**
 * Infer ticket, project or unit from the entity key, falling back to the path.
 * A `unit:` block (unit-state.schema.json: work that did not come from a
 * tracker) is a unit, only when the file has neither of the others.
 */
function inferType(doc: Record<string, unknown>, path: string): 'ticket' | 'project' | 'unit' {
  if (doc.ticket) return 'ticket';
  if (doc.project) return 'project';
  if (typeof doc.unit === 'object' && doc.unit !== null) return 'unit';
  return path.includes(`${sep}tickets${sep}`) ? 'ticket' : 'project';
}

export interface ParsedWorkUnit {
  /** The card as state.yaml has it; the daemon adds the project (`projectId`, `uid`) it found the file in. */
  doc: Omit<WorkUnitDoc, 'currentPhase' | 'waiting' | 'sessionIds' | 'lastActivity' | 'updatedAt' | 'uid' | 'projectId'>;
}

/** A unit's `source` ({kind, ref?, url?}); null when it has none or no kind. */
function unitSource(raw: unknown): NonNullable<WorkUnitDoc['source']> | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.kind !== 'string' || !o.kind) return null;
  return {
    kind: o.kind,
    ...(typeof o.ref === 'string' && o.ref ? { ref: o.ref } : {}),
    ...(typeof o.url === 'string' && o.url ? { url: o.url } : {}),
  };
}

/** Parse a state.yaml file. Returns null on read/parse failure. */
export function parseStateYaml(path: string): ParsedWorkUnit | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  let doc: Record<string, unknown>;
  try {
    doc = parse(raw) as Record<string, unknown>;
    if (typeof doc !== 'object' || doc === null) return null;
  } catch {
    return null; // mid-write / malformed — keep last good
  }

  const type = inferType(doc, path);
  const entity = (doc[type] ?? {}) as Record<string, unknown>;
  const identifier =
    (typeof entity.identifier === 'string' && entity.identifier) ||
    basename(dirname(path));
  const status = (entity.status ?? null) as Record<string, unknown> | null;
  const priority = (entity.priority ?? null) as Record<string, unknown> | null;
  const worktreeDir =
    typeof doc.worktree_dir === 'string' ? expandTilde(doc.worktree_dir) : null;

  return {
    doc: {
      unitId: identifier,
      type,
      identifier,
      title: typeof entity.name === 'string' ? entity.name : identifier,
      ...(type === 'unit' ? { source: unitSource(entity.source) } : {}),
      linearStatus: status && typeof status.name === 'string' ? status.name : null,
      linearUrl: typeof entity.url === 'string' && entity.url ? entity.url : null,
      slackThreadUrl: slackThreadUrl(doc.slack),
      priority: priority
        ? {
            value: typeof priority.value === 'number' ? priority.value : null,
            name: typeof priority.name === 'string' ? priority.name : '',
          }
        : null,
      estimate: typeof entity.estimate === 'number' ? entity.estimate : null,
      worktreeDir,
      stateYamlPath: path,
      phases: mapPhases(doc.phases, Number(doc.version) || 1),
      pr: prFromDoc(doc),
      slack: doc.slack ?? null,
      state: doc, // the entire parsed state.yaml, verbatim
    },
  };
}

/**
 * The worktree a state.yaml lives in, for one that says `worktree_dir: null`
 * (a start that stopped before recording it: keel start's setup failed
 * after the worktree was made): the worktree holding the file, only when that
 * worktree is the unit's own, its folder named after it (`kar-13509` or
 * `kar-13509-…`, as create-worktree names it). Every worktree carries a copy of
 * the whole workflow/ folder, so a copy of another ticket's state.yaml inside
 * it says nothing about that ticket. Never the main checkout.
 */
export function worktreeHolding(
  stateYamlPath: string,
  identifier: string,
  worktrees: readonly string[],
  mainCheckout: string | null,
): string | null {
  const strip = (p: string) => p.replace(/\/+$/, '');
  const main = mainCheckout ? strip(mainCheckout) : null;
  const id = identifier.toLowerCase();
  if (!id) return null;
  for (const raw of worktrees) {
    const w = strip(raw);
    if (!w || w === main || !stateYamlPath.startsWith(`${w}/`)) continue;
    const name = (w.split('/').pop() ?? '').toLowerCase();
    if (name === id || name.startsWith(`${id}-`)) return w;
  }
  return null;
}
