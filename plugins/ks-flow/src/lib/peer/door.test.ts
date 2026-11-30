import { strict as assert } from 'node:assert';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { sseParser } from './client.js';
import { type Door, createDoor } from './door.js';
import { type Link, Links, Offers, encodeLinkCode, newToken } from './links.js';
import { cleanTmp, raw, tmpDir, until } from './peer-kit.test.js';
import { type Doc, PeerError } from './protocol.js';
import { Topics } from './topics.js';

after(cleanTmp);

interface Rig {
  door: Door;
  base: string;
  links: Links;
  offers: Offers;
  topics: Topics;
  peer: Link;
  calls: { from: string; op: string; args: Doc }[];
  seen: string[];
  linked: string[];
  auth: Record<string, string>;
}

const closers: (() => Promise<void>)[] = [];
after(async () => {
  for (const c of closers.splice(0)) await c();
});

async function rig(o: { heartbeatMs?: number; bodyMax?: number; call?: (op: string, args: Doc) => Promise<unknown>; address?: () => string | null; metas?: unknown[] } = {}): Promise<Rig> {
  const links = new Links(join(tmpDir(), 'links.json'));
  const offers = new Offers();
  const topics = new Topics();
  const calls: Rig['calls'] = [];
  const seen: string[] = [];
  const linked: string[] = [];
  const peer: Link = { deviceId: 'dev-b', name: 'Mac B', address: 'http://127.0.0.1:1', tokenOut: newToken(), tokenIn: newToken(), linkedAt: new Date().toISOString() };
  links.upsert(peer);
  const door = createDoor({
    self: () => ({ deviceId: 'dev-a', name: 'Mac A', version: '1.0.0', schemaVersion: 2 }),
    protocol: 1,
    links,
    offers,
    topics,
    address: o.address,
    call: async (from, op, args, meta) => {
      o.metas?.push(meta);
      calls.push({ from: from.deviceId, op, args });
      return o.call ? o.call(op, args) : { echoed: op };
    },
    seen: (id) => seen.push(id),
    linked: (l) => linked.push(l.deviceId),
    log: () => {},
    heartbeatMs: o.heartbeatMs,
    bodyMax: o.bodyMax,
  });
  const port = await door.listen(0);
  closers.push(() => door.close());
  return { door, base: `http://127.0.0.1:${port}/door/v1`, links, offers, topics, peer, calls, seen, linked, auth: { 'x-ks-device': 'dev-b', authorization: `Bearer ${peer.tokenIn}` } };
}

const post = (url: string, body: unknown, headers: Record<string, string> = {}) => raw(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const code = (r: { body: string }): string => (JSON.parse(r.body) as { error?: { code: string } }).error?.code ?? '';

/** Open /events and collect what arrives. */
async function stream(r: Rig): Promise<{ events: { event: string; data: unknown }[]; comments: () => number; closed: () => boolean; close: () => void }> {
  const events: { event: string; data: unknown }[] = [];
  let hb = 0;
  let closed = false;
  const ctl = new AbortController();
  const res = await fetch(`${r.base}/events`, { headers: r.auth, signal: ctl.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  const parse = sseParser((event, data) => events.push({ event, data: JSON.parse(data) }));
  void (async () => {
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = dec.decode(value, { stream: true });
        hb += (text.match(/: hb/g) ?? []).length;
        parse(text);
      }
    } catch {
      /* aborted */
    }
    closed = true;
  })();
  return { events, comments: () => hb, closed: () => closed, close: () => ctl.abort() };
}

test('the door binds 127.0.0.1 by default', async () => {
  const r = await rig();
  const a = r.door.server.address() as { address: string; family: string };
  assert.equal(a.address, '127.0.0.1');
  assert.equal(r.door.port(), (r.door.server.address() as { port: number }).port);
});

test('hello needs no token and says who answers; protocol version included', async () => {
  const r = await rig();
  const res = await raw(`${r.base}/hello`);
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body) as Record<string, unknown>;
  // The door's clock: a time, near this one (the rig's clock is the real one).
  assert.ok(Math.abs(Date.parse(String(body.now)) - Date.now()) < 60_000, String(body.now));
  delete body.now;
  assert.deepEqual(body, { protocol: 1, deviceId: 'dev-a', name: 'Mac A', version: '1.0.0', schemaVersion: 2 });
});

test('every route but hello and pair needs the device id and the matching token', async () => {
  const r = await rig();
  const routes: [string, string][] = [
    ['GET', 'snapshot'],
    ['GET', 'events'],
    ['POST', 'call'],
  ];
  for (const [method, route] of routes) {
    const url = `${r.base}/${route}`;
    const body = method === 'POST' ? JSON.stringify({ op: 'ping' }) : undefined;
    const go = (headers: Record<string, string>) => raw(url, { method, headers: { 'content-type': 'application/json', ...headers }, body });
    const none = await go({});
    assert.equal(none.status, 401, `${route} without credentials`);
    assert.equal(code(none), 'not_linked');
    assert.equal(code(await go({ 'x-ks-device': 'dev-z', authorization: `Bearer ${r.peer.tokenIn}` })), 'not_linked', `${route}: unknown device`);
    assert.equal(code(await go({ 'x-ks-device': 'dev-b' })), 'bad_token', `${route}: no token`);
    assert.equal(code(await go({ 'x-ks-device': 'dev-b', authorization: 'Bearer nope' })), 'bad_token', `${route}: wrong token`);
    assert.equal(code(await go({ 'x-ks-device': 'dev-b', authorization: `Bearer ${r.peer.tokenOut}` })), 'bad_token', `${route}: the token of the other direction`);
    assert.equal(code(await go({ 'x-ks-device': 'dev-b', authorization: `Basic ${r.peer.tokenIn}` })), 'bad_token', `${route}: not a bearer`);
  }
  assert.equal(r.calls.length, 0, 'no call reached the table');
  assert.deepEqual(r.seen, [], 'a refused request does not count as the device being seen');
  assert.equal((await raw(`${r.base}/snapshot`, { headers: r.auth })).status, 200);
  assert.deepEqual(r.seen, ['dev-b']);
});

test('a request whose Host is not the door’s own is refused, on every route, even with the right token', async () => {
  const r = await rig({ address: () => 'https://mac.tail0f0f78.ts.net:8460' });
  const own = (host: string): Record<string, string> => ({ host });
  // Loopback names on any port, and the host of the published address (any port), are answered.
  for (const host of ['127.0.0.1', '127.0.0.1:4327', 'localhost', 'LOCALHOST:99', '[::1]', '[::1]:4327', 'mac.tail0f0f78.ts.net', 'mac.tail0f0f78.ts.net:8460', 'MAC.tail0f0f78.ts.net:8460']) {
    assert.equal((await raw(`${r.base}/hello`, { headers: own(host) })).status, 200, host);
  }
  // Another name that points at 127.0.0.1 (DNS rebinding) is not.
  for (const host of ['evil.example', 'evil.example:4327', '127.0.0.1.evil.example', 'other.tail0f0f78.ts.net:8460', '192.168.1.5:4327', 'localhost.evil.example']) {
    assert.equal(code(await raw(`${r.base}/hello`, { headers: own(host) })), 'bad_host', JSON.stringify(host));
    assert.equal(code(await post(`${r.base}/pair`, {}, own(host))), 'bad_host');
    assert.equal(code(await raw(`${r.base}/snapshot`, { headers: { ...r.auth, ...own(host) } })), 'bad_host');
    assert.equal(code(await raw(`${r.base}/events`, { headers: { ...r.auth, ...own(host) } })), 'bad_host');
    assert.equal(code(await post(`${r.base}/call`, { op: 'x' }, { ...r.auth, ...own(host) })), 'bad_host');
  }
  assert.equal(r.calls.length, 0);
  // With no published address, only the loopback names count.
  const bare = await rig();
  assert.equal(code(await raw(`${bare.base}/hello`, { headers: own('mac.tail0f0f78.ts.net:8460') })), 'bad_host');
  assert.equal((await raw(`${bare.base}/hello`, { headers: own('localhost') })).status, 200);
});

test('a call carries the caller’s data format (x-ks-schema) to the op table; a header that is not a whole number is dropped', async () => {
  const metas: unknown[] = [];
  const r = await rig({ metas });
  await post(`${r.base}/call`, { op: 'x' }, { ...r.auth, 'x-ks-schema': '2' });
  await post(`${r.base}/call`, { op: 'x' }, r.auth);
  await post(`${r.base}/call`, { op: 'x' }, { ...r.auth, 'x-ks-schema': '2.5' });
  await post(`${r.base}/call`, { op: 'x' }, { ...r.auth, 'x-ks-schema': '-1' });
  assert.deepEqual(metas, [{ schema: 2 }, {}, {}, {}]);
});

test('a request with an Origin header is refused, on every route, even with the right token', async () => {
  const r = await rig();
  const origin = { origin: 'https://evil.example' };
  assert.equal(code(await raw(`${r.base}/hello`, { headers: origin })), 'no_browsers');
  assert.equal(code(await post(`${r.base}/pair`, {}, origin)), 'no_browsers');
  assert.equal(code(await raw(`${r.base}/snapshot`, { headers: { ...r.auth, ...origin } })), 'no_browsers');
  assert.equal(code(await raw(`${r.base}/events`, { headers: { ...r.auth, ...origin } })), 'no_browsers');
  assert.equal((await post(`${r.base}/call`, { op: 'x' }, { ...r.auth, ...origin })).status, 403);
  assert.equal(r.calls.length, 0);
  assert.equal(r.door.followers().length, 0);
});

test('other paths and methods are not found, and never reach the call table', async () => {
  const r = await rig();
  assert.equal((await raw(`${r.base}/nothing`, { headers: r.auth })).status, 404);
  assert.equal((await raw(`${r.base}/call`, { headers: r.auth })).status, 404, 'GET on call');
  assert.equal((await post(`${r.base}/snapshot`, {}, r.auth)).status, 404, 'POST on snapshot');
  assert.equal((await raw(`http://127.0.0.1:${r.door.port()}/etc/passwd`, { headers: r.auth })).status, 404);
  assert.equal((await raw(`http://127.0.0.1:${r.door.port()}/door/v1/../../etc/passwd`, { headers: r.auth })).status, 404);
  assert.equal((await raw(`http://127.0.0.1:${r.door.port()}/`, { headers: r.auth })).status, 404);
  assert.equal(r.calls.length, 0);
});

test('a request body over the limit is refused with 413 and never reaches the table', async () => {
  const r = await rig({ bodyMax: 300 });
  const big = await post(`${r.base}/call`, { op: 'ping', args: { pad: 'x'.repeat(1000) } }, r.auth);
  assert.equal(big.status, 413);
  assert.equal(code(big), 'too_large');
  // Without a content-length (chunked), the count is made as it arrives.
  const chunked = await new Promise<number>((resolve, reject) => {
    const req = request(`${r.base}/call`, { method: 'POST', headers: { ...r.auth, 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.write('{"op":"ping","args":{"pad":"');
    req.write('y'.repeat(2000));
    req.end('"}}');
  });
  assert.equal(chunked, 413);
  assert.equal(r.calls.length, 0);
  // A small one still works.
  assert.equal((await post(`${r.base}/call`, { op: 'ping' }, r.auth)).status, 200);
  // Pair has the same limit.
  assert.equal((await post(`${r.base}/pair`, { code: 'x'.repeat(1000) })).status, 413);
});

test('call: the door hands the op and its arguments to the table, and wraps the answer', async () => {
  const r = await rig({
    call: async (op, args) => {
      if (op === 'refuse') throw new PeerError('refused', 'not today', 409);
      if (op === 'crash') throw new Error('secret internal detail');
      if (op === 'nothing') return undefined;
      return { op, args };
    },
  });
  const ok = await post(`${r.base}/call`, { op: 'x.y', args: { a: 1 } }, r.auth);
  assert.deepEqual(JSON.parse(ok.body), { ok: true, result: { op: 'x.y', args: { a: 1 } } });
  assert.deepEqual(r.calls[0], { from: 'dev-b', op: 'x.y', args: { a: 1 } });
  const refused = await post(`${r.base}/call`, { op: 'refuse' }, r.auth);
  assert.equal(refused.status, 409);
  assert.deepEqual(JSON.parse(refused.body), { ok: false, error: { code: 'refused', message: 'not today' } });
  const crashed = await post(`${r.base}/call`, { op: 'crash' }, r.auth);
  assert.equal(crashed.status, 500);
  assert.equal(code(crashed), 'failed');
  assert.ok(!crashed.body.includes('secret internal detail'), 'an internal message does not leave the door');
  assert.deepEqual(JSON.parse((await post(`${r.base}/call`, { op: 'nothing' }, r.auth)).body), { ok: true, result: null });
  // args that are not an object become {}.
  await post(`${r.base}/call`, { op: 'args', args: [1, 2] }, r.auth);
  assert.deepEqual(r.calls.at(-1)?.args, {});
  // Bad bodies.
  assert.equal((await post(`${r.base}/call`, { args: {} }, r.auth)).status, 400);
  assert.equal((await post(`${r.base}/call`, { op: '' }, r.auth)).status, 400);
  assert.equal((await raw(`${r.base}/call`, { method: 'POST', headers: r.auth, body: '{nope' })).status, 400);
  assert.equal((await raw(`${r.base}/call`, { method: 'POST', headers: r.auth, body: 'null' })).status, 400);
});

test('pair: a code works once, makes a link whose token opens the door, and nothing else does', async () => {
  const r = await rig();
  const { secret } = r.offers.create();
  const device = { deviceId: 'dev-c', name: 'Mac C', address: 'http://127.0.0.1:5555' };
  const theirToken = newToken();
  const wrong = await post(`${r.base}/pair`, { code: 'wrong', device, token: theirToken });
  assert.equal(wrong.status, 403);
  assert.equal(code(wrong), 'bad_code');
  assert.equal(r.links.get('dev-c'), undefined);
  const ok = await post(`${r.base}/pair`, { code: secret, device, token: theirToken });
  assert.equal(ok.status, 200);
  const body = JSON.parse(ok.body) as { device: { deviceId: string; name: string }; token: string };
  assert.deepEqual(body.device, { deviceId: 'dev-a', name: 'Mac A' });
  const stored = r.links.get('dev-c');
  assert.equal(stored?.tokenOut, theirToken);
  assert.equal(stored?.tokenIn, body.token);
  assert.equal(stored?.address, 'http://127.0.0.1:5555');
  assert.deepEqual(r.linked, ['dev-c']);
  // The new token opens the door; the other devices' tokens do not.
  assert.equal((await raw(`${r.base}/snapshot`, { headers: { 'x-ks-device': 'dev-c', authorization: `Bearer ${body.token}` } })).status, 200);
  assert.equal((await raw(`${r.base}/snapshot`, { headers: { 'x-ks-device': 'dev-c', authorization: `Bearer ${r.peer.tokenIn}` } })).status, 401);
  // Used: the same code is dead.
  const again = await post(`${r.base}/pair`, { code: secret, device: { ...device, deviceId: 'dev-d' }, token: theirToken });
  assert.equal(code(again), 'bad_code');
  assert.equal(r.links.get('dev-d'), undefined);
});

test('pair: an expired code is refused', async () => {
  let t = 1_000_000;
  const links = new Links(join(tmpDir(), 'links.json'));
  const offers = new Offers(() => t);
  const door = createDoor({ self: () => ({ deviceId: 'dev-a', name: 'A', version: '1', schemaVersion: 1 }), protocol: 1, links, offers, topics: new Topics(), call: async () => null, log: () => {}, now: () => t });
  const port = await door.listen(0);
  closers.push(() => door.close());
  const { secret } = offers.create();
  t += 10 * 60_000 + 1;
  const res = await post(`http://127.0.0.1:${port}/door/v1/pair`, { code: secret, device: { deviceId: 'dev-c', name: 'C', address: 'http://127.0.0.1:1' }, token: newToken() });
  assert.equal(code(res), 'bad_code');
  assert.equal(links.list().length, 0);
});

test('pair: malformed requests are refused before the code is spent', async () => {
  const r = await rig();
  const { secret } = r.offers.create();
  const good = { deviceId: 'dev-c', name: 'C', address: 'http://127.0.0.1:5555' };
  const tok = newToken();
  for (const [what, body] of [
    ['no body', null],
    ['a short token', { code: secret, device: good, token: 'short' }],
    ['a path as device id', { code: secret, device: { ...good, deviceId: '../x' }, token: tok }],
    ['the door’s own id', { code: secret, device: { ...good, deviceId: 'dev-a' }, token: tok }],
    ['no address', { code: secret, device: { deviceId: 'dev-c', name: 'C' }, token: tok }],
    ['an address with a path', { code: secret, device: { ...good, address: 'http://127.0.0.1:1/x' }, token: tok }],
    ['a code that is not text', { code: 5, device: good, token: tok }],
  ] as [string, unknown][]) {
    const res = await post(`${r.base}/pair`, body);
    assert.ok([400].includes(res.status), `${what}: ${res.status} ${res.body}`);
  }
  assert.equal(r.links.get('dev-c'), undefined);
  const ok = await post(`${r.base}/pair`, { code: secret, device: good, token: tok });
  assert.equal(ok.status, 200, 'the code was still good');
});

test('events: the snapshot first, then each change in order; every change after the snapshot arrives', async () => {
  const r = await rig();
  r.topics.set('cards', 'a', { n: 0 });
  const s = await stream(r);
  await until(() => s.events.length === 1, 'the snapshot');
  assert.deepEqual(s.events[0], { event: 'snapshot', data: { topics: { cards: { a: { n: 0 } } } } });
  for (let i = 1; i <= 20; i++) r.topics.set('cards', 'a', { n: i });
  r.topics.set('sessions', 's1', { ok: true });
  r.topics.delete('cards', 'a');
  await until(() => s.events.length === 23, 'the patches');
  assert.deepEqual(
    s.events.slice(1, 21).map((e) => (e.data as { set: { a: { n: number } } }).set.a.n),
    Array.from({ length: 20 }, (_v, i) => i + 1),
  );
  assert.deepEqual(s.events[21], { event: 'patch', data: { topic: 'sessions', set: { s1: { ok: true } } } });
  assert.deepEqual(s.events[22], { event: 'patch', data: { topic: 'cards', del: ['a'] } });
  assert.deepEqual(r.door.followers(), ['dev-b']);
  s.close();
  await until(() => r.door.followers().length === 0, 'the follower to be gone');
});

test('events: a quiet stream carries a comment line now and then', async () => {
  const r = await rig({ heartbeatMs: 25 });
  const s = await stream(r);
  await until(() => s.comments() >= 2, 'two heartbeats');
  s.close();
});

test('drop ends one device’s streams; close ends all of them and resolves', async () => {
  const r = await rig();
  const s1 = await stream(r);
  const s2 = await stream(r);
  await until(() => s1.events.length === 1 && s2.events.length === 1, 'both snapshots');
  r.door.drop('dev-b');
  await until(() => s1.closed() && s2.closed(), 'the streams to end');
  assert.deepEqual(r.door.followers(), []);
  const s3 = await stream(r);
  await until(() => s3.events.length === 1, 'a new snapshot');
  await r.door.close();
  await until(() => s3.closed(), 'close to end the stream');
});
