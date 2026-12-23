/**
 * Writes what the time log knows into a unit's state.yaml: `phases[].engaged_minutes`,
 * `phases[].sessions` and a top-level `time_spent` block (see the state schemas).
 *
 * The file is edited in place, not regenerated: comments and quoting stay as they
 * were. The lists that grow stay last, `phases` in the file and `iterations` in its
 * phase: an agent adds to them by appending text, and a block written after one
 * took the new entry in and broke the file (KAR-13750).
 */
import { isMap, isScalar, isSeq, parseDocument, Scalar, type Document, type YAMLMap } from 'yaml';

import type { PhaseSession, PhaseSpan, TimeSummary } from './time-tracking.js';

/** Whole minutes, as state.yaml records them. */
function minutes(ms: number): number {
  return Math.round(ms / 60_000);
}

/** A timestamp as the rest of state.yaml writes them: double-quoted. */
function quoted(value: string): Scalar {
  const out = new Scalar(value);
  out.type = Scalar.QUOTE_DOUBLE;
  return out;
}

/** Moves `key` to the end of the map; true when it was not there already. */
function keepLast(map: YAMLMap, key: string): boolean {
  const at = map.items.findIndex(p => (isScalar(p.key) ? p.key.value : p.key) === key);
  if (at < 0 || at === map.items.length - 1) return false;
  map.items.push(...map.items.splice(at, 1));
  return true;
}

type SessionEntry = { id: string; app?: string; started_at: string; ended_at: string | null };

/**
 * The phase's `sessions` with this Mac's log laid over them. An entry the log
 * doesn't know stays: the ticket ran on another Mac, or its log was lost.
 */
function mergedSessions(was: unknown, log: PhaseSession[]): SessionEntry[] {
  const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const byId = new Map<string, SessionEntry>();
  for (const e of Array.isArray(was) ? was : []) if (typeof e?.id === 'string') byId.set(e.id, e);
  for (const s of log) {
    const app = s.app ?? byId.get(s.id)?.app;
    byId.set(s.id, { id: s.id, ...(app ? { app } : {}), started_at: iso(s.start), ended_at: s.end === null ? null : iso(s.end) });
  }
  return [...byId.values()].sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
}

/** Sets the phase's `sessions`, one line each; true when they changed. */
function setSessions(doc: Document, phase: YAMLMap, log: PhaseSession[]): boolean {
  const node = phase.get('sessions');
  const was = isSeq(node) ? node.toJS(doc) : null;
  const now = mergedSessions(was, log);
  if (JSON.stringify(was) === JSON.stringify(now)) return false;
  const list = doc.createNode(now.map(s => ({ ...s, id: quoted(s.id), started_at: quoted(s.started_at), ended_at: s.ended_at === null ? null : quoted(s.ended_at) })));
  for (const item of list.items) if (isMap(item)) item.flow = true;
  phase.set('sessions', list);
  return true;
}

/**
 * The state.yaml text with `summary`'s figures and each phase's `sessions` in it, or
 * null when there is nothing to write: they are already there (`updated_at` alone is
 * no change), or the file is not valid YAML (never rewritten).
 */
export function withTimeSpent(raw: string, summary: TimeSummary, updatedAt: string, sessions: Record<string, PhaseSession[]> = {}): string | null {
  const doc = parseDocument(raw);
  if (doc.errors.length > 0 || !isMap(doc.contents)) return null;
  let isChanged = false;

  const phases = doc.get('phases');
  if (isSeq(phases)) {
    for (const item of phases.items) {
      if (!isMap(item)) continue;
      const number = String(item.get('number'));
      const figures = summary.byPhase[number];
      const engaged = figures && minutes(figures.engagedMs);
      if (engaged !== undefined && item.get('engaged_minutes') !== engaged) {
        item.set('engaged_minutes', engaged);
        isChanged = true;
      }
      if (sessions[number]?.length && setSessions(doc, item, sessions[number])) isChanged = true;
      if (keepLast(item, item.has('iterations') ? 'iterations' : 'revisits')) isChanged = true;
    }
  }

  const total = minutes(summary.engagedMs);
  const cutoff = minutes(summary.idleMs);
  const was = doc.get('time_spent');
  const isSame = isMap(was) && was.get('engaged_minutes') === total && was.get('idle_cutoff_minutes') === cutoff;
  if (!isSame) {
    doc.set('time_spent', doc.createNode({ engaged_minutes: total, idle_cutoff_minutes: cutoff, updated_at: quoted(updatedAt) }));
    isChanged = true;
  }
  if (keepLast(doc.contents, 'phases')) isChanged = true;
  if (isSame && isChanged && isMap(was)) was.set('updated_at', quoted(updatedAt));

  return isChanged ? doc.toString({ lineWidth: 0 }) : null;
}

/**
 * Each run of each phase in a state.yaml: the phase's own started_at/ended_at,
 * or one run per iteration (a revisited phase has several). A run with no
 * parsable start is left out; one with no end is still going.
 */
export function phaseSpans(raw: string): PhaseSpan[] {
  const phases: unknown = parseDocument(raw).toJS()?.phases;
  if (!Array.isArray(phases)) return [];
  const time = (value: unknown): number | null => {
    const ms = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(ms) ? ms : null;
  };
  return phases.flatMap((phase: Record<string, unknown> | null) => {
    if (!phase || typeof phase.number !== 'number') return [];
    const runs: Record<string, unknown>[] = Array.isArray(phase.iterations) && phase.iterations.length > 0 ? phase.iterations : [phase];
    return runs.flatMap(run => {
      const start = time(run?.started_at);
      return start === null ? [] : [{ phase: String(phase.number), start, end: time(run.ended_at) }];
    });
  });
}
