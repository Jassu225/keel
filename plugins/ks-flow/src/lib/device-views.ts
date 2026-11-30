// lib/device-views.ts — what `ks-flow devices` and `ks-flow peers` print, built
// from this device's own record and the files the daemon keeps (mirror files of
// the linked devices, devices.json), never from another device's store row.
// The JSON shapes are the ones agents and scripts parse; do not change them.
import type { DeviceDoc } from './db/types.js';
import { agoText, formatDevices, knownDevices, listDevices, readDevicesCache, refreshRows, type DeviceRow } from './device-list.js';
import { formatPeers, formatPeersMarkdown, peerRows, type PeerRow } from './peers.js';
import { fileMasterId, readBoardSettings } from './sharedsettings.js';

export interface DevicesView {
  source: 'cache' | 'store';
  /** The cache's last write; `store`: now. */
  updatedAt: string;
  self: string;
  devices: DeviceRow[];
}

interface ViewOptions {
  dataDir: string;
  self: { deviceId: string; defaultName: string };
  /** This device's own store row (`devices/<self>`). */
  readOwn?: () => Promise<DeviceDoc | null>;
  now: number;
}

/**
 * `ks-flow devices`: the daemon's devices.json (instant, offline); built from
 * this device's own store row and the link files when it is missing or `live`.
 */
export async function devicesView(o: ViewOptions & { live?: boolean }): Promise<DevicesView> {
  const cache = o.live ? null : readDevicesCache(o.dataDir);
  if (cache) return { source: 'cache', updatedAt: cache.updatedAt, self: o.self.deviceId, devices: refreshRows(cache.devices, o.self.deviceId, o.now) };
  const devices = await knownDevices({ dataDir: o.dataDir, self: o.self, readOwn: o.readOwn, now: o.now });
  const master = fileMasterId(readBoardSettings(o.dataDir));
  return { source: 'store', updatedAt: new Date(o.now).toISOString(), self: o.self.deviceId, devices: listDevices(devices, o.self.deviceId, master, o.now) };
}

export function devicesText(v: DevicesView, now: number): string {
  return formatDevices(v.devices, now, v.source === 'cache' ? v.updatedAt : null);
}

export interface PeersView {
  source: 'store' | 'cache';
  updatedAt: string;
  self: string;
  rows: PeerRow[];
}

/**
 * `ks-flow peers`: this device's row from its own store (`source: store`), or
 * from the daemon's devices.json when the store cannot answer (`source: cache`);
 * the linked devices' rows from their mirror files either way. Null: the store
 * could not answer and the daemon has written no cache yet (`error` says why).
 */
export async function peersView(o: ViewOptions & { callerPid: number | null }): Promise<{ view: PeersView } | { error: string }> {
  let ownError = '';
  const devices = await knownDevices({
    dataDir: o.dataDir,
    self: o.self,
    readOwn: async () => {
      try {
        return (await o.readOwn?.()) ?? null;
      } catch (e) {
        ownError = (e as Error).message;
        throw e;
      }
    },
    now: o.now,
  });
  let source: 'store' | 'cache' = 'store';
  let updatedAt = new Date(o.now).toISOString();
  if (ownError) {
    const cache = readDevicesCache(o.dataDir);
    if (!cache) return { error: `can't read the store (${ownError}) and the daemon has no devices cache yet` };
    source = 'cache';
    updatedAt = cache.updatedAt;
  }
  return { view: { source, updatedAt, self: o.self.deviceId, rows: peerRows(devices, o.self.deviceId, o.now, o.callerPid) } };
}

export function peersText(v: PeersView, mode: 'text' | 'md', now: number): string {
  if (mode === 'md') {
    const table = formatPeersMarkdown(v.rows, now);
    return v.source === 'cache' ? `${table}\n\n(as of ${agoText(v.updatedAt, now)}: the daemon's cache, the store could not be read)` : table;
  }
  return formatPeers(v.rows, now, v.source === 'cache' ? v.updatedAt : null);
}
