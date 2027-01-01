// lib/plugin-sync.ts — when the daemon runs keel's `keel setup sync` (docs/app-neutral-setup-plan.md,
// "Step 2: `keel setup sync`"), and what it makes of the answer. The work is keel's; this only decides
// and reads.
//
// A project whose shared list (`settings.keelPlugins` in projects.json, where a list pulled from the store
// lands) is not the one applied on this Mac (`keelPluginsApplied`) is due, unless keel's attempts file
// (`<keel data>/plugin-sync.json`) says this same list failed and its wait is not over. A full pass runs at
// start and every 15 minutes anyway, against hand changes.

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';

export const PLUGIN_SYNC_FULL_MS = 15 * 60_000;
/** Plenty for a marketplace clone, a few installs and a program's own installer (keel's external-plugins.ts gives one 8 min); the run is killed after it. */
export const PLUGIN_SYNC_TIMEOUT_MS = 15 * 60_000;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] | null => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').sort() : null);
const same = (a: string[] | null, b: string[] | null) => !!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]);

/** Whether any project has a shared list (else a full pass has nothing to do). */
export function anyListed(registry: unknown): boolean {
  const projects = isObj(registry) && isObj(registry.projects) ? registry.projects : {};
  return Object.values(projects).some((p) => isObj(p) && isObj(p.settings) && Array.isArray(p.settings.keelPlugins));
}

/** The projects' plugins that aren't Keel's (`settings.externalPlugins`), as one text: while it is the same, the 15-minute pass is soon enough. */
export function externalSig(registry: unknown): string {
  const projects = isObj(registry) && isObj(registry.projects) ? registry.projects : {};
  return JSON.stringify(Object.entries(projects).flatMap(([id, p]) => (isObj(p) && isObj(p.settings) && isObj(p.settings.externalPlugins) ? [[id, p.settings.externalPlugins]] : [])));
}

/** The lists applied on this Mac, by project, as one text. */
export function appliedSig(registry: unknown): string {
  const projects = isObj(registry) && isObj(registry.projects) ? registry.projects : {};
  return JSON.stringify(Object.entries(projects).map(([id, p]) => [id, isObj(p) ? strings(p.keelPluginsApplied) : null]));
}

export type AppliedLists = Record<string, string[]>;

/** The lists applied on this Mac, by project; a project with none applied is left out. */
export function appliedLists(registry: unknown): AppliedLists {
  const projects = isObj(registry) && isObj(registry.projects) ? registry.projects : {};
  return Object.fromEntries(Object.entries(projects).flatMap(([id, p]) => {
    const list = isObj(p) ? strings(p.keelPluginsApplied) : null;
    return list ? [[id, list]] : [];
  }));
}

/**
 * What changed on this Mac since `before` (the lists last seen), a line per project for the Activity Log:
 * "added keel-browser; removed keel-grain". Whoever applied it: the daemon, the board's Add, a launcher.
 * `before` null (never looked): nothing, the lists as they are now are the start.
 */
export function appliedChanges(before: AppliedLists | null, now: AppliedLists): { id: string; text: string }[] {
  if (!before) return [];
  const names = (keys: string[]) => keys.map((k) => k.replace(/@keel$/, '')).join(', ');
  return Object.entries(now).flatMap(([id, list]) => {
    const old = before[id] ?? [];
    const added = list.filter((k) => !old.includes(k));
    const removed = old.filter((k) => !list.includes(k));
    const text = [added.length ? `added ${names(added)}` : '', removed.length ? `removed ${names(removed)}` : ''].filter(Boolean).join('; ');
    return text ? [{ id, text }] : [];
  });
}

const expandHome = (p: string, home: string) => p.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home);
/** Whether one of the project's checkouts is on this Mac (another Mac's project has nothing to apply here). */
export const hasCheckoutHere = (p: Json, home = homedir(), exists: (p: string) => boolean = existsSync): boolean =>
  Array.isArray(p.roots) && p.roots.some((r) => typeof r === 'string' && exists(expandHome(r, home)));

/** The ids of the projects whose list is due here now (projects.json and the attempts file, both parsed; null when unreadable). */
export function projectsDue(registry: unknown, attempts: unknown, now: number, here: (p: Json) => boolean = (p) => hasCheckoutHere(p)): string[] {
  const projects = isObj(registry) && isObj(registry.projects) ? registry.projects : {};
  const tries = isObj(attempts) ? attempts : {};
  const due: string[] = [];
  for (const [id, p] of Object.entries(projects)) {
    if (!isObj(p) || !isObj(p.settings)) continue;
    const list = strings(p.settings.keelPlugins);
    if (!list || same(list, strings(p.keelPluginsApplied)) || !here(p)) continue;
    const t = tries[id];
    if (isObj(t) && t.ok === false && same(list, strings(t.list)) && typeof t.nextTryAt === 'number' && now < t.nextTryAt) continue;
    due.push(id);
  }
  return due;
}

export interface SyncProjectOutcome {
  id: string;
  name: string;
  state: 'applied' | 'unchanged' | 'failed' | 'conflict' | 'waiting';
  did: string[];
  problems: string[];
  turnedOff: string[];
  notice: boolean;
}

/** The projects of `keel setup sync --json`'s last JSON line, or null when there is none. */
export function parseSyncOutput(stdout: string): { state: string; reason?: string; projects: SyncProjectOutcome[] } | null {
  const lines = stdout.trim().split('\n').reverse();
  for (const line of lines) {
    try {
      const j = JSON.parse(line);
      if (isObj(j) && typeof j.state === 'string' && Array.isArray(j.projects)) {
        return { state: j.state, reason: typeof j.reason === 'string' ? j.reason : undefined, projects: j.projects.filter(isObj) as unknown as SyncProjectOutcome[] };
      }
    } catch {
      /* a line for a person */
    }
  }
  return null;
}

/** The problem key of a project's list on the Errors page. */
export const syncProblemKey = (id: string) => `plugin-sync:${id}`;

export const MESSAGING_KEY = 'keel-messaging@keel';
export const TASKS_KEY = 'keel-tasks@keel';

type Mac = { forgotten?: boolean; projectPlugins?: Record<string, string[]>; apps?: string[] };
type Due = { id: string; name: string; why: string };

/**
 * The projects that need keel-messaging and don't have it on their shared list: a project on a second Mac, or
 * one on a Mac that has Codex (no Remote Control there, so auto-mode reaches the master only through it).
 * Left alone: a project without a list (nothing here starts one), one with its board off on this Mac
 * (keel-messaging needs the board), and one a person took it off (`settings.keelPluginsOff`).
 * `devices`: every Mac's published record; a Mac has a project when its `projectPlugins` names it.
 */
export const messagingDue = (registry: unknown, devices: readonly Mac[], here?: (p: Json) => boolean): Due[] =>
  pluginDue(MESSAGING_KEY, (macs) => [...(macs.length > 1 ? [`it is on ${macs.length} Macs`] : []), ...codexUsed(macs)], registry, devices, here);

/** The same for keel-tasks, Codex's task list: a project on a Mac that has Codex. */
export const tasksDue = (registry: unknown, devices: readonly Mac[], here?: (p: Json) => boolean): Due[] => pluginDue(TASKS_KEY, codexUsed, registry, devices, here);

const codexUsed = (macs: readonly Mac[]): string[] => (macs.some((d) => d.apps?.includes('codex')) ? ['Codex can be used in it'] : []);

function pluginDue(key: string, reasons: (macs: readonly Mac[]) => string[], registry: unknown, devices: readonly Mac[], here: (p: Json) => boolean = (p) => hasCheckoutHere(p)): Due[] {
  const projects = isObj(registry) && isObj(registry.projects) ? registry.projects : {};
  const due: Due[] = [];
  for (const [id, p] of Object.entries(projects)) {
    if (!isObj(p) || !isObj(p.settings) || p.board === false || !here(p)) continue;
    const list = strings(p.settings.keelPlugins);
    if (!list || list.includes(key) || strings(p.settings.keelPluginsOff)?.includes(key)) continue;
    const macs = devices.filter((d) => !d.forgotten && d.projectPlugins && Object.hasOwn(d.projectPlugins, id));
    const why = reasons(macs);
    if (why.length) due.push({ id, name: typeof p.name === 'string' && p.name ? p.name : id, why: why.join(' and ') });
  }
  return due;
}
