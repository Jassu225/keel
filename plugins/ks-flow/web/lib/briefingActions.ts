// lib/briefingActions.ts — what the board's two writes do to an item
// (docs/briefing.md, "Board"). Pure: the API routes read the item, apply one
// of these, and write it back. Only the person reaches these — the master's
// CLI has no archive and never touches a due time the person set.
import { ITEM_ARCHIVE_FIELDS, ITEM_DUE_FIELDS, patchOf } from './personRows';
import type { BriefingItemDoc, Resolution } from './types';

/**
 * What each write sends to the master: only the fields it changed, each with its time
 * (docs/ks-flow-links-spec.md section 35, `itemPatch`). A Briefing run's fields (text, evidence, ...)
 * are never sent, so they keep their own times; an archive sends no due fields and a push no archive fields.
 */
export const ARCHIVE_FIELDS = ITEM_ARCHIVE_FIELDS;
export const DUE_FIELDS = ITEM_DUE_FIELDS;

/**
 * The patch a board write sends: the fields among `fields` whose value differs between `prev` and
 * `next` (a new `dueHistory` entry only: the master keeps the union), each at `next.updatedAt`. A
 * due change always says `dueSetByYou: true`: the person's due time is sticky (src/lib/person-rows.ts).
 */
export function itemPatch(prev: BriefingItemDoc, next: BriefingItemDoc, fields: readonly string[]): Record<string, unknown> {
  const at = next.updatedAt;
  const patch = patchOf(prev, next, at, fields);
  if (fields.includes('dueSetByYou') && next.dueSetByYou === true && patch.dueSetByYou === undefined && Object.keys(patch).length > 0) {
    patch.dueSetByYou = true;
    (patch.fieldAt as Record<string, string>).dueSetByYou = at;
  }
  // A push always carries its due time (a push to the same time too): the pushed group is a lattice only when the
  // pushed copy holds the due it sticks to (src/lib/person-rows.ts, section 37 item 7).
  if (fields.includes('dueAt') && patch.dueSetByYou === true && patch.dueAt === undefined && typeof next.dueAt === 'string') {
    patch.dueAt = next.dueAt;
    (patch.fieldAt as Record<string, string>).dueAt = at;
  }
  return patch;
}

export const RESOLUTIONS: Resolution[] = ['done', 'not-mine', 'wont-do'];

/** Set a new due time: dueSetByYou, a `by: 'you'` history entry (a later one
 * counts as a push: pushedCountOf reads them; no counter is written, section 36,
 * L2). The new history entry re-arms the daemon's notices: it counts a
 * notice only if sent after the latest due change (its own notices.json). */
export function applyDue(
  item: BriefingItemDoc,
  dueAt: string,
  reason: string | null,
  now: Date,
): BriefingItemDoc {
  const at = now.toISOString();
  return {
    ...item,
    dueAt,
    dueSetByYou: true,
    dueHistory: [
      ...(item.dueHistory ?? []),
      { at, from: item.dueAt ?? null, to: dueAt, by: 'you', ...(reason ? { reason } : {}) },
    ],
    updatedAt: at,
  };
}

/** Archive: the person's resolution and note; the clock stops here. */
export function applyArchive(
  item: BriefingItemDoc,
  resolution: Resolution,
  note: string | null,
  now: Date,
): BriefingItemDoc {
  const at = now.toISOString();
  return {
    ...item,
    status: 'archived',
    archivedAt: at,
    resolution,
    archiveNote: note,
    updatedAt: at,
  };
}
