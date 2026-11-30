// lib/fsroot.ts — SERVER-side: where this device's documents live in a
// Firestore database (docs/ks-flow-links-spec.md section 13), the board's twin
// of src/lib/db/rooted.ts.
//
// On Firestore every device reads and writes only under
// `<firestore_root>/<deviceId>/…` (default root `ksFlowDevices`); the
// collections keep their names there. `fsPath` is the board's ONE way to name
// a Firestore collection or document (lib/serverdb.ts and the live route,
// app/api/store/live, build every path with it), so nothing the board reads or
// writes lies outside this device's part. The flat layout at the database root
// (what ks-flow 0.9 wrote) is never read or written by the board.
//
// `liveQueries` is the plan of the live route's listeners: plain data (a
// collection path, at most one single-field `where`, or one ordering with a
// limit), so a test can check every path and every query without Firestore.
// No query combines a `where` with an ordering on another field, and none has
// two `where`s: Firestore's automatic single-field indexes answer each one.

/** The root collection of the devices' parts, unless `firestore_root` names another. */
export const DEFAULT_FIRESTORE_ROOT = 'ksFlowDevices';

const SEGMENT = /^[A-Za-z0-9_-]{1,80}$/;

/** The path of a device's part: `<root>/<deviceId>`. Throws on a root or id that is not one plain path segment. */
export function devicePart(root: string, deviceId: string): string {
  if (!SEGMENT.test(root)) throw new Error(`firestore_root "${root}" is not a plain name (letters, digits, - and _ only)`);
  if (!SEGMENT.test(deviceId)) throw new Error(`the device id "${deviceId}" cannot name a part of the store (letters, digits, - and _ only)`);
  return `${root}/${deviceId}`;
}

/** A collection or document path inside a device's part (`part` from devicePart). */
export function fsPath(part: string, path: string): string {
  return `${part}/${path}`;
}

export type LiveScope = 'board' | 'briefing' | 'activity';

/** One listener of the live route, as data. */
export interface LiveQuery {
  key: string;
  /** Not this device's to read (person-level data on a device that is not the master): sent empty. */
  empty?: true;
  /** A single document (this device's own record), its full path. */
  doc?: string;
  /** The collection's full path (also the outbox overlay's collection path). */
  coll?: string;
  idField?: string;
  /** One single-field filter. */
  where?: { field: string; op: '==' | '>='; value: string | boolean };
  /** One ordering with a limit (never together with `where`). */
  orderBy?: { field: string; desc: boolean; limit: number };
}

export const LIVE_LIMITS = {
  /** Briefing: items archived within this many days (lib/useBriefing.ts WINDOW_DAYS). */
  windowDays: 60,
  briefingRuns: 100,
  masterEvents: 200,
  backupRuns: 50,
  /** The message board's newest commands (the Commands page). */
  commands: 200,
} as const;

/**
 * The live route's listeners for one scope: every one under this device's part
 * `part`. On a device that is not the master, the person-level keys are sent
 * empty (rule 2). `now` fixes the 60-day window.
 */
export function liveQueries(scope: LiveScope, part: string, self: string, isMaster: boolean, now: number): LiveQuery[] {
  const col = (name: string): string => fsPath(part, name);
  if (scope === 'board') {
    return [
      { key: 'devices', doc: fsPath(part, `devices/${self}`), coll: col('devices'), idField: 'deviceId' },
      { key: 'workUnits', coll: col('workUnits'), idField: 'unitId' },
      { key: 'sessions', coll: col('sessions'), idField: 'sessionId', where: { field: 'inProject', op: '==', value: true } },
      isMaster ? { key: 'reminders', coll: col('reminders'), idField: 'uid' } : { key: 'reminders', empty: true },
    ];
  }
  if (scope === 'briefing') {
    if (!isMaster) return ['openItems', 'recentItems', 'runs', 'dailyLogs'].map((key) => ({ key, empty: true as const }));
    const since = new Date(now - LIVE_LIMITS.windowDays * 86_400_000).toISOString();
    return [
      // Two single-field queries on one collection (no composite index), merged by the client.
      { key: 'openItems', coll: col('briefingItems'), idField: 'uid', where: { field: 'status', op: '==', value: 'open' } },
      { key: 'recentItems', coll: col('briefingItems'), idField: 'uid', where: { field: 'archivedAt', op: '>=', value: since } },
      { key: 'runs', coll: col('briefingRuns'), idField: 'uid', orderBy: { field: 'startedAt', desc: true, limit: LIVE_LIMITS.briefingRuns } },
      { key: 'dailyLogs', coll: col('dailyLogs'), idField: 'uid', where: { field: 'date', op: '>=', value: since.slice(0, 10) } },
    ];
  }
  return [
    { key: 'masterEvents', coll: col('masterEvents'), idField: 'uid', orderBy: { field: 'at', desc: true, limit: LIVE_LIMITS.masterEvents } },
    // Only a change signal: the runs themselves come from /api/backup-runs.
    { key: 'backupRuns', coll: col('backupRuns'), orderBy: { field: 'startedAt', desc: true, limit: LIVE_LIMITS.backupRuns } },
    // The commands sent to this device: its part holds no others.
    { key: 'deviceCommands', coll: col('deviceCommands'), idField: 'uid', orderBy: { field: 'createdAt', desc: true, limit: LIVE_LIMITS.commands } },
  ];
}

/** What `toQuery` needs of a Firestore query (firebase-admin's Query has it; a test passes a recorder). */
export interface QueryLike<Q> {
  where(field: string, op: '==' | '>=', value: string | boolean): Q;
  orderBy(field: string, dir: 'asc' | 'desc'): Q;
  limit(n: number): Q;
}

/** A planned listener as a query: the collection, then its one `where` or its one ordering with the limit. */
export function toQuery<Q extends QueryLike<Q>>(collection: (path: string) => Q, q: LiveQuery): Q {
  if (!q.coll) throw new Error(`${q.key} has no collection`);
  let query = collection(q.coll);
  if (q.where) query = query.where(q.where.field, q.where.op, q.where.value);
  if (q.orderBy) query = query.orderBy(q.orderBy.field, q.orderBy.desc ? 'desc' : 'asc').limit(q.orderBy.limit);
  return query;
}
