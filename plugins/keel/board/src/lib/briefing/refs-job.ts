// lib/briefing/refs-job.ts — the daemon's `deskRefs` job for one project: the
// open items that were written without Desk references (offline, writes queued,
// PocketBase from the board, no unit prefix then) and the ones from before
// references existed get theirs. The items' creators give them as they write
// (refsForNewItem); this only fills in. See refs.ts for the scheme.
import type { BriefingItemDoc, BriefingStore } from '../db/types.js';
import { assignInGroup, cardRef, groupRefOf, highestCard, type RememberedRefs } from './refs.js';

export interface FillDeps {
  store: Pick<BriefingStore, 'getBriefingItems' | 'claimBriefingItemRefs' | 'claimDeskRefs'>;
  /** The project whose `nextDesk` counter numbers its cards (the store's project argument is ANY_PROJECT). */
  counterProject?: string;
  /** The store's project argument (the collections are flat: ANY_PROJECT). */
  storeProject: string;
  /** The project's next card number, never below `atLeast` (projects/<id>.nextDesk, a transaction). */
  nextDesk: (atLeast: number) => Promise<number>;
  remembered: RememberedRefs;
  saveRemembered: (r: RememberedRefs) => void;
  /** Items this run already wrote a reference to: not read again while the listener's copy is behind (an offline write waits in the outbox). */
  written: Set<string>;
  log?: (msg: string) => void;
}

/** Give the project's open items without a reference theirs; returns how many were written. Reads the store only for a card that needs one. */
export async function fillDeskRefs(projectId: string, prefix: string, openItems: readonly BriefingItemDoc[], deps: FillDeps): Promise<number> {
  const mine = openItems.filter((i) => i.projectId === projectId);
  // The listener caught up with an earlier write: forget it, so a reference a racing write drops later is put back.
  for (const i of mine) if (i.ref) deps.written.delete(i.uid);
  const todo = mine.filter((i) => !i.ref && !deps.written.has(i.uid)).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  if (!todo.length) return 0;
  const groups = [...new Set(todo.map((i) => i.groupKey))];
  let count = 0;
  for (const groupKey of groups) {
    const members = (await deps.store.getBriefingItems(deps.storeProject, { groupKey })).filter((m) => m.projectId === projectId);
    if (!members.some((m) => !m.ref)) {
      for (const m of members) deps.written.add(m.uid); // the listener's copy is behind the store
      continue;
    }
    const atLeast = highestCard([...mine, ...members], deps.remembered) + 1;
    if (deps.store.claimDeskRefs) {
      for (const m of members.filter((x) => !x.ref).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.key.localeCompare(b.key))) {
        const got = await deps.store.claimDeskRefs(deps.storeProject, m.uid, { counterProject: deps.counterProject ?? projectId, prefix, atLeast, remembered: deps.remembered });
        deps.written.add(m.uid);
        if (!got) continue; // given elsewhere first: theirs stands
        deps.remembered[m.uid] = got;
        deps.saveRemembered(deps.remembered);
        deps.log?.(`${got.ref} → ${m.uid}`);
        count++;
      }
      continue;
    }
    const groupRef = groupRefOf(members, deps.remembered) ?? cardRef(prefix, await deps.nextDesk(atLeast));
    for (const a of assignInGroup(members, groupRef, deps.remembered)) {
      // Remembered before it is written: a crash in between gives the same reference next time.
      deps.remembered[a.uid] = { ref: a.ref, groupRef: a.groupRef };
      deps.saveRemembered(deps.remembered);
      const claimed = await deps.store.claimBriefingItemRefs(deps.storeProject, a.uid, { ref: a.ref, groupRef: a.groupRef });
      deps.written.add(a.uid);
      if (!claimed) {
        // Another Mac (or its writer) gave it one first: theirs stands.
        delete deps.remembered[a.uid];
        deps.saveRemembered(deps.remembered);
        continue;
      }
      deps.log?.(`${a.ref} → ${a.uid}`);
      count++;
    }
  }
  return count;
}
