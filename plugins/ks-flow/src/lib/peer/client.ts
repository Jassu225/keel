// lib/peer/client.ts — this device's side of a link: follow another device's
// door, and call it.
//
// follow: one open stream per linked device (GET /events). The first event is
// that device's whole snapshot; every later one is a change. When the stream
// breaks (the other Mac sleeps, leaves the tailnet, restarts its daemon) the
// client waits and connects again, slower each time, up to five minutes. A
// device that calls OUR door is plainly awake, so the daemon then calls
// `kick()` and the wait ends at once: a Mac that wakes up is followed again
// within seconds, without either side polling.
//
// A stream that sends nothing for a minute (the door sends a comment line
// every 20 s) is taken for dead and reopened: a sleeping Mac leaves its
// connections half open.
import { SCHEMA_VERSION } from '../versioning.js';
import { type Link, decodeLinkCode, newToken } from './links.js';
import { type CallResponse, DOOR_PREFIX, type Doc, type Hello, type PairRequest, type PairResponse, type Patch, PeerError, type Snapshot, validDeviceId } from './protocol.js';
import { cleanPatch, cleanSnapshot } from './topics.js';

export type Fetch = typeof fetch;

/** How long to wait before each new attempt; the last value repeats. */
export const RETRY_MS = [3_000, 10_000, 30_000, 60_000, 120_000, 300_000];
/** Each wait is its base value times a random factor in [1 - JITTER, 1 + JITTER). */
export const RETRY_JITTER = 0.2;
export const IDLE_MS = 60_000;

/** The fetch that opens a stream gets this long to answer (then the connect has failed and the backoff goes on). */
export const CONNECT_MS = 10_000;
export const CALL_TIMEOUT_MS = 8_000;

export interface PeerState {
  online: boolean;
  /** Why it is not online, in a few words; null while it is, and before the first attempt. */
  error: string | null;
  /** The other side answered that this device is not linked there (it was unlinked). */
  unlinked: boolean;
}

/** `ms` with the retry jitter applied; `random` returns a number in [0, 1). */
export function jitterMs(ms: number, random: () => number = Math.random): number {
  return ms * (1 - RETRY_JITTER + 2 * RETRY_JITTER * random());
}

/**
 * The header every call carries: the data format this device writes. The door
 * uses it to refuse changes from a device on an older format, also right after
 * linking, when it has seen no hello or device record of the caller yet.
 */
export const SCHEMA_HEADER = 'x-ks-schema';

function headers(link: Link, selfId: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${link.tokenOut}`, 'x-ks-device': selfId, ...extra };
}

async function refusalOf(res: Response): Promise<PeerError> {
  let code = 'failed';
  let message = `the door answered ${res.status}`;
  try {
    const body = (await res.json()) as CallResponse;
    if (body && body.ok === false && body.error && typeof body.error.code === 'string') {
      return new PeerError(body.error.code, String(body.error.message ?? message), res.status);
    }
  } catch {
    /* not a door's answer */
  }
  // Tailscale's own 502 to 504: the Mac is up but its daemon (the door's listener) is not.
  if (res.status >= 502 && res.status <= 504) {
    code = 'away';
    message = `no answer (the Mac is on the tailnet, but ks-flow's door is not: ${res.status})`;
  }
  return new PeerError(code, message, res.status);
}

/**
 * A door is never followed through a redirect: `fetch` is told to fail on one
 * (`redirect: 'error'`), and that failure is a refusal, not "away" (nothing
 * would be queued for a door that sends the caller somewhere else).
 */
function isRedirect(e: unknown): boolean {
  const cause = (e as { cause?: { message?: string } } | null)?.cause;
  return /redirect/i.test(cause?.message ?? '') || /redirect/i.test((e as Error)?.message ?? '');
}

/** Whatever went wrong on the way to a door, as a PeerError: `away` unless the door itself refused. */
function away(e: unknown): PeerError {
  if (e instanceof PeerError) return e;
  if (isRedirect(e)) return new PeerError('failed', 'the address answered with a redirect, which a door never does (it is not a ks-flow door, or it moved)', 502);
  const cause = (e as { cause?: { code?: string; message?: string } } | null)?.cause;
  const why = cause?.code ?? cause?.message ?? (e as Error)?.message ?? String(e);
  return new PeerError('away', `no answer (${why})`, 0);
}

/** One call to a linked device's door. Throws PeerError; code `away` when it did not answer. */
export async function callDoor(
  link: Link,
  selfId: string,
  op: string,
  args: Doc = {},
  fetchImpl: Fetch = fetch,
  timeoutMs = CALL_TIMEOUT_MS,
  /** The data format the caller writes (a PeerNet passes its own; the default is this build's). */
  schema: number = SCHEMA_VERSION,
): Promise<unknown> {
  try {
    const res = await fetchImpl(`${link.address}${DOOR_PREFIX}/call`, {
      method: 'POST',
      headers: headers(link, selfId, { 'content-type': 'application/json', [SCHEMA_HEADER]: String(schema) }),
      body: JSON.stringify({ op, args }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw await refusalOf(res);
    const body = (await res.json()) as CallResponse;
    if (!body || body.ok !== true) throw new PeerError(body?.error?.code ?? 'failed', body?.error?.message ?? 'the door gave no result', res.status);
    return body.result;
  } catch (e) {
    throw away(e);
  }
}

/** Who answers at an address (no token needed). */
export async function helloDoor(address: string, fetchImpl: Fetch = fetch, timeoutMs = CALL_TIMEOUT_MS): Promise<Hello> {
  try {
    const res = await fetchImpl(`${address}${DOOR_PREFIX}/hello`, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw await refusalOf(res);
    const h = (await res.json()) as Partial<Hello> | null;
    if (!h || !validDeviceId(h.deviceId)) throw new PeerError('failed', 'that address did not answer like a ks-flow door', 502);
    return h as Hello;
  } catch (e) {
    throw away(e);
  }
}

/**
 * Link with the device that offered `code`: returns the link to store. `self.address`
 * is this device's own door, as the other device reaches it.
 */
export async function pairWith(code: string, self: { deviceId: string; name: string; address: string }, fetchImpl: Fetch = fetch): Promise<Link> {
  const decoded = decodeLinkCode(code);
  if (!decoded) throw new PeerError('bad_code', 'that is not a ks-flow link code (it starts with ksl1.)', 400);
  const tokenIn = newToken();
  let body: PairResponse;
  try {
    const res = await fetchImpl(`${decoded.address}${DOOR_PREFIX}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: decoded.secret, device: self, token: tokenIn } satisfies PairRequest),
      redirect: 'error',
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (!res.ok) throw await refusalOf(res);
    body = (await res.json()) as PairResponse;
  } catch (e) {
    throw away(e);
  }
  if (!validDeviceId(body?.device?.deviceId) || typeof body.token !== 'string' || !body.token) throw new PeerError('failed', 'the other device gave no link', 502);
  if (body.device.deviceId === self.deviceId) throw new PeerError('same_device', 'that code is this device’s own', 400);
  return {
    deviceId: body.device.deviceId,
    name: body.device.name || body.device.deviceId,
    address: decoded.address,
    tokenOut: body.token,
    tokenIn,
    linkedAt: new Date().toISOString(),
  };
}

/** Feed it the stream's text; it calls back once per complete event. */
export function sseParser(onEvent: (event: string, data: string) => void): (chunk: string) => void {
  let buf = '';
  return (chunk) => {
    // Normalised on the whole buffer, so a \r\n split across two chunks still counts as one line end.
    buf = (buf + chunk).replace(/\r\n/g, '\n');
    let end: number;
    while ((end = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, end);
      buf = buf.slice(end + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (data.length) onEvent(event, data.join('\n'));
    }
  };
}

export interface FollowerOptions {
  selfId: () => string;
  /** The link as it is now (its address can change); undefined once unlinked. */
  link: () => Link | undefined;
  onSnapshot: (s: Snapshot) => void;
  onPatch: (p: Patch) => void;
  onState: (s: PeerState) => void;
  /** Anything arrived from the other device (a change or a heartbeat). */
  onActivity?: () => void;
  log: (msg: string) => void;
  fetch?: Fetch;
  retryMs?: number[];
  idleMs?: number;
  /** How long the fetch that opens the stream may take to answer (default CONNECT_MS); then the connect has failed (`away`) and the retry backoff goes on. */
  connectMs?: number;
  /** Random numbers in [0, 1) for the retry jitter (tests inject one). */
  random?: () => number;
}

/** Follows one linked device until `stop()`. */
export class Follower {
  state: PeerState = { online: false, error: null, unlinked: false };
  private running = false;
  /** Bumped by every start and stop: a loop that is not the current one ends. */
  private gen = 0;
  private abort: AbortController | null = null;
  private wake: (() => void) | null = null;
  private attempt = 0;

  constructor(private opts: FollowerOptions) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop(++this.gen);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.gen++;
    this.abort?.abort();
    this.wake?.();
    this.set({ online: false, error: this.state.error, unlinked: this.state.unlinked });
  }

  /**
   * The other device is awake: a follower that is waiting for its next attempt
   * stops waiting and connects now. A connect in flight and an open stream are
   * left alone (aborting a connect is what made two followers of each other
   * cancel each other's connects for ever); a connect that was kicked while in
   * flight and then fails waits the shortest backoff, not the long one.
   */
  kick(): void {
    if (!this.running || this.state.online) return;
    this.attempt = 0;
    this.wake?.();
  }

  private set(next: PeerState): void {
    const cur = this.state;
    if (cur.online === next.online && cur.error === next.error && cur.unlinked === next.unlinked) return;
    this.state = next;
    this.opts.onState(next);
  }

  private live(gen: number): boolean {
    return this.running && gen === this.gen;
  }

  private async loop(gen: number): Promise<void> {
    const retry = this.opts.retryMs ?? RETRY_MS;
    while (this.live(gen)) {
      const link = this.opts.link();
      if (!link) break;
      try {
        await this.follow(link, gen);
        if (!this.live(gen)) break;
        this.set({ online: false, error: 'the connection closed', unlinked: false });
      } catch (e) {
        if (!this.live(gen)) break;
        const err = away(e);
        const unlinked = err.code === 'not_linked' || err.code === 'bad_token';
        this.set({ online: false, error: unlinked ? 'this device is not linked there any more' : err.message, unlinked });
      }
      if (!this.live(gen)) break;
      const wait = jitterMs(retry[Math.min(this.attempt, retry.length - 1)], this.opts.random);
      this.attempt++;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, wait);
        this.wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      this.wake = null;
    }
  }

  private async follow(link: Link, gen: number): Promise<void> {
    const f = this.opts.fetch ?? fetch;
    const idleMs = this.opts.idleMs ?? IDLE_MS;
    const abort = new AbortController();
    this.abort = abort;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let idled = false;
    const touch = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        idled = true;
        abort.abort();
      }, idleMs);
    };
    touch();
    // The connect has its own, shorter limit (section 36): a dead address would otherwise wait for the idle timer.
    const connectMs = this.opts.connectMs ?? CONNECT_MS;
    let connectTimedOut = false;
    const connectTimer = setTimeout(() => {
      connectTimedOut = true;
      abort.abort();
    }, connectMs);
    try {
      let res: Awaited<ReturnType<Fetch>>;
      try {
        res = await f(`${link.address}${DOOR_PREFIX}/events`, { headers: headers(link, this.opts.selfId()), redirect: 'error', signal: abort.signal });
      } finally {
        clearTimeout(connectTimer);
      }
      if (!res.ok) throw await refusalOf(res);
      if (!res.body) throw new PeerError('failed', 'the door sent no stream', 502);
      let gotSnapshot = false;
      const parse = sseParser((event, data) => {
        if (!this.live(gen)) return;
        let v: unknown;
        try {
          v = JSON.parse(data);
        } catch {
          return;
        }
        try {
          if (event === 'snapshot') {
            gotSnapshot = true;
            this.attempt = 0;
            this.opts.onSnapshot(cleanSnapshot(v));
            this.set({ online: true, error: null, unlinked: false });
          } else if (event === 'patch' && gotSnapshot) {
            const p = cleanPatch(v);
            if (p) this.opts.onPatch(p);
          }
        } catch (e) {
          this.opts.log(`follow ${link.name}: handling ${event} failed: ${(e as Error)?.message ?? e}`);
        }
      });
      const reader = res.body.getReader();
      const text = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        touch();
        this.opts.onActivity?.();
        parse(text.decode(value, { stream: true }));
      }
    } catch (e) {
      if (connectTimedOut) throw new PeerError('away', `no answer to the connect in ${Math.round(connectMs / 1000)} s`, 0);
      if (idled) throw new PeerError('away', `no sign of life for ${Math.round(idleMs / 1000)} s`, 0);
      throw e;
    } finally {
      clearTimeout(connectTimer);
      clearTimeout(idle);
      if (this.abort === abort) this.abort = null;
    }
  }
}
