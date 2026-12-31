// lib/liveHub.ts — SERVER-only: the board's Firestore listeners, one per query for the
// whole board process, shared by every open tab's stream (app/api/store/live).
// Firestore bills each listener for every doc it starts with and every change, so a
// listener per tab made a new tab or a reload read everything again and each change
// cost one read per tab. Here the first stream attaches a query's listener, later ones
// get its current docs from memory, and it is stopped LINGER_MS after the last stream
// that used it closed (a reload or a new tab meanwhile reads nothing).
// Kept on globalThis, as lib/liveRegistry.ts.

export type Doc = Record<string, unknown>;

/** One changed doc: its Firestore id, and the doc, or null when it left the query. */
export interface Change {
  id: string;
  data: Doc;
  removed: boolean;
}

export interface Follower {
  /** The query's whole result, and what changed since the last call (null: take the whole result). The docs are shared: never change one. */
  onDocs: (docs: Doc[], changes: Change[] | null) => void;
  /** The listener stopped for good; the follower is already let go. */
  onFail: (e: Error) => void;
}

/** Starts the listener; `next` gets each snapshot. Returns its stop function. */
export type Attach = (next: (docs: Doc[], changes: Change[]) => void, fail: (e: Error) => void) => () => void;

interface Entry {
  docs: Doc[] | null;
  followers: Set<Follower>;
  stop: () => void;
  linger?: ReturnType<typeof setTimeout>;
}

export const LINGER_MS = 5 * 60_000;

const g = globalThis as typeof globalThis & { __keelBoardHub?: Map<string, Entry> };
const entries: Map<string, Entry> = (g.__keelBoardHub ??= new Map());

/**
 * Follow the query `id` names (the same id: the same query). A follower of one that
 * already has data is called at once, before this returns. Returns the let-go
 * function, and whether that data came from memory.
 */
export function follow(id: string, attach: Attach, f: Follower, lingerMs = LINGER_MS): { leave: () => void; fromMemory: boolean } {
  let e = entries.get(id);
  if (e) {
    clearTimeout(e.linger);
    e.linger = undefined;
    e.followers.add(f);
  } else {
    const made: Entry = { docs: null, followers: new Set([f]), stop: () => {} };
    e = made;
    entries.set(id, made);
    made.stop = attach(
      (docs, changes) => {
        if (entries.get(id) !== made) return;
        const first = made.docs === null;
        made.docs = docs;
        for (const x of [...made.followers]) x.onDocs(docs, first ? null : changes);
      },
      (err) => {
        if (entries.get(id) !== made) return;
        entries.delete(id); // the next follower attaches a new one
        clearTimeout(made.linger);
        const all = [...made.followers];
        made.followers.clear();
        for (const x of all) x.onFail(err);
      },
    );
  }
  const entry = e;
  const fromMemory = entry.docs !== null;
  if (entry.docs) f.onDocs(entry.docs, null);
  return {
    fromMemory,
    leave: () => {
      if (!entry.followers.delete(f) || entry.followers.size > 0 || entries.get(id) !== entry) return;
      entry.linger = setTimeout(() => {
        entries.delete(id);
        entry.stop();
      }, lingerMs);
      entry.linger.unref?.();
    },
  };
}

/** How many listeners are attached now (the ones lingering included). */
export const attachedListeners = (): number => entries.size;
