// lib/live-sources.ts — the listeners the daemon keeps (lib/live-mirror.ts),
// built over the store's path-level DocDb (Firestore). Each one replaces a read
// a job used to make on a timer, and each reads only what this device may read
// from its store (docs/ks-flow-links-spec.md section 2, rules 1 and 2). On
// Firestore the DocDb is this device's own part of the database
// (`ksFlowDevices/<deviceId>/…`, lib/db/rooted.ts), so every listener below is
// a plain query on one of this device's own collections: the limits are the
// query's, and the own-rows filter on the backup listeners keeps every row (it
// stays for a DocDb without a prefix). Each query has at most one single-field
// `where`, or one ordering with a limit: no composite index.
//   self           devices/<self>                     name and label the board wrote into this device's row
//   backupRuns     the newest 100 backupRuns, own     the daily sweep check, backup status, the `backupRuns` topic
//   backupUnits    backupUnits, own                   backup status, the `backupUnits` topic
// and, on the master device only (the daemon turns them on and off):
//   reminders      reminders                          the reminder engine, the `reminders` topic
//   openItems      briefingItems where status=open    Briefing notices, the `briefingItems` topic
//   recentItems    briefingItems archived since 60 d  the `briefingItems` topic
//   briefingRuns   the newest 100 briefingRuns        the `briefingRuns` topic
//   dailyLogs      the newest 60 dailyLogs            the `dailyLogs` topic
// Nothing of another device is listened to: other devices tell this one
// through the links (lib/peer/), not the store.
import type { BackupRunDoc, BackupUnitDoc, BriefingItemDoc, BriefingRunDoc, DailyLogDoc, DeviceDoc, DocDb, ReminderDoc, WatchQuery } from './db/types.js';
import { ownRows } from './db/own.js';
import type { LiveSpec } from './live-mirror.js';

/** The newest backup runs the listener keeps: today's sweep check needs a few, Activity's history the rest. */
export const BACKUP_RUNS_KEPT = 100;
/** Archived Briefing items and daily logs the master device publishes: this many days back. */
export const PERSON_DAYS = 60;
export const BRIEFING_RUNS_KEPT = 100;
export const DAILY_LOGS_KEPT = 60;

/** The listeners the master device needs for its own work (the reminder engine, the Briefing notices): kept whether or not any device is linked. */
export const MASTER_OWN_LISTENERS = ['reminders', 'openItems'] as const;
/** The listeners that only feed the person-level topics other devices follow: kept only while this device has a link. */
export const MASTER_LINK_LISTENERS = ['recentItems', 'briefingRuns', 'dailyLogs'] as const;
/** The listeners only the master device keeps. */
export const MASTER_LISTENERS = [...MASTER_OWN_LISTENERS, ...MASTER_LINK_LISTENERS] as const;

/**
 * Whether the master-only listener `name` runs: on the master device; the ones
 * that only fill topics for other devices also need at least one link (a Mac
 * with no link has nobody to hand them to).
 */
export function masterListenerWanted(name: string, o: { master: boolean; linked: boolean }): boolean {
  if (!o.master) return false;
  return (MASTER_LINK_LISTENERS as readonly string[]).includes(name) ? o.linked : true;
}

function withUid<T>(docs: Array<{ id: string; data: Record<string, unknown> }>): T[] {
  return docs.map((d) => ({ ...d.data, uid: typeof d.data.uid === 'string' && d.data.uid ? d.data.uid : d.id }) as T);
}

function collection<T>(db: DocDb, name: string, label: string, coll: string, query?: WatchQuery, keep: (rows: T[]) => T[] = (r) => r): LiveSpec<T[]> {
  return {
    name,
    label,
    attach: (onData, onError) => db.watch!(coll, [], (docs) => onData(keep(withUid<T>(docs))), onError, query),
  };
}

export interface LiveSources {
  self: LiveSpec<DeviceDoc | null>;
  backupRuns: LiveSpec<BackupRunDoc[]>;
  backupUnits: LiveSpec<BackupUnitDoc[]>;
  reminders: LiveSpec<ReminderDoc[]>;
  openItems: LiveSpec<BriefingItemDoc[]>;
  recentItems: LiveSpec<BriefingItemDoc[]>;
  briefingRuns: LiveSpec<BriefingRunDoc[]>;
  dailyLogs: LiveSpec<DailyLogDoc[]>;
}

/**
 * The listener specs, or null where the store can't listen (PocketBase: a
 * local server, read directly as before). `now` fixes the 60-day cutoff of
 * `recentItems` when it attaches (the daemon trims older ones as it goes).
 */
export function liveSources(db: DocDb | undefined, self: string, now: () => number = Date.now): LiveSources | null {
  if (!db?.watch || !db.watchDoc) return null;
  const own = <T extends { deviceId?: string | null }>(rows: T[]): T[] => ownRows(rows, self);
  return {
    self: {
      name: 'self',
      label: "This device's record",
      attach: (d, e) => db.watchDoc!(`devices/${self}`, (doc) => d(doc ? ({ ...(doc as unknown as DeviceDoc), deviceId: self }) : null), e),
    },
    backupRuns: collection<BackupRunDoc>(db, 'backupRuns', 'Backup runs', 'backupRuns', { orderBy: 'startedAt', desc: true, limit: BACKUP_RUNS_KEPT }, own),
    backupUnits: collection<BackupUnitDoc>(db, 'backupUnits', 'Backup index', 'backupUnits', undefined, own),
    reminders: collection<ReminderDoc>(db, 'reminders', 'Reminders', 'reminders'),
    openItems: collection<BriefingItemDoc>(db, 'openItems', 'Open Briefing items', 'briefingItems', { where: [{ field: 'status', op: '==', value: 'open' }] }),
    recentItems: {
      name: 'recentItems',
      label: 'Archived Briefing items',
      attach: (d, e) =>
        db.watch!(
          'briefingItems',
          [],
          (docs) => d(withUid<BriefingItemDoc>(docs)),
          e,
          { where: [{ field: 'archivedAt', op: '>=', value: new Date(now() - PERSON_DAYS * 86_400_000).toISOString() }] },
        ),
    },
    briefingRuns: collection<BriefingRunDoc>(db, 'briefingRuns', 'Briefing runs', 'briefingRuns', { orderBy: 'startedAt', desc: true, limit: BRIEFING_RUNS_KEPT }),
    dailyLogs: collection<DailyLogDoc>(db, 'dailyLogs', 'Daily logs', 'dailyLogs', { orderBy: 'date', desc: true, limit: DAILY_LOGS_KEPT }),
  };
}
