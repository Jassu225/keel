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
  rows: PluginRow[];
}
export interface PluginRow {
  key: string;
  name: string;
  market: string;
  cells: Record<string, Cell | null>;
  /** Not Keel's. `required`: a program Keel asks for, which nobody takes off. */
  outside?: { required: boolean; updates: boolean };
}

/** One of Keel's own plugins a project can add (keel's scripts/lib/optional-plugins.ts). */
export interface OptionalPlugin {
  key: string;
  title: string;
  does: string;
  /** Whose account it uses; said before the add. */
  account?: string;
  steps: SetupStep[];
}
export interface SetupStep {
  say: string;
  /** What says whether a Mac has done it: the key in its status's `setup`. */
  check: string;
  link?: string;
  run?: string;
  optional?: boolean;
}

/**
 * What is left to set up of a plugin: each step that a Mac with this project still needs, with those Macs, and the
 * Macs that don't say (an older Keel). `here`: this Mac's own answer, just asked.
 */
export function setupLeft(plugin: OptionalPlugin, devices: readonly DeviceDoc[], self: string, projectId: string, here?: Record<string, boolean>): { steps: { step: SetupStep; macs: string[] }[]; unknown: string[]; macs: number } {
  const macs = devices
    .filter((d) => d.forgotten !== true && (d.pluginStatus?.projects?.[projectId] || (d.deviceId === self && here)))
    .map((d) => ({ id: d.deviceId, setup: (d.deviceId === self ? here : undefined) ?? d.pluginStatus?.setup }));
  return {
    steps: plugin.steps.map((step) => ({ step, macs: macs.filter((m) => m.setup?.[step.check] === false).map((m) => m.id) })).filter((s) => s.macs.length > 0),
    unknown: macs.filter((m) => plugin.steps.some((s) => m.setup?.[s.check] === undefined)).map((m) => m.id),
    macs: macs.length,
  };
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
  pending: { text: 'not installed yet', tone: 'busy' },
  off: { text: 'switched off', tone: 'bad' },
  missing: { text: 'not installed', tone: 'bad' },
  failed: { text: 'install failed', tone: 'bad' },
  hooks: { text: 'hooks need approval', tone: 'bad' },
  broken: { text: 'hooks not loaded', tone: 'bad' },
  none: { text: 'Claude Code only', tone: 'quiet' },
  ask: { text: 'needs your yes', tone: 'bad' },
};
const RETRIED = new Set(['off', 'missing', 'failed']);

function toCell(c: PluginCell | undefined, newest: string | undefined, keels: boolean, app: AppId): Cell | null {
  if (!c) return null;
  if (c.state === 'none' && app === 'claude') return { text: 'not needed', tone: 'quiet', ...(c.why ? { why: c.why } : {}) };
  // A newer Keel's state this board doesn't know: its own word, and its reason.
  const l = c.state === 'pending' && c.version ? { text: 'not on yet', tone: 'busy' as Tone } : (LABEL[c.state] ?? { text: c.state, tone: 'bad' as Tone });
  const more = { ...(c.why ? { why: c.why } : {}), ...(c.fix ? { fix: c.fix } : {}) };
  if (c.state === 'ok' && c.version && newest && versionOrder(c.version, newest) < 0) {
    return { text: `${c.version} → ${newest}`, tone: 'busy', why: keels ? `${newest} is out. This Mac updates by itself, within about an hour while it is awake.` : `Another Mac already has ${newest}.` };
  }
  return { text: [c.version, l.text].filter(Boolean).join(', ') || 'installed', tone: l.tone, ...more };
}

/**
 * The table of one project. `devices`: every Mac's record; `releases`: meta/settings.releases, the newest
 * pushed version of Keel's own plugins by name; `outside`: the project's shared `externalPlugins`, which says
 * which of the plugins that aren't Keel's still belong to it (a Mac's status can be a moment behind);
 * `listed`: its shared `keelPlugins`, the same for Keel's.
 */
export function pluginTable(devices: readonly DeviceDoc[], self: string, projectId: string, releases: Record<string, unknown> | null | undefined, outside?: Record<string, { updates?: boolean }>, listed?: readonly string[]): PluginTable {
  const macs = devices
    .filter((d) => d.forgotten !== true)
    .sort((a, b) => Number(b.deviceId === self) - Number(a.deviceId === self) || (a.label || '~').localeCompare(b.label || '~', 'en', { numeric: true }) || a.deviceId.localeCompare(b.deviceId));
  const statusOf = (d: DeviceDoc) => d.pluginStatus?.projects?.[projectId];
  const keys = new Set<string>(listed ?? []);
  const newest = new Map<string, string>();
  const extra = new Map<string, { title?: string; required: boolean; updates: boolean }>(
    Object.entries(outside ?? {}).map(([key, v]) => [key, { required: false, updates: v?.updates !== false }]),
  );
  const seen = (key: string, v: unknown): void => {
    if (typeof v !== 'string' || !/^\d/.test(v)) return;
    const cur = newest.get(key);
    if (!cur || versionOrder(cur, v) < 0) newest.set(key, v);
  };
  for (const d of macs) {
    for (const r of statusOf(d)?.plugins ?? []) {
      if (listed && r.key !== 'keel@keel' && !listed.includes(r.key)) continue;
      keys.add(r.key);
      seen(r.key, r.claude?.version);
      seen(r.key, r.codex?.version);
    }
    for (const r of statusOf(d)?.external ?? []) {
      if (!r.required && outside && !(r.key in outside)) continue;
      if (!extra.has(r.key)) extra.set(r.key, { title: r.title, required: r.required === true, updates: r.updates !== false });
      // Where updates are off, behind is what was asked for.
      if (extra.get(r.key)!.updates) {
        seen(r.key, r.claude?.version);
        seen(r.key, r.codex?.version);
      }
    }
  }
  for (const [name, v] of Object.entries(releases ?? {})) seen(`${name}@keel`, v);

  const rows: PluginTable['rows'] = [...keys]
    .sort((a, b) => Number(b === 'keel@keel') - Number(a === 'keel@keel') || Number(b.endsWith('@keel')) - Number(a.endsWith('@keel')) || a.localeCompare(b))
    .map((key) => {
      const at = key.lastIndexOf('@');
      return { key, name: at > 0 ? key.slice(0, at) : key, market: at > 0 ? key.slice(at + 1) : '', cells: {} };
    });
  for (const [key, x] of [...extra].sort(([a, x], [b, y]) => Number(y.required) - Number(x.required) || a.localeCompare(b))) {
    rows.push({ key, name: x.title ?? key.replace(/@.*$/, ''), market: '', cells: {}, outside: { required: x.required, updates: x.updates } });
  }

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
      const r = (row.outside ? status.external : status.plugins)?.find((x) => x.key === row.key);
      let asked = false;
      for (const app of apps) {
        const c = toCell(r?.[app], newest.get(row.key), row.market === 'keel', app);
        row.cells[cellId(d.deviceId, app)] = c;
        // One yes answers for every app.
        if (c?.tone === 'bad' && !(asked && r?.[app]?.state === 'ask')) toFix++;
        if (r?.[app]?.state === 'ask') asked = true;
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

/** What /api/plugins/keel hands `keel project plugins`, or null: only the plugins Keel offers can be added or taken off there. */
export function keelArgs(b: Record<string, unknown>, offered: readonly OptionalPlugin[]): string[] | null {
  if (b.action !== 'add' && b.action !== 'remove') return null;
  return offered.some((p) => p.key === b.key) ? [b.action, b.key as string] : null;
}

/** What /api/plugins/external hands `keel project plugins`, or null when the request isn't one of its three. */
export function externalArgs(b: Record<string, unknown>): string[] | null {
  const text = (v: unknown): string | null => (typeof v === 'string' && v.length <= 300 && /^[A-Za-z0-9]\S*$/.test(v.trim()) ? v.trim() : null);
  const key = text(b.key);
  switch (b.action) {
    case 'add': {
      const repo = text(b.repo);
      const plugin = text(b.plugin);
      return repo && repo.includes('/') ? ['add', repo, ...(plugin ? ['--plugin', plugin] : [])] : null;
    }
    case 'remove':
      return key ? ['remove', key] : null;
    case 'updates':
      return key && typeof b.on === 'boolean' ? ['updates', key, b.on ? 'on' : 'off'] : null;
    default:
      return null;
  }
}
