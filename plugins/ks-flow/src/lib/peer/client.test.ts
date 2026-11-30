import { strict as assert } from 'node:assert';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Follower, type Fetch, type PeerState, RETRY_JITTER, callDoor, helloDoor, jitterMs, pairWith, sseParser } from './client.js';
import { type Door, createDoor } from './door.js';
import { type Link, Links, Offers, encodeLinkCode, newToken } from './links.js';
import { cleanTmp, freePort, sleep, tmpDir, until } from './peer-kit.test.js';
import { type Patch, PeerError, type Snapshot } from './protocol.js';
import { Topics } from './topics.js';
import { SCHEMA_VERSION } from '../versioning.js';

after(cleanTmp);

const closers: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of closers.splice(0)) await c();
});

function serve(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; base: string; port: number }> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      closers.push(
        () =>
          new Promise<void>((r) => {
            server.close(() => r());
            server.closeAllConnections();
          }),
      );
      resolve({ server, base: `http://127.0.0.1:${port}`, port });
    });
  });
}

function makeDoor(links: Links, topics: Topics, port = 0, o: { heartbeatMs?: number; offers?: Offers } = {}): Door {
  return createDoor({
    self: () => ({ deviceId: 'dev-a', name: 'Mac A', version: '1.0.0', schemaVersion: 2 }),
    protocol: 1,
    links,
    offers: o.offers ?? new Offers(),
    topics,
    call: async (_from, op, args) => {
      if (op === 'refuse') throw new PeerError('refused', 'not today', 409);
      return { op, args };
    },
    log: () => {},
    heartbeatMs: o.heartbeatMs ?? 30,
  });
}

/** A door on port `port` (0: any) that dev-b may call with `link`. */
async function rig(port = 0): Promise<{ door: Door; links: Links; topics: Topics; link: Link; base: string; port: number }> {
  const links = new Links(join(tmpDir(), 'links.json'));
  const topics = new Topics();
  const door = makeDoor(links, topics, port);
  const p = await door.listen(port);
  closers.push(() => door.close());
  const tokenIn = newToken();
  const tokenOut = newToken();
  links.upsert({ deviceId: 'dev-b', name: 'Mac B', address: 'http://127.0.0.1:1', tokenOut, tokenIn, linkedAt: new Date().toISOString() });
  // dev-b's view of the link to this door.
  const link: Link = { deviceId: 'dev-a', name: 'Mac A', address: `http://127.0.0.1:${p}`, tokenOut: tokenIn, tokenIn: tokenOut, linkedAt: new Date().toISOString() };
  return { door, links, topics, link, base: link.address, port: p };
}

test('sseParser: events, comments, multi-line data, and chunks cut anywhere', () => {
  const got: [string, string][] = [];
  const feed = sseParser((e, d) => got.push([e, d]));
  const text = 'event: snapshot\ndata: {"a":1}\n\n: hb\n\nevent: patch\ndata: line1\ndata: line2\n\ndata: bare\n\n';
  feed(text);
  assert.deepEqual(got, [
    ['snapshot', '{"a":1}'],
    ['patch', 'line1\nline2'],
    ['message', 'bare'],
  ]);
  got.length = 0;
  const cut = sseParser((e, d) => got.push([e, d]));
  for (const ch of text) cut(ch);
  assert.equal(got.length, 3);
  // A CRLF line end split between two chunks still ends the event.
  got.length = 0;
  const crlf = sseParser((e, d) => got.push([e, d]));
  crlf('event: patch\r\ndata: x\r\n\r');
  assert.deepEqual(got, []);
  crlf('\n');
  assert.deepEqual(got, [['patch', 'x']]);
});

test('callDoor: the result; a refusal keeps its code; a closed port, a stuck door and a bad gateway are "away"', async () => {
  const r = await rig();
  assert.deepEqual(await callDoor(r.link, 'dev-b', 'x', { a: 1 }), { op: 'x', args: { a: 1 } });
  await assert.rejects(callDoor(r.link, 'dev-b', 'refuse'), (e: PeerError) => e instanceof PeerError && e.code === 'refused' && e.status === 409);
  await assert.rejects(callDoor({ ...r.link, tokenOut: 'wrong' }, 'dev-b', 'x'), (e: PeerError) => e.code === 'bad_token');
  await assert.rejects(callDoor(r.link, 'dev-z', 'x'), (e: PeerError) => e.code === 'not_linked');

  const dead = await freePort();
  await assert.rejects(callDoor({ ...r.link, address: `http://127.0.0.1:${dead}` }, 'dev-b', 'x'), (e: PeerError) => e.code === 'away');

  const stuck = await serve(() => {});
  await assert.rejects(callDoor({ ...r.link, address: stuck.base }, 'dev-b', 'x', {}, fetch, 80), (e: PeerError) => e.code === 'away');

  const gateway = await serve((_req, res) => {
    res.writeHead(502, { 'content-type': 'text/html' });
    res.end('<h1>Bad Gateway</h1>');
  });
  await assert.rejects(callDoor({ ...r.link, address: gateway.base }, 'dev-b', 'x'), (e: PeerError) => e.code === 'away');

  const notADoor = await serve((_req, res) => {
    res.writeHead(404);
    res.end('nope');
  });
  await assert.rejects(callDoor({ ...r.link, address: notADoor.base }, 'dev-b', 'x'), (e: PeerError) => e.code === 'failed' && e.status === 404);

  const garbage = await serve((_req, res) => {
    res.writeHead(200);
    res.end('not json');
  });
  await assert.rejects(callDoor({ ...r.link, address: garbage.base }, 'dev-b', 'x'), (e: PeerError) => e instanceof PeerError);
});

test('helloDoor: who answers; something that is not a door is refused', async () => {
  const r = await rig();
  const h = await helloDoor(r.base);
  assert.equal(h.deviceId, 'dev-a');
  assert.equal(h.schemaVersion, 2);
  const other = await serve((_req, res) => {
    res.writeHead(200);
    res.end('{"hello":"world"}');
  });
  await assert.rejects(helloDoor(other.base), (e: PeerError) => e.code === 'failed');
  await assert.rejects(helloDoor(`http://127.0.0.1:${await freePort()}`), (e: PeerError) => e.code === 'away');
});

test('pairWith: a bad code text, a wrong code, a good code', async () => {
  const links = new Links(join(tmpDir(), 'links.json'));
  const offers = new Offers();
  const door = makeDoor(links, new Topics(), 0, { offers });
  const port = await door.listen(0);
  closers.push(() => door.close());
  const address = `http://127.0.0.1:${port}`;
  const me = { deviceId: 'dev-b', name: 'Mac B', address: 'http://127.0.0.1:7777' };
  await assert.rejects(pairWith('not a code', me), (e: PeerError) => e.code === 'bad_code');
  await assert.rejects(pairWith(encodeLinkCode({ address, secret: 'wrong' }), me), (e: PeerError) => e.code === 'bad_code' && e.status === 403);
  await assert.rejects(pairWith(encodeLinkCode({ address: `http://127.0.0.1:${await freePort()}`, secret: 'x' }), me), (e: PeerError) => e.code === 'away');
  const { secret } = offers.create();
  const link = await pairWith(encodeLinkCode({ address, secret }), me);
  assert.equal(link.deviceId, 'dev-a');
  assert.equal(link.address, address);
  const theirs = links.get('dev-b') as Link;
  assert.equal(link.tokenOut, theirs.tokenIn, 'what B presents is what A expects');
  assert.equal(link.tokenIn, theirs.tokenOut, 'what A presents is what B expects');
  assert.equal(theirs.address, 'http://127.0.0.1:7777');
  // And the link works both ways.
  assert.deepEqual(await callDoor(link, 'dev-b', 'ping'), { op: 'ping', args: {} });
  await assert.rejects(pairWith(encodeLinkCode({ address, secret }), me), (e: PeerError) => e.code === 'bad_code', 'the code is used');
});

interface Watch {
  follower: Follower;
  snapshots: Snapshot[];
  patches: Patch[];
  states: PeerState[];
  activity: () => number;
}

function follow(link: () => Link | undefined, o: { retryMs?: number[]; idleMs?: number; connectMs?: number; fetch?: Fetch; random?: () => number } = {}): Watch {
  const snapshots: Snapshot[] = [];
  const patches: Patch[] = [];
  const states: PeerState[] = [];
  let activity = 0;
  const follower = new Follower({
    selfId: () => 'dev-b',
    link,
    onSnapshot: (s) => snapshots.push(s),
    onPatch: (p) => patches.push(p),
    onState: (s) => states.push(s),
    onActivity: () => activity++,
    log: () => {},
    retryMs: o.retryMs ?? [20],
    idleMs: o.idleMs ?? 2_000,
    ...(o.connectMs ? { connectMs: o.connectMs } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.random ? { random: o.random } : {}),
  });
  closers.push(() => follower.stop());
  return { follower, snapshots, patches, states, activity: () => activity };
}

test('Follower: online with the snapshot, then every patch in order', async () => {
  const r = await rig();
  r.topics.set('cards', 'a', { n: 0 });
  const w = follow(() => r.link);
  assert.deepEqual(w.follower.state, { online: false, error: null, unlinked: false });
  w.follower.start();
  await until(() => w.follower.state.online, 'online');
  assert.deepEqual(w.snapshots, [{ topics: { cards: { a: { n: 0 } } } }]);
  for (let i = 1; i <= 15; i++) r.topics.set('cards', 'a', { n: i });
  await until(() => w.patches.length === 15, 'the patches');
  assert.deepEqual(
    w.patches.map((p) => (p.set as { a: { n: number } }).a.n),
    Array.from({ length: 15 }, (_v, i) => i + 1),
  );
  await until(() => w.activity() > 2, 'heartbeats counted as activity');
  w.follower.stop();
  assert.equal(w.follower.state.online, false);
  assert.deepEqual(w.states.map((s) => s.online), [true, false]);
});

/** Listen on a port that was just freed: another socket on this machine can hold it for a moment, so try again until it is ours. */
async function listenOn(door: Door, port: number): Promise<void> {
  await until(async () => {
    try {
      await door.listen(port);
      return true;
    } catch {
      return false;
    }
  }, `port ${port} to be free again`);
}

test('Follower: it reconnects after the door restarts, with a new snapshot', async () => {
  const r = await rig();
  const port = r.port;
  r.topics.set('cards', 'a', { n: 1 });
  const w = follow(() => r.link);
  w.follower.start();
  await until(() => w.follower.state.online, 'online');
  await r.door.close();
  await until(() => !w.follower.state.online, 'offline after the door closed');
  assert.ok(w.follower.state.error);
  assert.equal(w.follower.state.unlinked, false);
  // The same door comes back (a restarted daemon) holding something else.
  const topics2 = new Topics();
  topics2.set('cards', 'a', { n: 2 });
  const door2 = makeDoor(r.links, topics2, port);
  closers.push(() => door2.close());
  await listenOn(door2, port);
  await until(() => w.follower.state.online, 'online again');
  assert.deepEqual(w.snapshots.at(-1), { topics: { cards: { a: { n: 2 } } } });
  assert.equal(w.snapshots.length, 2);
  topics2.set('cards', 'a', { n: 3 });
  await until(() => w.patches.length === 1, 'a patch from the new door');
});

test('Follower: a device unlinked at the other end is told so, and says so', async () => {
  const r = await rig();
  const w = follow(() => r.link);
  w.follower.start();
  await until(() => w.follower.state.online, 'online');
  r.links.remove('dev-b');
  r.door.drop('dev-b');
  await until(() => w.follower.state.unlinked, 'unlinked');
  assert.equal(w.follower.state.online, false);
  assert.match(w.follower.state.error ?? '', /not linked/);
});

test('Follower: a stream that goes silent is dropped and opened again', async () => {
  let opened = 0;
  const fake = await serve((req, res) => {
    opened++;
    req.on('close', () => {});
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: snapshot\ndata: ${JSON.stringify({ topics: { cards: { a: { n: opened } } } })}\n\n`);
    // ...and nothing more, no heartbeat.
  });
  const link: Link = { deviceId: 'dev-a', name: 'A', address: fake.base, tokenOut: 't', tokenIn: 'u', linkedAt: '' };
  const w = follow(() => link, { idleMs: 120, retryMs: [10] });
  w.follower.start();
  // The online stretch lasts only as long as the idle limit (120 ms), shorter than a loaded machine can stall a poll: read it from the states the follower reported, not from its state at the moment of a check.
  await until(() => w.states.some((s) => s.online), 'online');
  const dropped = await until(() => w.states.find((s, i) => i > 0 && !s.online && w.states.slice(0, i).some((p) => p.online)), 'dropped for silence');
  assert.match(dropped.error ?? '', /no sign of life/);
  await until(() => w.snapshots.length >= 2, 'a second connection');
  assert.deepEqual(w.snapshots[1], { topics: { cards: { a: { n: 2 } } } });
});

test('Follower: kick ends the wait at once; without it the wait is long', async () => {
  const port = await freePort(); // nothing listens here until the door below does; listenOn waits out a socket that holds it for a moment
  const links = new Links(join(tmpDir(), 'links.json'));
  const topics = new Topics();
  const tokenIn = newToken();
  links.upsert({ deviceId: 'dev-b', name: 'B', address: 'http://127.0.0.1:1', tokenOut: newToken(), tokenIn, linkedAt: 'x' });
  const link: Link = { deviceId: 'dev-a', name: 'A', address: `http://127.0.0.1:${port}`, tokenOut: tokenIn, tokenIn: 'u', linkedAt: 'x' };
  const w = follow(() => link, { retryMs: [30_000] });
  w.follower.start();
  await until(() => w.follower.state.error, 'a first failure');
  const door = makeDoor(links, topics, port);
  closers.push(() => door.close());
  await listenOn(door, port);
  await sleep(150); // nothing to wait for: it checks that the follower does not come on its own
  assert.equal(w.follower.state.online, false, 'still waiting out its 30 s');
  w.follower.kick();
  // Well inside its 30 s wait is all that matters; the limit only has to be shorter than that wait.
  await until(() => w.follower.state.online, 'online after the kick', 10_000);
});

const refused = (): TypeError => new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });

/** A promise a test settles by hand. */
function latch(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

test('Follower: kick during the backoff cuts the wait (the next attempt starts at once, not after the long wait)', async () => {
  let calls = 0;
  const w = follow(() => ({ deviceId: 'dev-a', name: 'A', address: 'http://127.0.0.1:1', tokenOut: 't', tokenIn: 'u', linkedAt: '' }), {
    retryMs: [60_000],
    fetch: async () => {
      calls++;
      throw refused();
    },
  });
  w.follower.start();
  await until(() => calls === 1 && w.follower.state.error, 'the first attempt to fail');
  await sleep(100);
  assert.equal(calls, 1, 'it waits out its 60 s on its own');
  w.follower.kick();
  await until(() => calls === 2, 'the second attempt right after the kick', 5_000);
  w.follower.kick();
  await until(() => calls === 3, 'the third attempt right after the next kick', 5_000);
});

test('Follower: kick during a connect does not abort it, and does not start a second one', async () => {
  const r = await rig();
  const gate = latch();
  const signals: AbortSignal[] = [];
  const w = follow(() => r.link, {
    fetch: async (url, init) => {
      signals.push(init!.signal as AbortSignal);
      await gate.promise;
      return fetch(url, init);
    },
  });
  w.follower.start();
  await until(() => signals.length === 1, 'the connect to be in flight');
  w.follower.kick();
  w.follower.kick();
  await sleep(100);
  assert.equal(signals.length, 1, 'no second connect');
  assert.equal(signals[0].aborted, false, 'the connect in flight was not aborted');
  assert.equal(w.follower.state.online, false);
  gate.open();
  await until(() => w.follower.state.online, 'online through the connect that was kicked');
  assert.equal(signals.length, 1, 'the one connect is the one that came online');
  assert.equal(r.door.followers().length, 1);
});

test('Follower: a connect that never answers fails after its own timeout (well before the idle one), and the backoff goes on; an open stream is not cut by it', async () => {
  const signals: AbortSignal[] = [];
  const hang: Fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      const sig = init!.signal as AbortSignal;
      signals.push(sig);
      sig.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  const w = follow(() => ({ deviceId: 'dev-a', name: 'A', address: 'http://127.0.0.1:1', tokenOut: 't', tokenIn: 'u', linkedAt: '' }), {
    connectMs: 60,
    idleMs: 60_000,
    retryMs: [20],
    fetch: hang,
  });
  const began = Date.now();
  w.follower.start();
  const failed = await until(() => w.states.find((s) => s.error && /no answer to the connect/.test(s.error)), 'the connect to time out', 5_000);
  assert.equal(failed.online, false);
  assert.equal(failed.unlinked, false, 'a failed connect, not an unlink');
  assert.ok(Date.now() - began < 5_000, 'long before the idle timer (60 s)');
  assert.equal(signals[0].aborted, true);
  // The backoff goes on: it connects again, and fails again the same way.
  await until(() => signals.length >= 3, 'further attempts');
  w.follower.stop();

  // A connect that answers in time is not touched by the limit, and the stream stays open past it.
  const r = await rig();
  const ok = follow(() => r.link, { connectMs: 60 });
  ok.follower.start();
  await until(() => ok.follower.state.online, 'online');
  await sleep(250);
  assert.equal(ok.follower.state.online, true);
  assert.equal(ok.snapshots.length, 1, 'no reconnect: the connect limit does not apply to the open stream');
});

test('Follower: kick on an open stream does nothing', async () => {
  const r = await rig();
  const w = follow(() => r.link);
  w.follower.start();
  await until(() => w.follower.state.online, 'online');
  const seen = w.snapshots.length;
  w.follower.kick();
  await sleep(100);
  assert.equal(w.follower.state.online, true);
  assert.equal(w.snapshots.length, seen, 'no reconnect');
});

test('Follower: a kick during a connect that then fails shortens the next wait to the first backoff', async () => {
  let calls = 0;
  const gate = latch();
  const w = follow(() => ({ deviceId: 'dev-a', name: 'A', address: 'http://127.0.0.1:1', tokenOut: 't', tokenIn: 'u', linkedAt: '' }), {
    retryMs: [20, 60_000],
    random: () => 0.5,
    fetch: async () => {
      calls++;
      if (calls === 2) await gate.promise;
      throw refused();
    },
  });
  w.follower.start();
  await until(() => calls === 2, 'the second connect to be in flight (the first backoff is 20 ms, the next 60 s)');
  w.follower.kick();
  gate.open();
  await until(() => calls === 3, 'a third attempt after the first backoff, not after 60 s', 5_000);
});

test('Follower: each wait is the backoff with a jitter of at most 20% either way (injected random)', async () => {
  assert.equal(RETRY_JITTER, 0.2);
  assert.equal(jitterMs(1000, () => 0), 800);
  assert.equal(jitterMs(1000, () => 0.5), 1000);
  assert.ok(Math.abs(jitterMs(1000, () => 0.999999) - 1200) < 0.01);
  for (let i = 0; i < 1000; i++) {
    const v = jitterMs(1000);
    assert.ok(v >= 800 && v < 1200, `${v} is within 20%`);
  }
  // The follower uses it for every wait: record the delays of its timers in that range (idle timers are 5 s, the rest far from 1 s), and let them run at once.
  const randoms = [0, 0.5, 0.999999];
  const waits: number[] = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (typeof ms === 'number' && ms >= 700 && ms <= 1300) {
      waits.push(ms);
      return real(fn, 1, ...args);
    }
    return real(fn, ms, ...args);
  }) as typeof setTimeout;
  try {
    let i = 0;
    const w = follow(() => ({ deviceId: 'dev-a', name: 'A', address: 'http://127.0.0.1:1', tokenOut: 't', tokenIn: 'u', linkedAt: '' }), {
      retryMs: [1000],
      idleMs: 5_000,
      random: () => randoms[Math.min(i++, randoms.length - 1)],
      fetch: async () => {
        throw refused();
      },
    });
    w.follower.start();
    await until(() => waits.length >= 3, 'three waits');
    w.follower.stop();
  } finally {
    globalThis.setTimeout = real;
  }
  assert.equal(waits[0], 800);
  assert.equal(waits[1], 1000);
  assert.ok(Math.abs(waits[2] - 1200) < 0.01);
});

/** Two doors that kick the other device's follower whenever it is called, and a follower on each: the shape of two linked Macs that start together. */
test('Follower: two followers of each other, each door kicking the other follower, both come online every time (the livelock)', async () => {
  const tokenAB = newToken(); // what B presents to A's door
  const tokenBA = newToken(); // what A presents to B's door
  const door = (self: string, other: string, token: string, kick: () => void): Door => {
    const links = new Links(join(tmpDir(), 'links.json'));
    links.upsert({ deviceId: other, name: other, address: 'http://127.0.0.1:1', tokenOut: newToken(), tokenIn: token, linkedAt: 'x' });
    const d = createDoor({
      self: () => ({ deviceId: self, name: `Mac ${self}`, version: '1.0.0', schemaVersion: 2 }),
      protocol: 1,
      links,
      offers: new Offers(),
      topics: new Topics(),
      call: async () => null,
      seen: () => kick(),
      log: () => {},
      heartbeatMs: 30,
    });
    return d;
  };
  const followers: { a?: Follower; b?: Follower } = {}; // a: A's follower of B; b: B's follower of A
  const dA = door('dev-a', 'dev-b', tokenAB, () => followers.a?.kick());
  const dB = door('dev-b', 'dev-a', tokenBA, () => followers.b?.kick());
  const portA = await dA.listen(0);
  const portB = await dB.listen(0);
  closers.push(
    () => dA.close(),
    () => dB.close(),
  );
  // The answer to a connect is held back 20 ms (the door has seen the request, and so kicked, long before): the connect is in flight while the other side's door kicks it.
  const slow: Fetch = async (url, init) => {
    const res = await fetch(url, init);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, 20);
      init?.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          reject(new DOMException('aborted', 'AbortError'));
        },
        { once: true },
      );
    });
    return res;
  };
  const mk = (self: string, other: string, port: number, token: string): Follower =>
    new Follower({
      selfId: () => self,
      link: () => ({ deviceId: other, name: other, address: `http://127.0.0.1:${port}`, tokenOut: token, tokenIn: 'u', linkedAt: 'x' }),
      onSnapshot: () => {},
      onPatch: () => {},
      onState: () => {},
      log: () => {},
      fetch: slow,
      retryMs: [20],
      idleMs: 5_000,
    });
  const started = Date.now();
  let slowest = 0;
  for (let i = 0; i < 200; i++) {
    const a = mk('dev-a', 'dev-b', portB, tokenBA);
    const b = mk('dev-b', 'dev-a', portA, tokenAB);
    followers.a = a;
    followers.b = b;
    const t0 = Date.now();
    a.start();
    b.start();
    try {
      await until(() => a.state.online && b.state.online, `both followers online (round ${i})`, 3_000);
    } finally {
      a.stop();
      b.stop();
    }
    slowest = Math.max(slowest, Date.now() - t0);
  }
  assert.ok(slowest < 1_000, `every round took under a second (slowest ${slowest} ms, total ${Date.now() - started} ms)`);
});

test('Follower: stop is final, a second start is a new loop, and a link that is gone ends it', async () => {
  const r = await rig();
  const w = follow(() => r.link);
  w.follower.start();
  w.follower.start(); // a second start while running does nothing
  await until(() => w.follower.state.online, 'online');
  assert.equal(r.door.followers().length, 1);
  w.follower.stop();
  await until(() => r.door.followers().length === 0, 'the stream to close');
  const seen = w.snapshots.length;
  await sleep(100);
  assert.equal(w.snapshots.length, seen, 'nothing arrives after stop');
  w.follower.start();
  await until(() => w.follower.state.online, 'online again');
  assert.equal(r.door.followers().length, 1, 'one stream, not two');
  let gone = false;
  const w2 = follow(() => (gone ? undefined : r.link));
  w2.follower.start();
  await until(() => w2.follower.state.online, 'the second follower online');
  gone = true;
  r.door.drop('dev-b');
  await sleep(100);
  assert.equal(w2.follower.state.online, false);
});

test('Follower: a patch that comes before any snapshot is ignored, and bad events do not break the stream', async () => {
  const fake = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: patch\ndata: ${JSON.stringify({ topic: 'cards', set: { early: { n: 0 } } })}\n\n`);
    res.write('event: snapshot\ndata: {not json}\n\n');
    res.write(`event: snapshot\ndata: ${JSON.stringify({ topics: { cards: { a: { n: 1 } }, '../evil': { x: {} } } })}\n\n`);
    res.write(`event: patch\ndata: ${JSON.stringify({ topic: '../evil', set: { x: { n: 0 } } })}\n\n`);
    res.write(`event: patch\ndata: ${JSON.stringify({ topic: 'cards', set: { b: { n: 2 } } })}\n\n`);
  });
  const link: Link = { deviceId: 'dev-a', name: 'A', address: fake.base, tokenOut: 't', tokenIn: 'u', linkedAt: '' };
  const w = follow(() => link);
  w.follower.start();
  await until(() => w.patches.length === 1, 'the one good patch');
  assert.deepEqual(w.snapshots, [{ topics: { cards: { a: { n: 1 } } } }]);
  assert.deepEqual(w.patches, [{ topic: 'cards', set: { b: { n: 2 } } }]);
});

test('callDoor sends the caller’s data format with every call (x-ks-schema), this build’s by default', async () => {
  const seen: (string | undefined)[] = [];
  const fake = await serve((req, res) => {
    seen.push(req.headers['x-ks-schema'] as string | undefined);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: null }));
  });
  const link: Link = { deviceId: 'dev-a', name: 'A', address: fake.base, tokenOut: 't', tokenIn: 'u', linkedAt: '' };
  await callDoor(link, 'dev-b', 'ping');
  await callDoor(link, 'dev-b', 'ping', {}, fetch, 2_000, 7);
  assert.deepEqual(seen, [String(SCHEMA_VERSION), '7']);
});

test('a door that answers with a redirect is a failure, never "away", and the redirect is not followed', async () => {
  let followed = 0;
  const target = await serve((_req, res) => {
    followed++;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: 'moved here' }));
  });
  const redirecting = await serve((_req, res) => {
    res.writeHead(307, { location: `${target.base}/door/v1/call` }).end();
  });
  const link: Link = { deviceId: 'dev-a', name: 'A', address: redirecting.base, tokenOut: 't', tokenIn: 'u', linkedAt: '' };
  const failed = (e: unknown): boolean => e instanceof PeerError && e.code === 'failed' && /redirect/.test(e.message);
  await assert.rejects(callDoor(link, 'dev-b', 'ping'), failed);
  await assert.rejects(helloDoor(redirecting.base), failed);
  await assert.rejects(pairWith(encodeLinkCode({ address: redirecting.base, secret: 's' }), { deviceId: 'dev-b', name: 'B', address: 'https://b.ts.net' }), failed);
  // A follower treats it as a failed attempt, with the reason, and goes on trying.
  const w = follow(() => link);
  w.follower.start();
  await until(() => /redirect/.test(w.follower.state.error ?? ''), 'the follower to name the redirect');
  assert.equal(w.follower.state.online, false);
  w.follower.stop();
  assert.equal(followed, 0, 'nothing was sent to where the redirect pointed');
});
