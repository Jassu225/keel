// lib/deskRefs.ts — Desk references for an item the board writes (+ Add, a
// pasted Slack link), given as it is created (lib/desk.ts refsForNewItem); the
// master device's deskRefs job fills in only what this could not.
import { refsForNewItem } from './desk';
import { getBriefingItemsByGroup, nextDeskNumber } from './serverdb';
import type { BriefingItemDoc, ProjectDoc } from './types';

/** `item` with its references when they can be had now, else as it was. */
export async function withDeskRefs(item: BriefingItemDoc, row: ProjectDoc | null): Promise<BriefingItemDoc> {
  const prefix = row?.unitPrefix;
  if (!prefix) return item;
  try {
    const members = (await getBriefingItemsByGroup(item.groupKey)).filter((m) => m.projectId === item.projectId);
    const refs = await refsForNewItem(members, async () => {
      const n = await nextDeskNumber(item.projectId);
      return n === null ? null : `${prefix.toUpperCase()}-D${n}`;
    });
    return refs ? { ...item, ...refs } : item;
  } catch {
    return item;
  }
}
