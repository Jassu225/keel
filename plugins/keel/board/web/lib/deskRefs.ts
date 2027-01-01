// lib/deskRefs.ts — create an item the board makes (+ Add, a pasted Slack link)
// with its Desk references: written, then given them in one transaction
// (lib/serverdb.ts claimDeskRefs). The deskRefs job fills in what it could not.
import { claimDeskRefs, createBriefingItem } from './serverdb';
import type { BriefingItemDoc, ProjectDoc } from './types';

/** Create `item`; returned with its references when they can be had now. Throws what createBriefingItem throws. */
export async function createWithDeskRefs(item: BriefingItemDoc, row: ProjectDoc | null): Promise<BriefingItemDoc> {
  const prefix = row?.unitPrefix;
  await createBriefingItem(item);
  const given = prefix && !item.ref ? await claimDeskRefs(item.uid, item.projectId, prefix) : null;
  return given ? { ...item, ...given } : item;
}
