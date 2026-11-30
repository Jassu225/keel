// lib/peer/mirror.ts — the last copy of every linked device, in memory and on
// disk.
//
// A follower (lib/peer/client.ts) feeds it: a snapshot, then patches, plus the
// follower's state. It keeps, per linked device, `state` and one document set
// per topic, and writes them as the files of docs/ks-flow-links-spec.md
// section 3:
//   peers/<deviceId>/state.json     { v: 1, deviceId, name, address, online, error,
//                                     unlinked, seenAt, hello, forgotten? }
//   peers/<deviceId>/<topic>.json   { v: 1, updatedAt, docs: { <id>: <doc> } }
// Each file is written at most once every two seconds (a burst of changes is one
// write) and at once on `flush()`. The files are loaded at start, so a device
// that is away still shows its last copy; a loaded device is never online until
// its follower says so.
//
// A topic name comes from the other device and becomes a file name, so only
// names `validTopicName` accepts are kept. `state` is not a topic name.
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DeviceDoc } from '../db/types.js';
import { writeJsonAtomic } from './layout.js';
import { type Doc, type Hello, type Patch, type Snapshot, type TopicDocs, validDeviceId, validTopicName } from './protocol.js';
import { stableJson, cleanPatch, cleanSnapshot } from './topics.js';

/** A file is rewritten at most this often. */
export const WRITE_EVERY_MS = 2_000;

export interface PeerStateFile {
  v: 1;
  deviceId: string;
  name: string;
  address: string;
  online: boolean;
  error: string | null;
  /** The other device answered that this one is not linked there. */
  unlinked: boolean;
  /** When this device last got anything from it (a change, a heartbeat, an answer). */
  seenAt: string | null;
  hello: Hello | null;
  forgotten?: true;
}

export interface TopicFile {
  v: 1;
  updatedAt: string;
  docs: TopicDocs;
}

export interface MirrorOptions {
  /** `<dataDir>/peers`. */
  dir: string;
  writeEveryMs?: number;
  now?: () => number;
  log?: (msg: string) => void;
}

interface Entry {
  state: PeerStateFile;
  topics: Map<string, { docs: TopicDocs; updatedAt: string }>;
}

type StatePatch = Partial<Pick<PeerStateFile, 'name' | 'address' | 'online' | 'error' | 'unlinked' | 'hello'>>;

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * A device as the rest of ks-flow knows devices (`DeviceDoc`), from its link
 * state and its `device` topic document. `lastSeenAt` is "now" while it is
 * online and `seenAt` otherwise, so code that tests "not seen for 5 minutes"
 * keeps working. A reader that cannot see the daemon (files.ts) passes
 * `onlineMaxAgeMs`: an `online` that has not been refreshed for that long is
 * not believed (the daemon may have stopped).
 */
export function deviceDocFrom(state: PeerStateFile, doc: Doc | null | undefined, now: number, onlineMaxAgeMs = Infinity): DeviceDoc {
  const seen = state.seenAt ? Date.parse(state.seenAt) : NaN;
  const online = state.online && (Number.isNaN(seen) || now - seen <= onlineMaxAgeMs);
  const lastSeenAt = online ? new Date(now).toISOString() : (state.seenAt ?? new Date(0).toISOString());
  const base = (doc ?? {}) as Partial<DeviceDoc>;
  return {
    defaultName: state.name,
    platform: '',
    daemonVersion: state.hello?.version ?? '',
    projectPath: '',
    commonDir: '',
    worktreePaths: [],
    inboxUrl: null,
    inboxRunning: false,
    linearCheckedAt: null,
    ...(state.hello ? { schemaVersion: state.hello.schemaVersion } : {}),
    ...base,
    deviceId: state.deviceId,
    lastSeenAt,
    ...(state.forgotten ? { forgotten: true } : {}),
  };
}

export class PeerMirror {
  private peers = new Map<string, Entry>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private dirty = new Set<string>();
  private lastWrite = new Map<string, number>();
  private every: number;
  private now: () => number;

  constructor(private opts: MirrorOptions) {
    this.every = opts.writeEveryMs ?? WRITE_EVERY_MS;
    this.now = opts.now ?? Date.now;
  }

  private log(msg: string): void {
    this.opts.log?.(msg);
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  /** Read the files of every device in the folder. Unreadable or half-written ones are skipped. */
  load(): void {
    let ids: string[] = [];
    try {
      ids = readdirSync(this.opts.dir);
    } catch {
      return;
    }
    for (const id of ids) {
      if (!validDeviceId(id)) continue;
      const dir = join(this.opts.dir, id);
      const st = readJson(join(dir, 'state.json'));
      if (!isObject(st) || st.deviceId !== id) continue;
      const state: PeerStateFile = {
        v: 1,
        deviceId: id,
        name: typeof st.name === 'string' ? st.name : id,
        address: typeof st.address === 'string' ? st.address : '',
        online: false,
        error: typeof st.error === 'string' ? st.error : null,
        unlinked: st.unlinked === true,
        seenAt: typeof st.seenAt === 'string' ? st.seenAt : null,
        hello: isObject(st.hello) ? (st.hello as unknown as Hello) : null,
        ...(st.forgotten === true ? { forgotten: true as const } : {}),
      };
      const topics = new Map<string, { docs: TopicDocs; updatedAt: string }>();
      let files: string[] = [];
      try {
        files = readdirSync(dir);
      } catch {
        /* gone while reading */
      }
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        const name = f.slice(0, -5);
        if (!validTopicName(name)) continue;
        const t = readJson(join(dir, f));
        if (!isObject(t) || !isObject(t.docs)) continue;
        const clean = cleanSnapshot({ topics: { [name]: t.docs } }).topics[name] ?? {};
        topics.set(name, { docs: clean, updatedAt: typeof t.updatedAt === 'string' ? t.updatedAt : '' });
      }
      this.peers.set(id, { state, topics });
    }
  }

  has(id: string): boolean {
    return this.peers.has(id);
  }

  /** Every device kept, forgotten ones included, by id. */
  ids(): string[] {
    return [...this.peers.keys()].sort();
  }

  state(id: string): PeerStateFile | undefined {
    const e = this.peers.get(id);
    return e ? { ...e.state } : undefined;
  }

  /** The device's documents for one topic ({} when it has none). */
  docs(id: string, topic: string): TopicDocs {
    const t = this.peers.get(id)?.topics.get(topic);
    return t ? { ...t.docs } : {};
  }

  topicNames(id: string): string[] {
    return [...(this.peers.get(id)?.topics.keys() ?? [])];
  }

  /** The device's whole last snapshot. */
  snapshot(id: string): Snapshot {
    const topics: Record<string, TopicDocs> = {};
    for (const name of this.topicNames(id)) topics[name] = this.docs(id, name);
    return { topics };
  }

  /** Start keeping a device (it was just linked), or update its name and address; a forgotten one is kept again. */
  ensure(id: string, info: { name: string; address: string }): void {
    let e = this.peers.get(id);
    if (!e) {
      e = {
        state: { v: 1, deviceId: id, name: info.name, address: info.address, online: false, error: null, unlinked: false, seenAt: null, hello: null },
        topics: new Map(),
      };
      this.peers.set(id, e);
      this.schedule(id, 'state');
      return;
    }
    const s = e.state;
    if (s.name === info.name && s.address === info.address && !s.forgotten && !s.unlinked) return;
    s.name = info.name;
    s.address = info.address;
    s.unlinked = false;
    delete s.forgotten;
    this.schedule(id, 'state');
  }

  /** Change a kept device's state; true when something other than the clock changed. A device not kept is ignored. */
  setState(id: string, patch: StatePatch): boolean {
    const e = this.peers.get(id);
    if (!e) return false;
    let changed = false;
    for (const k of Object.keys(patch) as (keyof StatePatch)[]) {
      const next = patch[k];
      if (next === undefined) continue;
      if (stableJson(e.state[k]) === stableJson(next)) continue;
      (e.state as unknown as Record<string, unknown>)[k] = next;
      changed = true;
    }
    if (patch.online) e.state.seenAt = this.iso();
    if (changed || patch.online) this.schedule(id, 'state');
    return changed;
  }

  /** The device was heard from just now. */
  touch(id: string): void {
    const e = this.peers.get(id);
    if (!e) return;
    e.state.seenAt = this.iso();
    this.schedule(id, 'state');
  }

  /** A whole snapshot of the device; returns the topics whose documents changed. */
  applySnapshot(id: string, snap: Snapshot): string[] {
    const e = this.peers.get(id);
    if (!e) return [];
    const clean = cleanSnapshot(snap).topics;
    const changed: string[] = [];
    const at = this.iso();
    for (const name of new Set([...e.topics.keys(), ...Object.keys(clean)])) {
      const before = e.topics.get(name)?.docs ?? {};
      const after = clean[name] ?? {};
      if (stableJson(before) === stableJson(after)) continue;
      e.topics.set(name, { docs: after, updatedAt: at });
      changed.push(name);
      this.schedule(id, name);
    }
    this.touch(id);
    return changed;
  }

  /** One change to one topic; true when a document actually changed. */
  applyPatch(id: string, patch: Patch): boolean {
    const e = this.peers.get(id);
    const p = cleanPatch(patch);
    if (!e || !p) return false;
    const cur = e.topics.get(p.topic);
    const docs: TopicDocs = cur ? { ...cur.docs } : {};
    let changed = !cur;
    for (const [did, doc] of Object.entries(p.set ?? {})) {
      if (Object.hasOwn(docs, did) && stableJson(docs[did]) === stableJson(doc)) continue;
      docs[did] = doc;
      changed = true;
    }
    for (const did of p.del ?? []) {
      if (!Object.hasOwn(docs, did)) continue;
      delete docs[did];
      changed = true;
    }
    this.touch(id);
    if (!changed) return false;
    e.topics.set(p.topic, { docs, updatedAt: this.iso() });
    this.schedule(id, p.topic);
    return true;
  }

  /** The devices as `DeviceDoc`s, forgotten ones too (marked `forgotten`); the ones in the folder only because of an old file are not here. */
  devices(): DeviceDoc[] {
    const now = this.now();
    return this.ids().map((id) => {
      const e = this.peers.get(id) as Entry;
      const docs = e.topics.get('device')?.docs;
      return deviceDocFrom(e.state, docs && Object.hasOwn(docs, id) ? docs[id] : undefined, now);
    });
  }

  /** Stop following for good but keep the last copy, marked `forgotten`. */
  forget(id: string): void {
    const e = this.peers.get(id);
    if (!e) return;
    e.state.forgotten = true;
    e.state.online = false;
    this.schedule(id, 'state');
    this.flush();
  }

  /** Delete everything kept of a device. */
  remove(id: string): void {
    this.peers.delete(id);
    for (const key of [...this.dirty, ...this.timers.keys()]) {
      if (!key.startsWith(`${id}/`)) continue;
      clearTimeout(this.timers.get(key));
      this.timers.delete(key);
      this.dirty.delete(key);
      this.lastWrite.delete(key);
    }
    if (validDeviceId(id)) rmSync(join(this.opts.dir, id), { recursive: true, force: true });
  }

  /** Write everything that is waiting, now. Also stops every timer. */
  flush(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const key of [...this.dirty]) this.write(key);
  }

  private schedule(id: string, name: string): void {
    const key = `${id}/${name}`;
    this.dirty.add(key);
    if (this.timers.has(key)) return;
    const wait = Math.max(0, (this.lastWrite.get(key) ?? -Infinity) + this.every - this.now());
    const t = setTimeout(() => {
      this.timers.delete(key);
      this.write(key);
    }, wait);
    t.unref?.();
    this.timers.set(key, t);
  }

  private write(key: string): void {
    this.dirty.delete(key);
    const slash = key.indexOf('/');
    const id = key.slice(0, slash);
    const name = key.slice(slash + 1);
    const e = this.peers.get(id);
    if (!e) return;
    this.lastWrite.set(key, this.now());
    try {
      if (name === 'state') writeJsonAtomic(join(this.opts.dir, id, 'state.json'), e.state);
      else {
        const t = e.topics.get(name);
        if (t) writeJsonAtomic(join(this.opts.dir, id, `${name}.json`), { v: 1, updatedAt: t.updatedAt, docs: t.docs } satisfies TopicFile);
      }
    } catch (err) {
      this.log(`mirror: could not write ${key}: ${(err as Error)?.message ?? err}`);
    }
  }

  /** Does the folder hold a device's files? (A file check, for tests and tools.) */
  onDisk(id: string): boolean {
    return validDeviceId(id) && existsSync(join(this.opts.dir, id));
  }
}
