// lib/master-device.ts — one master per project, each on the device chosen in
// Settings → Masters (meta/settings.masters[projectId].deviceId).
//
// A project's master device's daemon runs that project's Briefing schedule and
// master supervisor, and publishes its status to devices/{self}.masters[id].
// The boards of other devices ask it for a start, a run or a restart through
// `masterRequests/{uid}` docs ({trigger, from, projectId, createdAt}); the
// daemon takes each one for a project whose master is here (listener, with the
// 15 s tick as fallback), turns it into the local file the board on that device
// would have written (start-request.json or requests/<iso>-<trigger>.json in
// the project's master dir), deletes the doc and records the masterEvents
// entry. A doc for another device's project is left for that device; a request
// older than 15 min is dropped unread, and deleted by any device that sees it,
// whoever it was for.
//
// A device that has no meta/settings (before the backfill) runs no master.
import type { DeviceStore, MasterRequestDoc, MasterSetting, SettingsDoc } from './db/types.js';
import { REMOTE_REQUEST_TTL_MS } from './master.js';
import { isProjectId } from './projects.js';

/** Whether this device runs the project's master (the settings name it; nothing before meta/settings exists). */
export function isMasterDevice(settings: Pick<SettingsDoc, 'masters'> | null | undefined, projectId: string, self: string): boolean {
  return settings?.masters?.[projectId]?.deviceId === self;
}

/** The projects whose master the settings put on this device, sorted. */
export function mastersOnDevice(settings: Pick<SettingsDoc, 'masters'> | null | undefined, self: string): string[] {
  return Object.entries(settings?.masters ?? {})
    .filter(([, m]) => m?.deviceId === self)
    .map(([id]) => id)
    .sort();
}

/**
 * What `keel-board master stop|start` writes (the same entry the board's Settings →
 * Masters writes): `masters[projectId]` with `stopped` and `stoppedAt` (now / null),
 * its device kept. Refuses (error) when `masters` is not filled in yet or the
 * project has no master device; `unchanged` when it is already so.
 */
export function masterStopChange(
  settings: Pick<SettingsDoc, 'masters'> | null | undefined,
  projectId: string,
  stopped: boolean,
  now: Date,
): { patch: { masters: Record<string, MasterSetting> } } | { unchanged: true } | { error: string } {
  if (!settings) return { error: 'the store has no meta/settings yet' };
  if (settings.masters == null) return { error: 'the masters are not filled in yet (the first 0.15 daemon does it): try again in a minute' };
  const cur = settings.masters[projectId];
  if (!cur?.deviceId) return { error: `project ${projectId} has no master: pick a device in the board's Settings → Masters first` };
  if ((cur.stopped === true) === stopped) return { unchanged: true };
  return { patch: { masters: { [projectId]: { ...cur, stopped, stoppedAt: stopped ? now.toISOString() : null } } } };
}

/** The projects whose master the settings put on this device but which this Mac does not follow (no entry in `keel-project list` here): nothing runs for them. */
export function unfollowedMasters(settings: Pick<SettingsDoc, 'masters'> | null | undefined, self: string, followed: ReadonlySet<string>): string[] {
  return mastersOnDevice(settings, self).filter((id) => !followed.has(id));
}

/** The project a masterRequests doc is for: its own, else the old setting's (a board on schema 3 wrote none). */
export const requestProject = (req: Pick<MasterRequestDoc, 'projectId'>, legacyProject: string | null): string | null =>
  req.projectId || legacyProject;

/** The project a Briefing run belongs to: its own, else the old master project's (a run from before masters belonged to projects carries none). */
export const runProject = (run: { projectId?: string | null }, legacyProject: string | null): string | null => run.projectId || legacyProject;

/** The runs of one project, in the order given (newest first). A run with no projectId counts as `legacyProject`'s. */
export function runsOfProject<T extends { projectId?: string | null }>(runs: readonly T[], projectId: string, legacyProject: string | null): T[] {
  return runs.filter((r) => runProject(r, legacyProject) === projectId);
}

const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, '') || '/' : p);

/**
 * The project the one master before projects had their own belonged to: the
 * setting `masterProjectId` when it names a project; else the followed project
 * whose folder is this Mac's `KEEL_PROJECT_ROOT_PATH`; else the first followed
 * one, by name; else the first `projects` row. Null when there is no project.
 * (The twin of web/lib/projects.ts effectiveMasterProject.)
 */
export function effectiveMasterProject(input: {
  masterProjectId?: string | null;
  rootPath?: string | null;
  followed: readonly { id: string; name: string; roots: readonly string[] }[];
  rows: readonly { uid: string; name?: string | null }[];
}): string | null {
  const rows = new Set(input.rows.map((r) => r.uid));
  const ok = (id: string | null | undefined): id is string => !!id && isProjectId(id) && (rows.size === 0 || rows.has(id));
  if (ok(input.masterProjectId)) return input.masterProjectId;
  const root = input.rootPath ? trimSlash(input.rootPath) : '';
  if (root) {
    const hit = input.followed.find((f) => ok(f.id) && f.roots.some((r) => trimSlash(r) === root));
    if (hit) return hit.id;
  }
  const byName = (a: { id: string; name: string }, b: { id: string; name: string }): number => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  const followed = [...input.followed].sort(byName).find((f) => ok(f.id));
  if (followed) return followed.id;
  const first = [...input.rows].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '') || a.uid.localeCompare(b.uid))[0];
  return first?.uid ?? null;
}

/**
 * The `masters` the first schema 4 daemon writes (merged in, only while `masters`
 * is absent): the old master device for the old master project, stopped (no
 * master starts until someone starts it). Null when there
 * is nothing to write yet: `masters` is there, no old master device, or no project
 * to name. With the project on automatic, only the old master device decides (it
 * knows which folder is KEEL_PROJECT_ROOT_PATH; another Mac may follow other
 * projects); until then it waits.
 */
export function mastersFillIn(
  settings: Pick<SettingsDoc, 'masters' | 'masterDeviceId' | 'masterProjectId'>,
  self: string,
  ctx: Omit<Parameters<typeof effectiveMasterProject>[0], 'masterProjectId'>,
): Record<string, MasterSetting> | null {
  if (settings.masters != null || !settings.masterDeviceId) return null;
  if (!settings.masterProjectId && settings.masterDeviceId !== self) return null;
  const project = effectiveMasterProject({ ...ctx, masterProjectId: settings.masterProjectId });
  if (!project) return null;
  // Off: a master runs only once someone presses Start on the board (or `keel-board master start`).
  return { [project]: { deviceId: settings.masterDeviceId, stopped: true, stoppedAt: null } };
}

/**
 * Write the first `masters` only if meta/settings still has none, checked and
 * written in one transaction where the store has them (a read, then the write,
 * otherwise): a daemon's cached copy of the settings may be stale, and another
 * device may have filled it in, or a person set a master, since. Returns what
 * was written, null when nothing was.
 */
export async function fillMastersOnce(
  store: Pick<DeviceStore, 'raiseVersion' | 'getSettings' | 'mergeSettings'>,
  self: string,
  ctx: Omit<Parameters<typeof effectiveMasterProject>[0], 'masterProjectId'>,
): Promise<Record<string, MasterSetting> | null> {
  const fill = (cur: SettingsDoc | null): Record<string, MasterSetting> | null => (cur && cur.masters == null ? mastersFillIn(cur, self, ctx) : null);
  const out: { masters: Record<string, MasterSetting> | null } = { masters: null };
  if (store.raiseVersion) {
    await store.raiseVersion((cur) => {
      out.masters = fill(cur);
      return out.masters ? { masters: out.masters } : null;
    });
  } else {
    out.masters = fill(await store.getSettings());
    if (out.masters) await store.mergeSettings({ masters: out.masters });
  }
  return out.masters;
}

/** Whether a request is too old to act on (an unreadable time counts as too old). */
export function requestExpired(req: Pick<MasterRequestDoc, 'createdAt'>, now: number): boolean {
  const at = Date.parse(req.createdAt);
  return !Number.isFinite(at) || now - at > REMOTE_REQUEST_TTL_MS;
}

/**
 * Takes masterRequests one pass at a time (a listener and the tick may both
 * deliver the same docs): each is handled once, then deleted. A handler that
 * throws is logged and its doc deleted all the same, so a bad request can't
 * come back every 15 s.
 */
export class MasterRequestQueue {
  private seen = new Set<string>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private store: Pick<DeviceStore, 'getMasterRequests' | 'deleteMasterRequest'>,
    private handle: (req: MasterRequestDoc, expired: boolean) => Promise<void> | void,
    private log: (msg: string) => void = () => {},
    /** Whether this device takes the request (its project's master is here); the others are left for their device. */
    private accepts: (req: MasterRequestDoc) => boolean = () => true,
  ) {}

  /** Handle the given requests (a listener's list), or read them now. Resolves when this pass is done. */
  take(list?: MasterRequestDoc[], now: () => number = Date.now): Promise<{ handled: string[]; expired: string[] }> {
    const run = this.chain.then(() => this.pass(list, now));
    this.chain = run.catch(() => {});
    return run;
  }

  private async pass(list: MasterRequestDoc[] | undefined, now: () => number): Promise<{ handled: string[]; expired: string[] }> {
    const out = { handled: [] as string[], expired: [] as string[] };
    let reqs: MasterRequestDoc[];
    try {
      reqs = list ?? (await this.store.getMasterRequests());
    } catch (e) {
      this.log(`master requests: not readable (${(e as Error)?.message}); next tick retries`);
      return out;
    }
    // Forget uids no longer waiting (their delete went through).
    const waiting = new Set(reqs.map((r) => r.uid));
    for (const uid of this.seen) if (!waiting.has(uid)) this.seen.delete(uid);
    for (const req of [...reqs].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))) {
      if (!req.uid) continue;
      if (!this.accepts(req)) {
        // Not for a master here, so left for its device — unless it is past the
        // TTL: no device may ever take it (a project nobody runs, or whose device
        // does not follow it), so any device deletes it rather than let it pile up.
        if (requestExpired(req, now())) {
          try {
            await this.store.deleteMasterRequest(req.uid);
            out.expired.push(req.uid);
          } catch (e) {
            this.log(`master requests: expired ${req.uid} not deleted (${(e as Error)?.message})`);
          }
        }
        continue;
      }
      if (this.seen.has(req.uid)) {
        // Handled already, its delete not through yet: the tick's pass tries the delete again.
        if (!list) await this.store.deleteMasterRequest(req.uid).catch(() => {});
        continue;
      }
      this.seen.add(req.uid);
      const expired = requestExpired(req, now());
      try {
        await this.handle(req, expired);
      } catch (e) {
        this.log(`master requests: ${req.trigger} from ${req.from} failed (${(e as Error)?.message})`);
      }
      (expired ? out.expired : out.handled).push(req.uid);
      try {
        await this.store.deleteMasterRequest(req.uid);
      } catch (e) {
        this.log(`master requests: ${req.uid} not deleted (${(e as Error)?.message})`);
      }
    }
    return out;
  }
}
