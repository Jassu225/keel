// lib/deskRefs.ts — create an item the board makes (+ Add, a pasted Slack link)
// with its Desk references. Firestore: written, then given its references in one
// transaction (lib/serverdb.ts claimDeskRefs). PocketBase: joins its card's number
// as it is written. The deskRefs job fills in what neither could.
import { refsForNewItem } from './desk';
import { claimDeskRefs, createBriefingItem, getBriefingItemsByGroup, serverConfig } from './serverdb';
import type { BriefingItemDoc, ProjectDoc } from './types';

/** Create `item`; returned with its references when they can be had now. Throws what createBriefingItem throws. */
export async function createWithDeskRefs(item: BriefingItemDoc, row: ProjectDoc | null): Promise<BriefingItemDoc> {
  const prefix = row?.unitPrefix;
  let doc = item;
  if (prefix && serverConfig().dbProvider === 'pocketbase') {
    const refs = await getBriefingItemsByGroup(item.groupKey)
      .then((all) => refsForNewItem(all.filter((m) => m.projectId === item.projectId), async () => null))
      .catch(() => null);
    if (refs) doc = { ...item, ...refs };
  }
  await createBriefingItem(doc);
  const given = prefix && !doc.ref ? await claimDeskRefs(doc.uid, doc.projectId, prefix) : null;
  return given ? { ...doc, ...given } : doc;
}
