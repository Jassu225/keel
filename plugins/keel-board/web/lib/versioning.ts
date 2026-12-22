// lib/versioning.ts — the board's side of versioning (src/lib/versioning.ts
// has the rules; README "Versioning"). Pure: the header's banner uses it in the
// browser. compareSemver is a twin of the daemon's; keep the two in step.
import type { DeviceDoc, ReleaseStatus, SettingsDoc, VersionStatus } from './types';

interface Semver {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

function parseSemver(v: unknown): Semver | null {
  if (typeof v !== 'string') return null;
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] };
}

/** -1, 0 or 1 by semver precedence; something that isn't semver sorts first. */
export function compareSemver(a: unknown, b: unknown): number {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (const k of ['major', 'minor', 'patch'] as const) {
    if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  }
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** Twin of src/lib/versioning.ts NEEDS_PROJECT_MOVE_MESSAGE. */
export const NEEDS_PROJECT_MOVE_MESSAGE =
  'Your data needs the one-time project move: run `keel-board migrate-projects` in a terminal on one Mac.';

export interface VersionNotice {
  key: string;
  /** red: this board is read-only · amber: a device is behind or an update failed. */
  tone: 'red' | 'amber';
  text: string;
}

/** The plugins a release brings: newer than the copy installed. */
const newInRelease = (r: ReleaseStatus): ReleaseStatus['plugins'] =>
  (r.plugins ?? []).filter((p) => p.latest && compareSemver(p.latest, p.installed) > 0);

const nameOf = (d: Pick<DeviceDoc, 'name' | 'defaultName'> | null | undefined, id: string): string =>
  d?.name?.trim() || d?.defaultName || id.slice(0, 8);

const failedReason = (s: VersionStatus | null): string | null =>
  s?.update && (s.update.state === 'failed' || s.update.state === 'refused') ? (s.update.reason ?? 'see update.log') : null;

/**
 * The banner's lines: this board read-only (behind on the data format), and
 * every device behind the store's release, by name (devices[*].daemonVersion
 * and dev build against meta/settings.version). `local` is this device's own
 * daemon's status (GET /api/version), which also knows its last update's outcome.
 */
export function versionNotices(input: {
  devices: DeviceDoc[];
  settings: SettingsDoc | null;
  self: string;
  local: VersionStatus | null;
}): VersionNotice[] {
  const { devices, settings, self, local } = input;
  const out: VersionNotice[] = [];
  const storeVersion = settings?.version ?? null;
  const storeSchema = typeof settings?.schemaVersion === 'number' ? settings.schemaVersion : 0;

  // This device, from its own daemon.
  if (local) {
    const fail = failedReason(local);
    // "updating" only while an update runs (or waits on another holding keel setup's
    // lock); otherwise the daemon starts one on its next tick, or the hourly limit
    // holds it: say how to do it now.
    const inProgress = local.update?.state === 'running' || local.update?.state === 'busy';
    const how = local.dev
      ? `run keel-board update (dev build: ${local.devReason ?? 'not a release'})`
      : local.heldFrom
        ? `held by keel setup copies use until a release newer than ${local.heldFrom}`
      : fail
        ? `run keel-board update (${fail})`
        : inProgress
          ? 'updating'
          : 'an update starts by itself shortly, or run keel-board update';
    if (local.readOnly && local.needsProjectMove) {
      // Not behind: this code is newer than the data. Only the one-time move helps, not an update.
      out.push({ key: 'self-project-move', tone: 'red', text: NEEDS_PROJECT_MOVE_MESSAGE });
    } else if (local.readOnly && local.readOnlyWhy === 'settings-unread') {
      // New code, before its daemon's first read of meta/settings: not behind on anything. Writes
      // going through the outbox wait there (review round 26 M6); twin of src/lib/versioning.ts SETTINGS_UNREAD_BANNER.
      out.push({ key: 'self-starting', tone: 'amber', text: "keel-board is starting and has not reached the store's settings yet; your changes wait and are sent once it does" });
    } else if (local.readOnly) {
      out.push({
        key: 'self-schema',
        tone: 'red',
        text: `This board is read-only: keel-board on this device (${local.version}) is behind on the data format (schema ${local.schemaVersion} < ${local.storeSchemaVersion}), so nothing here writes to the store until it updates — ${how}.`,
      });
    } else if (local.versionBehind) {
      out.push({ key: 'self', tone: 'amber', text: `keel-board on this device is behind (${local.version} → ${local.storeVersion}): ${how}.` });
    } else if (local.release?.state === 'available' && newInRelease(local.release).length) {
      // The daemon's release check found one (it starts the update itself).
      const what = newInRelease(local.release).map((p) => `${p.plugin} ${p.latest}`).join(', ');
      const doing = local.dev
        ? `run keel setup update (dev build: ${local.devReason ?? 'not a release'})`
        : fail
          ? `run keel setup update (${fail})`
          : inProgress
            ? 'updating'
            : 'an update starts by itself shortly, or run keel setup update';
      out.push({ key: 'self-release', tone: 'amber', text: `A new Keel release for this device (${what}): ${doing}.` });
    } else if (fail) {
      out.push({ key: 'self-update', tone: 'amber', text: `keel-board update failed on this device: ${fail}. Run keel-board update.` });
    }
  }

  // Every other device, from the store.
  for (const d of devices) {
    if (d.forgotten || (local && d.deviceId === self)) continue;
    const behindVersion = !!storeVersion && compareSemver(storeVersion, d.daemonVersion) > 0;
    const behindSchema = typeof d.schemaVersion === 'number' && storeSchema > d.schemaVersion;
    if (!behindVersion && !behindSchema) continue;
    const who = d.deviceId === self ? 'this device' : nameOf(d, d.deviceId);
    const what = behindVersion ? `behind (${d.daemonVersion || 'unknown'} → ${storeVersion})` : `behind on the data format (schema ${d.schemaVersion} → ${storeSchema})`;
    const paused = behindSchema ? '; its store writes are paused' : '';
    // The store doesn't say whether that device's update is running: don't claim it.
    const how = d.devBuild ? `dev build${d.devReason ? `: ${d.devReason}` : ''} — run keel-board update there` : 'it updates itself, or run keel-board update there';
    out.push({ key: `dev-${d.deviceId}`, tone: 'amber', text: `keel-board on ${who} is ${what}${paused}: ${how}.` });
  }
  return out;
}
