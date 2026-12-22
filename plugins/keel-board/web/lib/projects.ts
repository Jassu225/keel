// lib/projects.ts — the board's view of several projects (docs/ks-flow-multi-
// project-spec.md, section 6). Pure and dependency-free, so the browser, the
// server routes and the tests all use it. Small twins of src/lib/projects.ts
// (web can't import src/): the project id shape, the colours, the card uid, and
// tracked.json's shape.
//
// The stream sends every project's rows; the board filters them here by the
// selected project (D12). A row with no `projectId` belongs to no project.
import type { DeviceCommandDoc, MasterSetting, ProjectDoc, ReminderDoc, SessionDoc, SettingsDoc, WorkUnitDoc } from './types';

// ── ids, uids, colours (twins of src/lib/projects.ts) ───────────────────────

/** A project id as `keel project` makes them. */
export const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
export const isProjectId = (id: unknown): id is string => typeof id === 'string' && PROJECT_ID_RE.test(id);

export const UID_SEPARATOR = '~';

/** A card's id: `<projectId>~<unit>` (a project id never holds `~`). */
export const cardUid = (projectId: string, unit: string): string => `${projectId}${UID_SEPARATOR}${unit}`;

/** The card's key: its `uid`, else built from its project, else the bare unit (a card from before projects). */
export function uidOf(u: Pick<WorkUnitDoc, 'unitId'> & { uid?: string; projectId?: string }): string {
  if (u.uid) return u.uid;
  return u.projectId ? cardUid(u.projectId, u.unitId) : u.unitId;
}

/** Eight mid-tone colours that read on a light and on a dark background (twin of PROJECT_COLOURS). */
export const PROJECT_COLOURS: readonly string[] = [
  '#3b82f6', // blue
  '#10b981', // green
  '#f59e0b', // amber
  '#8b5cf6', // violet
  '#ec4899', // pink
  '#14b8a6', // teal
  '#f97316', // orange
  '#64748b', // slate
];

export const isProjectColour = (c: unknown): c is string =>
  typeof c === 'string' && PROJECT_COLOURS.includes(c.toLowerCase());

/** The dot colour of a project: its row's colour, else a neutral slate. */
export const colourOf = (p: Pick<ProjectDoc, 'colour'> | null | undefined): string => p?.colour || '#64748b';

/**
 * What Settings → Projects says of a project's unit ids: its prefix and the
 * first two ids, or that it has none and the command that sets one (never an
 * action of the board: `keel project prefix` is run by a person).
 */
export function unitIdsLine(p: Pick<ProjectDoc, 'unitPrefix'> | null | undefined): { text: string; command: string | null } {
  const prefix = p?.unitPrefix;
  if (prefix) return { text: `Unit ids: ${prefix}-1, ${prefix}-2, …`, command: null };
  return { text: 'no unit prefix yet:', command: 'keel project prefix <up to 4 letters or digits>' };
}

// ── tracked.json (the daemon writes it; src/lib/projects.ts readTracked) ────

/** The projects this Mac follows, one per id (a project can have two clones: `roots`). */
export interface TrackedProject {
  id: string;
  name: string;
  roots: string[];
  backup: boolean;
}

/**
 * tracked.json's content (`{ "<commonDir>": {id, name, root, backup} }`) as one
 * entry per project id, in file order. Bad entries are dropped; a missing file
 * or something that is not an object gives `[]`.
 */
export function parseTracked(raw: unknown): TrackedProject[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
  const byId = new Map<string, TrackedProject>();
  for (const v of Object.values(raw as Record<string, unknown>)) {
    if (typeof v !== 'object' || v === null) continue;
    const e = v as Record<string, unknown>;
    if (!isProjectId(e.id) || typeof e.name !== 'string' || typeof e.root !== 'string') continue;
    const cur = byId.get(e.id);
    if (cur) {
      if (!cur.roots.includes(e.root)) cur.roots.push(e.root);
    } else byId.set(e.id, { id: e.id, name: e.name, roots: [e.root], backup: e.backup !== false });
  }
  return [...byId.values()];
}

// ── which project shows ─────────────────────────────────────────────────────

export interface NamedProject {
  id: string;
  name: string;
}

const byName = (a: NamedProject, b: NamedProject): number => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

/**
 * The project the board shows: `?project=` in the address, else the last one
 * chosen in this browser, else the first project this Mac follows (by name),
 * else the first `projects` row (by name); null when there is none.
 *
 * A choice counts only when it names a `projects` row. While no row has
 * arrived (the first snapshot, or a store with none) a well-formed id is taken
 * as it is, so a link opens without flicker; the followed list then stands in.
 */
export function selectProject(input: {
  url?: string | null;
  stored?: string | null;
  /** The projects this Mac follows (tracked.json plus this device's record). */
  followed: readonly NamedProject[];
  projects: readonly Pick<ProjectDoc, 'uid' | 'name'>[];
}): string | null {
  const rows = new Set(input.projects.map((p) => p.uid));
  const ok = (id: string | null | undefined): id is string => !!id && isProjectId(id) && (rows.size === 0 || rows.has(id));
  if (ok(input.url)) return input.url;
  if (ok(input.stored)) return input.stored;
  const followed = [...input.followed].sort(byName).find((p) => ok(p.id));
  if (followed) return followed.id;
  const first = [...input.projects].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '') || a.uid.localeCompare(b.uid))[0];
  return first?.uid ?? null;
}

/** The ids of every project some device follows (`devices/*.projects`), plus those named in `extra` (this Mac's tracked.json). */
export function followedIds(
  devices: readonly { forgotten?: boolean; projects?: Record<string, unknown> }[],
  extra: readonly string[] = [],
): Set<string> {
  const out = new Set<string>(extra);
  for (const d of devices) {
    if (d.forgotten) continue;
    for (const id of Object.keys(d.projects ?? {})) out.add(id);
  }
  return out;
}

// ── the master of a project ─────────────────────────────────────────────────
// One master per project: `meta/settings.masters[projectId]` names the device
// that runs it and whether it is stopped. A store from before data format 4
// has no `masters`: its one master (`masterDeviceId`) belongs to
// `masterProjectId`, or with none set to the project Mac's KEEL_PROJECT_ROOT_PATH
// decides (effectiveMasterProject), until a 0.15 daemon fills `masters` in.

/** A folder path for comparing: trailing slashes off (`/` stays). */
export const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, '') || '/' : p);

/**
 * The project the retired single master belonged to. The shared setting when it
 * names a `projects` row; else the followed project whose root folder is this
 * Mac's `KEEL_PROJECT_ROOT_PATH` (already `~/`-expanded); else the first
 * followed project, by name; else the first `projects` row (a Mac that follows
 * none). Null when there is no project at all. Only the fallback for a store
 * that has no `masters` yet.
 */
export function effectiveMasterProject(input: {
  masterProjectId?: string | null;
  rootPath?: string | null;
  /** The projects this Mac follows, with their root folders (tracked.json). */
  tracked: readonly { id: string; roots: readonly string[] }[];
  followed: readonly NamedProject[];
  projects: readonly Pick<ProjectDoc, 'uid' | 'name'>[];
}): string | null {
  const rows = new Set(input.projects.map((p) => p.uid));
  const ok = (id: string | null | undefined): id is string => !!id && isProjectId(id) && (rows.size === 0 || rows.has(id));
  if (ok(input.masterProjectId)) return input.masterProjectId;
  const root = input.rootPath ? trimSlash(input.rootPath) : '';
  if (root) {
    const hit = input.tracked.find((t) => ok(t.id) && t.roots.some((r) => trimSlash(r) === root));
    if (hit) return hit.id;
  }
  const followed = [...input.followed].sort(byName).find((p) => ok(p.id));
  if (followed) return followed.id;
  const first = [...input.projects].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '') || a.uid.localeCompare(b.uid))[0];
  return first?.uid ?? null;
}

/** No master: what a project with no entry in `masters` has. */
export const NO_MASTER: MasterSetting = { deviceId: null, stopped: false, stoppedAt: null };

/**
 * One project's master as the shared settings name it. With `masters` present
 * (data format 4) only its entry counts; a project with none, or with
 * `deviceId: null`, has no master. While `masters` is absent, the retired
 * `masterDeviceId` is the master of `masterProjectId`, or of `legacyProjectId`
 * (effectiveMasterProject) when that is unset.
 */
export function masterSettingOf(
  settings: Pick<SettingsDoc, 'masters' | 'masterDeviceId' | 'masterProjectId'> | null | undefined,
  projectId: string | null | undefined,
  legacyProjectId: string | null | undefined,
): MasterSetting {
  if (!settings || !projectId) return NO_MASTER;
  const masters = settings.masters;
  if (masters && typeof masters === 'object' && !Array.isArray(masters)) {
    const m = masters[projectId];
    if (!m || typeof m !== 'object') return NO_MASTER;
    return {
      deviceId: typeof m.deviceId === 'string' && m.deviceId ? m.deviceId : null,
      stopped: m.stopped === true,
      stoppedAt: typeof m.stoppedAt === 'string' ? m.stoppedAt : null,
      ...(typeof m.app === 'string' && m.app ? { app: m.app } : {}),
    };
  }
  const legacyDevice = typeof settings.masterDeviceId === 'string' && settings.masterDeviceId ? settings.masterDeviceId : null;
  const legacyProject = settings.masterProjectId || legacyProjectId || null;
  return legacyDevice && legacyProject === projectId ? { deviceId: legacyDevice, stopped: false, stoppedAt: null } : NO_MASTER;
}

/**
 * The apps Settings → Master offers for a master on this device, and the one its next start uses: the setting, when
 * the device has that app; else the one app it has; else Claude Code (keel's claude-keel-master decides the same way).
 */
export function masterApps(device: { apps?: string[] | null } | null | undefined, app: string | null | undefined): { offered: string[]; next: string } {
  const has = Array.isArray(device?.apps) ? device.apps.filter((a) => a === 'claude' || a === 'codex') : [];
  const offered = has.length ? has : ['claude'];
  return { offered, next: app && offered.includes(app) ? app : offered.length === 1 ? offered[0]! : 'claude' };
}

/** The project's own master-only plugins (its profile's `master.plugins`), which load in Claude Code only. */
export function masterOnlyPlugins(profile: Record<string, unknown> | null | undefined): string[] {
  const list = (profile?.master as { plugins?: unknown } | null | undefined)?.plugins;
  return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string' && p !== 'keel-master') : [];
}

// ── filters ─────────────────────────────────────────────────────────────────

/** Rows of this project; with no project selected, none. A row with no `projectId` belongs to no project. */
export function inProject<T extends { projectId?: string | null }>(rows: readonly T[], projectId: string | null): T[] {
  return projectId ? rows.filter((r) => r.projectId === projectId) : [];
}

/** The board's cards of this project. */
export const cardsOfProject = (units: readonly WorkUnitDoc[], projectId: string | null): WorkUnitDoc[] => inProject(units, projectId);

/** The board's sessions of this project. */
export const sessionsOfProject = (sessions: readonly SessionDoc[], projectId: string | null): SessionDoc[] => inProject(sessions, projectId);

/** Custom reminders and pauses of this project. */
export const remindersOfProject = (reminders: readonly ReminderDoc[], projectId: string | null): ReminderDoc[] =>
  inProject(
    reminders.filter((r) => r.kind === 'custom' || r.kind === 'pause'),
    projectId,
  );

/** Commands about this project (`args.project`) or about none (a ping). */
export function commandsOfProject(commands: readonly DeviceCommandDoc[], projectId: string | null): DeviceCommandDoc[] {
  return commands.filter((c) => {
    const p = c.args?.project;
    return !p || p === projectId;
  });
}

/** The project an error key names: `job:<name>:<projectId>` ends in it; `job:<name>` and `listener:<name>` name none. */
export function errorProject(key: string): string | null {
  const parts = key.split(':');
  if (parts.length < 3) return null;
  const last = parts[parts.length - 1];
  return isProjectId(last) ? last : null;
}

/** Problems of this project or of none (a store listener, a job that is not per project). */
export function errorsOfProject<T extends { key: string }>(errors: readonly T[], projectId: string | null): T[] {
  return errors.filter((e) => {
    const p = errorProject(e.key);
    return !p || p === projectId;
  });
}
