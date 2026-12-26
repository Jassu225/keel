// lib/masterView.ts — what the board shows of one project's master, pure and
// dependency-free (the header chip, the Desk master card, Settings → Masters and
// the tests). One master per project: `meta/settings.masters[projectId]` names
// its device and whether it is stopped; the device publishes its status to
// `devices/<id>.masters[projectId]`; this device's own server answers for a
// master that runs here (GET /api/briefing/master?project=).
import type { DeviceDoc, DeviceMasterStatus, MasterSetting, MasterStatus } from './types';

/** A device not seen this long is asleep or offline (web/lib/masterFiles.ts DEVICE_OFFLINE_MS). */
export const MASTER_DEVICE_OFFLINE_MS = 5 * 60_000;

/** The ways a master can show: its own state, or one the settings decide. */
export type MasterShown = 'none' | 'stopped' | 'offline' | MasterStatus['state'];

/**
 * The master status another device publishes in devices/{id}.masters[projectId]
 * (the full board MasterStatus plus heartbeatAt, pid, publishedAt), in the
 * board's shape. The heartbeat's age is computed here from heartbeatAt: the
 * stored heartbeatAgeMs is as old as the publish (written on change, at least
 * every ~30 s while the master lives). `briefing` falls back to meta/settings.
 */
export function masterFromDevice(
  m: DeviceMasterStatus,
  now: number,
  settingsBriefing?: Record<string, unknown> | null,
): MasterStatus {
  const STATES: MasterStatus['state'][] = ['none', 'starting', 'down', 'stale', 'busy', 'live'];
  const state = STATES.includes(m.state as MasterStatus['state']) ? (m.state as MasterStatus['state']) : 'none';
  const hb = m.heartbeatAt ? Date.parse(m.heartbeatAt) : NaN;
  const sb = settingsBriefing ?? null;
  const briefing =
    (m.briefing as MasterStatus['briefing'] | undefined) ??
    (sb
      ? { enabled: sb.enabled === true, schedule: Array.isArray(sb.schedule) ? (sb.schedule as string[]) : [] }
      : { enabled: false, schedule: [] });
  return {
    state,
    session: (m.session as MasterStatus['session']) ?? null,
    heartbeat: (m.heartbeat as MasterStatus['heartbeat']) ?? null,
    alive: typeof m.alive === 'boolean' ? m.alive : state === 'live' || state === 'busy' || state === 'stale',
    heartbeatAgeMs: Number.isFinite(hb) ? Math.max(0, now - hb) : null,
    bridgeSessionId: m.bridgeSessionId ?? null,
    pending: Array.isArray(m.pending) ? (m.pending as string[]) : [],
    briefing,
  };
}

/** The device's published status of one project's master, in the board's shape; null when it published none. */
export function publishedMaster(
  device: Pick<DeviceDoc, 'masters'> | null | undefined,
  projectId: string,
  now: number,
  settingsBriefing?: Record<string, unknown> | null,
): MasterStatus | null {
  const m = device?.masters?.[projectId];
  return m && typeof m === 'object' ? masterFromDevice(m, now, settingsBriefing) : null;
}

export interface MasterView {
  /** The project's master as the settings name it. */
  setting: MasterSetting;
  deviceId: string | null;
  /** It runs on another device than this board's. */
  remote: boolean;
  device: DeviceDoc | null;
  /** The master device's daemon has not been seen for 5 min (remote only). */
  offline: boolean;
  /** The status to show; null while unknown. */
  status: MasterStatus | null;
  shown: MasterShown | null;
}

/**
 * One project's master as the board shows it. A master on another device is
 * read from that device's published status (live from the store), else from
 * what this board's server answers; one on this device, from the server's
 * answer (its files), else the published status.
 */
export function masterView(input: {
  setting: MasterSetting;
  projectId: string | null;
  self: string;
  devices: readonly DeviceDoc[];
  /** GET /api/briefing/master?project= for this project. */
  served: MasterStatus | null;
  now: number;
  settingsBriefing?: Record<string, unknown> | null;
}): MasterView {
  const { setting, projectId, self, devices, served, now } = input;
  const deviceId = setting.deviceId;
  const remote = !!deviceId && deviceId !== self;
  const device = deviceId ? (devices.find((d) => d.deviceId === deviceId) ?? null) : null;
  const seen = device?.lastSeenAt ? Date.parse(device.lastSeenAt) : NaN;
  const servedOffline = (served as (MasterStatus & { device?: { offline?: boolean } }) | null)?.device?.offline === true;
  const offline = remote && (device ? !Number.isFinite(seen) || now - seen > MASTER_DEVICE_OFFLINE_MS : servedOffline);
  const published = deviceId && projectId ? publishedMaster(device, projectId, now, input.settingsBriefing) : null;
  const status = !deviceId ? null : remote ? (published ?? served) : (served ?? published);
  const shown: MasterShown | null = !deviceId ? 'none' : setting.stopped ? 'stopped' : offline ? 'offline' : (status?.state ?? null);
  return { setting, deviceId, remote, device, offline, status, shown };
}

/** Whether a device follows a project (`devices/{id}.projects`): only such a device can run the project's master (its daemon runs a master for a followed project only). */
export const followsProject = (d: Pick<DeviceDoc, 'projects'>, projectId: string): boolean => Object.keys(d.projects ?? {}).includes(projectId);
