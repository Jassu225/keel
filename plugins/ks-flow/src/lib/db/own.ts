// lib/db/own.ts — rule 1 of docs/ks-flow-links-spec.md ("own rows only"): a
// device reads from its store only the rows it wrote itself.
//
// A row counts as this device's when its `deviceId` equals the device or when
// it has none. A store that was always one device's (every PocketBase store
// until now) holds rows written before the field existed. On Firestore each
// device reads only its own part of the database (lib/db/rooted.ts), where the
// filter keeps every row; it still picks one device's rows out of the flat
// layout 0.9 wrote, for the port tool and the first copy (lib/first-copy.ts,
// which leaves the rows with no device to the master device). Without a device
// id the filter returns every row, so `port-store export` (the whole store)
// calls the same reads unchanged.
//
// This is an in-memory filter on purpose, for every provider. Firestore cannot
// answer "deviceId is this one or missing" in a query (a `where deviceId ==`
// query never returns a doc that lacks the field, and a second query for the
// missing ones does not exist), and PocketBase keeps the doc in a JSON column
// with no `deviceId` column to filter on. The collections are small (a
// project's cards, sessions and the newest runs), so the reads fetch the
// collection and keep the own rows. No composite index is involved.

/** The rows that belong to `deviceId`: its own and those with no `deviceId`. All rows when `deviceId` is not given. */
export function ownRows<T extends { deviceId?: string | null }>(rows: T[], deviceId?: string): T[] {
  if (!deviceId) return rows;
  return rows.filter((r) => !r.deviceId || r.deviceId === deviceId);
}
