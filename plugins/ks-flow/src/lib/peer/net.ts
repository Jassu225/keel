// lib/peer/net.ts — PeerNet: the one object the daemon holds for links between
// devices (docs/ks-flow-links-spec.md section 5).
//
// It owns the links file, the link offers, this device's topics, the door
// (other devices reach it), one follower per linked device (this device reaches
// theirs), the mirror (their last copy, on disk) and the queue of calls waiting
// for a device that is away. It is built from plain options (data folder, who
// this device is, the table of operations, `fetch`, timings), so a test runs
// two of them in one process with `http://127.0.0.1:<port>` addresses and no
// Tailscale.
//
// Linking is asked through a file, because the daemon is the only writer of
// links.json and holds the open offers in memory: the CLI writes
// `link-request.json` { v: 1, id, kind: 'offer' | 'accept' | 'unlink', code?,
// deviceId?, forget?, at } and reads `link-result.json` { id, ok, code?,
// expiresAt?, link?: { deviceId, name }, error? }. (`forget` and the ISO
// `expiresAt` are additions to the spec's sketch.) The daemon looks at the
// request on a short poll and whenever `checkRequests()` is called (its file
// watcher can call it); nothing else is watched.
//
// The board and the CLIs also add call files to `peer-outbox/<deviceId>/` (a
// call for a device that is online queues behind the calls already waiting).
// `checkQueues()` sends what waits for every linked device that is online; the
// same poll calls it, and the daemon's watcher can.
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DeviceDoc } from '../db/types.js';
import { compareSemver } from '../versioning.js';
import { AwayQueue, FUTURE_RETRY_MS, NEEDS_UPDATE_RETRY_MS, type QueuedEntry, futureAnswer, isBadRequestRefusal, isHeldRefusal, isUpdateRefusal } from './away-queue.js';
import { type Fetch, Follower, type PeerState, RETRY_MS, callDoor, helloDoor, pairWith } from './client.js';
import { type CallMeta, type Door, createDoor } from './door.js';
import {
  DEFAULT_DOOR_PORT,
  DEFAULT_TAILNET_PORT,
  DOOR_FILE,
  LINKS_FILE,
  LINK_REQUEST_FILE,
  LINK_RESULT_FILE,
  outboxDir,
  peersDir,
  writeJsonAtomic,
} from './layout.js';
import { type Link, Links, Offers, encodeLinkCode } from './links.js';
import { PeerMirror, type PeerStateFile, deviceDocFrom } from './mirror.js';
import { type Doc, type Hello, PROTOCOL, PeerError, type Patch, type Snapshot, type TopicDocs, isAway, validDeviceId } from './protocol.js';
import { Topics } from './topics.js';

/** An operation of the daemon's fixed table. `from` is the linked device that called. Throw a PeerError to refuse. */
export type OpHandler = (from: Link, args: Doc) => Promise<unknown> | unknown;

export interface PeerNetOptions {
  /** The ks-flow data folder: links.json, door.json, peers/, peer-outbox/ and the link request files live here. */
  dataDir: string;
  /** Who this device is, as another device sees it (its `hello`). */
  self: () => Omit<Hello, 'protocol'>;
  /** The fixed table of operations other devices may call. Anything else answers `unknown_op`. */
  ops: Record<string, OpHandler>;
  /** The address other devices reach this door at, or null when there is none (no Tailscale yet). */
  address: () => string | null;
  /** In words for a person: why `address()` is null. Used in the refusal of `offer`/`accept`. */
  addressProblem?: () => string | null;
  doorPort?: number;
  /** Where the door listens. Always 127.0.0.1 outside a test. */
  doorHost?: string;
  tailnetPort?: number;
  /** Ops that change nothing: a device on an older data format may still call them. */
  readOnlyOps?: string[];
  fetch?: Fetch;
  log?: (msg: string) => void;
  now?: () => number;
  retryMs?: number[];
  idleMs?: number;
  /** How long a follower's connect may take to answer (default CONNECT_MS, 10 s). */
  connectMs?: number;
  /** How long a flush that stopped for `needs_update` waits before it is tried again (default NEEDS_UPDATE_RETRY_MS, 60 s). */
  needsUpdateRetryMs?: number;
  heartbeatMs?: number;
  callTimeoutMs?: number;
  /** How often a mirror file may be rewritten (default two seconds). */
  writeEveryMs?: number;
  /** How often `link-request.json` is looked at (default one second); 0 = only when `checkRequests()` is called. */
  pollMs?: number;
  /** Smaller request bodies for the door (tests). */
  bodyMax?: number;
  /** Called after a link request was carried out (answered): the daemon looks at what the link set now needs (e.g. turns the tailnet mapping off after the last unlink). */
  afterRequest?: (req: LinkRequest) => void;
  /**
   * Awaited before an `offer` or `accept` request is carried out: the daemon
   * publishes its door here (a device that never links is never published), so
   * the address exists when the request asks for it. A throw refuses the request.
   */
  beforeRequest?: (req: LinkRequest) => Promise<void> | void;
  /**
   * A linked device answered `not_master` to a waiting `person.write` (the master
   * changed): the call stays queued and the flush tries again after the retry
   * delay; the daemon looks at who the master is and moves or applies the call
   * (lib/peer/person-queue.ts).
   */
  onNotMaster?: (deviceId: string) => void;
  /**
   * The master answered a `person.write` this device sent (from the queue, or a call made with `call`): `args` as sent,
   * `answer` as the door gave it (`{ ok, applied, reason? }`). The daemon reports a change the master did not apply
   * (docs/ks-flow-links-spec.md section 35, E).
   */
  onPersonAnswer?: (deviceId: string, args: Doc, answer: unknown) => void;
  /** A device's waiting calls were just sent (or held), or a call was queued for `future`: the daemon looks at what still waits. */
  onQueueSettled?: (deviceId: string) => void;
}

export interface LinkRequest {
  v: 1;
  id: string;
  kind: 'offer' | 'accept' | 'unlink';
  code?: string;
  deviceId?: string;
  forget?: boolean;
  at: string;
}

export interface LinkResult {
  id: string;
  ok: boolean;
  code?: string;
  expiresAt?: string;
  link?: { deviceId: string; name: string };
  error?: string;
}

interface Events {
  change: (deviceId: string, topic: string) => void;
  state: (deviceId: string, state: PeerStateFile) => void;
  /** A hello this device made: how far the other door's clock is from this one (ms, theirs minus ours), at the middle of the call. Not emitted for a door that sends no time. */
  clock: (deviceId: string, skewMs: number) => void;
}

/** A request older than this is not carried out: the person who typed it is gone. */
const REQUEST_MAX_AGE_MS = 2 * 60_000;
/** Ops that change nothing by default (spec section 4: a device on an older data format may still call these). */
const READ_ONLY = ['ping', 'person.get', 'person.export'];

export class PeerNet {
  /** This device's own topics: the daemon writes into it, the door hands it out. */
  readonly topics = new Topics();
  private links: Links;
  private offers: Offers;
  private mirror: PeerMirror;
  private queue: AwayQueue;
  private door: Door;
  private followers = new Map<string, Follower>();
  private flushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Devices that answered a `person.write` of this device `bad_request` while older than this build, with the version they run (null: not known). See `oldMasters`. */
  private oldMasterSeen = new Map<string, string | null>();
  private listeners: { [K in keyof Events]: Set<Events[K]> } = { change: new Set(), state: new Set(), clock: new Set() };
  private started = false;
  private poll: ReturnType<typeof setInterval> | null = null;
  private checking = false;
  private lastRequestId = '';
  private doorInfo: { tailnetPort: number; published: boolean; error: string | null };
  /** The door listens. */
  private doorOpen = false;
  /** Why it does not (port taken, listen error), in words for a person; null while it listens or was not tried. */
  private doorOpenError: string | null = null;
  private fetchImpl: Fetch;
  private now: () => number;

  constructor(private opts: PeerNetOptions) {
    this.now = opts.now ?? Date.now;
    this.fetchImpl = opts.fetch ?? fetch;
    this.doorInfo = { tailnetPort: opts.tailnetPort ?? DEFAULT_TAILNET_PORT, published: false, error: null };
    this.links = new Links(join(opts.dataDir, LINKS_FILE));
    this.offers = new Offers(this.now);
    this.mirror = new PeerMirror({ dir: peersDir(opts.dataDir), writeEveryMs: opts.writeEveryMs, now: this.now, log: opts.log });
    this.queue = new AwayQueue({ dir: outboxDir(opts.dataDir), now: this.now, log: opts.log, keepBadRequest: (id) => this.olderThanThis(id).older });
    this.door = createDoor({
      self: () => this.opts.self(),
      protocol: PROTOCOL,
      links: this.links,
      offers: this.offers,
      topics: this.topics,
      call: (from, op, args, meta) => this.serve(from, op, args, meta),
      address: () => this.opts.address(),
      seen: (id) => this.seen(id),
      linked: (link) => this.linked(link),
      log: (m) => this.log(m),
      now: this.now,
      heartbeatMs: opts.heartbeatMs,
      bodyMax: opts.bodyMax,
    });
  }

  private log(msg: string): void {
    this.opts.log?.(msg);
  }

  private selfId(): string {
    return this.opts.self().deviceId;
  }

  /** The port the door listens on (0 before `start`, and while it could not open). */
  get port(): number {
    return this.door.port();
  }

  /** The door listens on 127.0.0.1. */
  get isDoorOpen(): boolean {
    return this.doorOpen;
  }

  /** Why the door could not open (null while it listens, and before the first try). */
  get doorError(): string | null {
    return this.doorOpenError;
  }

  /** A code this device offered is still open (a link may be made with it). */
  hasOpenOffer(): boolean {
    return this.offers.pending();
  }

  // --- life -------------------------------------------------------------

  /**
   * Load the last copies, open the door, follow every linked device, serve link
   * requests. A door that cannot open (its port is taken) does not stop the
   * rest: `doorError` says why, door.json says it, link requests that need the
   * door are answered with it, and `openDoor()` tries again.
   */
  async start(): Promise<void> {
    if (this.started) return;
    mkdirSync(this.opts.dataDir, { recursive: true });
    this.mirror.load();
    // A copy of a device that is neither linked nor forgotten is a leftover (an unlink that did not finish).
    for (const id of this.mirror.ids()) if (!this.links.get(id) && !this.mirror.state(id)?.forgotten) this.mirror.remove(id);
    this.started = true;
    await this.openDoor();
    for (const link of this.links.list()) this.attach(link, false);
    const every = this.opts.pollMs ?? 1_000;
    if (every > 0) {
      this.poll = setInterval(() => {
        this.checkRequests();
        this.checkQueues();
      }, every);
      this.poll.unref?.();
    }
    this.checkRequests();
  }

  /** Open the door if it is not open: true when it listens. Never throws; a failure is `doorError` and door.json. */
  async openDoor(): Promise<boolean> {
    if (this.doorOpen) return true;
    const port = this.opts.doorPort ?? DEFAULT_DOOR_PORT;
    try {
      await this.door.listen(port, this.opts.doorHost ?? '127.0.0.1');
      this.doorOpen = true;
      this.doorOpenError = null;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      const why = code === 'EADDRINUSE' ? 'the port is taken by another program' : (e as Error)?.message ?? String(e);
      this.doorOpenError = `the door could not open on port ${port}: ${why}`;
    }
    if (this.started) this.writeDoorFile();
    return this.doorOpen;
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.doorOpen = false;
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    for (const f of this.followers.values()) f.stop();
    this.followers.clear();
    for (const id of [...this.flushTimers.keys()]) this.stopFlushTimer(id);
    await this.door.close();
    this.mirror.flush();
  }

  // --- reading ----------------------------------------------------------

  /** This device's record, then every linked device's (forgotten ones marked). */
  devices(): DeviceDoc[] {
    const self = this.opts.self();
    const own = this.topics.get('device', self.deviceId);
    const me = deviceDocFrom(
      { v: 1, deviceId: self.deviceId, name: self.name, address: this.opts.address() ?? '', online: true, error: null, unlinked: false, seenAt: null, hello: { protocol: PROTOCOL, ...self } },
      own,
      this.now(),
    );
    return [me, ...this.mirror.devices()];
  }

  /** One device's documents in a topic: this device's own topics for its own id, else its last copy. */
  docs(deviceId: string, topic: string): TopicDocs {
    return deviceId === this.selfId() ? this.topics.docs(topic) : this.mirror.docs(deviceId, topic);
  }

  /**
   * Every linked device's documents in a topic. This device's own are not in it
   * (read them from `topics`), unless `includeSelf`. Forgotten devices' last
   * copies are in it: the caller decides what that means.
   */
  all(topic: string, o: { includeSelf?: boolean } = {}): { deviceId: string; id: string; doc: Doc }[] {
    const out: { deviceId: string; id: string; doc: Doc }[] = [];
    const add = (deviceId: string, docs: TopicDocs): void => {
      for (const [id, doc] of Object.entries(docs)) out.push({ deviceId, id, doc });
    };
    if (o.includeSelf) add(this.selfId(), this.topics.docs(topic));
    for (const id of this.mirror.ids()) add(id, this.mirror.docs(id, topic));
    return out;
  }

  /** The state of a linked device (online, why not, last seen), or undefined. */
  peerState(deviceId: string): PeerStateFile | undefined {
    return this.mirror.state(deviceId);
  }

  linkList(): { deviceId: string; name: string; address: string; linkedAt: string }[] {
    return this.links.list().map((l) => ({ deviceId: l.deviceId, name: l.name, address: l.address, linkedAt: l.linkedAt }));
  }

  /** The calls waiting for a device. */
  queued(deviceId: string): QueuedEntry[] {
    return this.queue.list(deviceId);
  }

  on<K extends keyof Events>(event: K, fn: Events[K]): () => void {
    this.listeners[event].add(fn);
    return () => this.listeners[event].delete(fn);
  }

  private emit<K extends keyof Events>(event: K, ...args: Parameters<Events[K]>): void {
    for (const fn of this.listeners[event]) {
      try {
        (fn as (...a: unknown[]) => void)(...args);
      } catch (e) {
        this.log(`peer: a ${event} listener failed: ${(e as Error)?.message ?? e}`);
      }
    }
  }

  // --- the door's file ----------------------------------------------------

  /** Say how the door is published (the Tailscale layer calls this), and rewrite door.json with the address as it is now. */
  updateDoor(info: { tailnetPort?: number; published?: boolean; error?: string | null } = {}): void {
    this.doorInfo = {
      tailnetPort: info.tailnetPort ?? this.doorInfo.tailnetPort,
      published: info.published ?? this.doorInfo.published,
      error: info.error !== undefined ? info.error : this.doorInfo.error,
    };
    if (this.started) this.writeDoorFile();
  }

  private writeDoorFile(): void {
    try {
      writeJsonAtomic(join(this.opts.dataDir, DOOR_FILE), {
        v: 1,
        port: this.port,
        tailnetPort: this.doorInfo.tailnetPort,
        address: this.doorOpen ? this.opts.address() : null,
        published: this.doorOpen && this.doorInfo.published,
        error: this.doorOpenError ?? this.doorInfo.error,
        updatedAt: new Date(this.now()).toISOString(),
      });
    } catch (e) {
      this.log(`peer: could not write ${DOOR_FILE}: ${(e as Error)?.message ?? e}`);
    }
  }

  // --- what other devices ask of this one -----------------------------------

  /** The caller's data format: what it sent with the call, else its device record, else its last hello; undefined when none is known. */
  private callerSchema(from: Link, meta: CallMeta): number | undefined {
    if (meta.schema !== undefined) return meta.schema;
    const doc = this.mirror.docs(from.deviceId, 'device')[from.deviceId];
    if (doc && typeof doc.schemaVersion === 'number') return doc.schemaVersion;
    return this.mirror.state(from.deviceId)?.hello?.schemaVersion;
  }

  /** The op table behind the door: unknown ops, and changes from a device on an older data format, are refused here. */
  private async serve(from: Link, op: string, args: Doc, meta: CallMeta = {}): Promise<unknown> {
    const handler = Object.hasOwn(this.opts.ops, op) ? this.opts.ops[op] : undefined;
    if (!handler) throw new PeerError('unknown_op', `this device does not know the call ${JSON.stringify(op)}: it runs an older ks-flow`, 404);
    if (!(this.opts.readOnlyOps ?? READ_ONLY).includes(op)) {
      const theirs = this.callerSchema(from, meta);
      const mine = this.opts.self().schemaVersion;
      if (theirs === undefined) {
        // Nothing says which format the caller writes (an older ks-flow sends no x-ks-schema): a change waits until something does.
        throw new PeerError('needs_update', `${from.name}'s data format is not known here yet, so this device takes no change from it: update ks-flow there, or try again in a minute`, 409);
      }
      if (theirs < mine) {
        throw new PeerError('needs_update', `${from.name} writes an older data format (${theirs}, this device ${mine}): update ks-flow there`, 409);
      }
    }
    return handler(from, args);
  }

  /** A linked device called or connected: it is awake. */
  private seen(deviceId: string): void {
    this.mirror.touch(deviceId);
    this.followers.get(deviceId)?.kick();
  }

  /** A device linked itself through this door. */
  private linked(link: Link): void {
    this.door.drop(link.deviceId);
    this.attach(link, true);
    this.emit('state', link.deviceId, this.mirror.state(link.deviceId) as PeerStateFile);
  }

  // --- following ------------------------------------------------------------

  /** Keep a copy of a linked device and follow it (once started). */
  private attach(link: Link, restart: boolean): void {
    const id = link.deviceId;
    this.mirror.ensure(id, { name: link.name, address: link.address });
    const old = this.followers.get(id);
    if (old && !restart) return;
    old?.stop();
    if (!this.started) return;
    const follower = new Follower({
      selfId: () => this.selfId(),
      link: () => this.links.get(id),
      onSnapshot: (s: Snapshot) => {
        for (const topic of this.mirror.applySnapshot(id, s)) this.emit('change', id, topic);
      },
      onPatch: (p: Patch) => {
        if (this.mirror.applyPatch(id, p)) this.emit('change', id, p.topic);
      },
      onState: (s) => this.followerState(id, s),
      onActivity: () => this.mirror.touch(id),
      log: (m) => this.log(m),
      fetch: this.fetchImpl,
      retryMs: this.opts.retryMs,
      idleMs: this.opts.idleMs,
      connectMs: this.opts.connectMs,
    });
    this.followers.set(id, follower);
    follower.start();
  }

  private followerState(id: string, s: PeerState): void {
    if (!this.mirror.has(id)) return;
    const changed = this.mirror.setState(id, { online: s.online, error: s.error, unlinked: s.unlinked });
    if (changed) this.emit('state', id, this.mirror.state(id) as PeerStateFile);
    if (s.online) void this.afterOnline(id);
  }

  /** A follower came online: learn who it is (its version and data format), then send what waited for it. */
  private async afterOnline(id: string): Promise<void> {
    const link = this.links.get(id);
    if (!link) return;
    try {
      const t0 = this.now();
      const { now: doorNow, ...hello } = await helloDoor(link.address, this.fetchImpl, this.opts.callTimeoutMs);
      const t1 = this.now();
      if (!this.links.get(id)) return; // unlinked while the hello was on its way
      if (hello.deviceId === id) {
        if (hello.name && hello.name !== link.name) this.links.update(id, { name: hello.name });
        this.mirror.ensure(id, { name: hello.name || link.name, address: link.address });
        if (this.mirror.setState(id, { hello })) this.emit('state', id, this.mirror.state(id) as PeerStateFile);
        // The two clocks: the door's time against the middle of the call on this Mac's clock (an older door sends none).
        const theirs = typeof doorNow === 'string' ? Date.parse(doorNow) : NaN;
        if (Number.isFinite(theirs)) this.emit('clock', id, theirs - Math.round((t0 + t1) / 2));
      } else {
        this.log(`peer: ${link.address} now answers as ${hello.deviceId}, not ${id} (${link.name})`);
      }
    } catch {
      /* the stream is up; the hello is a nicety */
    }
    await this.flushQueue(id);
  }

  /**
   * Send what waits in `peer-outbox/` for every linked device that is online.
   * A call file the board or a CLI added while the device was online would
   * otherwise wait for the next time its follower comes online. A device that
   * already has a retry planned (its last flush stopped) is left to it. Safe to
   * call at any time and as often as wanted: a flush that runs is joined.
   */
  checkQueues(): void {
    if (!this.started) return;
    for (const id of this.queue.devices()) {
      if (!this.links.get(id) || !this.mirror.state(id)?.online || this.flushTimers.has(id)) continue;
      void this.flushQueue(id);
    }
  }

  private async flushQueue(id: string): Promise<void> {
    let stopped: string | null = null;
    try {
      const r = await this.queue.flush(id, async (c) => {
        const link = this.links.get(id);
        if (!link) throw new PeerError('not_linked', 'unlinked while its calls waited', 404);
        const answer = await callDoor(link, this.selfId(), c.op, c.args, this.fetchImpl, this.opts.callTimeoutMs, this.opts.self().schemaVersion);
        if (c.op === 'person.write') this.personAnswer(id, c.args, answer);
        return answer;
      });
      stopped = r.stopped;
    } catch (e) {
      this.log(`peer: flushing the calls for ${id} failed: ${(e as Error)?.message ?? e}`);
    }
    if (stopped === 'bad_request') this.oldMasterSeen.set(id, this.olderThanThis(id).version);
    this.queueSettled(id);
    if (stopped === 'not_master') this.notMaster(id);
    if (stopped) this.retryFlushSoon(id, stopped === 'needs_update' || stopped === 'bad_request' ? (this.opts.needsUpdateRetryMs ?? NEEDS_UPDATE_RETRY_MS) : undefined);
  }

  private personAnswer(id: string, args: Doc, answer: unknown): void {
    try {
      this.opts.onPersonAnswer?.(id, args, answer);
    } catch (e) {
      this.log(`peer: the person.write answer handler failed: ${(e as Error)?.message ?? e}`);
    }
  }

  private queueSettled(id: string): void {
    try {
      this.opts.onQueueSettled?.(id);
    } catch (e) {
      this.log(`peer: the queue handler failed: ${(e as Error)?.message ?? e}`);
    }
  }

  private notMaster(id: string): void {
    try {
      this.opts.onNotMaster?.(id);
    } catch (e) {
      this.log(`peer: the not_master handler failed: ${(e as Error)?.message ?? e}`);
    }
  }

  /**
   * Whether a linked device runs an older build than this one (by its last hello), and the version it runs (null: not
   * known). A device whose build is not known counts as older: a `bad_request` from it is not taken as final.
   */
  private olderThanThis(id: string): { older: boolean; version: string | null } {
    const raw = this.mirror.state(id)?.hello?.version;
    const version = typeof raw === 'string' && raw ? raw : null;
    return { older: version === null || compareSemver(version, this.opts.self().version) < 0, version };
  }

  /**
   * The devices that answered a `person.write` waiting in this device's queue `bad_request` while running an older
   * build (the same data format, so no `needs_update`): the call stays queued until they are updated (section 37, M3).
   * Only while some `person.write` still waits for the device; the daemon keeps one quiet problem for each.
   */
  oldMasters(): Array<{ deviceId: string; version: string | null }> {
    for (const id of [...this.oldMasterSeen.keys()]) {
      if (!this.links.get(id) || !this.queue.list(id).some((c) => c.op === 'person.write')) this.oldMasterSeen.delete(id);
    }
    return [...this.oldMasterSeen].map(([deviceId, version]) => ({ deviceId, version }));
  }

  /** How many waiting `person.write` calls the master dropped for `future` and that wait for their time. */
  heldForFuture(): number {
    return this.queue.heldForFuture();
  }

  /** Send what waits for a device now, when it is online and no retry is planned for it (calls were just added to its folder). */
  kick(deviceId: string): void {
    if (!this.started || !this.links.get(deviceId) || !this.mirror.state(deviceId)?.online || this.flushTimers.has(deviceId)) return;
    void this.flushQueue(deviceId);
  }

  /**
   * A flush that stopped, or a call that timed out, while the device still looks online
   * (a busy Mac answers late) would otherwise wait for the next time it comes online.
   * Try again soon; a device that is offline is flushed when its follower says it is back.
   */
  private retryFlushSoon(id: string, waitMs?: number): void {
    if (!this.started || !this.links.get(id) || !this.mirror.state(id)?.online || this.flushTimers.has(id)) return;
    const t = setTimeout(() => {
      this.flushTimers.delete(id);
      void this.flushQueue(id);
    }, waitMs ?? this.opts.retryMs?.[0] ?? RETRY_MS[0]);
    t.unref?.();
    this.flushTimers.set(id, t);
  }

  private stopFlushTimer(id: string): void {
    clearTimeout(this.flushTimers.get(id));
    this.flushTimers.delete(id);
  }

  // --- calling ----------------------------------------------------------------

  /**
   * Call an op on a linked device. With `queue`, a device that is away (or has
   * calls still waiting, so order is kept) gets the call from the queue later and
   * this resolves `{ queued: true }`. Without it, "away" throws.
   */
  async call(deviceId: string, op: string, args: Doc = {}, o: { queue?: boolean } = {}): Promise<unknown> {
    const link = this.links.get(deviceId);
    if (!link) throw new PeerError('not_linked', `this device is not linked with ${deviceId}`, 404);
    const enqueue = (): { queued: true } => {
      this.queue.enqueue(deviceId, { op, args });
      return { queued: true };
    };
    if (o.queue && this.queue.list(deviceId).length) {
      const r = enqueue();
      if (this.mirror.state(deviceId)?.online) void this.flushQueue(deviceId);
      return r;
    }
    try {
      const result = await callDoor(link, this.selfId(), op, args, this.fetchImpl, this.opts.callTimeoutMs, this.opts.self().schemaVersion);
      this.mirror.touch(deviceId);
      if (op === 'person.write') this.personAnswer(deviceId, args, result);
      if (o.queue && futureAnswer(op, result)) {
        // The master dropped the write for a time ahead of its clock (the clocks of the two Macs disagree): it waits in the
        // queue, like the board's, and is sent again after FUTURE_RETRY_MS; later changes of the same row wait behind it.
        this.queue.enqueue(deviceId, { op, args, notBefore: new Date(this.now() + FUTURE_RETRY_MS).toISOString() });
        this.queueSettled(deviceId);
        return { queued: true };
      }
      return result;
    } catch (e) {
      if (o.queue && isAway(e)) {
        const queued = enqueue();
        this.retryFlushSoon(deviceId);
        return queued;
      }
      if (o.queue && isUpdateRefusal(e)) {
        // This device writes an older data format than the receiver wants: the change waits for the update (section 36, M4).
        const queued = enqueue();
        this.retryFlushSoon(deviceId, this.opts.needsUpdateRetryMs ?? NEEDS_UPDATE_RETRY_MS);
        return queued;
      }
      if (o.queue && isBadRequestRefusal(op, e) && this.olderThanThis(deviceId).older) {
        // The master is an older build that does not know what this device writes: the change waits for its update (section 37, M3).
        const queued = enqueue();
        this.oldMasterSeen.set(deviceId, this.olderThanThis(deviceId).version);
        this.queueSettled(deviceId);
        this.retryFlushSoon(deviceId, this.opts.needsUpdateRetryMs ?? NEEDS_UPDATE_RETRY_MS);
        return queued;
      }
      if (o.queue && isHeldRefusal(op, e)) {
        // A note for a device that is not the master (any more) is never refused for good: it waits, and the master is looked at again.
        const queued = enqueue();
        this.notMaster(deviceId);
        this.retryFlushSoon(deviceId);
        return queued;
      }
      throw e;
    }
  }

  // --- linking ----------------------------------------------------------------

  private noAddress(): PeerError {
    const why = this.opts.addressProblem?.();
    return new PeerError('no_address', `this device has no address the other one can reach${why ? `: ${why}` : ''}`, 409);
  }

  /** A code to type on the other device: valid ten minutes, once. */
  offer(): { code: string; expiresAt: number } {
    const address = this.opts.address();
    if (!address) throw this.noAddress();
    const { secret, expiresAt } = this.offers.create();
    return { code: encodeLinkCode({ address, secret }), expiresAt };
  }

  /** Link with the device that offered `code`. */
  async accept(code: string): Promise<Link> {
    const address = this.opts.address();
    if (!address) throw this.noAddress();
    const self = this.opts.self();
    const link = await pairWith(code, { deviceId: self.deviceId, name: self.name, address }, this.fetchImpl);
    this.links.upsert(link);
    this.attach(link, true);
    this.emit('state', link.deviceId, this.mirror.state(link.deviceId) as PeerStateFile);
    return link;
  }

  /** Stop following a device and forget its link. With `forget` its last copy stays, marked `forgotten`; without, it is deleted. Calls waiting for it are dropped, except waiting `person.write` calls. */
  unlink(deviceId: string, o: { forget?: boolean } = {}): boolean {
    const had = this.links.remove(deviceId);
    this.followers.get(deviceId)?.stop();
    this.followers.delete(deviceId);
    this.door.drop(deviceId);
    this.stopFlushTimer(deviceId);
    this.oldMasterSeen.delete(deviceId);
    // Waiting person-level writes are a person's notes: they stay for the device that is the master when this is looked at (person-queue.ts).
    this.queue.clear(deviceId, (c) => c.op === 'person.write');
    if (this.mirror.has(deviceId)) {
      const topics = this.mirror.topicNames(deviceId);
      if (o.forget) this.mirror.forget(deviceId);
      else this.mirror.remove(deviceId);
      this.emit('state', deviceId, this.mirror.state(deviceId) ?? ({ v: 1, deviceId, name: '', address: '', online: false, error: null, unlinked: false, seenAt: null, hello: null } as PeerStateFile));
      if (!o.forget) for (const t of topics) this.emit('change', deviceId, t);
    }
    return had;
  }

  // --- the CLI asks through a file ----------------------------------------------

  /** Look at link-request.json once; carry it out when it is new. Safe to call at any time and as often as wanted. */
  checkRequests(): void {
    if (this.checking || !this.started) return;
    const file = join(this.opts.dataDir, LINK_REQUEST_FILE);
    if (!existsSync(file)) return;
    let req: LinkRequest;
    try {
      req = JSON.parse(readFileSync(file, 'utf8')) as LinkRequest;
    } catch {
      return; // being written (it is renamed into place whole, so this is not a half file) or not ours
    }
    if (!req || typeof req.id !== 'string' || !req.id || req.id === this.lastRequestId) return;
    this.lastRequestId = req.id;
    this.checking = true;
    rmSync(file, { force: true });
    void this.carryOut(req)
      .then((r) => {
        this.answer(r);
        try {
          this.opts.afterRequest?.(req);
        } catch (e) {
          this.log(`peer: after a ${req.kind} request: ${(e as Error)?.message ?? e}`);
        }
      })
      .finally(() => {
        this.checking = false;
      });
  }

  private answer(r: LinkResult): void {
    try {
      // An offer's answer holds the code: only this user may read it (the CLI and the board delete it once they have read it).
      writeJsonAtomic(join(this.opts.dataDir, LINK_RESULT_FILE), r, 0o600);
    } catch (e) {
      this.log(`peer: could not write ${LINK_RESULT_FILE}: ${(e as Error)?.message ?? e}`);
    }
  }

  private async carryOut(req: LinkRequest): Promise<LinkResult> {
    const fail = (e: unknown): LinkResult => ({ id: req.id, ok: false, error: e instanceof PeerError ? e.message : `failed: ${(e as Error)?.message ?? e}` });
    const age = this.now() - Date.parse(req.at);
    if (Number.isFinite(age) && age > REQUEST_MAX_AGE_MS) return fail(new PeerError('stale', 'the request is older than two minutes and was not carried out', 400));
    try {
      if (req.kind === 'offer' || req.kind === 'accept') {
        // The door is what the other device calls: with it closed there is nothing to link. Try to open it once more, then say why not.
        if (!(await this.openDoor())) throw new PeerError('door_closed', `${this.doorOpenError ?? 'the door is not open'}. Free the port or restart ks-flow (ks-flow restart), then try again.`, 409);
        await this.opts.beforeRequest?.(req);
      }
      if (req.kind === 'offer') {
        const o = this.offer();
        return { id: req.id, ok: true, code: o.code, expiresAt: new Date(o.expiresAt).toISOString() };
      }
      if (req.kind === 'accept') {
        if (typeof req.code !== 'string') throw new PeerError('bad_request', 'accept needs a code', 400);
        const link = await this.accept(req.code);
        return { id: req.id, ok: true, link: { deviceId: link.deviceId, name: link.name } };
      }
      if (req.kind === 'unlink') {
        if (!validDeviceId(req.deviceId)) throw new PeerError('bad_request', 'unlink needs a device id', 400);
        if (!this.unlink(req.deviceId, { forget: req.forget === true })) throw new PeerError('not_linked', `this device is not linked with ${req.deviceId}`, 404);
        return { id: req.id, ok: true, link: { deviceId: req.deviceId, name: '' } };
      }
      throw new PeerError('bad_request', `unknown request ${JSON.stringify(req.kind)}`, 400);
    } catch (e) {
      return fail(e);
    }
  }
}
