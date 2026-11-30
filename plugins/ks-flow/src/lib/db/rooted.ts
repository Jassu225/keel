// lib/db/rooted.ts — each device in its own part of a Firestore database
// (docs/ks-flow-links-spec.md section 13).
//
// On Firestore, ks-flow 0.10 reads and writes only under
// `<firestore_root>/<deviceId>/…` (the root's default name is `ksFlowDevices`):
// `ksFlowDevices/<id>/workUnits/<unitId>`, `ksFlowDevices/<id>/meta/settings`,
// `ksFlowDevices/<id>/reminders/<uid>`. Every collection keeps its name under
// the root, so two Macs in one database never share a document path.
//
// `rootedDocDb` is the ONE place the daemon side puts the prefix on a path: the
// Firestore provider (providers/firestore.ts) and the memory provider wrap
// their DocDb in it, and everything above (lib/db/docstores.ts,
// lib/db/devicestore.ts, lib/live-sources.ts) keeps writing `workUnits/KAR-1`.
// The paths handed to the outbox are the full ones, so a queued write names
// the part it is for; an outbox entry without the prefix is from 0.9 and is
// applied to the flat layout as it is.
//
// The flat layout at the database root (what 0.9 wrote) is a DocDb with no
// prefix. It is read once, by the first copy (lib/first-copy.ts) and by
// `ks-flow port-store export`, and written only by the mark and `unmark`.
import type { StoreOp } from './outbox.js';
import type { DocDb } from './types.js';

/** The root collection of the devices' parts, unless `firestore_root` names another. */
export const DEFAULT_FIRESTORE_ROOT = 'ksFlowDevices';

/** The person-level collections: only the master device writes them (rule 2). */
export const PERSON_LEVEL = ['reminders', 'briefingItems', 'briefingRuns', 'dailyLogs'] as const;

const SEGMENT = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * The path of a device's part: `<root>/<deviceId>`. Throws on a root or an id
 * that is not one plain path segment (a slash would put the part somewhere
 * else in the database).
 */
export function devicePrefix(root: string, deviceId: string): string {
  if (!SEGMENT.test(root)) throw new Error(`firestore_root "${root}" is not a plain name (letters, digits, - and _ only)`);
  if (!SEGMENT.test(deviceId)) throw new Error(`the device id "${deviceId}" cannot name a part of the store (letters, digits, - and _ only)`);
  return `${root}/${deviceId}`;
}

/** `path` under `prefix` ('' = the path itself). */
export function underPrefix(prefix: string, path: string): string {
  return prefix ? `${prefix}/${path}` : path;
}

/**
 * True when `path` is a document of a person-level collection inside the part
 * `prefix` (`<prefix>/reminders/<uid>` and the like). A path from the flat
 * layout is never one: it is a 0.9 write, applied as it is.
 */
export function isPersonLevelPath(path: string, prefix: string): boolean {
  if (!prefix || !path.startsWith(`${prefix}/`)) return false;
  const rest = path.slice(prefix.length + 1).split('/');
  return rest.length === 2 && (PERSON_LEVEL as readonly string[]).includes(rest[0]);
}

/**
 * The outbox's `refuse` for a device's part: a queued person-level write is
 * refused at flush time while this device is not the master device (rule 2),
 * so it is moved to outbox/failed/ instead of landing in a store nothing reads
 * it from. A write without the prefix (0.9's, flat) is never refused here.
 */
export function refusePersonWrites(prefix: string, isMaster: () => boolean): (entry: { path: string }) => string | null {
  return (e) => (isPersonLevelPath(e.path, prefix) && !isMaster() ? 'a person-level write, and this device is not the master device now' : null);
}

/** A DocDb whose every path lies under `prefix` (no prefix: the DocDb itself). */
export function rootedDocDb(db: DocDb, prefix: string): DocDb {
  if (!prefix) return db;
  const at = (p: string): string => `${prefix}/${p}`;
  const ops = (list: StoreOp[]): StoreOp[] => list.map((o) => ({ ...o, path: at(o.path) }));
  const out: DocDb = {
    get: (path) => db.get(at(path)),
    list: (coll, fields, where, order) => db.list(at(coll), fields, where, order),
    create: (path, data) => db.create(at(path), data),
    write: (list) => db.write(ops(list)),
  };
  if (db.watch) out.watch = (coll, fields, onChange, onError, query) => db.watch!(at(coll), fields, onChange, onError, query);
  if (db.transact) out.transact = (path, fn) => db.transact!(at(path), fn);
  if (db.watchDoc) out.watchDoc = (path, onChange, onError) => db.watchDoc!(at(path), onChange, onError);
  return out;
}

/**
 * A DocDb whose writes go through an outbox (anything with `write(ops)`), the
 * way the Firestore provider's do: reads, `create` and `transact` stay direct.
 * The tests build the Firestore provider's shape from it over MemoryDocDb.
 */
export function queuedDocDb(db: DocDb, outbox: { write(ops: StoreOp[]): Promise<void> }): DocDb {
  const out: DocDb = {
    get: (path) => db.get(path),
    list: (coll, fields, where, order) => db.list(coll, fields, where, order),
    create: (path, data) => db.create(path, data),
    write: (list) => outbox.write(list),
  };
  if (db.watch) out.watch = db.watch.bind(db);
  if (db.transact) out.transact = db.transact.bind(db);
  if (db.watchDoc) out.watchDoc = db.watchDoc.bind(db);
  return out;
}
