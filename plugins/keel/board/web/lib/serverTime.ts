// lib/serverTime.ts — web twin of src/lib/db/server-time.ts (the board does not import the
// daemon's code). A write that needs the STORE's time carries SERVER_TIME in that top-level field
// (the daemon stamps it when the write lands); Firestore stores a Timestamp, and everything the
// board shows is an ISO string.

/** The marker a queued write holds where the store's time goes (= src/lib/db/server-time.ts). */
export const SERVER_TIME = '$keel:serverTime';

type Doc = Record<string, unknown>;

function isTimestamp(v: unknown): v is { toDate(): Date } {
  return typeof v === 'object' && v !== null && typeof (v as { toDate?: unknown }).toDate === 'function';
}

/** `doc` with each top-level Firestore Timestamp turned into an ISO string (a copy only when there was one). */
export function readStamps<T extends Doc>(doc: T): T {
  let out: Doc | null = null;
  for (const [k, v] of Object.entries(doc)) {
    if (!isTimestamp(v)) continue;
    out ??= { ...doc };
    out[k] = v.toDate().toISOString();
  }
  return (out ?? doc) as T;
}

/** A doc overlaid with a write that is still queued: the marker shows as "now" until the daemon stamps it. */
export function pendingStamps<T extends Doc>(doc: T, now: () => string = () => new Date().toISOString()): T {
  let out: Doc | null = null;
  for (const [k, v] of Object.entries(doc)) {
    if (v !== SERVER_TIME) continue;
    out ??= { ...doc };
    out[k] = now();
  }
  return (out ?? doc) as T;
}
