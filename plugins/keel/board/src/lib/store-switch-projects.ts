// lib/store-switch-projects.ts — what the move to a shared Firestore (lib/store-switch.ts)
// does about projects: which of the database's projects each of this Mac's is, and the
// numbers of the Desk cards that go along. Pure: reads and writes are the caller's.
import { cardNumber, cardRef, highestCard, itemIndex, itemRef } from './briefing/refs.js';
import type { BriefingItemDoc } from './db/types.js';
import { rowsSharingRemote } from './projects.js';
import type { Row } from './store-switch.js';

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : 1);
const remotesOf = (r: Row): string[] => (Array.isArray(r.data.remotes) ? r.data.remotes.filter((x): x is string => typeof x === 'string') : []);
const item = (r: Row): BriefingItemDoc => r.data as unknown as BriefingItemDoc;

/**
 * This Mac's project ids → the database's. The same id, else the oldest row that
 * shares a git remote: the daemon takes that id at its next start (ensureProjectRows),
 * so the rows must already carry it. A project the database lacks keeps its own.
 */
export function matchProjects(mine: readonly Row[], theirs: readonly Row[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of mine) {
    const same = theirs.some((t) => t.id === p.id);
    const shared = same
      ? undefined
      : rowsSharingRemote(theirs.map((t) => ({ id: t.id, remotes: remotesOf(t), createdAt: String(t.data.createdAt) })), remotesOf(p)).sort((a, b) =>
          a.createdAt.localeCompare(b.createdAt),
        )[0];
    out.set(p.id, shared?.id ?? p.id);
  }
  return out;
}

/** The rows under the database's project ids (a row of no known project as it is). */
export function withProjectIds(rows: readonly Row[], ids: ReadonlyMap<string, string>): Row[] {
  return rows.map((r) => {
    const to = typeof r.data.projectId === 'string' ? ids.get(r.data.projectId) : undefined;
    return to && to !== r.data.projectId ? { ...r, data: { ...r.data, projectId: to } } : r;
  });
}

/** What a project's counters must be at least, from its row and, for Desk cards, its items. */
export function countersOf(project: Row, items: readonly Row[]): { nextUnit: number; nextDesk: number } {
  const own = items.map(item).filter((i) => i.projectId === project.id);
  return { nextUnit: num(project.data.nextUnit), nextDesk: Math.max(num(project.data.nextDesk), highestCard(own) + 1) };
}

/** The raises a row's counters need, or null: they only ever go up. */
export function raiseCounters(row: Record<string, unknown>, atLeast: { nextUnit: number; nextDesk: number }): Record<string, number> | null {
  const out: Record<string, number> = {};
  if (atLeast.nextUnit > num(row.nextUnit)) out.nextUnit = atLeast.nextUnit;
  if (atLeast.nextDesk > num(row.nextDesk)) out.nextDesk = atLeast.nextDesk;
  return Object.keys(out).length ? out : null;
}

export interface DeskPlan {
  /** The items to write, their references settled. */
  rows: Row[];
  /** Cards whose number changed, for the report. */
  changed: Array<{ from: string; to: string }>;
  /** How many numbers were taken, from `next` up. */
  used: number;
}

/**
 * One project's items to add, against the items the database has for it (`theirs`).
 * A card keeps its number unless the database has it on another card, or under
 * another prefix. A card the database has too (the same Slack thread) takes the
 * number it has there, its items after the last one. New numbers start at `next`,
 * which the caller has reserved.
 */
export function settleDeskRefs(add: readonly Row[], theirs: readonly Row[], prefix: string | undefined, next: number): DeskPlan {
  const takenBy = new Map<string, string>(); // card reference → the card that has it
  const refOfCard = new Map<string, string>();
  const top = new Map<string, number>(); // card reference → its highest item
  for (const t of theirs.map(item)) {
    if (!t.groupRef || cardNumber(t.groupRef) === null) continue;
    takenBy.set(t.groupRef, t.groupKey);
    refOfCard.set(t.groupKey, t.groupRef);
    top.set(t.groupRef, Math.max(top.get(t.groupRef) ?? 0, itemIndex(t.ref) ?? 0));
  }
  const cards = new Map<string, Row[]>();
  const rows: Row[] = [];
  for (const r of add) {
    const ref = item(r).groupRef;
    if (ref && cardNumber(ref) !== null) cards.set(item(r).groupKey, [...(cards.get(item(r).groupKey) ?? []), r]);
    else rows.push(r); // none yet: the daemon gives it one
  }
  const changed: DeskPlan['changed'] = [];
  let used = 0;
  for (const [groupKey, members] of cards) {
    const from = item(members[0]).groupRef!;
    const n = cardNumber(from)!;
    const there = refOfCard.get(groupKey);
    if (!there) {
      const wanted = prefix ? cardRef(prefix, n) : from;
      if (wanted === from && !takenBy.has(from)) {
        takenBy.set(from, groupKey);
        rows.push(...members);
        continue;
      }
    }
    const to = there ?? cardRef(prefix ?? from.slice(0, from.lastIndexOf('-')), next + used++);
    takenBy.set(to, groupKey);
    let i = top.get(to) ?? 0;
    const inOrder = [...members].sort((a, b) => (itemIndex(item(a).ref) ?? 0) - (itemIndex(item(b).ref) ?? 0));
    for (const r of inOrder) rows.push({ ...r, data: { ...r.data, groupRef: to, ref: itemRef(to, ++i) } });
    if (to !== from) changed.push({ from, to });
  }
  return { rows, changed, used };
}
