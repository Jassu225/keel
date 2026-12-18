// lib/db/providers/pocketbase.ts — the local default provider, and the ONLY
// PocketBase-aware module on the daemon side. PocketBase is a single local
// binary (SQLite inside) exposing a REST API + realtime SSE — effectively a
// zero-config local Firestore. The daemon writes over REST; the browser board
// ships its own PocketBase client under web/ and subscribes for realtime.
//
// Storage model: one collection per doc kind (projects / work_units /
// sessions). The full provider-agnostic doc lives in the `data` json field;
// `key` is our own id (projectId / a card's uid `<projectId>~<unit>` /
// sessionId), uniquely indexed so we can upsert. `projectKey` + `inProject`
// mirror two fields out of `data` purely so the board can filter server-side.
// A read called with ANY_PROJECT ('', lib/projects.ts) leaves the projectKey
// filter out: the rows about the person (Briefing, master events, notes) and
// the daemon's reads over every project. Schema is provisioned by pb_migrations.
import { join } from 'node:path';
import PocketBase from 'pocketbase';
import { dataDir, type Config } from '../../config.js';
import { storeWriteBlock, storeWriteWaits } from '../../versioning.js';
import { applyMerge } from '../merge.js';
import { finishList, mergedRecord, recordDataProblem, recordPatchProblem } from '../../plugin-records.js';
import { WriteGate } from '../write-gate.js';
import type {
  BackupRunDoc,
  BackupStore,
  BackupUnitDoc,
  BriefingItemDoc,
  BriefingItemFilter,
  BriefingRunDoc,
  BriefingStore,
  DailyLogDoc,
  DbProvider,
  DeviceDoc,
  DeviceStore,
  MasterEventDoc,
  MasterRequestDoc,
  PluginRecordDoc,
  PluginRecordFilter,
  SettingsDoc,
  LegacyProjectDoc,
  ProfileVersionDoc,
  ProjectDoc,
  PushProfileResult,
  ReminderDoc,
  SessionDoc,
  SessionSource,
  SessionWriter,
  Unsubscribe,
  WorkUnitDoc,
} from '../types.js';
import { PROFILE_KEEP, ProjectRowMissingError, UnitPrefixTakenError } from '../types.js';
import { firstFreeNumber, nextNumber, profileVersionId, raiseCounterPatch, stampMs, versionMs } from '../devicestore.js';
import { assertStillMine, PB_LOCK_OPTIONS, PB_REQUEST_TIMEOUT_MS, withFileLock, type HeldLock } from '../file-lock.js';

// `projects` also holds the retired meta/project row (data = LegacyProjectDoc)
// under LEGACY_PROJECT_KEY, which is never a project id; a project row
// (ProjectDoc) has key = its id. Older code keyed the legacy row by a project
// id (a hash, or the first followed project's id): read there too, and a
// project row created later fills that row (createProjectIfAbsent).
const PROJECTS = 'projects';
export const LEGACY_PROJECT_KEY = 'legacy-meta-project';
/** A `projects` row's data that is a project row (not the legacy meta/project). */
const isProjectData = (d: unknown): boolean =>
  !!d && typeof (d as { name?: unknown }).name === 'string' && typeof (d as { colour?: unknown }).colour === 'string';
const WORK_UNITS = 'work_units';
const SESSIONS = 'sessions';
const REMINDERS = 'reminders';
const BACKUP_UNITS = 'backup_units';
const BACKUP_RUNS = 'backup_runs';
const BRIEFING_ITEMS = 'briefing_items';
const BRIEFING_RUNS = 'briefing_runs';
const DAILY_LOGS = 'daily_logs';
const MASTER_EVENTS = 'master_events';
const DEVICES = 'devices';
const META = 'meta';
const MASTER_REQUESTS = 'master_requests';
const PROFILE_VERSIONS = 'profile_versions';
const PLUGIN_RECORDS = 'plugin_records';

/** `projectKey={:k}`, or no filter for ANY_PROJECT (''): every project's rows. */
function projectFilter(pb: PocketBase, projectId: string, more = '', params: Record<string, unknown> = {}): string {
  if (!projectId) return more ? pb.filter(more, params) : '';
  return pb.filter(more ? `projectKey={:k} && ${more}` : 'projectKey={:k}', { ...params, k: projectId });
}

function statusOf(e: unknown): number {
  return (e as { status?: number } | null)?.status ?? 0;
}

/** Delete the record `filter` finds in `col`; nothing happens when there is none (404). Any other failure is thrown: an unreachable store is not "gone". */
async function deleteWhere(pb: PocketBase, col: string, filter: string, forget?: () => void): Promise<void> {
  let id: string;
  try {
    id = (await pb.collection(col).getFirstListItem(filter)).id;
  } catch (e) {
    if (statusOf(e) === 404) return;
    throw e;
  }
  try {
    await pb.collection(col).delete(id);
  } catch (e) {
    if (statusOf(e) !== 404) throw e;
  }
  forget?.();
}

/** How long one PocketBase call may take: a server that never answers must not hold a caller for ever. */
export const POCKETBASE_TIMEOUT_MS = PB_REQUEST_TIMEOUT_MS;

/** What a PocketBase call that ran out of time throws. */
export class PocketbaseTimeout extends Error {
  constructor(path: string, ms: number) {
    super(`PocketBase did not answer ${path} within ${ms} ms`);
    this.name = 'PocketbaseTimeout';
  }
}

/**
 * Every request the SDK makes (`send`, which each collection call, the batch and the filters' callers go through)
 * is aborted after `ms` (the whole exchange, the body included) and throws a PocketbaseTimeout; a signal the
 * caller passed still aborts it too. Realtime subscriptions are not requests and are not covered.
 */
export function withTimeout(pb: PocketBase, ms: number): PocketBase {
  const send = pb.send.bind(pb) as (path: string, options?: Record<string, unknown>) => Promise<unknown>;
  (pb as unknown as { send: typeof send }).send = (path, options) => {
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, ms);
    const theirs = options?.signal as AbortSignal | undefined;
    if (theirs) {
      if (theirs.aborted) ctl.abort();
      else theirs.addEventListener('abort', () => ctl.abort(), { once: true });
    }
    return send(path, { ...options, signal: ctl.signal })
      .catch((e: unknown) => {
        throw timedOut ? new PocketbaseTimeout(path, ms) : e;
      })
      .finally(() => clearTimeout(timer));
  };
  return pb;
}

function client(cfg: Config): PocketBase {
  const pb = new PocketBase(cfg.pocketbaseUrl);
  withTimeout(pb, cfg.pocketbaseTimeoutMs ?? POCKETBASE_TIMEOUT_MS);
  // The daemon is long-lived and fires overlapping requests; PocketBase's SDK
  // auto-cancels same-key in-flight requests by default, which would abort our
  // upserts. Disable it.
  pb.autoCancellation(false);
  return pb;
}

class PocketbaseWriter implements SessionWriter {
  private pb: PocketBase;
  // key → PocketBase record id, so steady-state upserts are a single PATCH.
  private ids = new Map<string, string>();
  constructor(
    cfg: Config,
    private gate: WriteGate,
  ) {
    this.pb = client(cfg);
  }

  /** Insert-or-update a record identified by our own `key`. Mirrors the
   * merge semantics of the other providers: only the supplied fields change. */
  private async upsert(
    col: string,
    key: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    const cacheKey = `${col}:${key}`;
    let id = this.ids.get(cacheKey);
    if (!id) {
      try {
        const rec = await this.pb
          .collection(col)
          .getFirstListItem(this.pb.filter('key={:k}', { k: key }));
        id = rec.id;
        this.ids.set(cacheKey, id);
      } catch {
        // 404 → falls through to create
      }
    }
    if (id) {
      try {
        await this.pb.collection(col).update(id, body);
        return;
      } catch (e) {
        if (statusOf(e) === 404) this.ids.delete(cacheKey);
        else throw e;
      }
    }
    const rec = await this.pb.collection(col).create({ key, ...body });
    this.ids.set(cacheKey, rec.id);
  }

  async upsertSession(projectId: string, doc: SessionDoc): Promise<void> {
    if (this.gate.drop()) return;
    await this.upsert(SESSIONS, doc.sessionId, {
      projectKey: projectId,
      inProject: doc.inProject,
      archived: doc.archived,
      data: doc,
    });
  }

  async upsertMany(projectId: string, docs: SessionDoc[]): Promise<void> {
    if (docs.length && this.gate.drop(docs.length)) return;
    for (const doc of docs) await this.upsertSession(projectId, doc);
  }

  async upsertWorkUnit(projectId: string, doc: WorkUnitDoc): Promise<void> {
    // key = the card's uid (`<projectId>~<unit>`); a doc without one (older code) keeps its bare unit.
    if (this.gate.drop()) return;
    await this.upsert(WORK_UNITS, doc.uid || doc.unitId, { projectKey: projectId, data: doc });
  }

  /** The retired meta/project row, under its own key: never a project id (a project row would be refused there). */
  async upsertProject(doc: LegacyProjectDoc): Promise<void> {
    if (this.gate.drop()) return;
    await this.upsert(PROJECTS, LEGACY_PROJECT_KEY, { projectKey: doc.projectId, data: doc });
  }

  async markArchived(projectId: string, id: string): Promise<void> {
    // Merge archived=true; leaves `data` untouched if the record exists (and its projectKey, for ANY_PROJECT).
    if (this.gate.drop()) return;
    await this.upsert(SESSIONS, id, projectId ? { projectKey: projectId, archived: true } : { archived: true });
  }

  // ── reminders ─────────────────────────────────────────────────────────────
  // The reminders collection is keyed by `uid` (not `key`), so it can't use the
  // shared `key`-based upsert helper above.
  async getReminders(projectId: string): Promise<ReminderDoc[]> {
    const recs = await this.pb.collection(REMINDERS).getFullList({ filter: projectFilter(this.pb, projectId) });
    return recs.map((r) => r.data as ReminderDoc);
  }

  async upsertReminder(projectId: string, doc: ReminderDoc): Promise<void> {
    if (this.gate.drop()) return;
    const cacheKey = `${REMINDERS}:${doc.uid}`;
    const body = {
      uid: doc.uid,
      projectKey: projectId,
      unitKey: doc.unitId ?? '',
      data: doc,
    };
    let id = this.ids.get(cacheKey);
    if (!id) {
      try {
        const rec = await this.pb
          .collection(REMINDERS)
          .getFirstListItem(this.pb.filter('uid={:u}', { u: doc.uid }));
        id = rec.id;
        this.ids.set(cacheKey, id);
      } catch {
        // 404 → create below
      }
    }
    if (id) {
      try {
        await this.pb.collection(REMINDERS).update(id, body);
        return;
      } catch (e) {
        if (statusOf(e) === 404) this.ids.delete(cacheKey);
        else throw e;
      }
    }
    const rec = await this.pb.collection(REMINDERS).create(body);
    this.ids.set(cacheKey, rec.id);
  }

  /** Nothing happens when the reminder is already gone (404); any other failure is thrown, so an unreachable store is not taken for a removal. */
  async deleteReminder(_projectId: string, uid: string): Promise<void> {
    if (this.gate.drop()) return;
    await deleteWhere(this.pb, REMINDERS, this.pb.filter('uid={:u}', { u: uid }), () => this.ids.delete(`${REMINDERS}:${uid}`));
  }
}

class PocketbaseSource implements SessionSource {
  private pb: PocketBase;
  constructor(cfg: Config) {
    this.pb = client(cfg);
  }

  /** The retired meta/project row: under LEGACY_PROJECT_KEY, else where older code put it (keyed by a project id; ANY_PROJECT: any such row). */
  async getProject(projectId: string): Promise<LegacyProjectDoc | null> {
    const first = async (filter: string): Promise<LegacyProjectDoc | null> => {
      try {
        const rec = await this.pb.collection(PROJECTS).getFirstListItem(filter);
        return isProjectData(rec.data) ? null : (rec.data as LegacyProjectDoc);
      } catch {
        return null;
      }
    };
    const here = await first(this.pb.filter('key={:k}', { k: LEGACY_PROJECT_KEY }));
    if (here) return here;
    if (projectId) return first(this.pb.filter('key={:k}', { k: projectId }));
    // ANY_PROJECT: the one row that is not a project row (the table is small).
    try {
      const recs = await this.pb.collection(PROJECTS).getFullList();
      const old = recs.find((r) => !isProjectData(r.data) && typeof (r.data as { projectPath?: unknown })?.projectPath === 'string');
      return old ? (old.data as LegacyProjectDoc) : null;
    } catch {
      return null;
    }
  }

  async getWorkUnits(projectId: string): Promise<WorkUnitDoc[]> {
    const recs = await this.pb.collection(WORK_UNITS).getFullList({ filter: projectFilter(this.pb, projectId) });
    return recs.map((r) => r.data as WorkUnitDoc);
  }

  async getSessions(projectId: string): Promise<SessionDoc[]> {
    const recs = await this.pb.collection(SESSIONS).getFullList({
      filter: projectFilter(this.pb, projectId, 'inProject=true'),
    });
    return recs.map((r) => r.data as SessionDoc);
  }

  async getReminders(projectId: string): Promise<ReminderDoc[]> {
    const recs = await this.pb.collection(REMINDERS).getFullList({ filter: projectFilter(this.pb, projectId) });
    return recs.map((r) => r.data as ReminderDoc);
  }

  subscribeWorkUnits(
    projectId: string,
    onChange: (docs: WorkUnitDoc[]) => void,
  ): Unsubscribe {
    return this.poll(WORK_UNITS, this.pb.filter('projectKey={:k}', { k: projectId }), () =>
      this.getWorkUnits(projectId).then(onChange),
    );
  }

  subscribeReminders(
    projectId: string,
    onChange: (docs: ReminderDoc[]) => void,
  ): Unsubscribe {
    return this.poll(REMINDERS, this.pb.filter('projectKey={:k}', { k: projectId }), () =>
      this.getReminders(projectId).then(onChange),
    );
  }

  subscribeSessions(
    projectId: string,
    onChange: (docs: SessionDoc[]) => void,
  ): Unsubscribe {
    return this.poll(
      SESSIONS,
      this.pb.filter('projectKey={:k} && inProject=true', { k: projectId }),
      () => this.getSessions(projectId).then(onChange),
    );
  }

  /** Re-fetch the (small) full list on any matching change. Realtime via SSE
   * needs an EventSource; in browsers it is native, but this source() is for
   * server-side callers (e.g. `keel-board status`) where it may be absent, so we
   * subscribe best-effort and always do an initial load. */
  private poll(col: string, filter: string, reload: () => Promise<void>): Unsubscribe {
    void reload();
    let unsub: (() => void) | undefined;
    this.pb
      .collection(col)
      .subscribe('*', () => void reload(), { filter })
      .then((u) => {
        unsub = u;
      })
      .catch(() => {
        // no EventSource available — initial load already happened
      });
    return () => unsub?.();
  }
}

/** The backup CLI's store: backup_units (the bucket cache) and backup_runs (sweep history). */
class PocketbaseBackups implements BackupStore {
  private pb: PocketBase;
  private ids = new Map<string, string>();
  constructor(
    cfg: Config,
    private gate: WriteGate,
  ) {
    this.pb = client(cfg);
  }

  /** Insert-or-update the record `filter` finds (keyed by `uid`, like reminders). */
  private async upsert(col: string, filter: string, body: Record<string, unknown>): Promise<void> {
    const cacheKey = `${col}:${filter}`;
    let id = this.ids.get(cacheKey);
    if (!id) {
      try {
        id = (await this.pb.collection(col).getFirstListItem(filter)).id;
        this.ids.set(cacheKey, id);
      } catch (e) {
        if (statusOf(e) !== 404) throw e; // unreachable is an error, not "absent"
      }
    }
    if (id) {
      try {
        await this.pb.collection(col).update(id, body);
        return;
      } catch (e) {
        if (statusOf(e) === 404) this.ids.delete(cacheKey);
        else throw e;
      }
    }
    const rec = await this.pb.collection(col).create(body);
    this.ids.set(cacheKey, rec.id);
  }

  async getBackupUnits(projectId: string): Promise<BackupUnitDoc[]> {
    const recs = await this.pb.collection(BACKUP_UNITS).getFullList({ filter: projectFilter(this.pb, projectId) });
    return recs.map((r) => r.data as BackupUnitDoc);
  }

  async upsertBackupUnit(projectId: string, doc: BackupUnitDoc): Promise<void> {
    if (this.gate.drop()) return;
    await this.upsert(BACKUP_UNITS, this.pb.filter('projectKey={:k} && uid={:u}', { k: projectId, u: doc.uid }), {
      uid: doc.uid,
      projectKey: projectId,
      data: doc,
    });
  }

  async getBackupRuns(projectId: string): Promise<BackupRunDoc[]> {
    const recs = await this.pb.collection(BACKUP_RUNS).getFullList({
      filter: projectFilter(this.pb, projectId),
      sort: '-startedAt',
    });
    return recs.map((r) => r.data as BackupRunDoc);
  }

  async upsertBackupRun(projectId: string, doc: BackupRunDoc): Promise<void> {
    if (this.gate.drop()) return;
    await this.upsert(BACKUP_RUNS, this.pb.filter('uid={:u}', { u: doc.uid }), {
      uid: doc.uid,
      projectKey: projectId,
      startedAt: doc.startedAt,
      data: doc,
    });
  }
}

/** The briefing store: briefing_items, briefing_runs, daily_logs and
 * master_events. Keyed by `uid` within a project; `key`/`groupKey`/`status`/
 * `dueAt`/`archivedAt` (items), `startedAt` (runs), `date` (daily logs) and
 * `at` (master events) are mirrored out of `data` so the
 * board and the CLI filter and sort server-side. */
class PocketbaseBriefing implements BriefingStore {
  private pb: PocketBase;
  private ids = new Map<string, string>();
  constructor(
    cfg: Config,
    private gate: WriteGate,
  ) {
    this.pb = client(cfg);
  }

  /** Insert-or-update the record `filter` finds (same as the backups store). */
  private async upsert(col: string, filter: string, body: Record<string, unknown>): Promise<void> {
    const cacheKey = `${col}:${filter}`;
    let id = this.ids.get(cacheKey);
    if (!id) {
      try {
        id = (await this.pb.collection(col).getFirstListItem(filter)).id;
        this.ids.set(cacheKey, id);
      } catch (e) {
        if (statusOf(e) !== 404) throw e;
      }
    }
    if (id) {
      try {
        await this.pb.collection(col).update(id, body);
        return;
      } catch (e) {
        if (statusOf(e) === 404) this.ids.delete(cacheKey);
        else throw e;
      }
    }
    const rec = await this.pb.collection(col).create(body);
    this.ids.set(cacheKey, rec.id);
  }

  /** The one record `filter` finds, or null when there is none. */
  private async first<T>(col: string, filter: string): Promise<T | null> {
    try {
      return (await this.pb.collection(col).getFirstListItem(filter)).data as T;
    } catch (e) {
      if (statusOf(e) === 404) return null;
      throw e;
    }
  }

  private byUid(projectId: string, uid: string): string {
    return projectFilter(this.pb, projectId, 'uid={:u}', { u: uid });
  }

  /** The projectKey a write sets: ANY_PROJECT leaves a row's own one alone (a new row gets ''). */
  private keyField(projectId: string): Record<string, string> {
    return projectId ? { projectKey: projectId } : {};
  }

  async getBriefingItems(projectId: string, filter: BriefingItemFilter = {}): Promise<BriefingItemDoc[]> {
    // Only pass params that are set: pb.filter() JSON-stringifies each value
    // and throws on `undefined` (JSON.stringify(undefined).replace …).
    const parts = projectId ? ['projectKey={:k}'] : [];
    const params: Record<string, string> = projectId ? { k: projectId } : {};
    if (filter.status) {
      parts.push('status={:s}');
      params.s = filter.status;
    }
    if (filter.groupKey) {
      parts.push('groupKey={:g}');
      params.g = filter.groupKey;
    }
    const recs = await this.pb.collection(BRIEFING_ITEMS).getFullList({
      filter: parts.length ? this.pb.filter(parts.join(' && '), params) : '',
      sort: 'dueAt',
    });
    return recs.map((r) => r.data as BriefingItemDoc);
  }

  async getBriefingItem(projectId: string, uid: string): Promise<BriefingItemDoc | null> {
    return this.first<BriefingItemDoc>(BRIEFING_ITEMS, this.byUid(projectId, uid));
  }

  async upsertBriefingItem(projectId: string, doc: BriefingItemDoc): Promise<void> {
    if (this.gate.drop()) return;
    await this.upsert(BRIEFING_ITEMS, this.byUid(projectId, doc.uid), {
      uid: doc.uid,
      ...this.keyField(projectId),
      key: doc.key,
      groupKey: doc.groupKey,
      status: doc.status,
      dueAt: doc.dueAt,
      archivedAt: doc.archivedAt ?? '',
      data: doc,
    });
  }

  async claimBriefingItemRefs(projectId: string, uid: string, refs: { ref: string; groupRef: string }): Promise<boolean> {
    if (this.gate.drop()) return false;
    // One Mac (PocketBase): read-modify-write of the whole row is safe here.
    const cur = await this.getBriefingItem(projectId, uid);
    if (!cur || cur.ref) return false;
    await this.upsertBriefingItem(projectId, { ...cur, ref: refs.ref, groupRef: refs.groupRef });
    return true;
  }

  async getBriefingRuns(projectId: string): Promise<BriefingRunDoc[]> {
    const recs = await this.pb.collection(BRIEFING_RUNS).getFullList({
      filter: projectFilter(this.pb, projectId),
      sort: '-startedAt',
    });
    return recs.map((r) => r.data as BriefingRunDoc);
  }

  async getBriefingRun(projectId: string, uid: string): Promise<BriefingRunDoc | null> {
    return this.first<BriefingRunDoc>(BRIEFING_RUNS, this.byUid(projectId, uid));
  }

  async upsertBriefingRun(projectId: string, doc: BriefingRunDoc): Promise<void> {
    if (this.gate.drop()) return;
    await this.upsert(BRIEFING_RUNS, this.byUid(projectId, doc.uid), {
      uid: doc.uid,
      ...this.keyField(projectId),
      startedAt: doc.startedAt,
      data: doc,
    });
  }

  async getDailyLog(projectId: string, date: string): Promise<DailyLogDoc | null> {
    return this.first<DailyLogDoc>(DAILY_LOGS, this.byUid(projectId, date));
  }

  async getDailyLogs(projectId: string): Promise<DailyLogDoc[]> {
    const recs = await this.pb.collection(DAILY_LOGS).getFullList({
      filter: projectFilter(this.pb, projectId),
      sort: '-date',
    });
    return recs.map((r) => r.data as DailyLogDoc);
  }

  async upsertDailyLog(projectId: string, doc: DailyLogDoc): Promise<void> {
    if (this.gate.drop()) return;
    await this.upsert(DAILY_LOGS, this.byUid(projectId, doc.uid), {
      uid: doc.uid,
      ...this.keyField(projectId),
      date: doc.date,
      data: doc,
    });
  }

  async getMasterEvents(projectId: string, limit = 200): Promise<MasterEventDoc[]> {
    const res = await this.pb.collection(MASTER_EVENTS).getList(1, limit, {
      filter: projectFilter(this.pb, projectId),
      sort: '-at',
    });
    return res.items.map((r) => r.data as MasterEventDoc);
  }

  async upsertMasterEvent(projectId: string, doc: MasterEventDoc): Promise<void> {
    if (this.gate.drop()) return;
    await this.upsert(MASTER_EVENTS, this.byUid(projectId, doc.uid), {
      uid: doc.uid,
      ...this.keyField(projectId),
      at: doc.at,
      data: doc,
    });
  }
}

/**
 * Devices on PocketBase (pb_migrations/1700000007_devices.js): `devices` and
 * `meta` rows keyed by `key` with the doc in `data`, `master_requests` by
 * `uid`. PocketBase is one device's local store, so there is no legacy
 * meta/project to retire (its `projects` row stays) and no listener.
 */
class PocketbaseDevices implements DeviceStore {
  private pb: PocketBase;
  constructor(
    cfg: Config,
    private gate: WriteGate,
  ) {
    this.pb = client(cfg);
  }

  private async row(col: string, field: string, value: string): Promise<{ id: string; data: Record<string, unknown> } | null> {
    try {
      const r = await this.pb.collection(col).getFirstListItem(this.pb.filter(`${field}={:v}`, { v: value }));
      return { id: r.id, data: (r.data ?? {}) as Record<string, unknown> };
    } catch (e) {
      if (statusOf(e) === 404) return null;
      throw e;
    }
  }

  /** Read-modify-write merge of `data`, deep like Firestore's, `replace` fields whole (lib/db/merge.ts; one writer per row: a device writes its own). */
  private async merge(col: string, key: string, patch: Record<string, unknown>, replace?: string[], held?: HeldLock): Promise<void> {
    if (this.gate.drop()) return;
    const clean = JSON.parse(JSON.stringify(patch)) as Record<string, unknown>;
    const cur = await this.row(col, 'key', key);
    const data = applyMerge(cur?.data ?? null, { data: clean, replace });
    assertStillMine(held, `${col}/${key}`); // a lock taken over meanwhile: this read is stale, so nothing is written
    if (cur) await this.pb.collection(col).update(cur.id, { data });
    else await this.pb.collection(col).create({ key, data });
  }

  /** Writes are off (dropped and logged): `what` is not written; throws like Firestore's direct create does. */
  private refuse(what: string): void {
    if (this.gate.drop()) throw new Error(`${what} not written (${this.gate.reason() ?? 'store writes are off'})`);
  }

  async getDevices(): Promise<DeviceDoc[]> {
    const recs = await this.pb.collection(DEVICES).getFullList();
    return recs.map((r) => ({ ...(r.data as DeviceDoc), deviceId: String(r.key) }));
  }
  async getDevice(deviceId: string): Promise<DeviceDoc | null> {
    const r = await this.row(DEVICES, 'key', deviceId);
    return r ? ({ ...(r.data as unknown as DeviceDoc), deviceId }) : null;
  }
  async mergeDevice(deviceId: string, patch: Partial<DeviceDoc>, opts?: { replace?: Array<keyof DeviceDoc & string> }): Promise<void> {
    await this.merge(DEVICES, deviceId, { ...patch, deviceId }, opts?.replace);
  }
  async getSettings(): Promise<SettingsDoc | null> {
    return ((await this.row(META, 'key', 'settings'))?.data as SettingsDoc | undefined) ?? null;
  }
  /**
   * The lock file around every read-modify-write of meta/settings on this Mac
   * (review round 26 M5): the daemon's merges and version raise here, the
   * board's merges (web/lib/serverdb.ts) and the project move take the same
   * file, so none puts back a field another wrote meanwhile (a move's claim).
   * Tests point it elsewhere.
   */
  settingsLockFile = (): string => join(dataDir(), 'locks', 'meta-settings.lock');
  private underSettingsLock<T>(fn: (held: HeldLock) => Promise<T>): Promise<T> {
    // A lock is left over only when its holder is dead (round 27); every write checks it is still ours first.
    return withFileLock(this.settingsLockFile(), fn, PB_LOCK_OPTIONS);
  }
  async mergeSettings(patch: Partial<SettingsDoc>, opts?: { replace?: string[] }): Promise<void> {
    if (this.gate.drop()) return;
    await this.underSettingsLock((held) => this.merge(META, 'settings', patch as Record<string, unknown>, opts?.replace, held));
  }
  /** Read-modify-write under the settings lock (PocketBase has no transaction). */
  async raiseVersion(patch: (current: SettingsDoc | null) => Partial<SettingsDoc> | null): Promise<SettingsDoc | null> {
    // Like Firestore's transaction while writes are off: nothing written.
    if (this.gate.drop()) return null;
    return this.underSettingsLock(async (held) => {
      const row = await this.row(META, 'key', 'settings');
      const p = patch((row?.data as SettingsDoc | undefined) ?? null);
      if (!p || !row) return null;
      const next = applyMerge(row.data, { data: JSON.parse(JSON.stringify(p)) as Record<string, unknown> });
      assertStillMine(held, 'meta/settings');
      await this.pb.collection(META).update(row.id, { data: next });
      return next as unknown as SettingsDoc;
    });
  }
  /**
   * Create meta/settings; false when it is there. Allowed while writes only
   * wait for the first settings read (`settings-unread`): this create is that
   * read's outcome (review round 26 L1: the daemon's gate opens only once it
   * succeeded); refused, like every write, while behind or waiting for the move.
   */
  async createSettings(doc: SettingsDoc): Promise<boolean> {
    if (!this.gate.waiting()) this.refuse('meta/settings');
    return this.underSettingsLock(async (held) => {
      try {
        assertStillMine(held, 'meta/settings');
        await this.pb.collection(META).create({ key: 'settings', data: JSON.parse(JSON.stringify(doc)) });
        return true;
      } catch (e) {
        // the unique index on `key` refuses a second one
        if (statusOf(e) === 400 && (await this.row(META, 'key', 'settings'))) return false;
        throw e;
      }
    });
  }
  async getMasterRequests(): Promise<MasterRequestDoc[]> {
    const recs = await this.pb.collection(MASTER_REQUESTS).getFullList({ sort: 'createdAt' });
    return recs.map((r) => r.data as MasterRequestDoc);
  }
  async addMasterRequest(doc: MasterRequestDoc): Promise<void> {
    if (this.gate.drop()) return;
    await this.pb.collection(MASTER_REQUESTS).create({ uid: doc.uid, createdAt: doc.createdAt, data: doc });
  }
  async deleteMasterRequest(uid: string): Promise<void> {
    if (this.gate.drop()) return;
    const r = await this.row(MASTER_REQUESTS, 'uid', uid);
    if (r) await this.pb.collection(MASTER_REQUESTS).delete(r.id);
  }
  async getWorkUnit(uid: string): Promise<WorkUnitDoc | null> {
    return ((await this.row(WORK_UNITS, 'key', uid))?.data as WorkUnitDoc | undefined) ?? null;
  }
  async setWorkUnitOwner(uid: string, deviceId: string): Promise<void> {
    if (this.gate.drop()) return;
    const cur = await this.row(WORK_UNITS, 'key', uid);
    if (cur) await this.pb.collection(WORK_UNITS).update(cur.id, { data: { ...cur.data, deviceId } });
  }
  async getProjects(): Promise<ProjectDoc[]> {
    const recs = await this.pb.collection(PROJECTS).getFullList();
    // Skip the legacy meta/project row (no name/colour in it).
    return recs
      .filter((r) => r.key !== LEGACY_PROJECT_KEY && isProjectData(r.data))
      .map((r) => ({ ...(r.data as unknown as ProjectDoc), uid: String(r.key) }));
  }
  /**
   * Create projects/<uid>; false when a project row is there already. A row
   * under that key that is not a project row (the legacy meta/project, which
   * older code keyed by a project id) is filled with the project instead.
   */
  async createProjectIfAbsent(doc: ProjectDoc): Promise<boolean> {
    this.refuse(`projects/${doc.uid}`);
    const data = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
    try {
      await this.pb.collection(PROJECTS).create({ key: doc.uid, data });
      return true;
    } catch (e) {
      // the unique index on `key` refuses a second one
      if (statusOf(e) !== 400) throw e;
      const cur = await this.row(PROJECTS, 'key', doc.uid);
      if (!cur) throw e;
      if (isProjectData(cur.data)) return false;
      await this.pb.collection(PROJECTS).update(cur.id, { projectKey: doc.uid, data });
      return true;
    }
  }
  /**
   * Read-modify-write on the project's row: PocketBase has no transaction here.
   * It is one Mac's own store, so the unit counter is serialized on this Mac
   * with a lock file in the data folder (review round 25 L12): two `keel start`
   * runs in the same instant get two numbers.
   */
  private async projectRow(id: string): Promise<{ id: string; data: Record<string, unknown> }> {
    const cur = await this.row(PROJECTS, 'key', id);
    if (!cur || !isProjectData(cur.data)) throw new ProjectRowMissingError(id);
    return { id: cur.id, data: cur.data as Record<string, unknown> };
  }
  /**
   * A project's profile (docs/project-layers-contract.md section 6). The doc lives in `data` like every
   * field of the row, and `profile`, `profileUpdatedAt`, `profileUpdatedBy` are mirrored out into their
   * own columns (pb_migrations/1700000008_profiles.js). `profileUpdatedAt` is this store's time: the
   * PocketBase server is a local process of this one Mac, which is its only writer, so the Mac's clock
   * IS the store's clock (the records' own `updated` field is not declared in these collections, and
   * Firestore's cross-Mac skew cannot happen here); it is kept strictly after the row's last stamp.
   * Under the same lock file as the unit counter: one read-modify-write at a time on this Mac.
   */
  async pushProjectProfile(a: {
    id: string;
    profile: Record<string, unknown>;
    by: string;
    expectUpdatedAt: string | null;
    base?: ProjectDoc | null;
    keep?: number;
  }): Promise<PushProfileResult> {
    const { id, profile, by, expectUpdatedAt, keep = PROFILE_KEEP } = a;
    this.refuse(`projects/${id}`);
    return withFileLock(this.lockFile(), async (held) => {
      const cur = await this.projectRow(id);
      const prev = cur.data as Record<string, unknown>;
      if (stampMs(prev.profileUpdatedAt) !== stampMs(expectUpdatedAt)) return { status: 'stale', row: { ...(prev as unknown as ProjectDoc), uid: id } } as PushProfileResult;
      const at = typeof prev.profileUpdatedAt === 'string' ? prev.profileUpdatedAt : '';
      if (prev.profile && typeof prev.profile === 'object') {
        const uid = profileVersionId(id, stampMs(at));
        const v: ProfileVersionDoc = { uid, projectId: id, profile: prev.profile as Record<string, unknown>, updatedAt: at, updatedBy: typeof prev.profileUpdatedBy === 'string' ? prev.profileUpdatedBy : '' };
        await this.putVersion(v);
      }
      const stamp = new Date(Math.max(Date.now(), stampMs(at) + 1)).toISOString();
      const clean = JSON.parse(JSON.stringify({ profile, profileUpdatedAt: stamp, profileUpdatedBy: by })) as Record<string, unknown>;
      const data = applyMerge(prev, { data: clean, replace: ['profile'] });
      assertStillMine(held, `projects/${id}`);
      await this.pb.collection(PROJECTS).update(cur.id, { data, profile: data.profile, profileUpdatedAt: stamp, profileUpdatedBy: by });
      await this.pruneVersions(id, keep).catch(() => undefined);
      return { status: 'ok', updatedAt: stamp } as PushProfileResult;
    }, PB_LOCK_OPTIONS);
  }
  private async putVersion(doc: ProfileVersionDoc): Promise<void> {
    if (await this.row(PROFILE_VERSIONS, 'uid', doc.uid)) return; // the same version again: already kept
    await this.pb.collection(PROFILE_VERSIONS).create({ uid: doc.uid, projectKey: doc.projectId, updatedAt: doc.updatedAt, data: JSON.parse(JSON.stringify(doc)) });
  }
  private async versionRows(projectId: string): Promise<Array<{ id: string; uid: string; data: ProfileVersionDoc }>> {
    const recs = await this.pb.collection(PROFILE_VERSIONS).getFullList({ filter: this.pb.filter('projectKey={:k}', { k: projectId }) });
    return recs
      .map((r) => ({ id: r.id, uid: String(r.uid), data: r.data as ProfileVersionDoc }))
      .sort((x, y) => versionMs(y.uid) - versionMs(x.uid) || y.uid.localeCompare(x.uid));
  }
  private async pruneVersions(projectId: string, keep: number): Promise<void> {
    for (const r of (await this.versionRows(projectId)).slice(Math.max(0, keep))) await this.pb.collection(PROFILE_VERSIONS).delete(r.id);
  }
  async saveProfileVersion(doc: ProfileVersionDoc, keep = PROFILE_KEEP): Promise<void> {
    this.refuse(`${PROFILE_VERSIONS}/${doc.uid}`);
    await this.putVersion(doc);
    await this.pruneVersions(doc.projectId, keep).catch(() => undefined);
  }
  async getProfileVersions(projectId: string): Promise<ProfileVersionDoc[]> {
    return (await this.versionRows(projectId)).map((r) => ({ ...r.data, uid: r.uid }));
  }
  async setUnitPrefix(id: string, prefix: string): Promise<void> {
    this.refuse(`projects/${id}`);
    const cur = await this.projectRow(id);
    for (const r of await this.getProjects()) {
      if (r.uid !== id && String(r.unitPrefix ?? '').toUpperCase() === prefix.toUpperCase()) throw new UnitPrefixTakenError(prefix, r.uid);
    }
    await this.pb.collection(PROJECTS).update(cur.id, { data: { ...cur.data, unitPrefix: prefix } });
  }
  async setProjectSources(id: string, sources: string[]): Promise<void> {
    this.refuse(`projects/${id}`);
    const cur = await this.projectRow(id);
    await this.pb.collection(PROJECTS).update(cur.id, { data: { ...cur.data, sources } });
  }
  /** The lock file around the counter's read-modify-write (tests point it elsewhere). */
  lockFile = (): string => join(dataDir(), 'locks', 'next-unit.lock');
  async nextUnitNumber(id: string, atLeast: number): Promise<number> {
    this.refuse(`projects/${id}`);
    return withFileLock(this.lockFile(), async (held) => {
      const cur = await this.projectRow(id);
      // Past every number whose card exists (a number handed out offline is never handed out again).
      const n = await firstFreeNumber(nextNumber(cur.data.nextUnit, atLeast), cur.data.unitPrefix, async (unit) => !!(await this.row(WORK_UNITS, 'key', `${id}~${unit}`)));
      assertStillMine(held, `projects/${id}`);
      await this.pb.collection(PROJECTS).update(cur.id, { data: { ...cur.data, nextUnit: n + 1 } });
      return n;
    }, PB_LOCK_OPTIONS);
  }
  async nextDeskNumber(id: string, atLeast: number): Promise<number> {
    this.refuse(`projects/${id}`);
    return withFileLock(this.lockFile(), async (held) => {
      const cur = await this.projectRow(id);
      const n = nextNumber(cur.data.nextDesk, atLeast);
      assertStillMine(held, `projects/${id}`);
      await this.pb.collection(PROJECTS).update(cur.id, { data: { ...cur.data, nextDesk: n + 1 } });
      return n;
    }, PB_LOCK_OPTIONS);
  }
  async raiseNextUnit(id: string, atLeast: number): Promise<boolean> {
    this.refuse(`projects/${id}`);
    return withFileLock(this.lockFile(), async (held) => {
      const cur = await this.projectRow(id);
      const patch = raiseCounterPatch(cur.data.nextUnit, atLeast);
      if (!patch) return false;
      assertStillMine(held, `projects/${id}`);
      await this.pb.collection(PROJECTS).update(cur.id, { data: { ...cur.data, ...patch } });
      return true;
    }, PB_LOCK_OPTIONS);
  }
  async getCardUnits(projectId: string): Promise<string[]> {
    const head = `${projectId}~`;
    const recs = await this.pb.collection(WORK_UNITS).getFullList({ filter: this.pb.filter('projectKey={:k}', { k: projectId }), fields: 'key' });
    return recs.map((r) => String(r.key)).filter((k) => k.startsWith(head)).map((k) => k.slice(head.length));
  }
  async getLegacyProject(): Promise<LegacyProjectDoc | null> {
    return null;
  }
  async deleteLegacyProject(): Promise<void> {
    /* PocketBase keeps its projects row */
  }

  // ── plugin records (pb_migrations/1700000009_plugin_records.js): one row per record, the whole doc in `data` ──

  /** The lock file around a record's read-modify-write (tests point it elsewhere). */
  recordsLockFile = (): string => join(dataDir(), 'locks', 'plugin-records.lock');
  async addPluginRecord(doc: PluginRecordDoc): Promise<void> {
    const bad = recordDataProblem(doc.data);
    if (bad) throw new Error(bad);
    if (this.gate.drop()) return;
    const data = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
    await this.pb.collection(PLUGIN_RECORDS).create({
      uid: doc.uid,
      plugin: doc.plugin,
      coll: doc.collection,
      projectKey: doc.projectId,
      device: doc.device ?? '',
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      data,
    });
  }
  async mergePluginRecord(uid: string, patch: Record<string, unknown>, updatedAt: string): Promise<void> {
    const bad = recordPatchProblem(patch);
    if (bad) throw new Error(bad);
    if (this.gate.drop()) return;
    await withFileLock(this.recordsLockFile(), async (held) => {
      const cur = await this.row(PLUGIN_RECORDS, 'uid', uid);
      if (!cur) throw new Error(`no plugin record ${uid}`);
      const next = mergedRecord(cur.data as unknown as PluginRecordDoc, JSON.parse(JSON.stringify(patch)) as Record<string, unknown>, updatedAt);
      assertStillMine(held, `plugin_records/${uid}`);
      await this.pb.collection(PLUGIN_RECORDS).update(cur.id, { updatedAt, data: next });
    }, PB_LOCK_OPTIONS);
  }
  async getPluginRecord(uid: string): Promise<PluginRecordDoc | null> {
    const r = await this.row(PLUGIN_RECORDS, 'uid', uid);
    return r ? ({ ...(r.data as unknown as PluginRecordDoc), uid }) : null;
  }
  private recordFilter(f: Pick<PluginRecordFilter, 'plugin' | 'collection' | 'projectId' | 'device'>): string {
    const parts = ['plugin={:p}', 'coll={:c}'];
    const params: Record<string, string> = { p: f.plugin, c: f.collection };
    if (f.projectId) {
      parts.push('projectKey={:k}');
      params.k = f.projectId;
    }
    if (f.device) {
      parts.push('device={:d}');
      params.d = f.device;
    }
    return this.pb.filter(parts.join(' && '), params);
  }
  async listPluginRecords(filter: PluginRecordFilter): Promise<PluginRecordDoc[]> {
    const recs = await this.pb.collection(PLUGIN_RECORDS).getFullList({ filter: this.recordFilter(filter) });
    return finishList(recs.map((r) => ({ ...(r.data as unknown as PluginRecordDoc), uid: String(r.uid) })), filter);
  }
  /** How often `watchPluginRecords` probes (ms); tests set it lower. */
  recordsWatchMs = 3000;
  /**
   * An initial load, then a 3 s probe of the local PocketBase: one small `getList` (the newest-changed row's uid
   * and `updatedAt`, and the match count) whose signature, when it changes, triggers a full re-read. No
   * realtime subscription: Node has no global EventSource, so the SDK's `subscribe` never delivers. The probe
   * is a call to the local PocketBase, not a timed read of the shared store. Sorted by `updatedAt` so an
   * update of any record, not only an add, changes the signature.
   */
  watchPluginRecords(filter: { plugin: string; collection: string; device?: string }, onData: (records: PluginRecordDoc[]) => void, onError?: (e: Error) => void): Unsubscribe {
    let live = true;
    let probing = false;
    let signature: string | null = null;
    const reload = (): void => {
      this.listPluginRecords(filter).then((r) => live && onData(r), (e: Error) => live && onError?.(e));
    };
    const probe = async (): Promise<void> => {
      if (probing) return;
      probing = true;
      try {
        const res = await this.pb.collection(PLUGIN_RECORDS).getList(1, 1, { filter: this.recordFilter(filter), sort: '-updatedAt', fields: 'uid,updatedAt' });
        if (!live) return;
        const first = res.items[0] as { uid?: string; updatedAt?: string } | undefined;
        const sig = `${res.totalItems}:${first?.uid ?? ''}:${first?.updatedAt ?? ''}`;
        const was = signature;
        signature = sig;
        if (was !== null && was !== sig) reload();
      } catch (e) {
        if (live) onError?.(e as Error);
      } finally {
        probing = false;
      }
    };
    // The first signature is taken BEFORE the initial load: a record added between the two then changes the
    // next probe's signature (one extra reload at most), instead of slipping in after the load unseen.
    void probe().finally(() => {
      if (live) reload();
    });
    const timer = setInterval(() => void probe(), this.recordsWatchMs);
    timer.unref?.();
    return () => {
      live = false;
      clearInterval(timer);
    };
  }
}

/**
 * The provider. Every write honours the write gate as the Firestore provider's
 * outbox does (lib/versioning.ts storeWriteBlock, this device's status file):
 * while this device is behind on the data format or waits for the project
 * move, a write is dropped (logged at most every 5 min), a create throws, a
 * version raise writes nothing. `gate` is for tests.
 */
export function createPocketbaseProvider(cfg: Config, gate?: WriteGate): DbProvider {
  const g =
    gate ??
    new WriteGate(
      () => storeWriteBlock(dataDir()),
      (...a) => console.error('[keel-board pocketbase]', ...a),
      Date.now,
      () => storeWriteWaits(dataDir()),
    );
  let writer: PocketbaseWriter | undefined;
  let source: PocketbaseSource | undefined;
  let backups: PocketbaseBackups | undefined;
  let briefing: PocketbaseBriefing | undefined;
  let devices: PocketbaseDevices | undefined;
  return {
    name: 'pocketbase',
    devices: () => (devices ??= new PocketbaseDevices(cfg, g)),
    writer: () => (writer ??= new PocketbaseWriter(cfg, g)),
    source: () => (source ??= new PocketbaseSource(cfg)),
    backups: () => (backups ??= new PocketbaseBackups(cfg, g)),
    briefing: () => (briefing ??= new PocketbaseBriefing(cfg, g)),
  };
}
