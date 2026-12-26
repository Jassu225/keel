// lib/devicesdb.ts — SERVER-side Settings → Devices writes (app/api/devices).
//
// The board writes only four things about devices and masters, all store-only, all merges:
//   devices/{id}.name           your name for a device (null = its default name)
//   devices/{id}.label          its short label (A, B, … A2; lib/device-label.ts):
//                               unique among the devices not forgotten; null =
//                               its daemon assigns one on its next heartbeat
//   devices/{id}.forgotten      Forget a stale device (the doc is kept; its cards
//                               become removed cards), or take it back
//   meta/settings.masters[projectId]  one project's master: the device that runs
//                               it (null = none) and whether it is stopped
//                               (Settings → Masters; the Desk master card's Stop / Start)
// Every other field of devices/{id} is its own daemon's (merge writes, so a
// name write never touches them). Nothing here writes before the device
// backfill (no meta/settings): a merge would create meta/settings and the
// backfill, which claims the store with create(), would then refuse to run.
//
// Firestore: firebase-admin through the outbox (serverdb fsWrite / fsRead:
// offline writes wait there, offline reads come from the live stream's last
// snapshot). PocketBase: `devices` / `meta` rows keyed by `key` with the doc in
// `data` (pb_migrations/1700000007_devices.js), read-modify-write of `data`.
import type PocketBase from 'pocketbase';
import { outboxEntries, overlay } from './outbox';
import { AGENTS, agentInfo } from './agents';
import { isProjectId, masterApps, masterSettingOf } from './projects';
import { legacyMasterProject } from './masterFiles';
import { followsProject } from './masterView';
import { adminFirestore, fsRead, fsWrite, getProjectDoc, pbClient, pbMergeData, pbMergeLocked, pbWriteGate, plainData, serverConfig, settingsLockPath, SETTINGS_PATH, type PbRows, type ServerConfig } from './serverdb';
import { readScopeCache } from './storeCache';
import { deviceId as selfDeviceId } from './device';
import { isValidLabel, labelFormatError, normalizeLabel } from './device-label';
import type { DeviceDoc, MasterSetting, SettingsDoc } from './types';

const DEVICES = 'devices';
const META = 'meta';
/** As components/DeviceChip.tsx: a device not seen this long is asleep or offline. */
const STALE_MS = 5 * 60_000;
const NAME_MAX = 40;

export type DevicesChange =
  | { action: 'rename'; deviceId: string; name: string | null }
  | { action: 'label'; deviceId: string; label: string | null }
  | { action: 'forget'; deviceId: string; forgotten: boolean }
  /** The device that runs a project's master; null = the project has none. */
  | { action: 'masterDevice'; projectId: string; deviceId: string | null }
  /** The app a project's master runs in, from its next start on. */
  | { action: 'masterApp'; projectId: string; app: string }
  /** Stop a project's master (no restarts, no scheduled runs) or start it again. */
  | { action: 'masterStop'; projectId: string; stopped: boolean };

export class DevicesError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

// ── reads ─────────────────────────────────────────────────────────────────────

async function pbRow(pb: PocketBase, col: string, key: string): Promise<{ id: string; data: Record<string, unknown> } | null> {
  try {
    const r = await pb.collection(col).getFirstListItem(pb.filter('key={:k}', { k: key }));
    return { id: r.id, data: (r.data ?? {}) as Record<string, unknown> };
  } catch (e) {
    if ((e as { status?: number })?.status === 404) return null;
    throw e;
  }
}

export interface DevicesState {
  devices: DeviceDoc[];
  settings: SettingsDoc | null;
  self: string;
}

export async function readDevices(cfg: ServerConfig = serverConfig()): Promise<DevicesState> {
  const self = selfDeviceId(cfg.dataDir);
  if (cfg.dbProvider === 'pocketbase') {
    const pb = pbClient(cfg);
    const recs = await pb.collection(DEVICES).getFullList();
    const devices = recs.map((r) => ({ ...(r.data as DeviceDoc), deviceId: String(r.key) }));
    const settings = ((await pbRow(pb, META, 'settings'))?.data as SettingsDoc | undefined) ?? null;
    return { devices, settings, self };
  }
  const fs = await adminFirestore(cfg);
  return fsRead<DevicesState>(
    async () => {
      const [devs, meta] = await Promise.all([fs.collection(DEVICES).get(), fs.doc(SETTINGS_PATH).get()]);
      return {
        devices: devs.docs.map((d) => ({ ...(d.data() as DeviceDoc), deviceId: d.id })),
        settings: meta.exists ? (meta.data() as SettingsDoc) : null,
        self,
      };
    },
    () => {
      // Offline: the live stream's last snapshot plus the writes still queued.
      const snaps = readScopeCache(cfg.dataDir, 'board')?.snaps ?? {};
      const queued = outboxEntries(cfg.dataDir);
      const devices = overlay((snaps.devices ?? []) as DeviceDoc[], queued, DEVICES, (d) => d.deviceId);
      let settings = ((snaps.settings ?? [])[0] as SettingsDoc | undefined) ?? null;
      for (const q of queued) {
        if (q.path === SETTINGS_PATH && q.op !== 'delete' && settings) settings = { ...settings, ...(q.data ?? {}) } as SettingsDoc;
      }
      return { devices, settings, self };
    },
  );
}

// ── writes ────────────────────────────────────────────────────────────────────

/** A merge into one doc: `devices/<id>` or `meta/settings`. */
export interface Merge {
  path: string;
  data: Record<string, unknown>;
}

async function applyMerges(cfg: ServerConfig, merges: Merge[]): Promise<void> {
  if (merges.length === 0) return;
  if (cfg.dbProvider === 'pocketbase') {
    // The write gate (read-only: nothing written), as fsWrite's outbox has it.
    pbWriteGate(cfg);
    const pb = pbClient(cfg);
    for (const m of merges) {
      const [col, key] = m.path.split('/') as [string, string];
      // Rows exist (validated before): only the fields asked, over a fresh read (serverdb pbMergeData).
      // meta/settings under its lock file, as every other writer of it on this Mac (review round 26 M5).
      if (!(await pbRow(pb, col, key))) continue;
      if (m.path === SETTINGS_PATH) await pbMergeLocked(settingsLockPath(cfg.dataDir), pb as unknown as PbRows, col, key, plainData(m.data));
      else await pbMergeData(pb as unknown as PbRows, col, key, plainData(m.data));
    }
    return;
  }
  // One batch through the outbox (all or none).
  await fsWrite(
    cfg,
    merges.map((m) => ({ op: 'merge' as const, path: m.path, data: plainData(m.data) })),
  );
}
export interface PlanOptions {
  now?: number;
  /** The projects the store has a row for, among those the changes name (a master change names a project). */
  knownProjects: ReadonlySet<string>;
  /** The project the retired single master belongs to (masterFiles legacyMasterProject: settings.masterProjectId, else the effective one); null when none. */
  legacyProject: string | null;
}

/** Check every change against the current devices (pure); the merges that write them all, or throws. */
export function planDevicesChanges(state: DevicesState, changes: DevicesChange[], opts: PlanOptions): Merge[] {
  const settings = state.settings;
  if (!settings) throw new DevicesError('This store is not set up for devices yet: run the device backfill first.', 409);
  const now = opts.now ?? Date.now();
  const byId = new Map(state.devices.map((d) => [d.deviceId, d]));
  const merges: Merge[] = [];
  // Labels and forgotten flags as they will be once every change is written:
  // uniqueness is checked against that (a swap A↔B in one save is fine).
  const finalLabel = new Map(state.devices.map((d) => [d.deviceId, d.label ?? null]));
  const finalForgotten = new Map(state.devices.map((d) => [d.deviceId, d.forgotten === true]));
  const labelled = new Set<string>();
  const nameOf = (id: string): string => {
    const o = byId.get(id);
    return o?.name || o?.defaultName || id;
  };

  // The masters as they will be once every change is written (a device change and a stop in one request agree).
  const masters: Record<string, MasterSetting> = {};
  const stored = settings.masters;
  const legacyDevice = typeof settings.masterDeviceId === 'string' && settings.masterDeviceId ? settings.masterDeviceId : null;
  const legacyProject = opts.legacyProject;
  // While `masters` is absent, the old master is carried over stopped, as the daemon's fill-in does: no master starts until someone starts it.
  const entryOf = (projectId: string): MasterSetting => {
    const m = masterSettingOf(settings, projectId, legacyProject);
    return !stored && m.deviceId ? { ...m, stopped: true } : m;
  };
  /** Whether `id` runs some project's master, as it will be once every change is written. */
  const runsMasterOf = (id: string): boolean =>
    Object.values({ ...(stored ?? {}), ...masters }).some((m) => m?.deviceId === id) || (!stored && legacyDevice === id);
  // The projects a device was picked for in this request, and the devices forgotten in it: both checked once every change is known (the order of the changes does not matter).
  const picked = new Set<string>();
  const forgotten = new Set<string>();
  // The settings fields this request writes besides `masters` (a device still on 0.14 follows masterDeviceId).
  let legacyDeviceWrite: string | null = null;

  for (const c of changes) {
    if (c.action === 'masterDevice' || c.action === 'masterStop' || c.action === 'masterApp') {
      // The board seeds `masters` only as the daemon does (lib/master-device mastersFillIn): while the old master is on another
      // device and no masterProjectId says which project it is, that device's daemon decides it on its first 0.15 start.
      if (!stored && legacyDevice && !settings.masterProjectId && legacyDevice !== state.self) {
        throw new DevicesError(
          `Waiting for ${nameOf(legacyDevice)} to carry the old master over — it does so on its first 0.15 start. Masters can be changed once it has.`,
          409,
        );
      }
      // A project the store has a row for (the board's choices are those rows).
      if (!opts.knownProjects.has(c.projectId)) throw new DevicesError(`No project ${c.projectId} in the store.`, 404);
      const cur = masters[c.projectId] ?? entryOf(c.projectId);
      if (c.action === 'masterDevice') {
        if (c.deviceId !== null) {
          if (!byId.has(c.deviceId)) throw new DevicesError(`No device ${c.deviceId}.`, 404);
          // The device it already is stays valid whatever it follows now: only a change of device is checked.
          if (c.deviceId !== entryOf(c.projectId).deviceId) picked.add(c.projectId);
          else picked.delete(c.projectId);
        } else {
          picked.delete(c.projectId);
        }
        // No master: nothing left to be stopped. A newly picked device starts with its master off: only Start runs it
        // (its daemon never starts a master on its own). The device it already is keeps its state.
        masters[c.projectId] =
          c.deviceId === null
            ? { deviceId: null, stopped: false, stoppedAt: null }
            : c.deviceId === entryOf(c.projectId).deviceId
              ? { ...cur, deviceId: c.deviceId }
              : { ...(cur.app ? { app: cur.app } : {}), deviceId: c.deviceId, stopped: true, stoppedAt: new Date(now).toISOString() };
        // The old single master's device, for a device still on 0.14 (it supervises masterDeviceId); not when the project is left with none.
        const legacyOf = settings.masterProjectId || (legacyDevice ? legacyProject : null);
        if (c.deviceId !== null && legacyOf === c.projectId && c.deviceId !== legacyDevice) legacyDeviceWrite = c.deviceId;
      } else if (c.action === 'masterApp') {
        if (!cur.deviceId) throw new DevicesError('This project has no master: pick a device first.', 409);
        // Only an app the device says it has: an older one would ignore the setting and start Claude Code.
        const { offered } = masterApps(byId.get(cur.deviceId), null);
        if (!offered.includes(c.app)) throw new DevicesError(`${nameOf(cur.deviceId)} can't run a master in ${agentInfo(c.app).name}.`, 409);
        if (stored && cur.app === c.app) continue;
        masters[c.projectId] = { ...cur, app: c.app };
      } else {
        if (!cur.deviceId) throw new DevicesError('This project has no master: pick a device first.', 409);
        // Already so: nothing to write (while `masters` is absent it is written all the same, so the press takes effect).
        if (stored && cur.stopped === c.stopped) continue;
        masters[c.projectId] = { ...cur, stopped: c.stopped, stoppedAt: c.stopped ? new Date(now).toISOString() : null };
      }
      continue;
    }
    const d = byId.get(c.deviceId);
    if (!d) throw new DevicesError(`No device ${c.deviceId}.`, 404);
    const label = nameOf(c.deviceId);
    if (c.action === 'rename') {
      const name = (c.name ?? '').trim().slice(0, NAME_MAX);
      merges.push({ path: `${DEVICES}/${c.deviceId}`, data: { name: name || null } });
    } else if (c.action === 'label') {
      const l = normalizeLabel(c.label ?? '');
      const bad = labelFormatError(l);
      if (bad) throw new DevicesError(bad, 400);
      finalLabel.set(c.deviceId, l || null);
      labelled.add(c.deviceId);
      merges.push({ path: `${DEVICES}/${c.deviceId}`, data: { label: l || null } });
    } else if (c.action === 'forget') {
      if (c.forgotten) {
        if (c.deviceId === state.self) throw new DevicesError('This device cannot forget itself.', 400);
        const seen = Date.parse(d.lastSeenAt ?? '');
        if (Number.isFinite(seen) && now - seen <= STALE_MS) {
          throw new DevicesError(`${label} was seen in the last 5 minutes: only a stale device can be forgotten.`, 409);
        }
        forgotten.add(c.deviceId);
      } else {
        forgotten.delete(c.deviceId);
      }
      finalForgotten.set(c.deviceId, c.forgotten);
      merges.push({ path: `${DEVICES}/${c.deviceId}`, data: { forgotten: c.forgotten } });
    }
  }
  // With every change known: a master goes only to a device that is not forgotten (as it will be after this request) and follows the project
  // (a daemon runs a master only for a project it follows); a device that runs a master is not forgotten.
  for (const projectId of picked) {
    const id = masters[projectId]!.deviceId!;
    if (finalForgotten.get(id)) throw new DevicesError(`${nameOf(id)} is forgotten: take it back before it runs a master.`, 409);
    if (!followsProject(byId.get(id)!, projectId)) {
      throw new DevicesError(`${nameOf(id)} does not follow this project: it can run the master of a project it follows only.`, 409);
    }
  }
  for (const id of forgotten) {
    if (runsMasterOf(id)) throw new DevicesError(`${nameOf(id)} runs a master: pick another device for it first.`, 409);
  }
  // Labels: unique among the devices not forgotten. A label set here that
  // another device holds is refused; a device taken back onto a label someone
  // else holds now gives it up (its daemon picks a free one).
  const holder = new Map<string, string>();
  const takenBack = (d: DeviceDoc): boolean => d.forgotten === true && !finalForgotten.get(d.deviceId);
  // Labelled in this request first, devices taken back last: those give way.
  const rank = (d: DeviceDoc): number => (labelled.has(d.deviceId) ? 0 : takenBack(d) ? 2 : 1);
  const live = state.devices.filter((d) => !finalForgotten.get(d.deviceId)).sort((a, b) => rank(a) - rank(b));
  for (const d of live) {
    const l = finalLabel.get(d.deviceId);
    if (!isValidLabel(l)) continue;
    const other = holder.get(l);
    if (!other) {
      holder.set(l, d.deviceId);
    } else if (labelled.has(d.deviceId)) {
      throw new DevicesError(`Label ${l} is given to two devices.`, 409);
    } else if (takenBack(d)) {
      merges.push({ path: `${DEVICES}/${d.deviceId}`, data: { label: null } });
    } else if (labelled.has(other)) {
      throw new DevicesError(`Label ${l} is taken by ${nameOf(d.deviceId)}.`, 409);
    }
    // Else two devices already shared it before this save: their daemons settle it.
  }
  if (Object.keys(masters).length > 0) {
    // A store with no `masters` yet: carry its one master over, or writing `masters` would drop it.
    const seed: Record<string, MasterSetting> = {};
    if (!stored && legacyDevice && legacyProject && !masters[legacyProject]) seed[legacyProject] = entryOf(legacyProject);
    merges.push({
      path: SETTINGS_PATH,
      data: { masters: { ...seed, ...masters }, ...(legacyDeviceWrite ? { masterDeviceId: legacyDeviceWrite } : {}) },
    });
  }
  return merges;
}

/** Check every change against the current devices, then write them all (or none). */
export async function applyDevicesChanges(changes: DevicesChange[], now: number = Date.now()): Promise<DevicesState> {
  const cfg = serverConfig();
  const state = await readDevices(cfg);
  if (!state.settings) {
    throw new DevicesError('This store is not set up for devices yet: run the device backfill first.', 409);
  }
  const knownProjects = new Set<string>();
  for (const c of changes) {
    if ((c.action === 'masterDevice' || c.action === 'masterStop' || c.action === 'masterApp') && !knownProjects.has(c.projectId) && (await getProjectDoc(c.projectId))) {
      knownProjects.add(c.projectId);
    }
  }
  const merges = planDevicesChanges(state, changes, { now, knownProjects, legacyProject: legacyMasterProject(state.settings.masterProjectId) });
  await applyMerges(cfg, merges);
  return readDevices(cfg).catch(() => state);
}

/** Validate the request body's `changes` list. */
export function parseChanges(body: unknown): DevicesChange[] {
  const list = (body as { changes?: unknown })?.changes;
  if (!Array.isArray(list) || list.length === 0) throw new DevicesError('changes: a non-empty list is required', 400);
  return list.map((raw): DevicesChange => {
    const c = raw as Record<string, unknown>;
    if (c?.action === 'masterDevice') {
      if (!isProjectId(c.projectId)) throw new DevicesError('masterDevice: projectId must be a project id', 400);
      if (c.deviceId !== null && (typeof c.deviceId !== 'string' || !c.deviceId.trim() || c.deviceId.includes('/'))) {
        throw new DevicesError('masterDevice: deviceId must be a device id or null', 400);
      }
      return { action: 'masterDevice', projectId: c.projectId, deviceId: c.deviceId === null ? null : (c.deviceId as string).trim() };
    }
    if (c?.action === 'masterApp') {
      if (!isProjectId(c.projectId)) throw new DevicesError('masterApp: projectId must be a project id', 400);
      if (typeof c.app !== 'string' || !AGENTS.some((a) => a.id === c.app)) throw new DevicesError(`masterApp: app must be one of: ${AGENTS.map((a) => a.id).join(', ')}`, 400);
      return { action: 'masterApp', projectId: c.projectId, app: c.app };
    }
    if (c?.action === 'masterStop') {
      if (!isProjectId(c.projectId)) throw new DevicesError('masterStop: projectId must be a project id', 400);
      if (typeof c.stopped !== 'boolean') throw new DevicesError('masterStop: stopped must be true or false', 400);
      return { action: 'masterStop', projectId: c.projectId, stopped: c.stopped };
    }
    const id = typeof c?.deviceId === 'string' ? c.deviceId.trim() : '';
    if (!id || id.includes('/')) throw new DevicesError('deviceId is required', 400);
    if (c.action === 'rename') {
      if (c.name !== null && typeof c.name !== 'string') throw new DevicesError('rename: name must be a string or null', 400);
      return { action: 'rename', deviceId: id, name: c.name as string | null };
    }
    if (c.action === 'label') {
      if (c.label !== null && typeof c.label !== 'string') throw new DevicesError('label: label must be a string or null', 400);
      return { action: 'label', deviceId: id, label: c.label as string | null };
    }
    if (c.action === 'forget') {
      if (typeof c.forgotten !== 'boolean') throw new DevicesError('forget: forgotten must be true or false', 400);
      return { action: 'forget', deviceId: id, forgotten: c.forgotten };
    }
    throw new DevicesError(`unknown action ${String(c?.action)}`, 400);
  });
}
