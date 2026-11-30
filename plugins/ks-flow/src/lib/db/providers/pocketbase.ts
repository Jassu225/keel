// lib/db/providers/pocketbase.ts — the local default provider, and the ONLY
// PocketBase-aware module on the daemon side. PocketBase is a single local
// binary (SQLite inside) exposing a REST API + realtime SSE — effectively a
// zero-config local Firestore. The daemon writes over REST; the browser board
// ships its own PocketBase client under web/ and subscribes for realtime.
//
// Storage model: one collection per doc kind (work_units / sessions / …; the
// `projects` and `master_requests` collections and their migrations stay, so old
// data stays readable, but nothing reads or writes them any more). The full provider-agnostic doc lives in the `data` json field;
// `key` is our own id (projectId / unitId / sessionId), uniquely indexed so we
// can upsert. `projectKey` + `inProject` mirror two fields out of `data` purely
// so the board can filter server-side. Schema is provisioned by pb_migrations.
import PocketBase from 'pocketbase';
import type { Config } from '../../config.js';
import { ownRows } from '../own.js';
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
  DeviceCommandDoc,
  DeviceDoc,
  DeviceStore,
  StoreMetaKey,
  MasterEventDoc,
  SlackNamesStore,
  SettingsDoc,
  ReminderDoc,
  SessionDoc,
  SessionSource,
  SessionWriter,
  Unsubscribe,
  WorkUnitDoc,
} from '../types.js';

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
const DEVICE_COMMANDS = 'device_commands';
const SLACK_NAMES = 'slack_names';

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

/** How long one PocketBase call may take (docs/ks-flow-links-spec.md section 37, M4): a server that never answers must not hold a caller (and the person lock) for ever. */
export const POCKETBASE_TIMEOUT_MS = 30_000;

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
  constructor(cfg: Config) {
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
    await this.upsert(SESSIONS, doc.sessionId, {
      projectKey: projectId,
      inProject: doc.inProject,
      archived: doc.archived,
      data: doc,
    });
  }

  async upsertMany(projectId: string, docs: SessionDoc[]): Promise<void> {
    for (const doc of docs) await this.upsertSession(projectId, doc);
  }

  async upsertWorkUnit(projectId: string, doc: WorkUnitDoc): Promise<void> {
    await this.upsert(WORK_UNITS, doc.unitId, { projectKey: projectId, data: doc });
  }

  async markArchived(projectId: string, id: string): Promise<void> {
    // Merge archived=true; leaves `data` untouched if the record exists.
    await this.upsert(SESSIONS, id, { projectKey: projectId, archived: true });
  }

  async deleteSession(projectId: string, sessionId: string): Promise<void> {
    await deleteWhere(this.pb, SESSIONS, this.pb.filter('projectKey={:p} && key={:k}', { p: projectId, k: sessionId }), () => this.ids.delete(`${SESSIONS}:${sessionId}`));
  }

  // ── reminders ─────────────────────────────────────────────────────────────
  // The reminders collection is keyed by `uid` (not `key`), so it can't use the
  // shared `key`-based upsert helper above.
  async getReminders(projectId: string): Promise<ReminderDoc[]> {
    const recs = await this.pb
      .collection(REMINDERS)
      .getFullList({ filter: this.pb.filter('projectKey={:k}', { k: projectId }) });
    return recs.map((r) => r.data as ReminderDoc);
  }

  /** One reminder by its uid (one record read); null when there is none. */
  async getReminder(projectId: string, uid: string): Promise<ReminderDoc | null> {
    try {
      const rec = await this.pb.collection(REMINDERS).getFirstListItem(this.pb.filter('projectKey={:k} && uid={:u}', { k: projectId, u: uid }));
      return (rec.data as ReminderDoc | undefined) ?? null;
    } catch (e) {
      if (statusOf(e) === 404) return null;
      throw e;
    }
  }

  async upsertReminder(projectId: string, doc: ReminderDoc): Promise<void> {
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

  /** A real removal (the purge, the exact import, a non-master's drop). Nothing happens when the row is already gone (404); any other failure is thrown, so a caller that counts or stops on a failed removal can (a store that did not answer is not "gone"). */
  async deleteReminder(_projectId: string, uid: string): Promise<void> {
    await deleteWhere(this.pb, REMINDERS, this.pb.filter('uid={:u}', { u: uid }), () => this.ids.delete(`${REMINDERS}:${uid}`));
  }
}

class PocketbaseSource implements SessionSource {
  private pb: PocketBase;
  constructor(cfg: Config) {
    this.pb = client(cfg);
  }

  async getWorkUnits(projectId: string, deviceId?: string): Promise<WorkUnitDoc[]> {
    const recs = await this.pb
      .collection(WORK_UNITS)
      .getFullList({ filter: this.pb.filter('projectKey={:k}', { k: projectId }) });
    return ownRows(recs.map((r) => r.data as WorkUnitDoc), deviceId);
  }

  async getSessions(projectId: string, deviceId?: string): Promise<SessionDoc[]> {
    const recs = await this.pb.collection(SESSIONS).getFullList({
      filter: this.pb.filter('projectKey={:k} && inProject=true', { k: projectId }),
    });
    return ownRows(recs.map((r) => r.data as SessionDoc), deviceId);
  }

  async getReminders(projectId: string): Promise<ReminderDoc[]> {
    const recs = await this.pb
      .collection(REMINDERS)
      .getFullList({ filter: this.pb.filter('projectKey={:k}', { k: projectId }) });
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
   * server-side callers (e.g. `ks-flow status`) where it may be absent, so we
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
  constructor(cfg: Config) {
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

  async getBackupUnits(projectId: string, deviceId?: string): Promise<BackupUnitDoc[]> {
    const recs = await this.pb
      .collection(BACKUP_UNITS)
      .getFullList({ filter: this.pb.filter('projectKey={:k}', { k: projectId }) });
    return ownRows(recs.map((r) => r.data as BackupUnitDoc), deviceId);
  }

  async upsertBackupUnit(projectId: string, doc: BackupUnitDoc): Promise<void> {
    await this.upsert(BACKUP_UNITS, this.pb.filter('projectKey={:k} && uid={:u}', { k: projectId, u: doc.uid }), {
      uid: doc.uid,
      projectKey: projectId,
      data: doc,
    });
  }

  async deleteBackupUnit(projectId: string, uid: string): Promise<void> {
    const filter = this.pb.filter('projectKey={:k} && uid={:u}', { k: projectId, u: uid });
    await deleteWhere(this.pb, BACKUP_UNITS, filter, () => this.ids.delete(`${BACKUP_UNITS}:${filter}`));
  }

  async deleteBackupRun(projectId: string, uid: string): Promise<void> {
    // upsertBackupRun finds a run by uid alone: so does the delete.
    const filter = this.pb.filter('uid={:u}', { u: uid });
    await deleteWhere(this.pb, BACKUP_RUNS, filter, () => this.ids.delete(`${BACKUP_RUNS}:${filter}`));
  }

  async getBackupRuns(projectId: string, deviceId?: string): Promise<BackupRunDoc[]> {
    const recs = await this.pb.collection(BACKUP_RUNS).getFullList({
      filter: this.pb.filter('projectKey={:k}', { k: projectId }),
      sort: '-startedAt',
    });
    return ownRows(recs.map((r) => r.data as BackupRunDoc), deviceId);
  }

  async upsertBackupRun(projectId: string, doc: BackupRunDoc): Promise<void> {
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
  constructor(cfg: Config) {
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
    return this.pb.filter('projectKey={:k} && uid={:u}', { k: projectId, u: uid });
  }

  async getBriefingItems(projectId: string, filter: BriefingItemFilter = {}): Promise<BriefingItemDoc[]> {
    // Only pass params that are set: pb.filter() JSON-stringifies each value
    // and throws on `undefined` (JSON.stringify(undefined).replace …).
    const parts = ['projectKey={:k}'];
    const params: Record<string, string> = { k: projectId };
    if (filter.status) {
      parts.push('status={:s}');
      params.s = filter.status;
    }
    if (filter.groupKey) {
      parts.push('groupKey={:g}');
      params.g = filter.groupKey;
    }
    const recs = await this.pb.collection(BRIEFING_ITEMS).getFullList({
      filter: this.pb.filter(parts.join(' && '), params),
      sort: 'dueAt',
    });
    return recs.map((r) => r.data as BriefingItemDoc);
  }

  async getBriefingItem(projectId: string, uid: string): Promise<BriefingItemDoc | null> {
    return this.first<BriefingItemDoc>(BRIEFING_ITEMS, this.byUid(projectId, uid));
  }

  async upsertBriefingItem(projectId: string, doc: BriefingItemDoc): Promise<void> {
    await this.upsert(BRIEFING_ITEMS, this.byUid(projectId, doc.uid), {
      uid: doc.uid,
      projectKey: projectId,
      key: doc.key,
      groupKey: doc.groupKey,
      status: doc.status,
      dueAt: doc.dueAt,
      archivedAt: doc.archivedAt ?? '',
      data: doc,
    });
  }

  async getBriefingRuns(projectId: string): Promise<BriefingRunDoc[]> {
    const recs = await this.pb.collection(BRIEFING_RUNS).getFullList({
      filter: this.pb.filter('projectKey={:k}', { k: projectId }),
      sort: '-startedAt',
    });
    return recs.map((r) => r.data as BriefingRunDoc);
  }

  async getBriefingRun(projectId: string, uid: string): Promise<BriefingRunDoc | null> {
    return this.first<BriefingRunDoc>(BRIEFING_RUNS, this.byUid(projectId, uid));
  }

  async upsertBriefingRun(projectId: string, doc: BriefingRunDoc): Promise<void> {
    await this.upsert(BRIEFING_RUNS, this.byUid(projectId, doc.uid), {
      uid: doc.uid,
      projectKey: projectId,
      startedAt: doc.startedAt,
      data: doc,
    });
  }

  async getDailyLog(projectId: string, date: string): Promise<DailyLogDoc | null> {
    return this.first<DailyLogDoc>(DAILY_LOGS, this.byUid(projectId, date));
  }

  async getDailyLogs(projectId: string): Promise<DailyLogDoc[]> {
    const recs = await this.pb.collection(DAILY_LOGS).getFullList({
      filter: this.pb.filter('projectKey={:k}', { k: projectId }),
      sort: '-date',
    });
    return recs.map((r) => r.data as DailyLogDoc);
  }

  async upsertDailyLog(projectId: string, doc: DailyLogDoc): Promise<void> {
    await this.upsert(DAILY_LOGS, this.byUid(projectId, doc.uid), {
      uid: doc.uid,
      projectKey: projectId,
      date: doc.date,
      data: doc,
    });
  }

  async getMasterEvents(projectId: string, limit = 200, deviceId?: string): Promise<MasterEventDoc[]> {
    const filter = this.pb.filter('projectKey={:k}', { k: projectId });
    // For one device the filter runs in memory (lib/db/own.ts), so the limit has to follow it.
    if (deviceId) {
      const all = await this.pb.collection(MASTER_EVENTS).getFullList({ filter, sort: '-at' });
      return ownRows(all.map((r) => r.data as MasterEventDoc), deviceId).slice(0, limit);
    }
    const res = await this.pb.collection(MASTER_EVENTS).getList(1, limit, { filter, sort: '-at' });
    return res.items.map((r) => r.data as MasterEventDoc);
  }

  async upsertMasterEvent(projectId: string, doc: MasterEventDoc): Promise<void> {
    await this.upsert(MASTER_EVENTS, this.byUid(projectId, doc.uid), {
      uid: doc.uid,
      projectKey: projectId,
      at: doc.at,
      data: doc,
    });
  }

  /** Delete a row of `col` by `uid` in this project, and forget the id the upsert cached for it. */
  private async remove(col: string, projectId: string, uid: string): Promise<void> {
    const filter = this.byUid(projectId, uid);
    await deleteWhere(this.pb, col, filter, () => this.ids.delete(`${col}:${filter}`));
  }
  deleteBriefingItem(projectId: string, uid: string): Promise<void> {
    return this.remove(BRIEFING_ITEMS, projectId, uid);
  }
  deleteBriefingRun(projectId: string, uid: string): Promise<void> {
    return this.remove(BRIEFING_RUNS, projectId, uid);
  }
  deleteDailyLog(projectId: string, uid: string): Promise<void> {
    return this.remove(DAILY_LOGS, projectId, uid);
  }
  deleteMasterEvent(projectId: string, uid: string): Promise<void> {
    return this.remove(MASTER_EVENTS, projectId, uid);
  }

  async getAllMasterEvents(projectId: string, deviceId?: string): Promise<MasterEventDoc[]> {
    // getFullList pages through the whole collection (a getList page is capped).
    const all = await this.pb
      .collection(MASTER_EVENTS)
      .getFullList({ filter: this.pb.filter('projectKey={:k}', { k: projectId }), sort: '-at' });
    return ownRows(all.map((r) => r.data as MasterEventDoc), deviceId);
  }
}

/** The Slack name cache: `slack_names` rows `{ uid, name }`, the same ones the board's server writes (web/lib/serverdb.ts). */
class PocketbaseSlackNames implements SlackNamesStore {
  private pb: PocketBase;
  constructor(cfg: Config) {
    this.pb = client(cfg);
  }
  async getSlackNames(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const r of await this.pb.collection(SLACK_NAMES).getFullList()) if (r.uid && r.name) out[String(r.uid)] = String(r.name);
    return out;
  }
  async putSlackNames(names: Record<string, string>): Promise<void> {
    for (const [uid, name] of Object.entries(names)) {
      if (!uid || !name) continue;
      let id: string | null = null;
      try {
        id = (await this.pb.collection(SLACK_NAMES).getFirstListItem(this.pb.filter('uid={:u}', { u: uid }))).id;
      } catch (e) {
        if (statusOf(e) !== 404) throw e;
      }
      if (id) await this.pb.collection(SLACK_NAMES).update(id, { uid, name });
      else await this.pb.collection(SLACK_NAMES).create({ uid, name });
    }
  }
}

/**
 * Devices on PocketBase (pb_migrations/1700000007_devices.js): `devices` and
 * `meta` rows keyed by `key` with the doc in `data`, `master_requests` by
 * `uid`, `device_commands` by `uid` (1700000008). PocketBase is one device's
 * local store, so there is no legacy meta/project to retire (its `projects`
 * row stays) and no listener.
 */
class PocketbaseDevices implements DeviceStore {
  private pb: PocketBase;
  constructor(cfg: Config) {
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

  /** Read-modify-write merge of `data` (one writer per row: a device writes its own). */
  private async merge(col: string, key: string, patch: Record<string, unknown>): Promise<void> {
    const clean = JSON.parse(JSON.stringify(patch)) as Record<string, unknown>;
    const cur = await this.row(col, 'key', key);
    if (cur) await this.pb.collection(col).update(cur.id, { data: { ...cur.data, ...clean } });
    else await this.pb.collection(col).create({ key, data: clean });
  }

  async getDevices(): Promise<DeviceDoc[]> {
    const recs = await this.pb.collection(DEVICES).getFullList();
    return recs.map((r) => ({ ...(r.data as DeviceDoc), deviceId: String(r.key) }));
  }
  async getDevice(deviceId: string): Promise<DeviceDoc | null> {
    const r = await this.row(DEVICES, 'key', deviceId);
    return r ? ({ ...(r.data as unknown as DeviceDoc), deviceId }) : null;
  }
  async mergeDevice(deviceId: string, patch: Partial<DeviceDoc>): Promise<void> {
    await this.merge(DEVICES, deviceId, { ...patch, deviceId });
  }
  async getSettings(): Promise<SettingsDoc | null> {
    return ((await this.row(META, 'key', 'settings'))?.data as SettingsDoc | undefined) ?? null;
  }
  /** Read-modify-write (PocketBase is one device's own store: no second writer to race). */
  async raiseVersion(patch: (current: SettingsDoc | null) => Partial<SettingsDoc> | null): Promise<SettingsDoc | null> {
    const row = await this.row(META, 'key', 'settings');
    const p = patch((row?.data as SettingsDoc | undefined) ?? null);
    if (!p || !row) return null;
    const next = { ...row.data, ...(JSON.parse(JSON.stringify(p)) as Record<string, unknown>) };
    await this.pb.collection(META).update(row.id, { data: next });
    return next as unknown as SettingsDoc;
  }
  async mergeSettings(patch: Partial<Record<keyof SettingsDoc, unknown>>): Promise<void> {
    // Read-modify-write: PocketBase is one device's own store, one daemon on it.
    const clean = JSON.parse(JSON.stringify(patch)) as Record<string, unknown>;
    const row = await this.row(META, 'key', 'settings');
    if (row) await this.pb.collection(META).update(row.id, { data: { ...row.data, ...clean } });
    else await this.pb.collection(META).create({ key: 'settings', data: clean });
  }
  async createSettings(doc: SettingsDoc): Promise<boolean> {
    try {
      await this.pb.collection(META).create({ key: 'settings', data: JSON.parse(JSON.stringify(doc)) });
      return true;
    } catch (e) {
      // the unique index on `key` refuses a second one
      if (statusOf(e) === 400 && (await this.row(META, 'key', 'settings'))) return false;
      throw e;
    }
  }
  async getWorkUnit(unitId: string): Promise<WorkUnitDoc | null> {
    return ((await this.row(WORK_UNITS, 'key', unitId))?.data as WorkUnitDoc | undefined) ?? null;
  }
  async deleteWorkUnit(unitId: string): Promise<void> {
    const cur = await this.row(WORK_UNITS, 'key', unitId);
    if (cur) await this.pb.collection(WORK_UNITS).delete(cur.id);
  }
  /** meta/port and meta/left (lib/store-switch.ts): `meta` rows keyed `port` and `left`, as Firestore's meta/port and meta/left. */
  async getMeta(key: StoreMetaKey): Promise<Record<string, unknown> | null> {
    return (await this.row(META, 'key', key))?.data ?? null;
  }
  async setMeta(key: StoreMetaKey, doc: Record<string, unknown>): Promise<void> {
    const data = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
    const cur = await this.row(META, 'key', key);
    if (cur) await this.pb.collection(META).update(cur.id, { data });
    else await this.pb.collection(META).create({ key, data });
  }
  async deleteMeta(key: StoreMetaKey): Promise<void> {
    const cur = await this.row(META, 'key', key);
    if (cur) await this.pb.collection(META).delete(cur.id);
  }

  // ── device commands (pb_migrations/1700000008_device_commands.js) ──────────
  // `uid`, `to`, `status` and `createdAt` are columns mirrored out of `data`;
  // the doc is in `data`. PocketBase is one device's own store with one daemon
  // on it, so the read-modify-write of the merge and of the claim has no second
  // writer to race (Firestore does the claim in a transaction).

  /** The columns and `data` of a command row. */
  private commandBody(doc: DeviceCommandDoc): Record<string, unknown> {
    return { uid: doc.uid, to: doc.to, status: doc.status, createdAt: doc.createdAt, data: JSON.parse(JSON.stringify(doc)) };
  }

  async getDeviceCommands(self: string): Promise<DeviceCommandDoc[]> {
    const recs = await this.pb
      .collection(DEVICE_COMMANDS)
      .getFullList({ filter: this.pb.filter('to={:v}', { v: self }), sort: 'createdAt' });
    return recs.map((r) => ({ ...(r.data as DeviceCommandDoc), uid: String(r.uid) }));
  }
  async getDeviceCommand(self: string, uid: string): Promise<DeviceCommandDoc | null> {
    const cur = await this.row(DEVICE_COMMANDS, 'uid', uid);
    if (!cur || cur.data.to !== self) return null;
    return { ...(cur.data as unknown as DeviceCommandDoc), uid };
  }
  async getAllDeviceCommands(): Promise<DeviceCommandDoc[]> {
    const recs = await this.pb.collection(DEVICE_COMMANDS).getFullList({ sort: 'createdAt' });
    return recs.map((r) => ({ ...(r.data as DeviceCommandDoc), uid: String(r.uid) }));
  }
  async addDeviceCommandOnce(doc: DeviceCommandDoc): Promise<boolean> {
    try {
      await this.pb.collection(DEVICE_COMMANDS).create(this.commandBody(doc));
      return true;
    } catch (e) {
      // the unique index on `uid` refuses a second one
      if (statusOf(e) === 400 && (await this.row(DEVICE_COMMANDS, 'uid', doc.uid))) return false;
      throw e;
    }
  }
  async updateDeviceCommand(uid: string, patch: Partial<DeviceCommandDoc>): Promise<void> {
    const cur = await this.row(DEVICE_COMMANDS, 'uid', uid);
    // No row, nothing to merge into. (Firestore's merge would create a partial doc here;
    // the daemon only updates commands it has read, so the case is a command deleted meanwhile.)
    if (!cur) return;
    const next = { ...cur.data, ...(JSON.parse(JSON.stringify(patch)) as Record<string, unknown>), uid } as unknown as DeviceCommandDoc;
    await this.pb.collection(DEVICE_COMMANDS).update(cur.id, this.commandBody(next));
  }
  async claimDeviceCommand(uid: string, startedAt: string): Promise<boolean> {
    const cur = await this.row(DEVICE_COMMANDS, 'uid', uid);
    if (!cur || cur.data.status !== 'queued') return false;
    const next = { ...cur.data, status: 'running', startedAt, uid } as unknown as DeviceCommandDoc;
    await this.pb.collection(DEVICE_COMMANDS).update(cur.id, this.commandBody(next));
    return true;
  }
  async deleteDeviceCommand(uid: string): Promise<void> {
    const cur = await this.row(DEVICE_COMMANDS, 'uid', uid);
    if (cur) await this.pb.collection(DEVICE_COMMANDS).delete(cur.id);
  }
}

export function createPocketbaseProvider(cfg: Config): DbProvider {
  let writer: PocketbaseWriter | undefined;
  let source: PocketbaseSource | undefined;
  let backups: PocketbaseBackups | undefined;
  let briefing: PocketbaseBriefing | undefined;
  let devices: PocketbaseDevices | undefined;
  let slackNames: PocketbaseSlackNames | undefined;
  return {
    name: 'pocketbase',
    devices: () => (devices ??= new PocketbaseDevices(cfg)),
    slackNames: () => (slackNames ??= new PocketbaseSlackNames(cfg)),
    writer: () => (writer ??= new PocketbaseWriter(cfg)),
    source: () => (source ??= new PocketbaseSource(cfg)),
    backups: () => (backups ??= new PocketbaseBackups(cfg)),
    briefing: () => (briefing ??= new PocketbaseBriefing(cfg)),
  };
}
