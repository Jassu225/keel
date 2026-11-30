// lib/device-list.ts — `ks-flow devices`: every device on the shared board,
// as JSON rows and as a compact table (device-cli.ts), and the local cache of
// them the daemon keeps.
//
// <dataDir>/devices.json — the daemon writes it on each heartbeat's successful
// read of the devices (write-then-rename), so `ks-flow devices` answers
// instantly and offline:
//   { updatedAt: the last successful store read (ISO),
//     self: this deviceId,
//     devices: [DeviceRow, …] }   (the rows `ks-flow devices --json` prints)
// A reader recomputes `self` and `stale` against now; `--live` reads the store.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DeviceDoc, PeerSession } from './db/types.js';
import { readPeers } from './peer/files.js';

/** As the board's DeviceChip: a device not seen this long is asleep or offline. */
export const DEVICE_STALE_MS = 5 * 60_000;
export const DEVICES_CACHE_FILE = 'devices.json';

export interface DeviceRow {
  label: string | null;
  /** The user's name for it, else its default name. */
  name: string;
  deviceId: string;
  lastSeenAt: string | null;
  self: boolean;
  master: boolean;
  forgotten: boolean;
  /** Not seen for 5 min (or never). */
  stale: boolean;
  /** Its running Claude sessions as it published them (devices/{id}.sessions; lib/peers.ts). */
  sessions: PeerSession[];
  /** The master's status as the master device published it (devices/{id}.master), else null. */
  masterStatus?: Record<string, unknown> | null;
}

export interface DevicesCache {
  updatedAt: string;
  self: string;
  devices: DeviceRow[];
}

/** Published sessions as read back: entries without a session id dropped. */
export function cleanSessions(v: unknown): PeerSession[] {
  if (!Array.isArray(v)) return [];
  return v.filter((s): s is PeerSession => !!s && typeof s === 'object' && typeof (s as PeerSession).sessionId === 'string');
}

function isStale(lastSeenAt: string | null, now: number): boolean {
  const seen = lastSeenAt ? Date.parse(lastSeenAt) : NaN;
  return !Number.isFinite(seen) || now - seen > DEVICE_STALE_MS;
}

/** `self` and `stale` against this device and now; this device first, then by label (none last), then by id. */
export function refreshRows(rows: readonly DeviceRow[], selfId: string, now: number): DeviceRow[] {
  return rows
    .map((r) => ({ ...r, self: r.deviceId === selfId, stale: isStale(r.lastSeenAt, now) }))
    .sort(
      (a, b) =>
        Number(b.self) - Number(a.self) ||
        Number(a.label === null) - Number(b.label === null) ||
        (a.label ?? '').localeCompare(b.label ?? '', 'en', { numeric: true }) ||
        a.deviceId.localeCompare(b.deviceId),
    );
}

/** One row per device, from the store's docs. */
export function listDevices(
  devices: readonly DeviceDoc[],
  selfId: string,
  masterDeviceId: string | null,
  now: number,
): DeviceRow[] {
  const rows = devices.map(
    (d): DeviceRow => ({
      label: d.label || null,
      name: d.name?.trim() || d.defaultName || d.deviceId.slice(0, 8),
      deviceId: d.deviceId,
      lastSeenAt: d.lastSeenAt || null,
      self: false,
      master: !!masterDeviceId && d.deviceId === masterDeviceId,
      forgotten: d.forgotten === true,
      stale: false,
      sessions: cleanSessions(d.sessions),
      ...(d.master && typeof d.master === 'object' ? { masterStatus: d.master as unknown as Record<string, unknown> } : {}),
    }),
  );
  return refreshRows(rows, selfId, now);
}

/** Write <dataDir>/devices.json (write-then-rename). */
export function writeDevicesCache(dataDir: string, cache: DevicesCache): void {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, DEVICES_CACHE_FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cache, null, 2) + '\n');
  renameSync(tmp, path);
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** <dataDir>/devices.json, or null when missing or malformed (rows missing an id are dropped). */
export function readDevicesCache(dataDir: string): DevicesCache | null {
  try {
    const j = JSON.parse(readFileSync(join(dataDir, DEVICES_CACHE_FILE), 'utf8')) as Partial<DevicesCache>;
    const updatedAt = str(j.updatedAt);
    if (!updatedAt || !Number.isFinite(Date.parse(updatedAt)) || !Array.isArray(j.devices)) return null;
    const devices: DeviceRow[] = [];
    for (const raw of j.devices as unknown[]) {
      const r = (raw ?? {}) as Record<string, unknown>;
      const deviceId = str(r.deviceId);
      if (!deviceId) continue;
      devices.push({
        label: str(r.label),
        name: str(r.name) ?? deviceId.slice(0, 8),
        deviceId,
        lastSeenAt: str(r.lastSeenAt),
        self: r.self === true,
        master: r.master === true,
        forgotten: r.forgotten === true,
        stale: r.stale === true,
        sessions: cleanSessions(r.sessions),
        ...(r.masterStatus && typeof r.masterStatus === 'object' ? { masterStatus: r.masterStatus as Record<string, unknown> } : {}),
      });
    }
    return { updatedAt, self: str(j.self) ?? '', devices };
  } catch {
    return null;
  }
}

/** "just now", "12m ago", "3h ago", "2d ago"; "never" without a time. */
export function agoText(iso: string | null, now: number): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return 'never';
  const m = Math.floor((now - t) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/**
 * The plain output: an aligned table, this device marked with `*` (its
 * sessions: `ks-flow peers`). `asOf`: the cache's updatedAt (a line
 * says how old it is); null when read from the store.
 */
export function formatDevices(rows: readonly DeviceRow[], now: number, asOf: string | null = null): string {
  const footer = asOf ? `\nas of ${agoText(asOf, now)} (the daemon's cache; --live reads this device's store and the link files now)` : '';
  if (rows.length === 0) {
    return `No device in the store yet (none has checked in, or the store is not set up for devices).${footer}`;
  }
  const head = ['', 'LABEL', 'NAME', 'DEVICE', 'LAST SEEN', ''];
  const body = rows.map((r) => [
    r.self ? '*' : ' ',
    r.label ?? '-',
    r.name,
    r.deviceId,
    agoText(r.lastSeenAt, now),
    [r.self && 'this device', r.master && 'master', r.forgotten ? 'forgotten' : r.stale && 'stale'].filter(Boolean).join(', '),
  ]);
  const all = [head, ...body];
  const widths = head.map((_, i) => Math.max(...all.map((row) => row[i].length)));
  const line = (row: string[]): string =>
    row.map((c, i) => (i === row.length - 1 ? c : c.padEnd(widths[i]))).join('  ').trimEnd();
  return [line(head), ...body.map(line)].join('\n') + footer;
}

/** A `DeviceRow` of the daemon's cache as a `DeviceDoc` with what the row has (for the commands that print devices). */
export function docFromRow(r: DeviceRow): DeviceDoc {
  return {
    deviceId: r.deviceId,
    label: r.label,
    name: r.name,
    defaultName: r.name,
    sessions: r.sessions,
    platform: '',
    daemonVersion: '',
    lastSeenAt: r.lastSeenAt ?? '',
    projectPath: '',
    commonDir: '',
    worktreePaths: [],
    inboxUrl: null,
    inboxRunning: false,
    linearCheckedAt: null,
    ...(r.forgotten ? { forgotten: true } : {}),
    ...(r.masterStatus ? { master: r.masterStatus as unknown as DeviceDoc['master'] } : {}),
  };
}

/**
 * Every device this one knows, as `DeviceDoc`: this device first, then the
 * linked devices (forgotten ones included and marked), each read from the files
 * the daemon keeps (`peers/<id>/…`; lib/peer/files.ts). A device's own record
 * comes from its own store (`readOwn`: `devices/<self>`), which is this device's
 * alone; when that cannot answer, from the daemon's `devices.json` cache, and
 * last from the identity alone. No other device's row is read from any store:
 * this is the one replacement for `getDevices()` in the command-line tools.
 */
export async function knownDevices(o: {
  dataDir: string;
  self: { deviceId: string; defaultName: string };
  readOwn?: () => Promise<DeviceDoc | null>;
  now?: number;
}): Promise<DeviceDoc[]> {
  const now = o.now ?? Date.now();
  let own: DeviceDoc | null = null;
  try {
    own = (await o.readOwn?.()) ?? null;
  } catch {
    own = null;
  }
  if (!own) {
    const row = readDevicesCache(o.dataDir)?.devices.find((d) => d.deviceId === o.self.deviceId);
    own = row ? docFromRow(row) : null;
  }
  own ??= { ...docFromRow({ label: null, name: o.self.defaultName, deviceId: o.self.deviceId, lastSeenAt: null, self: true, master: false, forgotten: false, stale: true, sessions: [] }) };
  const linked = readPeers(o.dataDir, now)
    .peers.map((p) => p.device)
    .filter((d): d is DeviceDoc => !!d && d.deviceId !== o.self.deviceId);
  return [own, ...linked];
}

/** A device by its label (A), id (or 6+ leading characters), name, or "self". Forgotten devices are not found (except by "self"). */
export function findDevice(devices: readonly DeviceDoc[], key: string, self: string): DeviceDoc | null {
  const k = key.trim().toLowerCase();
  if (k === 'self' || k === 'this' || k === 'here') return devices.find((d) => d.deviceId === self) ?? null;
  const live = devices.filter((d) => !d.forgotten);
  return (
    live.find((d) => (d.label ?? '').toLowerCase() === k) ??
    live.find((d) => d.deviceId === key || (k.length >= 6 && d.deviceId.startsWith(k))) ??
    live.find((d) => (d.name ?? '').toLowerCase() === k || (d.defaultName ?? '').toLowerCase() === k) ??
    null
  );
}
