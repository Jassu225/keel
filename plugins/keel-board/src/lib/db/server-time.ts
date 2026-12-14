// lib/db/server-time.ts — "the store's own clock" for a field.
//
// A write that must carry the STORE's time, not this Mac's (two Macs' clocks can
// disagree, and a wrong one would always win or always lose: profileUpdatedAt,
// docs/project-layers.md "Syncing between Macs"), puts SERVER_TIME as the
// field's value. The op is plain JSON, so it survives the offline outbox
// (lib/db/outbox.ts); the time is taken where the write lands:
//   Firestore    providers/firestore.ts firestoreStore turns it into
//                FieldValue.serverTimestamp() when the write is applied (an
//                offline edit is stamped when it arrives, not when it was typed);
//   in-memory    docdb.ts stamps it with its clock;
//   PocketBase   the provider stamps it itself (it is one Mac's own store, so
//                its clock is the store's; strictly after the row's last stamp).
// Only TOP-LEVEL fields of a doc carry it (a Timestamp nested in a map is not
// converted on the way out).
//
// Firestore stores a Timestamp; every read converts it back to an ISO string
// (readStamps), so the rest of keel-board only ever sees strings. A copy of
// these two helpers lives in web/lib/serverTime.ts (the board does not import
// the daemon's code).

/** The marker a write puts where the store's time goes. Never a value a person types. */
export const SERVER_TIME = '$keel:serverTime';

type Doc = Record<string, unknown>;

/** A Firestore Timestamp, without importing firebase-admin here. */
function isTimestamp(v: unknown): v is { toDate(): Date } {
  return typeof v === 'object' && v !== null && typeof (v as { toDate?: unknown }).toDate === 'function';
}

/** `data` with each top-level SERVER_TIME replaced by `stamp()` (a copy; `data` itself is left alone). */
export function withServerTime<T extends Doc | undefined>(data: T, stamp: () => unknown): T {
  if (!data) return data;
  let out: Doc | null = null;
  for (const [k, v] of Object.entries(data)) {
    if (v !== SERVER_TIME) continue;
    out ??= { ...data };
    out[k] = stamp();
  }
  return (out ?? data) as T;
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
