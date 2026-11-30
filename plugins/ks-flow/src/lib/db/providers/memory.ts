// lib/db/providers/memory.ts — the in-memory provider: dry runs and the tests.
//
// Selected when KS_FLOW_DRYRUN=1 (overrides db_provider). Captures everything
// the daemon would write, with no cloud transport, and dumps a JSON summary on
// shutdown — so the full backfill → derive → join → materialize pipeline can be
// exercised end-to-end without a Firestore.
//
// It is the Firestore provider's code (lib/db/docstores.ts) over MemoryDocDb
// instead of Firestore. A test can hand in one MemoryDocDb for several
// providers and give each a `prefix` (lib/db/rooted.ts devicePrefix): that is
// several devices, each in its own part of one database, next to the flat
// layout (no prefix) that 0.9 wrote. With an `outbox`, writes go through it
// the way the Firestore provider's do.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join as pjoin } from 'node:path';
import { DATA_DIR } from '../../paths.js';
import { MemoryDocDb } from '../docdb.js';
import { COLL, docStores } from '../docstores.js';
import type { Outbox } from '../outbox.js';
import { queuedDocDb, rootedDocDb } from '../rooted.js';
import type {
  BriefingItemDoc,
  BriefingItemFilter,
  BriefingRunDoc,
  BriefingStore,
  DailyLogDoc,
  DbProvider,
  MasterEventDoc,
  SessionDoc,
  WorkUnitDoc,
} from '../types.js';
import { ownRows } from '../own.js';

/** Briefing held for the life of the process (the briefing CLI's and the master events' tests).
 * Docs are copied in and out, as a real store would. */
export class MemoryBriefing implements BriefingStore {
  items = new Map<string, BriefingItemDoc>();
  runs = new Map<string, BriefingRunDoc>();
  daily = new Map<string, DailyLogDoc>();
  async getBriefingItems(_p: string, filter: BriefingItemFilter = {}): Promise<BriefingItemDoc[]> {
    return [...this.items.values()]
      .filter((d) => (!filter.status || d.status === filter.status) && (!filter.groupKey || d.groupKey === filter.groupKey))
      .map((d) => structuredClone(d));
  }
  async getBriefingItem(_p: string, uid: string): Promise<BriefingItemDoc | null> {
    const d = this.items.get(uid);
    return d ? structuredClone(d) : null;
  }
  async upsertBriefingItem(_p: string, doc: BriefingItemDoc): Promise<void> {
    this.items.set(doc.uid, structuredClone(doc));
  }
  async getBriefingRuns(): Promise<BriefingRunDoc[]> {
    return [...this.runs.values()]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map((d) => structuredClone(d));
  }
  async getBriefingRun(_p: string, uid: string): Promise<BriefingRunDoc | null> {
    const d = this.runs.get(uid);
    return d ? structuredClone(d) : null;
  }
  async upsertBriefingRun(_p: string, doc: BriefingRunDoc): Promise<void> {
    this.runs.set(doc.uid, structuredClone(doc));
  }
  async deleteBriefingItem(_p: string, uid: string): Promise<void> {
    this.items.delete(uid);
  }
  async deleteBriefingRun(_p: string, uid: string): Promise<void> {
    this.runs.delete(uid);
  }
  async deleteDailyLog(_p: string, uid: string): Promise<void> {
    this.daily.delete(uid);
  }
  async deleteMasterEvent(_p: string, uid: string): Promise<void> {
    this.masterEvents.delete(uid);
  }
  async getDailyLog(_p: string, date: string): Promise<DailyLogDoc | null> {
    const d = this.daily.get(date);
    return d ? structuredClone(d) : null;
  }
  async getDailyLogs(): Promise<DailyLogDoc[]> {
    return [...this.daily.values()].sort((a, b) => b.date.localeCompare(a.date)).map((d) => structuredClone(d));
  }
  async upsertDailyLog(_p: string, doc: DailyLogDoc): Promise<void> {
    this.daily.set(doc.uid, structuredClone(doc));
  }
  masterEvents = new Map<string, MasterEventDoc>();
  async getMasterEvents(_p: string, limit = 200, deviceId?: string): Promise<MasterEventDoc[]> {
    return ownRows([...this.masterEvents.values()], deviceId)
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, limit)
      .map((d) => structuredClone(d));
  }
  async upsertMasterEvent(_p: string, doc: MasterEventDoc): Promise<void> {
    this.masterEvents.set(doc.uid, structuredClone(doc));
  }
  async getAllMasterEvents(_p: string, deviceId?: string): Promise<MasterEventDoc[]> {
    return this.getMasterEvents(_p, Number.MAX_SAFE_INTEGER, deviceId);
  }
}

export interface MemoryProviderOptions {
  /** The fake database (default: a new, empty one). */
  db?: MemoryDocDb;
  /** Where this provider's documents live in it: '' (default) the root, else a device's part. */
  prefix?: string;
  /** Writes go through this outbox, as on Firestore. */
  outbox?: Outbox;
}

export function createMemoryProvider(o: MemoryProviderOptions = {}): DbProvider {
  const mem = o.db ?? new MemoryDocDb();
  const prefix = o.prefix ?? '';
  const docs = rootedDocDb(o.outbox ? queuedDocDb(mem, o.outbox) : mem, prefix);
  const s = docStores(docs);
  const writer = {
    ...s.writer,
    /** The dry run's dump of what the daemon wrote (<dataDir>/dryrun-dump.json). */
    async close(): Promise<void> {
      const sessions = (await docs.list(COLL.sessions)).map((d) => d.data as unknown as SessionDoc);
      const workUnits = (await docs.list(COLL.workUnits)).map((d) => d.data as unknown as WorkUnitDoc);
      const dump = {
        writes: mem.batches.length,
        sessionCount: sessions.length,
        workUnitCount: workUnits.length,
        waitingUnits: workUnits.filter((u) => u.waiting?.active).length,
        sessions,
        workUnits,
      };
      const out = pjoin(DATA_DIR, 'dryrun-dump.json');
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify(dump, null, 2));
      console.log(`[ks-flow] DRYRUN dump → ${out}  (sessions=${sessions.length} workUnits=${workUnits.length})`);
    },
  };
  return {
    name: 'memory',
    prefix,
    devices: () => s.devices,
    slackNames: () => s.slackNames,
    docDb: () => docs,
    writer: () => writer,
    source: () => s.source,
    backups: () => s.backups,
    briefing: () => s.briefing,
    ...(o.outbox ? { outbox: () => o.outbox! } : {}),
  };
}
