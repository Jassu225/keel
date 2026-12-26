// lib/plugin-record-handover.ts — which records of a plugin collection a `record` job has been
// handed already (docs/keel-plugins.md "Jobs", the `record` trigger), and the live listener that
// feeds the runner (`RecordFeeds`). The hand-over state is per job and project and is kept in
// jobs-state.json, so it survives a daemon restart.
//
// A cursor ("newest createdAt handed") is not enough: a record added on a Mac that was offline
// reaches the store with its old `createdAt`, after newer ones were handed. So the state is a
// set of handed uids plus a floor: a record is new when its uid is not in the set and it is not
// older than the floor. The floor trails the newest handed record by LATE_WINDOW_MS, and the set
// holds only uids at or above it, so the state stays small however many records there are.
import type { DeviceStore, PluginRecordDoc } from './db/types.js';
import type { LiveMirror, LiveSpec } from './live-mirror.js';

/** A record that reaches the store later than this after it was created (a Mac offline that long) is not handed over. */
export const LATE_WINDOW_MS = 2 * 24 * 3_600_000;

export interface HandedState {
  /** Records created before this are never handed over (ISO). */
  floor: string;
  /** uid → createdAt of the records handed (only those at or above the floor). */
  seen: Record<string, string>;
}

const created = (r: PluginRecordDoc): string => (typeof r.createdAt === 'string' ? r.createdAt : '');
const has = (o: Record<string, string>, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/**
 * The state at a job's first arm: everything in the collection now counts as handed. A job that is
 * switched on later must not replay a backlog of records written for earlier ones (or for nobody).
 */
export function baselineState(records: readonly PluginRecordDoc[], nowMs: number): HandedState {
  const floor = new Date(nowMs - LATE_WINDOW_MS).toISOString();
  const seen: Record<string, string> = {};
  for (const r of records) if (created(r) >= floor) seen[r.uid] = created(r);
  return { floor, seen };
}

/** The records not handed over yet, oldest first. */
export function freshRecords(state: HandedState, records: readonly PluginRecordDoc[]): PluginRecordDoc[] {
  return records
    .filter((r) => created(r) >= state.floor && !has(state.seen, r.uid))
    .sort((a, b) => created(a).localeCompare(created(b)) || a.uid.localeCompare(b.uid));
}

/** The state once `handed` has gone to a run: they are added, the floor moves up behind the newest, older uids are dropped. */
export function markHanded(state: HandedState, handed: readonly PluginRecordDoc[]): HandedState {
  const seen = { ...state.seen };
  for (const r of handed) seen[r.uid] = created(r);
  let newest = '';
  for (const c of Object.values(seen)) if (c > newest) newest = c;
  const behind = newest && Number.isFinite(Date.parse(newest)) ? new Date(Date.parse(newest) - LATE_WINDOW_MS).toISOString() : '';
  const floor = behind > state.floor ? behind : state.floor;
  for (const [uid, c] of Object.entries(seen)) if (c < floor) delete seen[uid];
  return { floor, seen };
}

// ── the live listeners ──────────────────────────────────────────────────────

export interface RecordFeed {
  plugin: string;
  collection: string;
}

export const feedName = (f: RecordFeed): string => `pluginRecords:${f.plugin}/${f.collection}`;

export interface FeedDeps {
  mirror: LiveMirror;
  store: DeviceStore;
  /** This Mac: only the records addressed to it are followed. */
  deviceId: string;
  /** Every snapshot of a followed collection (all records for this Mac, newest first; a snapshot may repeat). */
  onRecords(plugin: string, collection: string, records: PluginRecordDoc[]): void;
  log?: (...a: unknown[]) => void;
}

/**
 * One listener per (plugin, collection) some armed job listens to, kept in the daemon's LiveMirror
 * (so it is attached again with backoff, stopped while the Mac sleeps and shown on the Processes
 * page like the others). `sync` is called with the wanted set after every rediscovery: new feeds
 * are added and attached, feeds no job needs any more are detached (and may be wanted again later).
 */
export class RecordFeeds {
  private readonly added = new Set<string>();

  constructor(private readonly d: FeedDeps) {}

  sync(wanted: readonly RecordFeed[]): void {
    const { store, mirror, deviceId } = this.d;
    if (!store.watchPluginRecords) return; // a store that can't listen: the trigger never fires (nothing to follow)
    const want = new Set<string>();
    for (const f of wanted) {
      const name = feedName(f);
      want.add(name);
      if (this.added.has(name)) continue;
      this.added.add(name);
      const spec: LiveSpec<PluginRecordDoc[]> = {
        name,
        label: `Records ${f.plugin}/${f.collection}`,
        attach: (onData, onError) =>
          store.watchPluginRecords!({ plugin: f.plugin, collection: f.collection, device: deviceId }, (records) => {
            onData(records);
            try {
              this.d.onRecords(f.plugin, f.collection, records);
            } catch (e) {
              this.d.log?.(`live: ${name} handler failed`, (e as Error)?.message);
            }
          }, onError),
      };
      mirror.add(spec, false);
    }
    for (const name of this.added) mirror.want(name, want.has(name));
  }
}
