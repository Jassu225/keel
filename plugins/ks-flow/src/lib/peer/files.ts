// lib/peer/files.ts — the read-only side of the link files.
//
// The daemon writes the files of docs/ks-flow-links-spec.md section 3. The CLIs
// (`ks-flow peers`, `devices`, `commands`, `link --list`, …) do not start a
// PeerNet: they read what is on disk through `readPeers`. It only reads, and a
// missing, empty or half-written file is "nothing there", never an error.
//
// It never returns a token. A CLI that has to call another device's door needs
// the token and reads `links.json` itself with `new Links(file)` (lib/peer/links.ts).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DeviceDoc } from '../db/types.js';
import { type QueuedEntry, listQueue, queuedDevices } from './away-queue.js';
import { DOOR_FILE, LINKS_FILE, outboxDir, peersDir } from './layout.js';
import { type PeerStateFile, deviceDocFrom } from './mirror.js';
import { type TopicDocs, validDeviceId, validTopicName } from './protocol.js';

/** A linked device's `online` is believed this long after its last sign of life (the door sends one every 20 s). */
export const ONLINE_MAX_AGE_MS = 2 * 60_000;

/** A link without its tokens. */
export interface LinkInfo {
  deviceId: string;
  name: string;
  address: string;
  linkedAt: string;
}

export interface DoorFile {
  v: 1;
  port: number;
  tailnetPort: number;
  address: string | null;
  published: boolean;
  error: string | null;
  updatedAt: string;
}

export interface PeerView {
  deviceId: string;
  /** Null when the device's folder has topics but no readable state. */
  state: PeerStateFile | null;
  topics: Record<string, TopicDocs>;
  /** When each topic file was last changed by the daemon (`updatedAt` in the file). */
  topicTimes: Record<string, string>;
  /** The device as `DeviceDoc`, `lastSeenAt` filled from `seenAt`. */
  device: DeviceDoc | null;
  /** Calls waiting for it. */
  queue: QueuedEntry[];
}

export interface PeersFiles {
  links: LinkInfo[];
  door: DoorFile | null;
  peers: PeerView[];
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** The linked devices, tokens left out. */
export function readLinks(dataDir: string): LinkInfo[] {
  const j = readJson(join(dataDir, LINKS_FILE));
  const list = isObject(j) && Array.isArray(j.links) ? j.links : [];
  const out: LinkInfo[] = [];
  for (const l of list) {
    if (!isObject(l) || !validDeviceId(l.deviceId)) continue;
    out.push({ deviceId: l.deviceId, name: str(l.name), address: str(l.address), linkedAt: str(l.linkedAt) });
  }
  return out;
}

export function readDoor(dataDir: string): DoorFile | null {
  const j = readJson(join(dataDir, DOOR_FILE));
  if (!isObject(j) || typeof j.port !== 'number') return null;
  return {
    v: 1,
    port: j.port,
    tailnetPort: typeof j.tailnetPort === 'number' ? j.tailnetPort : 0,
    address: typeof j.address === 'string' ? j.address : null,
    published: j.published === true,
    error: typeof j.error === 'string' ? j.error : null,
    updatedAt: str(j.updatedAt),
  };
}

/** Everything the daemon keeps of the linked devices, read from the data folder. `now` is for the `lastSeenAt` of a device that is online. */
export function readPeers(dataDir: string, now: number = Date.now()): PeersFiles {
  const root = peersDir(dataDir);
  let ids: string[] = [];
  try {
    ids = readdirSync(root).filter(validDeviceId).sort();
  } catch {
    /* no peers yet */
  }
  const peers: PeerView[] = [];
  for (const id of ids) {
    const dir = join(root, id);
    const st = readJson(join(dir, 'state.json'));
    const state: PeerStateFile | null =
      isObject(st) && st.deviceId === id
        ? {
            v: 1,
            deviceId: id,
            name: str(st.name) || id,
            address: str(st.address),
            online: st.online === true,
            error: typeof st.error === 'string' ? st.error : null,
            unlinked: st.unlinked === true,
            seenAt: typeof st.seenAt === 'string' ? st.seenAt : null,
            hello: isObject(st.hello) ? (st.hello as unknown as PeerStateFile['hello']) : null,
            ...(st.forgotten === true ? { forgotten: true as const } : {}),
          }
        : null;
    const topics: Record<string, TopicDocs> = {};
    const topicTimes: Record<string, string> = {};
    let files: string[] = [];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const name = f.slice(0, -5);
      if (!validTopicName(name)) continue;
      const t = readJson(join(dir, f));
      if (!isObject(t) || !isObject(t.docs)) continue;
      const docs: TopicDocs = {};
      for (const [did, doc] of Object.entries(t.docs)) if (did !== '__proto__' && isObject(doc)) docs[did] = doc;
      topics[name] = docs;
      topicTimes[name] = str(t.updatedAt);
    }
    if (!state && !Object.keys(topics).length) continue;
    const doc = Object.hasOwn(topics.device ?? {}, id) ? (topics.device[id] as Record<string, unknown>) : null;
    peers.push({
      deviceId: id,
      state,
      topics,
      topicTimes,
      device: state ? deviceDocFrom(state, doc, now, ONLINE_MAX_AGE_MS) : null,
      queue: listQueue(outboxDir(dataDir), id),
    });
  }
  return { links: readLinks(dataDir), door: readDoor(dataDir), peers };
}

/** One topic of one linked device: its documents by id, `{}` while there is no copy of it. Reads that one file only. */
export function readTopic(dataDir: string, deviceId: string, topic: string): TopicDocs {
  if (!validDeviceId(deviceId) || !validTopicName(topic)) return {};
  const t = readJson(join(peersDir(dataDir), deviceId, `${topic}.json`));
  const docs: TopicDocs = {};
  if (isObject(t) && isObject(t.docs)) for (const [id, doc] of Object.entries(t.docs)) if (id !== '__proto__' && isObject(doc)) docs[id] = doc;
  return docs;
}

/** The devices that have calls waiting, with how many (for a quick look; `readPeers` has the calls). */
export function readQueueCounts(dataDir: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const id of queuedDevices(outboxDir(dataDir))) out[id] = listQueue(outboxDir(dataDir), id).length;
  return out;
}
