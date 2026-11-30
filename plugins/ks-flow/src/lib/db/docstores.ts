// lib/db/docstores.ts — every store of a provider over one DocDb: the
// sessions writer and source, the backups, the Briefing store, the device store
// and the Slack name cache. The Firestore provider (providers/firestore.ts)
// runs it over Firestore by path; the memory provider over MemoryDocDb, so the
// tests run the same code Firestore does.
//
// Paths are relative to the DocDb: on Firestore that is this device's own part
// (`ksFlowDevices/<deviceId>/…`, lib/db/rooted.ts), so every read here reads
// only this device's rows. The `ownRows` filters (lib/db/own.ts) stay: on a
// device's own part they keep every row, and the port tool runs the same reads
// over the flat layout that 0.9 wrote, where they pick out one device's rows.
//
// Every read is a plain query on one collection, answerable by Firestore's
// automatic single-field indexes: at most one `where` (on one field), or one
// ordering with a limit, never both (that would need a composite index).
//
// Writes are whole-doc `set`s, matching the PocketBase provider (its `data`
// column is replaced on every upsert): a merge would keep fields the new doc no
// longer has (a cleared `dueAt`, keys dropped from a card's `state`). Only
// `markArchived` merges, as it writes one field.
import { docDeviceStore, docSlackNames } from './devicestore.js';
import { ownRows } from './own.js';
import type {
  BackupRunDoc,
  BackupStore,
  BackupUnitDoc,
  BriefingItemDoc,
  BriefingItemFilter,
  BriefingRunDoc,
  BriefingStore,
  DailyLogDoc,
  DeviceStore,
  DocDb,
  ListOrder,
  MasterEventDoc,
  ReminderDoc,
  SessionDoc,
  SessionSource,
  SessionWriter,
  SlackNamesStore,
  Unsubscribe,
  WatchWhere,
  WorkUnitDoc,
} from './types.js';

export const COLL = {
  sessions: 'sessions',
  workUnits: 'workUnits',
  reminders: 'reminders',
  backupUnits: 'backupUnits',
  backupRuns: 'backupRuns',
  briefingItems: 'briefingItems',
  briefingRuns: 'briefingRuns',
  dailyLogs: 'dailyLogs',
  masterEvents: 'masterEvents',
} as const;

const MAX_BATCH = 500;

/** Firestore refuses `undefined` fields (optional ones left out); a JSON round-trip drops them. */
function plain(doc: object): Record<string, unknown> {
  return JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
}

export interface DocStores {
  writer: SessionWriter;
  source: SessionSource;
  backups: BackupStore;
  briefing: BriefingStore;
  devices: DeviceStore;
  slackNames: SlackNamesStore;
}

export function docStores(db: DocDb): DocStores {
  const rows = async <T>(coll: string, where?: WatchWhere[], order?: ListOrder): Promise<T[]> =>
    (await db.list(coll, undefined, where, order)).map((d) => d.data as T);
  const one = async <T>(path: string): Promise<T | null> => ((await db.get(path)) as T | null) ?? null;
  const set = (coll: string, id: string, doc: object): Promise<void> => db.write([{ op: 'set', path: `${coll}/${id}`, data: plain(doc) }]);
  const subscribe = <T>(coll: string, onChange: (docs: T[]) => void, where?: WatchWhere[]): Unsubscribe =>
    db.watch ? db.watch(coll, [], (docs) => onChange(docs.map((d) => d.data as T)), undefined, where ? { where } : {}) : () => {};
  const remove = (coll: string, id: string): Promise<void> => db.write([{ op: 'delete', path: `${coll}/${id}` }]);
  const inProject: WatchWhere[] = [{ field: 'inProject', op: '==', value: true }];

  const getReminders = (): Promise<ReminderDoc[]> => rows<ReminderDoc>(COLL.reminders);

  const writer: SessionWriter = {
    upsertSession: (_p, doc: SessionDoc) => set(COLL.sessions, doc.sessionId, doc),
    async upsertMany(_p, docs: SessionDoc[]) {
      for (let i = 0; i < docs.length; i += MAX_BATCH) {
        await db.write(docs.slice(i, i + MAX_BATCH).map((doc) => ({ op: 'set' as const, path: `${COLL.sessions}/${doc.sessionId}`, data: plain(doc) })));
      }
    },
    upsertWorkUnit: (_p, doc: WorkUnitDoc) => set(COLL.workUnits, doc.unitId, doc),
    markArchived: (_p, id) => db.write([{ op: 'merge', path: `${COLL.sessions}/${id}`, data: { archived: true } }]),
    deleteSession: (_p, id) => remove(COLL.sessions, id),
    getReminders: () => getReminders(),
    getReminder: (_p, uid) => one<ReminderDoc>(`${COLL.reminders}/${uid}`),
    upsertReminder: (_p, doc: ReminderDoc) => set(COLL.reminders, doc.uid, doc),
    deleteReminder: (_p, uid) => db.write([{ op: 'delete', path: `${COLL.reminders}/${uid}` }]),
  };

  const source: SessionSource = {
    getWorkUnits: async (_p, deviceId) => ownRows(await rows<WorkUnitDoc>(COLL.workUnits), deviceId),
    getSessions: async (_p, deviceId) => ownRows(await rows<SessionDoc>(COLL.sessions, inProject), deviceId),
    getReminders: () => getReminders(),
    subscribeWorkUnits: (_p, onChange) => subscribe<WorkUnitDoc>(COLL.workUnits, onChange),
    subscribeSessions: (_p, onChange) => subscribe<SessionDoc>(COLL.sessions, onChange, inProject),
    subscribeReminders: (_p, onChange) => subscribe<ReminderDoc>(COLL.reminders, onChange),
  };

  const backups: BackupStore = {
    getBackupUnits: async (_p, deviceId) => ownRows(await rows<BackupUnitDoc>(COLL.backupUnits), deviceId),
    upsertBackupUnit: (_p, doc) => set(COLL.backupUnits, doc.uid, doc),
    getBackupRuns: async (_p, deviceId) => ownRows(await rows<BackupRunDoc>(COLL.backupRuns, undefined, { orderBy: 'startedAt', desc: true }), deviceId),
    upsertBackupRun: (_p, doc) => set(COLL.backupRuns, doc.uid, doc),
    deleteBackupUnit: (_p, uid) => remove(COLL.backupUnits, uid),
    deleteBackupRun: (_p, uid) => remove(COLL.backupRuns, uid),
  };

  const allMasterEvents = (): Promise<MasterEventDoc[]> => rows<MasterEventDoc>(COLL.masterEvents, undefined, { orderBy: 'at', desc: true });
  const briefing: BriefingStore = {
    async getBriefingItems(_p, filter: BriefingItemFilter = {}) {
      // One field in the query (no composite index); a second one is checked here.
      const where: WatchWhere[] = filter.status
        ? [{ field: 'status', op: '==', value: filter.status }]
        : filter.groupKey
          ? [{ field: 'groupKey', op: '==', value: filter.groupKey }]
          : [];
      return (await rows<BriefingItemDoc>(COLL.briefingItems, where.length ? where : undefined))
        .filter((d) => !filter.groupKey || d.groupKey === filter.groupKey)
        .sort((a, b) => String(a.dueAt).localeCompare(String(b.dueAt)));
    },
    getBriefingItem: (_p, uid) => one<BriefingItemDoc>(`${COLL.briefingItems}/${uid}`),
    upsertBriefingItem: (_p, doc) => set(COLL.briefingItems, doc.uid, doc),
    getBriefingRuns: () => rows<BriefingRunDoc>(COLL.briefingRuns, undefined, { orderBy: 'startedAt', desc: true }),
    getBriefingRun: (_p, uid) => one<BriefingRunDoc>(`${COLL.briefingRuns}/${uid}`),
    upsertBriefingRun: (_p, doc) => set(COLL.briefingRuns, doc.uid, doc),
    getDailyLog: (_p, date) => one<DailyLogDoc>(`${COLL.dailyLogs}/${date}`),
    getDailyLogs: () => rows<DailyLogDoc>(COLL.dailyLogs, undefined, { orderBy: 'date', desc: true }),
    upsertDailyLog: (_p, doc) => set(COLL.dailyLogs, doc.uid, doc),
    async getMasterEvents(_p, limit = 200, deviceId) {
      // For one device the filter runs in memory (lib/db/own.ts), so the limit has to follow it.
      if (deviceId) return ownRows(await allMasterEvents(), deviceId).slice(0, limit);
      return rows<MasterEventDoc>(COLL.masterEvents, undefined, { orderBy: 'at', desc: true, limit });
    },
    upsertMasterEvent: (_p, doc) => set(COLL.masterEvents, doc.uid, doc),
    getAllMasterEvents: async (_p, deviceId) => ownRows(await allMasterEvents(), deviceId),
    deleteBriefingItem: (_p, uid) => remove(COLL.briefingItems, uid),
    deleteBriefingRun: (_p, uid) => remove(COLL.briefingRuns, uid),
    deleteDailyLog: (_p, uid) => remove(COLL.dailyLogs, uid),
    deleteMasterEvent: (_p, uid) => remove(COLL.masterEvents, uid),
  };

  return { writer, source, backups, briefing, devices: docDeviceStore(db), slackNames: docSlackNames(db) };
}
