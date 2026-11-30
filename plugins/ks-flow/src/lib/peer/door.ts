// lib/peer/door.ts — this device's door: the one thing other devices reach.
//
// A plain HTTP server on 127.0.0.1. Tailscale publishes it inside the tailnet
// (lib/peer/tailscale.ts); the board is never published and is another
// listener altogether. See lib/peer/protocol.ts for the calls.
//
// Who may call:
//   /hello  anyone who reaches the door (it says only which ks-flow answers);
//   /pair   whoever holds a code this device offered in the last ten minutes;
//   the rest only a linked device: `x-ks-device: <its id>` and
//           `authorization: Bearer <the token this device gave it>`.
// A request with an `Origin` header comes from a web page and is refused: the
// door is for daemons. So is a request whose `Host` is not this door's own
// (127.0.0.1, localhost, [::1] on any port, or the host of its published
// address): a page that gets a name of its own to point at 127.0.0.1 (DNS
// rebinding) must not be answered.
//
// What a call may do is not decided here: `call` gets the operation's name and
// its arguments and is a fixed table in the daemon. The door never runs a
// command or reads a file by itself.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Link, type Links, type Offers, newToken, normalAddress, safeEqual } from './links.js';
import { type CallRequest, type CallResponse, DOOR_PREFIX, type Doc, type Hello, type PairRequest, type PairResponse, PeerError, validDeviceId } from './protocol.js';
import type { Topics } from './topics.js';

/** The largest request body the door reads. */
export const BODY_MAX = 2 * 1024 * 1024;
/** A follower that falls this far behind is dropped; it connects again and starts from a snapshot. */
export const BACKLOG_MAX = 16 * 1024 * 1024;

/** What the door knows about a call besides its op and arguments. */
export interface CallMeta {
  /** The caller's data format (`x-ks-schema`), when it sent a whole number. */
  schema?: number;
}

export interface DoorOptions {
  self: () => Omit<Hello, 'protocol'>;
  protocol: number;
  links: Links;
  offers: Offers;
  topics: Topics;
  /**
   * The daemon's fixed table of operations. Throw a PeerError to refuse.
   * `meta.schema` is the caller's data format when it sent one (`x-ks-schema`).
   */
  call: (from: Link, op: string, args: Doc, meta: CallMeta) => Promise<unknown>;
  /** The address this door is published at (its host is a name the door answers to), or null. */
  address?: () => string | null;
  /** A linked device called or connected, so it is awake. */
  seen?: (deviceId: string) => void;
  /** A device linked itself through this door. */
  linked?: (link: Link) => void;
  log: (msg: string) => void;
  now?: () => number;
  /** How often a quiet stream sends a comment line, so both ends notice a dead connection. */
  heartbeatMs?: number;
  /** The largest request body, in bytes (default BODY_MAX). */
  bodyMax?: number;
}

export interface Door {
  server: Server;
  /** The port it listens on; 0 before `listen`. */
  port(): number;
  /** Start listening; resolves to the port. */
  listen(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
  /** End a device's open streams (it was unlinked). */
  drop(deviceId: string): void;
  /** The linked devices following this door right now. */
  followers(): string[];
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function refuse(res: ServerResponse, e: PeerError): void {
  send(res, e.status, { ok: false, error: { code: e.code, message: e.message } } satisfies CallResponse);
}

function readJson(req: IncomingMessage, max: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const tooLarge = new PeerError('too_large', `a request body may be at most ${max} bytes`, 413);
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > max) return reject(tooLarge);
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (over) return;
      if (size > max) {
        // Keep draining without keeping anything; the answer is sent, then the socket is closed.
        over = true;
        chunks.length = 0;
        reject(tooLarge);
        return;
      }
      chunks.push(c);
    });
    req.on('error', () => reject(new PeerError('bad_request', 'the request ended early', 400)));
    req.on('end', () => {
      if (over) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'));
      } catch {
        reject(new PeerError('bad_request', 'the body is not JSON', 400));
      }
    });
  });
}

/** The host names of a `Host` header value without its port ("[::1]:4327" → "[::1]"), lower case; '' when it is not one. */
export function hostName(value: string): string {
  const v = value.trim();
  if (!v || /[\s/@?#]/.test(v)) return '';
  try {
    return new URL(`http://${v}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

/** Whether a `Host` header names this door: a loopback name, or the host of its published address. */
export function hostAllowed(value: string, address: string | null): boolean {
  const h = hostName(value);
  if (!h) return false;
  if (LOOPBACK_HOSTS.includes(h)) return true;
  return !!address && hostName(new URL(address).host) === h;
}

function header(req: IncomingMessage, name: string): string {
  const v = req.headers[name];
  return (Array.isArray(v) ? v[0] : v) ?? '';
}

export function createDoor(opts: DoorOptions): Door {
  const now = opts.now ?? Date.now;
  const streams = new Map<string, Set<ServerResponse>>();
  const bodyMax = opts.bodyMax ?? BODY_MAX;

  function auth(req: IncomingMessage): Link {
    const id = header(req, 'x-ks-device');
    const bearer = /^Bearer\s+(\S+)$/i.exec(header(req, 'authorization'))?.[1] ?? '';
    const link = id ? opts.links.get(id) : undefined;
    if (!link) throw new PeerError('not_linked', 'this device is not linked with the caller', 401);
    if (!bearer || !safeEqual(bearer, link.tokenIn)) throw new PeerError('bad_token', 'the token does not match the link', 401);
    return link;
  }

  async function pair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJson(req, bodyMax)) as Partial<PairRequest> | null;
    const dev = body?.device;
    const address = normalAddress(dev?.address);
    if (!body || typeof body.code !== 'string' || !dev || !validDeviceId(dev.deviceId) || typeof dev.name !== 'string' || !address) {
      throw new PeerError('bad_request', 'pair needs a code and the asking device (deviceId, name, address)', 400);
    }
    if (typeof body.token !== 'string' || body.token.length < 32) throw new PeerError('bad_request', 'pair needs a token of at least 32 characters', 400);
    const self = opts.self();
    if (dev.deviceId === self.deviceId) throw new PeerError('same_device', 'a device cannot be linked with itself', 400);
    if (!opts.offers.take(body.code)) throw new PeerError('bad_code', 'no such code is open here: it was used, it expired (ten minutes), or it is wrong', 403);
    const link: Link = {
      deviceId: dev.deviceId,
      name: dev.name.slice(0, 200),
      address,
      tokenOut: body.token,
      tokenIn: newToken(),
      linkedAt: new Date(now()).toISOString(),
    };
    opts.links.upsert(link);
    opts.log(`door: linked with ${link.name} (${link.deviceId}) at ${link.address}`);
    opts.linked?.(link);
    send(res, 200, { device: { deviceId: self.deviceId, name: self.name }, token: link.tokenIn } satisfies PairResponse);
  }

  function events(link: Link, req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const write = (event: string, data: unknown): void => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      if (res.writableLength > BACKLOG_MAX) {
        opts.log(`door: ${link.name} fell too far behind; dropping its stream`);
        res.destroy();
      }
    };
    // Snapshot and subscription in one turn of the loop: no change can fall between them.
    write('snapshot', opts.topics.snapshot());
    const stop = opts.topics.subscribe((p) => write('patch', p));
    const beat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(': hb\n\n');
    }, opts.heartbeatMs ?? 20_000);
    beat.unref?.();
    let set = streams.get(link.deviceId);
    if (!set) streams.set(link.deviceId, (set = new Set()));
    set.add(res);
    const done = (): void => {
      stop();
      clearInterval(beat);
      const s = streams.get(link.deviceId);
      s?.delete(res);
      if (s && !s.size) streams.delete(link.deviceId);
    };
    req.on('close', done);
    res.on('close', done);
  }

  async function call(link: Link, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJson(req, bodyMax)) as Partial<CallRequest> | null;
    if (!body || typeof body.op !== 'string' || !body.op) throw new PeerError('bad_request', 'call needs an op', 400);
    const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : {};
    const schemaText = header(req, 'x-ks-schema');
    const schema = /^\d{1,6}$/.test(schemaText) ? Number(schemaText) : undefined;
    const result = await opts.call(link, body.op, args, schema === undefined ? {} : { schema });
    send(res, 200, { ok: true, result: result ?? null } satisfies CallResponse);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.origin) throw new PeerError('no_browsers', 'the door answers daemons, not web pages', 403);
    let own: string | null = null;
    try {
      own = opts.address?.() ?? null;
    } catch {
      /* no address is known: only the loopback names are allowed */
    }
    if (!hostAllowed(header(req, 'host'), own)) throw new PeerError('bad_host', 'the door answers only under its own name', 403);
    const path = new URL(req.url ?? '/', 'http://door').pathname;
    if (!path.startsWith(`${DOOR_PREFIX}/`)) throw new PeerError('not_found', 'no such path', 404);
    const route = `${req.method} ${path.slice(DOOR_PREFIX.length)}`;
    if (route === 'GET /hello') return send(res, 200, { ...opts.self(), protocol: opts.protocol, now: new Date((opts.now ?? Date.now)()).toISOString() } satisfies Hello);
    if (route === 'POST /pair') return pair(req, res);
    if (route !== 'GET /snapshot' && route !== 'GET /events' && route !== 'POST /call') throw new PeerError('not_found', 'no such path', 404);
    const link = auth(req);
    try {
      opts.seen?.(link.deviceId);
    } catch {
      /* the daemon's bookkeeping is not the caller's problem */
    }
    if (route === 'GET /snapshot') return send(res, 200, opts.topics.snapshot());
    if (route === 'GET /events') return events(link, req, res);
    return call(link, req, res);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof PeerError) {
        if (e.code === 'too_large') {
          res.setHeader('connection', 'close');
          res.once('finish', () => req.destroy());
        }
        return refuse(res, e);
      }
      opts.log(`door: ${req.method} ${req.url} failed: ${(e as Error)?.message ?? e}`);
      refuse(res, new PeerError('failed', 'the door could not answer', 500));
    });
  });
  // A stream stays open for hours (that is the response); a request that is slow to arrive does not.
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;

  return {
    server,
    port() {
      const a = server.address();
      return a && typeof a === 'object' ? a.port : 0;
    },
    listen(port, host = '127.0.0.1') {
      return new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve((server.address() as AddressInfo).port);
        });
      });
    },
    close() {
      for (const set of streams.values()) for (const res of set) res.destroy();
      streams.clear();
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
    drop(deviceId) {
      for (const res of streams.get(deviceId) ?? []) res.destroy();
      streams.delete(deviceId);
    },
    followers() {
      return [...streams.keys()];
    },
  };
}
