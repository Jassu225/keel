// lib/db/devicestore.ts — the DeviceStore over any DocDb: Firestore
// (providers/firestore.ts) and the in-memory fake (docdb.ts) share this code.
//
// Paths, relative to the DocDb: on Firestore that is this device's own part of
// the database (`ksFlowDevices/<deviceId>/…`, lib/db/rooted.ts), or the flat
// layout at the database root that 0.9 wrote (read by the first copy and the
// port tool; its meta/settings is the one the mark raises):
//   devices/{deviceId}       ← the device's record; merge writes only
//   meta/settings            ← the settings doc
//   meta/port, meta/left     ← when and from where this store was filled, and that this Mac left it (lib/store-switch.ts)
//   deviceCommands/{uid}     ← what the device's daemon is asked to run (`to` = that device)
//   workUnits/{unitId}       ← the cards (owner = `deviceId`)
//   meta/project             ← retired; only the one-time device backfill (device-backfill.ts) reads it
//
// Nothing here listens to another device's rows: devices tell each other things
// through their doors (lib/peer/), not through the store.
import type { DeviceCommandDoc, DeviceDoc, DeviceStore, DocDb, SettingsDoc, SlackNamesStore, StoreMetaKey, WorkUnitDoc } from './types.js';

export const DEVICES = 'devices';
export const SETTINGS_PATH = 'meta/settings';
/** Retired; kept for the one-time device backfill, which still moves it into devices/{id}. */
export const LEGACY_PROJECT_PATH = 'meta/project';
export const WORK_UNITS = 'workUnits';
export const DEVICE_COMMANDS = 'deviceCommands';
export const SLACK_NAMES = 'slack_names';

/** Firestore refuses `undefined` fields; a JSON round-trip drops them. */
function plain<T extends object>(doc: T): Record<string, unknown> {
  return JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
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
    async mergeDevice(deviceId, patch) {
      await db.write([{ op: 'merge', path: `${DEVICES}/${deviceId}`, data: plain({ ...patch, deviceId }) }]);
    },
    async getSettings() {
      return (await db.get(SETTINGS_PATH)) as SettingsDoc | null;
    },
    async createSettings(doc) {
      return db.create(SETTINGS_PATH, plain(doc));
    },
    async mergeSettings(patch) {
      // `null` stays (a cleared block); `plain` drops only what JSON drops.
      await db.write([{ op: 'merge', path: SETTINGS_PATH, data: JSON.parse(JSON.stringify(patch)) as Record<string, unknown> }]);
    },
    async getWorkUnit(unitId) {
      return (await db.get(`${WORK_UNITS}/${unitId}`)) as WorkUnitDoc | null;
    },
    async getDeviceCommands(self: string) {
      // Rule 1: the query names `to == self`, so another device's commands are never read.
      return (await db.list(DEVICE_COMMANDS, undefined, [{ field: 'to', op: '==', value: self }]))
        .map((d) => ({ ...(d.data as unknown as DeviceCommandDoc), uid: d.id }))
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    },
    async getDeviceCommand(self: string, uid: string) {
      // One document read; a command for another device is not ours to read (rule 1).
      const data = await db.get(`${DEVICE_COMMANDS}/${uid}`);
      if (!data || data.to !== self) return null;
      return { ...(data as unknown as DeviceCommandDoc), uid };
    },
    async getAllDeviceCommands() {
      // Whole collection, for the port tool only: the one read that is not "own rows".
      return (await db.list(DEVICE_COMMANDS))
        .map((d) => ({ ...(d.data as unknown as DeviceCommandDoc), uid: d.id }))
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    },
    async addDeviceCommandOnce(doc: DeviceCommandDoc) {
      return db.create(`${DEVICE_COMMANDS}/${doc.uid}`, plain(doc));
    },
    async updateDeviceCommand(uid: string, patch: Partial<DeviceCommandDoc>) {
      await db.write([{ op: 'merge', path: `${DEVICE_COMMANDS}/${uid}`, data: plain(patch) }]);
    },
    async claimDeviceCommand(uid: string, startedAt: string) {
      const path = `${DEVICE_COMMANDS}/${uid}`;
      if (db.transact) {
        const out = await db.transact(path, (cur) => (cur && cur.status === 'queued' ? { status: 'running', startedAt } : null));
        return out !== null;
      }
      // A store that cannot transact: read, then write. One daemon runs a device's commands, so nothing races it.
      const cur = await db.get(path);
      if (!cur || cur.status !== 'queued') return false;
      await db.write([{ op: 'merge', path, data: { status: 'running', startedAt } }]);
      return true;
    },
    async deleteDeviceCommand(uid: string) {
      await db.write([{ op: 'delete', path: `${DEVICE_COMMANDS}/${uid}` }]);
    },
    async deleteWorkUnit(unitId: string) {
      await db.write([{ op: 'delete', path: `${WORK_UNITS}/${unitId}` }]);
    },
    async getMeta(key: StoreMetaKey) {
      return (await db.get(`meta/${key}`)) ?? null;
    },
    async setMeta(key: StoreMetaKey, doc: Record<string, unknown>) {
      await db.write([{ op: 'set', path: `meta/${key}`, data: plain(doc) }]);
    },
    async deleteMeta(key: StoreMetaKey) {
      await db.write([{ op: 'delete', path: `meta/${key}` }]);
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
  };
}

/** The Slack name cache over any DocDb (`slack_names/<id>` = `{ uid, name }`, as the board's server writes it). */
export function docSlackNames(db: DocDb): SlackNamesStore {
  return {
    async getSlackNames() {
      const out: Record<string, string> = {};
      for (const d of await db.list(SLACK_NAMES)) {
        const v = d.data as { uid?: unknown; name?: unknown };
        const id = typeof v.uid === 'string' && v.uid ? v.uid : d.id;
        if (typeof v.name === 'string' && v.name) out[id] = v.name;
      }
      return out;
    },
    async putSlackNames(names) {
      const ops = Object.entries(names)
        .filter(([id, name]) => id && name)
        .map(([uid, name]) => ({ op: 'set' as const, path: `${SLACK_NAMES}/${uid}`, data: { uid, name } }));
      for (let i = 0; i < ops.length; i += 500) await db.write(ops.slice(i, i + 500));
    },
  };
}
