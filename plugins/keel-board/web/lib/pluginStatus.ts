// lib/pluginStatus.ts — pure: Settings → Plugins, one table for every Mac. Each Mac's daemon puts what
// its apps have on its own record (`devices/<id>.pluginStatus`); this lays them side by side.
import type { DeviceDoc, PluginCell } from './types';

export type AppId = 'claude' | 'codex';
export const APP_NAME: Record<AppId, string> = { claude: 'Claude Code', codex: 'Codex' };

/** ok; busy: Keel is on it; bad: needs someone; quiet: nothing to do or to say. */
export type Tone = 'ok' | 'busy' | 'bad' | 'quiet';

export interface Cell {
  text: string;
  tone: Tone;
  why?: string;
  fix?: string;
}

export interface MacColumns {
  deviceId: string;
  self: boolean;
  /** Its columns; empty: `note` says why there is nothing to show, in one column. */
  apps: AppId[];
  note?: string;
  /** The list was not applied, or the last look failed: about the Mac, not one plugin. */
  problem?: { why: string; fix?: string; nextTryAt?: number };
  /** Codex is on it, without a column. */
  codexNote?: string;
  /** How many things need someone. */
  toFix: number;
  /** Applying the list again could help. */
  retry: boolean;
}

export interface PluginTable {
  macs: MacColumns[];
  rows: { key: string; name: string; market: string; cells: Record<string, Cell | null> }[];
}

/** Where a row keeps a Mac's app (`''`: the one column of a Mac without apps to show). */
export const cellId = (deviceId: string, app: AppId | ''): string => `${deviceId}:${app}`;

/** -1, 0, 1 by the numbers of `x.y.z`; anything else compares as 0. */
export function versionOrder(a: string, b: string): number {
  const n = (v: string): number[] => v.split(/[.+-]/).slice(0, 3).map((x) => Number.parseInt(x, 10) || 0);
  const [x, y] = [n(a), n(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0) ? -1 : 1;
  return 0;
}

const LABEL: Record<string, { text: string; tone: Tone }> = {
  ok: { text: '', tone: 'ok' },
  waiting: { text: 'update waits', tone: 'busy' },
  pending: { text: 'not applied yet', tone: 'busy' },
  off: { text: 'switched off', tone: 'bad' },
  missing: { text: 'not installed', tone: 'bad' },
  failed: { text: 'install failed', tone: 'bad' },
  hooks: { text: 'hooks need approval', tone: 'bad' },
  broken: { text: 'hooks not loaded', tone: 'bad' },
  none: { text: 'Claude Code only', tone: 'quiet' },
};
const RETRIED = new Set(['off', 'missing', 'failed']);

function toCell(c: PluginCell | undefined, newest: string | undefined, keels: boolean): Cell | null {
  if (!c) return null;
  // A newer Keel's state this board doesn't know: its own word, and its reason.
  const l = LABEL[c.state] ?? { text: c.state, tone: 'bad' as Tone };
  const more = { ...(c.why ? { why: c.why } : {}), ...(c.fix ? { fix: c.fix } : {}) };
  if (c.state === 'ok' && c.version && newest && versionOrder(c.version, newest) < 0) {
    return { text: `${c.version} → ${newest}`, tone: 'busy', why: keels ? `${newest} is out. This Mac updates by itself, within about an hour while it is awake.` : `Another Mac already has ${newest}.` };
  }
  return { text: [c.version, l.text].filter(Boolean).join(', ') || 'installed', tone: l.tone, ...more };
}

/**
 * The table of one project. `devices`: every Mac's record; `releases`: meta/settings.releases, the newest
 * pushed version of Keel's own plugins by name.
 */
export function pluginTable(devices: readonly DeviceDoc[], self: string, projectId: string, releases: Record<string, unknown> | null | undefined): PluginTable {
  const macs = devices
    .filter((d) => d.forgotten !== true)
    .sort((a, b) => Number(b.deviceId === self) - Number(a.deviceId === self) || (a.label || '~').localeCompare(b.label || '~', 'en', { numeric: true }) || a.deviceId.localeCompare(b.deviceId));
  const statusOf = (d: DeviceDoc) => d.pluginStatus?.projects?.[projectId];
  const keys = new Set<string>();
  const newest = new Map<string, string>();
  const seen = (key: string, v: unknown): void => {
    if (typeof v !== 'string' || !/^\d/.test(v)) return;
    const cur = newest.get(key);
    if (!cur || versionOrder(cur, v) < 0) newest.set(key, v);
  };
  for (const d of macs) {
    for (const r of statusOf(d)?.plugins ?? []) {
      keys.add(r.key);
      seen(r.key, r.claude?.version);
      seen(r.key, r.codex?.version);
    }
  }
  for (const [name, v] of Object.entries(releases ?? {})) seen(`${name}@keel`, v);

  const rows: PluginTable['rows'] = [...keys]
    .sort((a, b) => Number(b === 'keel@keel') - Number(a === 'keel@keel') || Number(b.endsWith('@keel')) - Number(a.endsWith('@keel')) || a.localeCompare(b))
    .map((key) => {
      const at = key.lastIndexOf('@');
      return { key, name: at > 0 ? key.slice(0, at) : key, market: at > 0 ? key.slice(at + 1) : '', cells: {} };
    });

  const columns = macs.map((d): MacColumns => {
    const base = { deviceId: d.deviceId, self: d.deviceId === self, toFix: 0, retry: false };
    const doc = d.pluginStatus;
    if (!doc) return { ...base, apps: [], note: 'No status yet: its Keel is older, or has just started.' };
    const failedLook = doc.error ? { why: `Its plugins could not be read just now: ${doc.error}`, fix: 'keel doctor' } : undefined;
    const status = statusOf(d);
    if (!status) {
      return failedLook ? { ...base, apps: [], note: 'Not known.', problem: failedLook, toFix: 1 } : { ...base, apps: [], note: 'This project is not on this Mac.' };
    }
    const apps = (['claude', 'codex'] as const).filter((a) => doc.apps.includes(a));
    let toFix = 0;
    let retry = false;
    let failed = false;
    for (const row of rows) {
      const r = status.plugins.find((x) => x.key === row.key);
      for (const app of apps) {
        const c = toCell(r?.[app], newest.get(row.key), row.market === 'keel');
        row.cells[cellId(d.deviceId, app)] = c;
        if (c?.tone === 'bad') toFix++;
        if (r?.[app] && RETRIED.has(r[app].state)) retry = true;
        if (r?.[app]?.state === 'failed') failed = true;
      }
    }
    // The list's own failure counts by itself only where no plugin already shows it.
    if (failedLook || (status.problem && !failed)) toFix++;
    return {
      ...base,
      apps,
      ...(apps.length ? {} : { note: 'No app here is set up for Keel.' }),
      ...(failedLook || status.problem ? { problem: failedLook ?? status.problem } : {}),
      ...(doc.codex === 'not-set-up' ? { codexNote: 'Codex is on it and not set up for Keel: keel setup codex' } : doc.codex === 'no-answer' ? { codexNote: 'Codex did not say which plugins it has: keel doctor' } : {}),
      toFix,
      retry: status.applied !== null && (retry || !!status.problem),
    };
  });
  return { macs: columns, rows };
}
