// lib/peersFeed.ts — SERVER-only: the linked devices as live keys, for
// GET /api/peers/live (and the `peers` scope of /api/store/live, so a tab
// keeps one stream; see lib/liveStore.ts).
//
// Everything comes from the files this device's daemon keeps in the data
// folder (lib/peers.ts): the links, the door, each linked device's state and
// last copy of its topics, the calls waiting in the away queue, and
// board-settings.json. Nothing here reads a store.
//
// Keys (each `peers.<key>` on the stream):
//   states         one per linked device: online, away since, unlinked there, needs update, calls waiting
//   device         each linked device's record (DeviceDoc; lastSeenAt = when it was last heard from)
//   cards, sessions, commands, masterEvents, backupRuns   every linked device's own rows
//   reminders, briefingItems, briefingRuns, dailyLogs     the master device's, when it is another
//                  device, with this device's waiting `person.write` calls laid over them
//   settings       board-settings.json's view (lib/peerMerge.ts settingsView), one doc, with
//                  `takeover` (master-takeover.json: this device taking over the notes and Briefing)
//                  `storeHere` (store-switch.json: this Mac's last store move) and `storeLeft`
//                  (store-copy.json: its daemon is held on a store this Mac left; device.json
//                  names the store it started on) and `storeRecopy` (store-copy.json: held
//                  because this Mac ran ks-flow 0.9 after its first-start copy)
//   door           this device's door (door.json), one doc
// The files are looked at every second (their times and sizes); the keys are
// built again when something changed, and at least every RECOMPUTE_MS (a
// device whose daemon stopped writing must turn "away" on its own).
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  BOARD_SETTINGS_FILE,
  DOOR_FILE,
  LINKS_FILE,
  fileStamp,
  listQueue,
  outboxDir,
  peersDir,
  readBoardSettings,
  readPeers,
  stateOnline,
  validDeviceId,
  type Doc,
  type DoorFile,
  type PeerView,
  type QueuedEntry,
} from './peers';
import {
  PERSON_TOPICS,
  briefingKeep,
  needsUpdate,
  overlayPersonWrites,
  queuedCommands,
  settingsView,
  type PeerStateView,
} from './peerMerge';
import { MOVE_LOCK_FILE, STORE_COPY_FILE, STORE_SWITCH_FILE, TAKEOVER_FILE, readStoreLeft, readStoreMoving, readStoreRecopy, readStoreSwitchView, readTakeoverView } from './readonly';

export const POLL_MS = 1_000;
export const RECOMPUTE_MS = 15_000;

/** The keys the feed sends, in order. */
export const FEED_KEYS = [
  'settings',
  'door',
  'states',
  'device',
  'cards',
  'sessions',
  'commands',
  'masterEvents',
  'backupRuns',
  ...PERSON_TOPICS,
] as const;

export interface FeedKey {
  key: string;
  docs: Doc[];
  /** Keyed lists can be sent as deltas; the one-doc keys (settings, door) always whole. */
  idField?: string;
  /** Waiting calls are laid over it: sent whole while they wait (as the store route does with its outbox). */
  overlaid: boolean;
}

const VERSION_STATUS_FILE = 'version-status.json';

/** This device's own data format, from its daemon's version-status.json (null when unknown). */
function ownSchemaVersion(dataDir: string): number | null {
  try {
    const j = JSON.parse(readFileSync(join(dataDir, VERSION_STATUS_FILE), 'utf8')) as { schemaVersion?: unknown };
    return typeof j.schemaVersion === 'number' ? j.schemaVersion : null;
  } catch {
    return null;
  }
}

/** The daemon is running: its version-status.json was rewritten this recently (it redoes it every minute). */
export const DAEMON_FRESH_MS = 3 * 60_000;
/** A running 0.10 daemon rewrites door.json at least every 5 minutes (its door job); one not rewritten for this long is an older daemon's. */
export const DOOR_STALE_MS = 12 * 60_000;

/**
 * A new board with an old daemon: the daemon is running but there is no door.json
 * (a 0.9 daemon never wrote one), or it has not been rewritten for a long while.
 * Settings → Devices then says "Restart ks-flow" rather than "the door is not open".
 */
export function doorNeedsRestart(dataDir: string, door: { updatedAt: string } | null, now: number): boolean {
  let mtime: number;
  try {
    mtime = statSync(join(dataDir, VERSION_STATUS_FILE)).mtimeMs;
  } catch {
    return false;
  }
  if (now - mtime > DAEMON_FRESH_MS) return false;
  const at = door ? Date.parse(door.updatedAt) : NaN;
  return !(Number.isFinite(at) && now - at <= DOOR_STALE_MS);
}

/** Rows that come from another device are that device's: stamped with its id when they carry none. */
function stamped(docs: Doc[], deviceId: string): Doc[] {
  return docs.map((d) => (d.deviceId ? d : { ...d, deviceId }));
}

const values = (p: PeerView | undefined, topic: string): Doc[] => Object.values(p?.topics[topic] ?? {});

function doorDocs(door: DoorFile | null, restart: boolean): Doc[] {
  if (door) return [(restart ? { ...door, restart: true } : door) as unknown as Doc];
  return restart ? [{ port: 0, tailnetPort: 0, address: null, published: false, error: null, updatedAt: '', restart: true }] : [];
}

/** Every key, built from the files now. */
export function peersFeedKeys(dataDir: string, self: string, now: number = Date.now()): FeedKey[] {
  const files = readPeers(dataDir, now);
  const settings = settingsView(readBoardSettings(dataDir), self);
  const ownSchema = ownSchemaVersion(dataDir);
  const peers = files.peers.filter((p) => p.deviceId !== self);
  const byId = new Map(peers.map((p) => [p.deviceId, p]));
  const linkById = new Map(files.links.map((l) => [l.deviceId, l]));

  // One state per device that is linked or kept (forgotten ones included).
  const ids = [...new Set([...files.links.map((l) => l.deviceId), ...peers.map((p) => p.deviceId)])].filter((id) => id !== self).sort();
  const states: PeerStateView[] = ids.map((id) => {
    const p = byId.get(id);
    const link = linkById.get(id);
    const st = p?.state ?? null;
    const schema = typeof p?.device?.schemaVersion === 'number' ? p.device.schemaVersion : (st?.hello?.schemaVersion ?? null);
    return {
      deviceId: id,
      name: p?.device?.name?.trim() || st?.name || link?.name || id,
      address: link?.address || st?.address || '',
      linked: !!link,
      online: st ? stateOnline(st, now) : false,
      error: st?.error ?? null,
      unlinked: st?.unlinked === true,
      seenAt: st?.seenAt ?? null,
      forgotten: st?.forgotten === true,
      version: p?.device?.daemonVersion || st?.hello?.version || null,
      schemaVersion: schema,
      needsUpdate: needsUpdate(schema, ownSchema),
      queued: p ? p.queue.length : listQueue(outboxDir(dataDir), id).length,
    };
  });

  const keyed = (topic: string, idField: string, stamp: boolean): Doc[] => {
    const out = new Map<string, Doc>();
    for (const p of peers) {
      const docs = stamp ? stamped(values(p, topic), p.deviceId) : values(p, topic);
      for (const d of docs) {
        const id = String(d[idField] ?? '');
        if (!id || out.has(id)) continue;
        out.set(id, d);
      }
    }
    return [...out.values()];
  };

  // The commands each linked device was asked to run, and the ones this device
  // posted while it was away (shown as waiting).
  let commandsOverlaid = false;
  const commands = new Map<string, Doc>();
  for (const p of peers) for (const d of values(p, 'commands')) if (typeof d.uid === 'string') commands.set(d.uid, d);
  for (const p of peers) {
    for (const c of queuedCommands(p.queue)) {
      if (commands.has(c.uid)) continue;
      commands.set(c.uid, c as unknown as Doc);
      commandsOverlaid = true;
    }
  }

  // The person-level topics, from the master device when it is another one.
  const person: FeedKey[] = PERSON_TOPICS.map((topic) => ({ key: topic, docs: [], idField: 'uid', overlaid: false }));
  const master = settings.masterDeviceId;
  if (master && master !== self && validDeviceId(master)) {
    const mp = byId.get(master);
    const queue: QueuedEntry[] = mp ? mp.queue : listQueue(outboxDir(dataDir), master);
    for (const k of person) {
      const coll = k.key;
      const base = values(mp, coll);
      const waiting = queue.some((q) => q.op === 'person.write' && q.args?.coll === coll);
      const keep = coll === 'briefingItems' ? (briefingKeep(now) as unknown as (d: Doc) => boolean) : undefined;
      k.docs = waiting ? overlayPersonWrites(base, queue, coll, 'uid', keep, now) : base;
      k.overlaid = waiting;
    }
  }

  return [
    // The view of board-settings.json, with this device's take-over of the notes and Briefing (master-takeover.json).
    {
      key: 'settings',
      docs: [
        {
          ...(settings as unknown as Doc),
          takeover: readTakeoverView(dataDir) as unknown as Doc | null,
          storeHere: readStoreSwitchView(dataDir) as unknown as Doc | null,
          storeLeft: readStoreLeft(dataDir) as unknown as Doc | null,
          storeRecopy: readStoreRecopy(dataDir) as unknown as Doc | null,
          storeMoving: readStoreMoving(dataDir) as unknown as Doc | null,
        },
      ],
      overlaid: false,
    },
    { key: 'door', docs: doorDocs(files.door, doorNeedsRestart(dataDir, files.door, now)), overlaid: false },
    { key: 'states', docs: states as unknown as Doc[], idField: 'deviceId', overlaid: false },
    { key: 'device', docs: peers.flatMap((p) => (p.device ? [p.device as unknown as Doc] : [])), idField: 'deviceId', overlaid: false },
    { key: 'cards', docs: keyed('cards', 'unitId', true), idField: 'unitId', overlaid: false },
    { key: 'sessions', docs: keyed('sessions', 'sessionId', true), idField: 'sessionId', overlaid: false },
    { key: 'commands', docs: [...commands.values()], idField: 'uid', overlaid: commandsOverlaid },
    { key: 'masterEvents', docs: keyed('masterEvents', 'uid', true), idField: 'uid', overlaid: false },
    { key: 'backupRuns', docs: keyed('backupRuns', 'uid', true), idField: 'uid', overlaid: false },
    ...person,
  ];
}

/** The files the feed depends on, as one string that changes whenever one of them does. */
export function feedSignature(dataDir: string): string {
  // The data folder is only known at run time: nothing for the build to trace here.
  const parts: string[] = [LINKS_FILE, DOOR_FILE, BOARD_SETTINGS_FILE, VERSION_STATUS_FILE, TAKEOVER_FILE, STORE_SWITCH_FILE, STORE_COPY_FILE, MOVE_LOCK_FILE].map((f) => `${f}=${fileStamp(join(/*turbopackIgnore: true*/ dataDir, f))}`);
  const list = (dir: string): string[] => {
    try {
      return readdirSync(dir).sort();
    } catch {
      return [];
    }
  };
  for (const id of list(peersDir(dataDir))) {
    for (const f of list(join(peersDir(dataDir), id))) {
      if (f.endsWith('.json')) parts.push(`p/${id}/${f}=${fileStamp(join(peersDir(dataDir), id, f))}`);
    }
  }
  // Queue files are written whole and never changed: their names are enough.
  for (const id of list(outboxDir(dataDir))) parts.push(`q/${id}:${list(join(outboxDir(dataDir), id)).join(',')}`);
  return parts.join('|');
}

export type Send = (event: string, data?: unknown) => void;

export interface PeersFeedOptions {
  /** Put before every key (`peers.`). */
  prefix?: string;
  pollMs?: number;
  recomputeMs?: number;
  now?: () => number;
}

/**
 * Sends the keys on a stream in the live route's format (app/api/store/live):
 * `snap` { key, docs, idField? } with a whole list, `delta` { key, set, del }
 * with what changed since. A key is sent whole the first time, whenever calls
 * wait on it (or just stopped waiting), and for the one-doc keys.
 */
export class PeersFeed {
  private readonly dataDir: string;
  private readonly self: string;
  private readonly send: Send;
  private readonly prefix: string;
  private readonly pollMs: number;
  private readonly recomputeMs: number;
  private readonly now: () => number;
  /** Per key: id → the doc as JSON, as last sent. */
  private sent = new Map<string, Map<string, string>>();
  private wasOverlaid = new Set<string>();
  private sig: string | null = null;
  private builtAt = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(dataDir: string, self: string, send: Send, opts: PeersFeedOptions = {}) {
    this.dataDir = dataDir;
    this.self = self;
    this.send = send;
    this.prefix = opts.prefix ?? 'peers.';
    this.pollMs = opts.pollMs ?? POLL_MS;
    this.recomputeMs = opts.recomputeMs ?? RECOMPUTE_MS;
    this.now = opts.now ?? Date.now;
  }

  /** Send every key once, then watch the files. */
  start(): void {
    this.tick(true);
    this.timer = setInterval(() => {
      try {
        this.tick(false);
      } catch (e) {
        console.error(`[ks-flow] peers feed: ${(e as Error)?.message ?? e}`);
      }
    }, this.pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Look at the files; build and send the keys when something changed (or `force`). True when it built them. */
  tick(force: boolean): boolean {
    const now = this.now();
    const sig = feedSignature(this.dataDir);
    if (!force && sig === this.sig && now - this.builtAt < this.recomputeMs) return false;
    this.sig = sig;
    this.builtAt = now;
    for (const k of peersFeedKeys(this.dataDir, this.self, now)) this.emit(k);
    return true;
  }

  private emit(k: FeedKey): void {
    const key = `${this.prefix}${k.key}`;
    const field = k.idField;
    const next = new Map<string, string>();
    k.docs.forEach((d, i) => next.set(field ? String(d[field] ?? '') : String(i), JSON.stringify(d)));
    const prev = this.sent.get(key);
    const whole = !field || !prev || k.overlaid || this.wasOverlaid.has(key);
    if (k.overlaid) this.wasOverlaid.add(key);
    else this.wasOverlaid.delete(key);
    if (whole) {
      if (prev && sameMap(prev, next)) return;
      this.sent.set(key, next);
      this.send('snap', field ? { key, docs: k.docs, idField: field } : { key, docs: k.docs });
      return;
    }
    const set: Doc[] = [];
    const del: string[] = [];
    k.docs.forEach((d) => {
      const id = String(d[field] ?? '');
      if (prev.get(id) !== next.get(id)) set.push(d);
    });
    for (const id of prev.keys()) if (!next.has(id)) del.push(id);
    this.sent.set(key, next);
    if (set.length || del.length) this.send('delta', { key, set, del });
  }
}

function sameMap(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

/** A device not heard from this long is asleep or offline (src/lib/backup-runs.ts DEVICE_FRESH_MS). */
const DEVICE_FRESH_MS = 5 * 60_000;

/**
 * The linked devices' backup runs, as /api/backup-runs gives runs (with a
 * `status`): a finished run's own outcome; an unfinished one is running while
 * its device was heard from in the last 5 minutes, else interrupted (the
 * daemon's runStatus for another device's run).
 */
export function peerBackupRuns(dataDir: string, self: string, now: number = Date.now()): Doc[] {
  const out: Doc[] = [];
  for (const p of readPeers(dataDir, now).peers) {
    if (p.deviceId === self) continue;
    const seen = Date.parse(p.device?.lastSeenAt ?? '');
    const fresh = Number.isFinite(seen) && now - seen < DEVICE_FRESH_MS;
    for (const r of Object.values(p.topics.backupRuns ?? {})) {
      const outcome = typeof r.outcome === 'string' ? r.outcome : null;
      out.push({ ...r, deviceId: r.deviceId ?? p.deviceId, status: outcome ?? (fresh ? 'running' : 'interrupted') });
    }
  }
  return out;
}

/** Own runs first, then the linked devices' not already there, newest first. */
export function mergeRuns(own: Doc[], peers: Doc[]): Doc[] {
  const seen = new Set(own.map((r) => String(r.uid ?? '')));
  const all = [...own, ...peers.filter((r) => !seen.has(String(r.uid ?? '')))];
  return all.sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')));
}
