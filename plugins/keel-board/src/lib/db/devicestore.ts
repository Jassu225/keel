// lib/db/devicestore.ts — the DeviceStore over any DocDb: Firestore
// (providers/firestore.ts) and the in-memory fake (docdb.ts) share this code.
//
// Paths (flat, at the database root, like every keel-board collection):
//   devices/{deviceId}       ← one per device; merge writes only (deep; `replace` for whole fields)
//   meta/settings            ← the shared settings + masterDeviceId
//   masterRequests/{uid}     ← asks for the master device's daemon
//   masterHandoffs/{<projectId>__<file>} ← the newest ten master handoff files per project (lib/master-handoffs.ts)
//   workUnits/{uid}          ← the cards, uid = <projectId>~<unit> (owner = `deviceId`)
//   projects/{projectId}     ← one per project (name, colour, remotes); created once, never replaced here
//   pluginRecords/{uid}      ← one per plugin record (`keel-board data`; lib/plugin-records.ts)
//   meta/project             ← retired; read and deleted by the backfill
import type { StoreOp } from './outbox.js';
import { sameJson } from '../json-equal.js';
import { SERVER_TIME } from './server-time.js';
import { finishList, recordDataProblem, recordPatchProblem, recordWhere } from '../plugin-records.js';
import type {
  DeviceCommandDoc,
  DeviceDoc,
  DeviceStore,
  DocDb,
  MasterHandoffDoc,
  MasterRequestDoc,
  LegacyProjectDoc,
  PluginRecordDoc,
  ProfileVersionDoc,
  ProjectDoc,
  PushProfileResult,
  SettingsDoc,
  Unsubscribe,
  WorkUnitDoc,
} from './types.js';
import { PROFILE_KEEP, ProjectRowMissingError, UnitPrefixTakenError } from './types.js';

export const DEVICES = 'devices';
export const SETTINGS_PATH = 'meta/settings';
export const LEGACY_PROJECT_PATH = 'meta/project';
export const MASTER_REQUESTS = 'masterRequests';
export const MASTER_HANDOFFS = 'masterHandoffs';
export const WORK_UNITS = 'workUnits';
export const DEVICE_COMMANDS = 'deviceCommands';
export const PROJECTS = 'projects';
export const PROFILE_VERSIONS = 'profileVersions';
export const PLUGIN_RECORDS = 'pluginRecords';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** An ISO stamp as ms (0 for none or not a time). */
export function stampMs(v: unknown): number {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

/** A profile version's doc id: `<projectId>-<ms>`. */
export const profileVersionId = (projectId: string, ms: number): string => `${projectId}-${ms}`;

/** The ms a version's doc id ends in (0 when it has none). Project ids hold hyphens: the last one splits. */
export function versionMs(id: string): number {
  const n = Number(id.slice(id.lastIndexOf('-') + 1));
  return Number.isFinite(n) ? n : 0;
}

/** The version docs of `projectId` to delete so the newest `keep` stay (newest = the later ms in the id). */
export function versionsToPrune(docs: ReadonlyArray<{ id: string; data: Record<string, unknown> }>, projectId: string, keep: number): string[] {
  return docs
    .filter((d) => d.data.projectId === projectId)
    .sort((a, b) => versionMs(b.id) - versionMs(a.id) || b.id.localeCompare(a.id))
    .slice(Math.max(0, keep))
    .map((d) => d.id);
}

/** Firestore refuses `undefined` fields; a JSON round-trip drops them. */
function plain<T extends object>(doc: T): Record<string, unknown> {
  return JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
}

/** The number to hand out: the row's counter, never below `atLeast` (the highest number seen locally plus one). */
export function nextNumber(counter: unknown, atLeast: number): number {
  const c = typeof counter === 'number' && Number.isFinite(counter) ? Math.floor(counter) : 1;
  const a = Number.isFinite(atLeast) ? Math.floor(atLeast) : 1;
  return Math.max(c, a, 1);
}

/** Numbers checked past the counter at most (a run of cards with no gap longer than this is not expected). */
export const MAX_SKIP = 1000;

/**
 * From `n` up, the first number whose card `<PREFIX>-<n>` does not exist
 * (`exists` gets the unit id, upper case, as keel start names it). Without a
 * prefix nothing can be checked: `n` itself.
 */
export async function firstFreeNumber(n: number, prefix: unknown, exists: (unit: string) => Promise<boolean>): Promise<number> {
  if (typeof prefix !== 'string' || !prefix) return n;
  const p = prefix.toUpperCase();
  for (let i = 0; i < MAX_SKIP; i++, n++) if (!(await exists(`${p}-${n}`))) return n;
  return n;
}

/** `{nextUnit: atLeast}` when the counter is below it, else null (only upward). */
export function raiseCounterPatch(counter: unknown, atLeast: number): { nextUnit: number } | null {
  if (!Number.isInteger(atLeast) || atLeast < 1) return null;
  const c = typeof counter === 'number' && Number.isFinite(counter) ? Math.floor(counter) : 1;
  return atLeast > c ? { nextUnit: atLeast } : null;
}

/** Delete the project's profile versions beyond the newest `keep`: the daemon's own copies, the one delete this store makes. */
async function pruneVersions(db: DocDb, projectId: string, keep: number): Promise<void> {
  const drop = versionsToPrune(await db.list(PROFILE_VERSIONS, ['projectId']), projectId, keep);
  for (let i = 0; i < drop.length; i += 400) {
    await db.write(drop.slice(i, i + 400).map((id): StoreOp => ({ op: 'delete', path: `${PROFILE_VERSIONS}/${id}` })));
  }
}

export function docDeviceStore(db: DocDb): DeviceStore {
  return {
    async getDevices() {
      return (await db.list(DEVICES)).map((d) => ({ ...(d.data as unknown as DeviceDoc), deviceId: d.id }));
    },
    async getDevice(deviceId) {
      const d = await db.get(`${DEVICES}/${deviceId}`);
      return d ? ({ ...(d as unknown as DeviceDoc), deviceId }) : null;
    },
    async mergeDevice(deviceId, patch, opts) {
      const op: StoreOp = { op: 'merge', path: `${DEVICES}/${deviceId}`, data: plain({ ...patch, deviceId }) };
      if (opts?.replace?.length) op.replace = [...opts.replace];
      await db.write([op]);
    },
    async getSettings() {
      return (await db.get(SETTINGS_PATH)) as SettingsDoc | null;
    },
    async mergeSettings(patch, opts) {
      const op: StoreOp = { op: 'merge', path: SETTINGS_PATH, data: plain(patch) };
      if (opts?.replace?.length) op.replace = [...opts.replace];
      await db.write([op]);
    },
    async createSettings(doc) {
      return db.create(SETTINGS_PATH, plain(doc));
    },
    async getMasterRequests() {
      return (await db.list(MASTER_REQUESTS))
        .map((d) => ({ ...(d.data as unknown as MasterRequestDoc), uid: d.id }))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
    async addMasterRequest(doc) {
      await db.write([{ op: 'set', path: `${MASTER_REQUESTS}/${doc.uid}`, data: plain(doc) }]);
    },
    async deleteMasterRequest(uid) {
      await db.write([{ op: 'delete', path: `${MASTER_REQUESTS}/${uid}` }]);
    },
    async putMasterHandoff(doc: MasterHandoffDoc) {
      await db.write([{ op: 'set', path: `${MASTER_HANDOFFS}/${doc.uid}`, data: plain(doc) }]);
    },
    async deleteMasterHandoff(uid: string) {
      await db.write([{ op: 'delete', path: `${MASTER_HANDOFFS}/${uid}` }]);
    },
    async getWorkUnit(uid) {
      return (await db.get(`${WORK_UNITS}/${uid}`)) as WorkUnitDoc | null;
    },
    async setWorkUnitOwner(uid, deviceId) {
      await db.write([{ op: 'merge', path: `${WORK_UNITS}/${uid}`, data: { deviceId } }]);
    },
    async getProjects() {
      return (await db.list(PROJECTS)).map((d) => ({ ...(d.data as unknown as ProjectDoc), uid: d.id }));
    },
    async createProjectIfAbsent(doc) {
      return db.create(`${PROJECTS}/${doc.uid}`, plain(doc));
    },
    async pushProjectProfile({ id, profile, by, expectUpdatedAt, base, keep = PROFILE_KEEP }): Promise<PushProfileResult> {
      const path = `${PROJECTS}/${id}`;
      /** The writes that replace the row's profile and keep the one they replace (the version) with it. */
      const opsFor = (cur: Record<string, unknown>): StoreOp[] => {
        const ops: StoreOp[] = [];
        if (isObject(cur.profile)) {
          const at = str(cur.profileUpdatedAt);
          const uid = profileVersionId(id, stampMs(at));
          const v: ProfileVersionDoc = { uid, projectId: id, profile: cur.profile, updatedAt: at, updatedBy: str(cur.profileUpdatedBy) };
          ops.push({ op: 'set', path: `${PROFILE_VERSIONS}/${uid}`, data: plain(v) });
        }
        // `profile` whole (a key the new one lacks must go), the time the store's own.
        ops.push({ op: 'merge', path, data: plain({ profile, profileUpdatedAt: SERVER_TIME, profileUpdatedBy: by }), replace: ['profile'] });
        return ops;
      };
      /** The write call only says it was sent (or queued): it is applied when the row shows it. */
      const verified = async (): Promise<PushProfileResult> => {
        try {
          const after = await db.get(path);
          if (after && sameJson(after.profile, profile) && after.profileUpdatedBy === by && stampMs(after.profileUpdatedAt) > stampMs(expectUpdatedAt)) {
            return { status: 'ok', updatedAt: str(after.profileUpdatedAt) };
          }
        } catch {
          // offline: queued
        }
        return { status: 'queued' };
      };

      // Online: the stamp check and the writes are ONE transaction, so another device's push between them can't be overwritten.
      let seen: { row: Record<string, unknown> | null; verdict: 'missing' | 'stale' | 'go' } | undefined;
      if (db.transactOps) {
        try {
          const wrote = await db.transactOps(path, (cur) => {
            if (!cur) {
              seen = { row: null, verdict: 'missing' };
              return null;
            }
            if (stampMs(cur.profileUpdatedAt) !== stampMs(expectUpdatedAt)) {
              seen = { row: cur, verdict: 'stale' };
              return null;
            }
            seen = { row: cur, verdict: 'go' };
            return opsFor(cur);
          });
          if (seen?.verdict === 'missing') throw new ProjectRowMissingError(id);
          if (seen?.verdict === 'stale') return { status: 'stale', row: { ...(seen.row as unknown as ProjectDoc), uid: id } };
          if (wrote) {
            await pruneVersions(db, id, keep).catch(() => undefined);
            return verified();
          }
          // not written and not decided: writes are off here; the outbox path below says what it does about that
        } catch (e) {
          if (e instanceof ProjectRowMissingError) throw e;
          // The store could not be reached: the push is queued below (nothing was written).
        }
      }

      // Offline (or a store without transactions): queued on the row the caller saw, applied when the outbox flushes. The
      // version it keeps is of that row; whoever replaced it meanwhile keeps theirs when it pulls (lib/profile-sync.ts).
      let cur: Record<string, unknown> | null = null;
      let fresh = false;
      if (seen?.row) {
        cur = seen.row;
        fresh = true;
      } else {
        try {
          cur = await db.get(path);
          fresh = true;
        } catch {
          cur = base ? (base as unknown as Record<string, unknown>) : null;
        }
      }
      if (fresh && !cur) throw new ProjectRowMissingError(id);
      if (!cur) throw new Error(`projects/${id} could not be read and the caller had no copy of it`);
      if (fresh && stampMs(cur.profileUpdatedAt) !== stampMs(expectUpdatedAt)) return { status: 'stale', row: { ...(cur as unknown as ProjectDoc), uid: id } };
      await db.write(opsFor(cur));
      await pruneVersions(db, id, keep).catch(() => undefined);
      return verified();
    },
    async saveProfileVersion(doc, keep = PROFILE_KEEP) {
      await db.write([{ op: 'set', path: `${PROFILE_VERSIONS}/${doc.uid}`, data: plain(doc) }]);
      await pruneVersions(db, doc.projectId, keep).catch(() => undefined);
    },
    async getProfileVersions(projectId) {
      return (await db.list(PROFILE_VERSIONS))
        .filter((d) => d.data.projectId === projectId)
        .map((d) => ({ ...(d.data as unknown as ProfileVersionDoc), uid: d.id }))
        .sort((a, b) => versionMs(b.uid) - versionMs(a.uid) || b.uid.localeCompare(a.uid));
    },
    // The unit-id prefix and counter (spec 8.10): transactions, so two Macs never
    // share a prefix or a number. A store without transactions can't hand them out.
    async setUnitPrefix(id, prefix) {
      if (!db.transact) throw new Error('this store has no transactions');
      const out = await db.transact(
        `${PROJECTS}/${id}`,
        (cur, siblings) => {
          if (!cur) throw new ProjectRowMissingError(id);
          const other = siblings.find((s) => String(s.data.unitPrefix ?? '').toUpperCase() === prefix.toUpperCase());
          if (other) throw new UnitPrefixTakenError(prefix, other.id);
          return { unitPrefix: prefix };
        },
        { siblings: true },
      );
      if (!out) throw new Error('store writes are off');
    },
    async setProjectSources(id, sources) {
      if (!(await db.get(`${PROJECTS}/${id}`))) throw new ProjectRowMissingError(id);
      await db.write([{ op: 'merge', path: `${PROJECTS}/${id}`, data: { sources } }]);
    },
    async setProjectPlugins(id, plugins) {
      if (!(await db.get(`${PROJECTS}/${id}`))) throw new ProjectRowMissingError(id);
      await db.write([{ op: 'merge', path: `${PROJECTS}/${id}`, data: { plugins } }]);
    },
    async nextUnitNumber(id, atLeast) {
      if (!db.transact) throw new Error('this store has no transactions');
      let n = 0;
      const out = await db.transact(`${PROJECTS}/${id}`, async (cur, _siblings, read) => {
        if (!cur) throw new ProjectRowMissingError(id);
        n = await firstFreeNumber(nextNumber(cur.nextUnit, atLeast), cur.unitPrefix, async (unit) => !!(await read(`${WORK_UNITS}/${id}~${unit}`)));
        return { nextUnit: n + 1 };
      });
      if (!out) throw new Error('store writes are off');
      return n;
    },
    async nextDeskNumber(id, atLeast) {
      if (!db.transact) throw new Error('this store has no transactions');
      let n = 0;
      const out = await db.transact(`${PROJECTS}/${id}`, async (cur) => {
        if (!cur) throw new ProjectRowMissingError(id);
        n = nextNumber(cur.nextDesk, atLeast);
        return { nextDesk: n + 1 };
      });
      if (!out) throw new Error('store writes are off');
      return n;
    },
    async raiseNextUnit(id, atLeast) {
      if (!db.transact) throw new Error('this store has no transactions');
      let wrote = false;
      await db.transact(`${PROJECTS}/${id}`, (cur) => {
        if (!cur) throw new ProjectRowMissingError(id);
        const patch = raiseCounterPatch(cur.nextUnit, atLeast);
        wrote = !!patch;
        return patch;
      });
      return wrote;
    },
    async getCardUnits(projectId) {
      const head = `${projectId}~`;
      return (await db.list(WORK_UNITS, ['deviceId'])).filter((d) => d.id.startsWith(head)).map((d) => d.id.slice(head.length));
    },
    async getLegacyProject() {
      return (await db.get(LEGACY_PROJECT_PATH)) as LegacyProjectDoc | null;
    },
    async deleteLegacyProject() {
      await db.write([{ op: 'delete', path: LEGACY_PROJECT_PATH }]);
    },
    ...(db.transact
      ? {
          async claimDeviceCommand(uid: string, startedAt: string) {
            const out = await db.transact!(`${DEVICE_COMMANDS}/${uid}`, (cur) =>
              cur && cur.status === 'queued' ? { status: 'running', startedAt } : null,
            );
            return out !== null;
          },
        }
      : {}),
    async addDeviceCommand(doc: DeviceCommandDoc) {
      await db.write([{ op: 'set', path: `${DEVICE_COMMANDS}/${doc.uid}`, data: plain(doc) }]);
    },
    async updateDeviceCommand(uid: string, patch: Partial<DeviceCommandDoc>) {
      await db.write([{ op: 'merge', path: `${DEVICE_COMMANDS}/${uid}`, data: plain(patch) }]);
    },
    async deleteDeviceCommand(uid: string) {
      await db.write([{ op: 'delete', path: `${DEVICE_COMMANDS}/${uid}` }]);
    },
    async addPluginRecord(doc: PluginRecordDoc) {
      const bad = recordDataProblem(doc.data);
      if (bad) throw new Error(bad);
      await db.write([{ op: 'set', path: `${PLUGIN_RECORDS}/${doc.uid}`, data: plain(doc) }]);
    },
    async mergePluginRecord(uid: string, patch: Record<string, unknown>, updatedAt: string) {
      const bad = recordPatchProblem(patch);
      if (bad) throw new Error(bad);
      const clean = plain({ data: patch, updatedAt });
      // Each patch key is written whole (a nested path), never merged into: a key the patch lacks is not touched.
      const replace = Object.keys(patch).map((k) => `data.${k}`);
      await db.write([{ op: 'merge', path: `${PLUGIN_RECORDS}/${uid}`, data: clean, ...(replace.length ? { replace } : {}) }]);
    },
    async getPluginRecord(uid: string) {
      const d = await db.get(`${PLUGIN_RECORDS}/${uid}`);
      return d ? ({ ...(d as unknown as PluginRecordDoc), uid }) : null;
    },
    async listPluginRecords(filter) {
      const docs = await db.list(PLUGIN_RECORDS, undefined, recordWhere(filter));
      return finishList(docs.map((d) => ({ ...(d.data as unknown as PluginRecordDoc), uid: d.id })), filter);
    },
    ...(db.transact
      ? {
          async raiseVersion(patch: (current: SettingsDoc | null) => Partial<SettingsDoc> | null) {
            const out = await db.transact!(SETTINGS_PATH, (cur) => {
              const p = patch(cur as SettingsDoc | null);
              return p ? plain(p) : null;
            });
            return out as SettingsDoc | null;
          },
        }
      : {}),
    ...(db.watchDoc
      ? {
          watchDeviceCommand(uid: string, onChange: (cmd: DeviceCommandDoc | null) => void, onError?: (e: Error) => void): Unsubscribe {
            return db.watchDoc!(`${DEVICE_COMMANDS}/${uid}`, (d) => onChange(d ? ({ ...(d as unknown as DeviceCommandDoc), uid }) : null), onError);
          },
          watchSettings(onChange: (settings: SettingsDoc | null) => void, onError?: (e: Error) => void): Unsubscribe {
            return db.watchDoc!(SETTINGS_PATH, (d) => onChange(d as SettingsDoc | null), onError);
          },
        }
      : {}),
    ...(db.watch
      ? {
          watchMasterRequests(onChange: (requests: MasterRequestDoc[]) => void, onError?: (e: Error) => void): Unsubscribe {
            return db.watch!(
              MASTER_REQUESTS,
              [],
              (docs) =>
                onChange(
                  docs
                    .map((d) => ({ ...(d.data as unknown as MasterRequestDoc), uid: d.id }))
                    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))),
                ),
              onError,
            );
          },
          watchForeignCards(
            self: string,
            onChange: (cards: Array<{ uid: string; deviceId: string }>) => void,
            onError?: (e: Error) => void,
          ): Unsubscribe {
            return db.watch!(
              WORK_UNITS,
              ['deviceId'],
              (docs) =>
                onChange(
                  docs
                    .filter((d) => typeof d.data.deviceId === 'string' && d.data.deviceId)
                    .map((d) => ({ uid: d.id, deviceId: d.data.deviceId as string })),
                ),
              onError,
              { where: [{ field: 'deviceId', op: '!=', value: self }] },
            );
          },
          watchDeviceCommands(self: string, onChange: (cmds: DeviceCommandDoc[]) => void, onError?: (e: Error) => void): Unsubscribe {
            return db.watch!(
              DEVICE_COMMANDS,
              [],
              (docs) => onChange(docs.map((d) => ({ ...(d.data as unknown as DeviceCommandDoc), uid: d.id }))),
              onError,
              { where: [{ field: 'to', op: '==', value: self }] },
            );
          },
          watchPluginRecords(
            filter: { plugin: string; collection: string; device?: string },
            onData: (records: PluginRecordDoc[]) => void,
            onError?: (e: Error) => void,
          ): Unsubscribe {
            return db.watch!(
              PLUGIN_RECORDS,
              [],
              (docs) => onData(finishList(docs.map((d) => ({ ...(d.data as unknown as PluginRecordDoc), uid: d.id })), {})),
              onError,
              { where: recordWhere(filter) },
            );
          },
          watchDevices(onChange: (devices: DeviceDoc[]) => void, onError?: (e: Error) => void): Unsubscribe {
            return db.watch!(DEVICES, [], (docs) => onChange(docs.map((d) => ({ ...(d.data as unknown as DeviceDoc), deviceId: d.id }))), onError);
          },
        }
      : {}),
  };
}
