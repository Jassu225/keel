// lib/devicesdb.ts — SERVER-side Settings → Devices (app/api/devices).
//
// No board writes into another device's record any more
// (docs/ks-flow-links-spec.md section 8):
//   name, label of THIS device    a merge into its own record in its own store
//                                 (devices/<self>); its daemon publishes it to
//                                 the linked devices
//   name, label of ANOTHER device a `device.rename` / `device.label` call to
//                                 that device's door; refused (409) while it is
//                                 away: it is that device's own record
//   forget                        unlink, keeping the last copy: a
//                                 link-request.json of kind `unlink` with
//                                 `forget: true`, carried out by the daemon
//                                 (the only writer of links.json); its cards
//                                 become removed cards
//   master                        board-settings.json's masterDeviceId with a
//                                 new `masterAt`: the daemon shares it over the
//                                 links, and the newest choice wins
// A forgotten device is not taken back from here: it is linked again
// (`ks-flow link`), which a person types in a terminal.
import { isValidLabel, labelFormatError, normalizeLabel } from './device-label';
import { deviceId as selfDeviceId } from './device';
import { callPeer, peerErrorAnswer } from './peerCalls';
import { linkRequest, writeMasterDevice, type Fetch } from './peers';
import { mergeDevices, type DoorView, type PeerStateView } from './peerMerge';
import { peersFeedKeys } from './peersFeed';
import { getOwnDeviceDoc, mergeOwnDeviceDoc, serverConfig } from './serverdb';
import type { DeviceDoc, SettingsDoc } from './types';

const NAME_MAX = 40;
/** How long a forget waits for the daemon's answer. */
const UNLINK_WAIT_MS = 5_000;

export type DevicesChange =
  | { action: 'rename'; deviceId: string; name: string | null }
  | { action: 'label'; deviceId: string; label: string | null }
  | { action: 'forget'; deviceId: string; forgotten: boolean }
  | { action: 'master'; deviceId: string };

export class DevicesError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** What Settings → Devices works from; the defaults are this board's own (tests pass their own). */
export interface DevicesDeps {
  dataDir: string;
  self: string;
  ownDevice: () => Promise<DeviceDoc | null>;
  mergeOwn: (patch: Record<string, unknown>) => Promise<void>;
  fetchImpl?: Fetch;
  unlinkWaitMs?: number;
  now?: () => number;
}

export function defaultDevicesDeps(): DevicesDeps {
  const cfg = serverConfig();
  return {
    dataDir: cfg.dataDir,
    self: selfDeviceId(cfg.dataDir),
    ownDevice: () => getOwnDeviceDoc(cfg),
    mergeOwn: (patch) => mergeOwnDeviceDoc(patch, cfg),
  };
}

// ── reads ─────────────────────────────────────────────────────────────────────

export interface DevicesState {
  /** This device's record, then every linked (or forgotten) device's. */
  devices: DeviceDoc[];
  /** board-settings.json's view: the shared blocks and the master device. */
  settings: SettingsDoc;
  self: string;
  /** The linked devices' states (online, away, unlinked there, needs update). */
  links: PeerStateView[];
  /** This device's door: its address on the tailnet, or why it has none. */
  door: DoorView | null;
}

export async function readDevices(deps: DevicesDeps = defaultDevicesDeps()): Promise<DevicesState> {
  const keys = new Map(peersFeedKeys(deps.dataDir, deps.self, deps.now?.() ?? Date.now()).map((k) => [k.key, k.docs]));
  const own = await deps.ownDevice().catch(() => null);
  return {
    devices: mergeDevices(own ? [own] : [], (keys.get('device') ?? []) as unknown as DeviceDoc[], deps.self),
    settings: (keys.get('settings') ?? [])[0] as unknown as SettingsDoc,
    self: deps.self,
    links: (keys.get('states') ?? []) as unknown as PeerStateView[],
    door: ((keys.get('door') ?? [])[0] as unknown as DoorView | undefined) ?? null,
  };
}

// ── writes ────────────────────────────────────────────────────────────────────

const nameOf = (d: DeviceDoc | undefined, id: string): string => d?.name?.trim() || d?.defaultName || id.slice(0, 8);

/** Check every change first; then write them: own record, calls to the other devices, the master, forgets. */
export async function applyDevicesChanges(changes: DevicesChange[], deps: DevicesDeps = defaultDevicesDeps()): Promise<DevicesState> {
  const state = await readDevices(deps);
  const byId = new Map(state.devices.map((d) => [d.deviceId, d]));
  const linkById = new Map(state.links.map((l) => [l.deviceId, l]));
  let master = state.settings.masterDeviceId;

  const own: Record<string, unknown> = {};
  const calls: Array<{ deviceId: string; op: 'device.rename' | 'device.label'; args: Record<string, unknown> }> = [];
  const forgets: string[] = [];
  let newMaster: string | null = null;
  const finalLabel = new Map(state.devices.map((d) => [d.deviceId, d.label ?? null]));
  const labelled = new Set<string>();

  const linkedPeer = (id: string, what: string): void => {
    const l = linkById.get(id);
    const name = nameOf(byId.get(id), id);
    if (!l?.linked || l.forgotten) throw new DevicesError(`${name} is not linked with this Mac, so its ${what} cannot be changed from here.`, 409);
  };

  for (const c of changes) {
    const d = byId.get(c.deviceId);
    if (!d) throw new DevicesError(`No device ${c.deviceId}.`, 404);
    const name = nameOf(d, c.deviceId);
    const isSelf = c.deviceId === deps.self;
    if (c.action === 'rename') {
      const next = (c.name ?? '').trim().slice(0, NAME_MAX) || null;
      if (isSelf) own.name = next;
      else {
        linkedPeer(c.deviceId, 'name');
        calls.push({ deviceId: c.deviceId, op: 'device.rename', args: { name: next } });
      }
    } else if (c.action === 'label') {
      const l = normalizeLabel(c.label ?? '');
      const bad = labelFormatError(l);
      if (bad) throw new DevicesError(bad, 400);
      finalLabel.set(c.deviceId, l || null);
      labelled.add(c.deviceId);
      if (isSelf) own.label = l || null;
      else {
        linkedPeer(c.deviceId, 'label');
        calls.push({ deviceId: c.deviceId, op: 'device.label', args: { label: l || null } });
      }
    } else if (c.action === 'forget') {
      if (!c.forgotten) {
        throw new DevicesError(
          `To use ${name} again, link it again: run ks-flow link --offer on one Mac, then ks-flow link <code> on the other.`,
          400,
        );
      }
      if (isSelf) throw new DevicesError('This device cannot forget itself.', 400);
      if (c.deviceId === master) throw new DevicesError(`${name} is the master device: pick another master first.`, 409);
      if (!linkById.get(c.deviceId)?.linked) throw new DevicesError(`${name} is not linked with this Mac.`, 409);
      forgets.push(c.deviceId);
    } else if (c.action === 'master') {
      if (d.forgotten) throw new DevicesError(`${name} is forgotten: link it again before making it the master.`, 409);
      if (!isSelf && !linkById.get(c.deviceId)?.linked) throw new DevicesError(`${name} is not linked with this Mac.`, 409);
      if (c.deviceId !== master) {
        master = c.deviceId;
        newMaster = c.deviceId;
      }
    }
  }
  if (forgets.includes(master)) throw new DevicesError(`${nameOf(byId.get(master), master)} is the master device: pick another master first.`, 409);

  // Labels: unique among the devices not forgotten (each device checks again on its own side).
  const holder = new Map<string, string>();
  const live = state.devices.filter((d) => d.forgotten !== true && !forgets.includes(d.deviceId));
  for (const d of [...live].sort((a, b) => Number(labelled.has(b.deviceId)) - Number(labelled.has(a.deviceId)))) {
    const l = finalLabel.get(d.deviceId);
    if (!isValidLabel(l)) continue;
    const other = holder.get(l);
    if (!other) holder.set(l, d.deviceId);
    else if (labelled.has(d.deviceId)) throw new DevicesError(`Label ${l} is given to two devices.`, 409);
    else if (labelled.has(other)) throw new DevicesError(`Label ${l} is taken by ${nameOf(d, d.deviceId)}.`, 409);
  }

  if (Object.keys(own).length) await deps.mergeOwn(own);
  for (const c of calls) {
    try {
      await callPeer(deps.dataDir, deps.self, c.deviceId, c.op, c.args, { fetchImpl: deps.fetchImpl });
    } catch (e) {
      const a = peerErrorAnswer(e, nameOf(byId.get(c.deviceId), c.deviceId));
      throw new DevicesError(a.error, a.status);
    }
  }
  if (newMaster) writeMasterDevice(deps.dataDir, newMaster, deps.now?.() ?? Date.now());
  for (const id of forgets) {
    const r = await linkRequest(deps.dataDir, { kind: 'unlink', deviceId: id, forget: true }, deps.unlinkWaitMs ?? UNLINK_WAIT_MS);
    if (!r) throw new DevicesError('The ks-flow daemon on this Mac did not answer. Is it running? (ks-flow status)', 504);
    if (!r.ok) throw new DevicesError(r.error || `Could not forget ${nameOf(byId.get(id), id)}.`, 409);
  }
  return readDevices(deps).catch(() => state);
}

/** Validate the request body's `changes` list. */
export function parseChanges(body: unknown): DevicesChange[] {
  const list = (body as { changes?: unknown })?.changes;
  if (!Array.isArray(list) || list.length === 0) throw new DevicesError('changes: a non-empty list is required', 400);
  return list.map((raw): DevicesChange => {
    const c = raw as Record<string, unknown>;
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
    if (c.action === 'master') return { action: 'master', deviceId: id };
    throw new DevicesError(`unknown action ${String(c?.action)}`, 400);
  });
}
