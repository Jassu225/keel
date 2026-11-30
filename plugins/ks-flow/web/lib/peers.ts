// lib/peers.ts — SERVER-only twin of the daemon's link files (web cannot import
// src/): src/lib/peer/layout.ts, files.ts, away-queue.ts and client.ts.
//
// The daemon writes the files of docs/ks-flow-links-spec.md section 3 into the
// data folder; the board reads them to show the linked devices, and adds a
// call to the away queue when the device it wants to reach is away:
//   links.json                         the links, with their tokens (mode 0600)
//   door.json                          this device's door: its address, or why it has none
//   peers/<deviceId>/state.json        a linked device's state (online, seenAt, …)
//   peers/<deviceId>/<topic>.json      its last copy of one topic: { v, updatedAt, docs }
//   peer-outbox/<deviceId>/<file>.json calls waiting for it: { v, id, op, args, createdAt, expiresAt }
//   link-request.json / link-result.json  a request to the daemon (link, unlink) and its answer
// The file names and formats must stay identical to the daemon's. A missing,
// empty or half-written file is "nothing there", never an error.
//
// Tokens: only `readLinkSecret` returns one, for `callDoor` on this server.
// Nothing a route sends to the browser may come from it.
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DeviceDoc } from './types';

export const LINKS_FILE = 'links.json';
export const DOOR_FILE = 'door.json';
export const PEERS_DIR = 'peers';
export const OUTBOX_DIR = 'peer-outbox';
export const FAILED_DIR = 'failed';
export const LINK_REQUEST_FILE = 'link-request.json';
export const LINK_RESULT_FILE = 'link-result.json';
export const BOARD_SETTINGS_FILE = 'board-settings.json';

/** A linked device's `online` is believed this long after its last sign of life (the door sends one every 20 s). */
export const ONLINE_MAX_AGE_MS = 2 * 60_000;
export const DOOR_PREFIX = '/door/v1';
/** The header every call carries: the data format this device writes (src/lib/peer/client.ts SCHEMA_HEADER). */
export const SCHEMA_HEADER = 'x-ks-schema';
const VERSION_STATUS_FILE = 'version-status.json';
export const CALL_TIMEOUT_MS = 8_000;
/** A posted command is worth running for this long (src/lib/peer/away-queue.ts COMMAND_TTL_MS). */
export const COMMAND_TTL_MS = 15 * 60_000;

export const peersDir = (dataDir: string): string => join(dataDir, PEERS_DIR);
export const outboxDir = (dataDir: string): string => join(dataDir, OUTBOX_DIR);

export type Doc = Record<string, unknown>;
export type TopicDocs = Record<string, Doc>;

/** A device id is a folder name; `failed` is the outbox's own folder (compared without regard to case: the file system ignores it). */
export function validDeviceId(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(v) && v.toLowerCase() !== 'failed';
}

/** A topic name is a file name under peers/<device>/; `state` is the state file (compared without regard to case). */
export function validTopicName(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(v) && v.toLowerCase() !== 'state';
}

let seq = 0;

/** Write JSON through a temp file in the same folder (the daemon's writeJsonAtomic). Throws when it cannot. */
export function writeJsonAtomic(file: string, value: unknown, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${seq++}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, mode === undefined ? undefined : { mode });
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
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

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

// ── links and the door ────────────────────────────────────────────────────────

/** A link without its tokens. */
export interface LinkInfo {
  deviceId: string;
  name: string;
  address: string;
  linkedAt: string;
}

/** What a call to another door needs. SERVER only: never sent to the browser. */
export interface LinkSecret {
  deviceId: string;
  name: string;
  address: string;
  tokenOut: string;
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

function linkRows(dataDir: string): Record<string, unknown>[] {
  const j = readJson(join(dataDir, LINKS_FILE));
  const list = isObject(j) && Array.isArray(j.links) ? j.links : [];
  return list.filter((l): l is Record<string, unknown> => isObject(l) && validDeviceId(l.deviceId));
}

/** The linked devices, tokens left out. */
export function readLinks(dataDir: string): LinkInfo[] {
  return linkRows(dataDir).map((l) => ({ deviceId: l.deviceId as string, name: str(l.name), address: str(l.address), linkedAt: str(l.linkedAt) }));
}

/** One link with the token this device presents at that door, or null when it is not linked. */
export function readLinkSecret(dataDir: string, deviceId: string): LinkSecret | null {
  const l = linkRows(dataDir).find((x) => x.deviceId === deviceId);
  if (!l || !str(l.address) || !str(l.tokenOut)) return null;
  return { deviceId, name: str(l.name) || deviceId, address: str(l.address), tokenOut: str(l.tokenOut) };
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

// ── the mirror ────────────────────────────────────────────────────────────────

export interface Hello {
  protocol: number;
  deviceId: string;
  name: string;
  version: string;
  schemaVersion: number;
}

export interface PeerStateFile {
  v: 1;
  deviceId: string;
  name: string;
  address: string;
  online: boolean;
  error: string | null;
  unlinked: boolean;
  seenAt: string | null;
  hello: Hello | null;
  forgotten?: true;
}

export interface PeerView {
  deviceId: string;
  /** Null when the device's folder has topics but no readable state. */
  state: PeerStateFile | null;
  topics: Record<string, TopicDocs>;
  /** The device as `DeviceDoc`, `lastSeenAt` from `seenAt` (see deviceDocFrom). */
  device: DeviceDoc | null;
  /** Calls waiting for it. */
  queue: QueuedEntry[];
}

export interface PeersFiles {
  links: LinkInfo[];
  door: DoorFile | null;
  peers: PeerView[];
}

/**
 * A linked device as `DeviceDoc`, from its state and its `device` topic doc (the
 * daemon's deviceDocFrom). `online` is believed only while `seenAt` is younger
 * than `onlineMaxAgeMs` (the daemon may have stopped). `lastSeenAt` is
 * `seenAt` (the door's heartbeat keeps it within ~20 s while online, so the
 * "stale after 5 min" test reads it right), now only while online without one.
 */
export function deviceDocFrom(state: PeerStateFile, doc: Doc | null | undefined, now: number, onlineMaxAgeMs = ONLINE_MAX_AGE_MS): DeviceDoc {
  const online = stateOnline(state, now, onlineMaxAgeMs);
  const lastSeenAt = state.seenAt ?? (online ? new Date(now).toISOString() : new Date(0).toISOString());
  const base = (doc ?? {}) as Partial<DeviceDoc>;
  const out: DeviceDoc = {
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
  };
  if (state.forgotten) out.forgotten = true;
  else delete out.forgotten;
  return out;
}

/** The daemon says it is online, and said so recently enough to believe it. */
export function stateOnline(state: PeerStateFile, now: number, maxAgeMs = ONLINE_MAX_AGE_MS): boolean {
  if (!state.online) return false;
  const seen = state.seenAt ? Date.parse(state.seenAt) : NaN;
  return Number.isNaN(seen) || now - seen <= maxAgeMs;
}

function readState(dir: string, id: string): PeerStateFile | null {
  const st = readJson(join(dir, 'state.json'));
  if (!isObject(st) || st.deviceId !== id) return null;
  return {
    v: 1,
    deviceId: id,
    name: str(st.name) || id,
    address: str(st.address),
    online: st.online === true,
    error: typeof st.error === 'string' ? st.error : null,
    unlinked: st.unlinked === true,
    seenAt: typeof st.seenAt === 'string' ? st.seenAt : null,
    hello: isObject(st.hello) ? (st.hello as unknown as Hello) : null,
    ...(st.forgotten === true ? { forgotten: true as const } : {}),
  };
}

/** One topic file's documents, or null when it is missing or not whole. */
export function readTopic(dataDir: string, deviceId: string, topic: string): TopicDocs | null {
  if (!validDeviceId(deviceId) || !validTopicName(topic)) return null;
  const t = readJson(join(peersDir(dataDir), deviceId, `${topic}.json`));
  if (!isObject(t) || !isObject(t.docs)) return null;
  const docs: TopicDocs = {};
  for (const [id, doc] of Object.entries(t.docs)) if (id !== '__proto__' && isObject(doc)) docs[id] = doc;
  return docs;
}

/** Everything the daemon keeps of the linked devices (forgotten ones too). */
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
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      continue; // a file named like a device, or removed while reading
    }
    const state = readState(dir, id);
    const topics: Record<string, TopicDocs> = {};
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const name = f.slice(0, -5);
      if (!validTopicName(name)) continue;
      const docs = readTopic(dataDir, id, name);
      if (docs) topics[name] = docs;
    }
    if (!state && !Object.keys(topics).length) continue;
    const doc = topics.device && Object.hasOwn(topics.device, id) ? topics.device[id] : null;
    peers.push({ deviceId: id, state, topics, device: state ? deviceDocFrom(state, doc, now) : null, queue: listQueue(outboxDir(dataDir), id) });
  }
  return { links: readLinks(dataDir), door: readDoor(dataDir), peers };
}

// ── the away queue ────────────────────────────────────────────────────────────

export interface QueuedCall {
  v: 1;
  id: string;
  op: string;
  args: Doc;
  createdAt: string;
  expiresAt: string | null;
}

export interface QueuedEntry extends QueuedCall {
  /** File name inside the device's folder. */
  file: string;
}

const QUEUE_NAME = /^(\d+)-(\d+)-(\d+)\.json$/;

/** File order: time, then the sequence number, then the process (the daemon's byName). */
function byName(a: string, b: string): number {
  const x = QUEUE_NAME.exec(a);
  const y = QUEUE_NAME.exec(b);
  if (x && y) return Number(x[1]) - Number(y[1]) || Number(x[3]) - Number(y[3]) || Number(x[2]) - Number(y[2]);
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseQueued(file: string, text: string): QueuedEntry | null {
  try {
    const j = JSON.parse(text) as Partial<QueuedCall> | null;
    if (!j || typeof j.op !== 'string' || !j.op || typeof j.id !== 'string') return null;
    return {
      v: 1,
      id: j.id,
      op: j.op,
      args: isObject(j.args) ? j.args : {},
      createdAt: typeof j.createdAt === 'string' ? j.createdAt : '',
      expiresAt: typeof j.expiresAt === 'string' ? j.expiresAt : null,
      file,
    };
  } catch {
    return null;
  }
}

/** The calls waiting for a device, in delivery order. Missing or unreadable files are skipped. */
export function listQueue(outboxRoot: string, deviceId: string): QueuedEntry[] {
  if (!validDeviceId(deviceId)) return [];
  const dir = join(outboxRoot, deviceId);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: QueuedEntry[] = [];
  for (const file of names.sort(byName)) {
    try {
      const e = parseQueued(file, readFileSync(join(dir, file), 'utf8'));
      if (e) out.push(e);
    } catch {
      /* delivered and deleted while listing */
    }
  }
  return out;
}

/** How long a call of this op may wait by default, or null for as long as it takes. */
export function ttlMs(op: string): number | null {
  return op === 'command.post' ? COMMAND_TTL_MS : null;
}

/**
 * Add a call for a device that is away, in exactly the daemon's format
 * (`<epoch-ms>-<pid>-<seq>.json`, written whole). Its daemon delivers it when
 * the device is back. `expiresAt` defaults by op.
 */
export function enqueueCall(
  dataDir: string,
  deviceId: string,
  call: { op: string; args?: Doc; id?: string; expiresAt?: string | null },
  now: number = Date.now(),
): QueuedEntry {
  if (!validDeviceId(deviceId)) throw new PeerError('bad_request', `not a device id: ${JSON.stringify(deviceId)}`, 400);
  const ttl = ttlMs(call.op);
  const n = seq++;
  const entry: QueuedCall = {
    v: 1,
    id: call.id ?? `${now}-${process.pid}-${n}`,
    op: call.op,
    args: call.args ?? {},
    createdAt: new Date(now).toISOString(),
    expiresAt: call.expiresAt !== undefined ? call.expiresAt : ttl === null ? null : new Date(now + ttl).toISOString(),
  };
  const file = `${now}-${process.pid}-${n}.json`;
  writeJsonAtomic(join(outboxDir(dataDir), deviceId, file), entry);
  return { ...entry, file };
}

// ── calling a door ────────────────────────────────────────────────────────────

/** A refusal with a code (the daemon's PeerError). `away`: the device did not answer. */
export class PeerError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'PeerError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Counts as away: no answer, or 503 `busy` (the master device is taking over the
 * notes and Briefing and takes no `person.write` until it is done; the daemon's
 * twin is src/lib/peer/protocol.ts). Either way the call waits in the queue.
 */
export function isAway(e: unknown): boolean {
  return e instanceof PeerError && (e.code === 'away' || (e.code === 'busy' && e.status === 503));
}

export type Fetch = typeof fetch;

async function refusalOf(res: Response): Promise<PeerError> {
  try {
    const body = (await res.json()) as { ok?: boolean; error?: { code?: unknown; message?: unknown } } | null;
    if (body && body.ok === false && body.error && typeof body.error.code === 'string') {
      return new PeerError(body.error.code, String(body.error.message ?? `the door answered ${res.status}`), res.status);
    }
  } catch {
    /* not a door's answer */
  }
  // Tailscale's own 502 to 504: the Mac is up but its daemon is not.
  if (res.status >= 502 && res.status <= 504) {
    return new PeerError('away', `no answer (the Mac is on the tailnet, but ks-flow's door is not: ${res.status})`, res.status);
  }
  return new PeerError('failed', `the door answered ${res.status}`, res.status);
}

function asAway(e: unknown): PeerError {
  if (e instanceof PeerError) return e;
  const msg = `${(e as { cause?: { message?: string } } | null)?.cause?.message ?? ''} ${(e as Error)?.message ?? ''}`;
  if (/redirect/i.test(msg)) return new PeerError('failed', 'the address answered with a redirect, which a door never does (it is not a ks-flow door, or it moved)', 502);
  const cause = (e as { cause?: { code?: string; message?: string } } | null)?.cause;
  const why = cause?.code ?? cause?.message ?? (e as Error)?.message ?? String(e);
  return new PeerError('away', `no answer (${why})`, 0);
}

/** One call to a linked device's door (the daemon's callDoor). Throws PeerError; `away` when it did not answer. */
export async function callDoor(
  link: LinkSecret,
  selfId: string,
  op: string,
  args: Doc = {},
  fetchImpl: Fetch = fetch,
  timeoutMs = CALL_TIMEOUT_MS,
  schema?: number,
): Promise<unknown> {
  try {
    const res = await fetchImpl(`${link.address}${DOOR_PREFIX}/call`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${link.tokenOut}`,
        'x-ks-device': selfId,
        ...(schema !== undefined ? { [SCHEMA_HEADER]: String(schema) } : {}),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ op, args }),
      // A door never redirects: a redirect is a failure, not "away".
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw await refusalOf(res);
    const body = (await res.json()) as { ok?: boolean; result?: unknown; error?: { code?: string; message?: string } } | null;
    if (!body || body.ok !== true) throw new PeerError(body?.error?.code ?? 'failed', body?.error?.message ?? 'the door gave no result', res.status);
    return body.result;
  } catch (e) {
    throw asAway(e);
  }
}

/**
 * This device's data format, as the daemon published it in version-status.json
 * (the board writes the same one: both run on this device). Undefined when the
 * daemon has not said yet; the call then goes without the header.
 */
export function readSchemaVersion(dataDir: string): number | undefined {
  const j = readJson(join(dataDir, VERSION_STATUS_FILE));
  return isObject(j) && typeof j.schemaVersion === 'number' && Number.isInteger(j.schemaVersion) && j.schemaVersion >= 0 ? j.schemaVersion : undefined;
}

// ── link requests (the daemon carries them out) ───────────────────────────────

export interface LinkResult {
  id: string;
  ok: boolean;
  code?: string;
  expiresAt?: string;
  link?: { deviceId: string; name: string };
  error?: string;
}

/**
 * Ask the daemon through link-request.json (it is the only writer of
 * links.json) and wait up to `waitMs` for its answer in link-result.json.
 * Null when it did not answer in time (the daemon is not running).
 */
export async function linkRequest(
  dataDir: string,
  req: { kind: 'offer' | 'accept' | 'unlink'; code?: string; deviceId?: string; forget?: boolean },
  waitMs = 5_000,
  pollMs = 100,
): Promise<LinkResult | null> {
  const id = `board-${Date.now()}-${process.pid}-${seq++}`;
  writeJsonAtomic(join(dataDir, LINK_REQUEST_FILE), { v: 1, id, ...req, at: new Date().toISOString() });
  const until = Date.now() + waitMs;
  for (;;) {
    const r = readJson(join(dataDir, LINK_RESULT_FILE));
    if (isObject(r) && r.id === id) {
      // An offer's answer holds the code: deleted as soon as it is read (the daemon wrote it with mode 0600).
      rmSync(join(dataDir, LINK_RESULT_FILE), { force: true });
      return r as unknown as LinkResult;
    }
    if (Date.now() >= until) return null;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

// ── board-settings.json (the shared settings and the master device) ───────────

/** The file as stored ({} when it is missing or not whole). */
export function readBoardSettings(dataDir: string): Record<string, unknown> {
  const j = readJson(join(dataDir, BOARD_SETTINGS_FILE));
  return isObject(j) ? j : {};
}

/** The device that holds the person-level data: the file's masterDeviceId, else this device (it is alone). */
export function masterDeviceIdOf(dataDir: string, self: string): string {
  const m = readBoardSettings(dataDir).masterDeviceId;
  return typeof m === 'string' && m ? m : self;
}

/**
 * Make a device the master: masterDeviceId with a new `masterAt` stamp, the rest
 * of the file kept. The daemon shares it over the links; the newer masterAt wins.
 */
export function writeMasterDevice(dataDir: string, deviceId: string, now: number = Date.now()): Record<string, unknown> {
  const next = { ...readBoardSettings(dataDir), masterDeviceId: deviceId, masterAt: new Date(now).toISOString() };
  writeJsonAtomic(join(dataDir, BOARD_SETTINGS_FILE), next);
  return next;
}

/** Modification time and size of a file, for change checks ('' when it is missing). */
export function fileStamp(file: string): string {
  try {
    const s = statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '';
  }
}
