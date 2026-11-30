import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { after, test } from 'node:test';
import { OUTBOX_DIR, PEERS_DIR, writeJsonAtomic } from './layout.js';
import { doorProblemWanted } from './door-publish.js';
import { Links, decodeLinkCode, encodeLinkCode } from './links.js';
import { PeerNet, type LinkResult, type OpHandler, type PeerNetOptions } from './net.js';
import { cleanTmp, raw, sleep, tmpDir, until } from './peer-kit.test.js';
import { type Doc, PeerError } from './protocol.js';
import type { PeerStateFile } from './mirror.js';

after(cleanTmp);

const nets: PeerNet[] = [];
after(async () => {
  for (const n of nets.splice(0)) await n.stop();
});

interface Dev {
  net: PeerNet;
  dir: string;
  id: string;
  received: { from: string; op: string; args: Doc }[];
  clock: { offset: number };
}

/** One device: its own folder, a door on 127.0.0.1 (port 0 unless given), short timings. */
function device(id: string, o: { version?: string; needsUpdateRetryMs?: number; dir?: string; port?: number; schemaVersion?: number; ops?: Record<string, OpHandler>; address?: boolean; callTimeoutMs?: number; beforeRequest?: PeerNetOptions['beforeRequest']; afterRequest?: PeerNetOptions['afterRequest']; fetch?: PeerNetOptions['fetch'] } = {}): Dev {
  const dir = o.dir ?? tmpDir();
  const received: Dev['received'] = [];
  const clock = { offset: 0 };
  const holder: { net?: PeerNet } = {};
  const net = new PeerNet({
    dataDir: dir,
    self: () => ({ deviceId: id, name: `Mac ${id}`, version: o.version ?? '1.0.0', schemaVersion: o.schemaVersion ?? 2 }),
    ops: {
      ping: () => ({ version: '1.0.0', name: `Mac ${id}` }),
      record: (from, args) => {
        received.push({ from: from.deviceId, op: 'record', args });
        return { got: args.n ?? null };
      },
      'command.post': (from, args) => {
        received.push({ from: from.deviceId, op: 'command.post', args });
        return null;
      },
      refuse: () => {
        throw new PeerError('refused', 'not today', 409);
      },
      crash: () => {
        throw new Error('internal secret');
      },
      ...o.ops,
    },
    address: () => (o.address === false ? null : `http://127.0.0.1:${holder.net?.port}`),
    addressProblem: () => 'no Tailscale in this test',
    doorPort: o.port ?? 0,
    retryMs: [20],
    idleMs: 5_000,
    heartbeatMs: 40,
    callTimeoutMs: o.callTimeoutMs ?? 10_000,
    ...(o.needsUpdateRetryMs ? { needsUpdateRetryMs: o.needsUpdateRetryMs } : {}),
    writeEveryMs: 20,
    pollMs: 20,
    now: () => Date.now() + clock.offset,
    beforeRequest: o.beforeRequest,
    afterRequest: o.afterRequest,
    ...(o.fetch ? { fetch: o.fetch } : {}),
    log: () => {},
  });
  holder.net = net;
  nets.push(net);
  return { net, dir, id, received, clock };
}

const online = (a: Dev, b: Dev): boolean => !!a.net.peerState(b.id)?.online;

/**
 * Start a device on a port its earlier door just freed. Another socket on this machine (a test in another process, an outgoing connection) can hold a freed port for a moment, and `start()` then leaves the door closed; `openDoor()` is how the daemon tries again, so this does too.
 */
async function startOn(d: Dev): Promise<void> {
  await d.net.start();
  await until(async () => d.net.isDoorOpen || (await d.net.openDoor()), 'the door to open on its old port');
}

/** Link a (offers) and b (accepts); wait until both follow each other. */
async function link(a: Dev, b: Dev): Promise<void> {
  const { code } = a.net.offer();
  await b.net.accept(code);
  await until(() => online(a, b) && online(b, a), 'both devices online');
}

async function pair(o: { schemaA?: number; schemaB?: number; fetchB?: PeerNetOptions['fetch'] } = {}): Promise<{ a: Dev; b: Dev }> {
  const a = device('dev-a', { schemaVersion: o.schemaA });
  const b = device('dev-b', { schemaVersion: o.schemaB, fetch: o.fetchB });
  await a.net.start();
  await b.net.start();
  await link(a, b);
  return { a, b };
}

const mode = (file: string): number => statSync(file).mode & 0o777;
const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return (e as PeerError).code;
  }
  return 'no error';
};

/**
 * A fetch for a device that can be cut and given back while the other device's door stays up: no port is bound again (a freed port can be taken by another socket in between, which made a restart flaky), and the follower's open stream is aborted too.
 */
function cuttable(): { fetch: NonNullable<PeerNetOptions['fetch']>; cut: () => void; restore: () => void } {
  const live = new Set<AbortController>();
  const state = { on: false };
  return {
    fetch: async (url, init) => {
      if (state.on) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      const c = new AbortController();
      live.add(c);
      init?.signal?.addEventListener('abort', () => c.abort());
      return fetch(url, { ...init, signal: c.signal });
    },
    cut: () => {
      state.on = true;
      for (const c of live) c.abort();
      live.clear();
    },
    restore: () => {
      state.on = false;
    },
  };
}

test('link by code: both devices store the link, 0600, and each follows the other', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await a.net.start();
  await b.net.start();
  a.net.topics.set('cards', 'u1', { n: 1 });
  b.net.topics.set('sessions', 's1', { ok: true });
  const { code: offered, expiresAt } = a.net.offer();
  assert.ok(offered.startsWith('ksl1.'));
  assert.ok(expiresAt > Date.now() + 9 * 60_000 && expiresAt <= Date.now() + 10 * 60_000);
  const link = await b.net.accept(offered);
  assert.equal(link.deviceId, 'dev-a');
  await until(() => online(a, b) && online(b, a), 'both online');

  for (const d of [a, b]) {
    assert.equal(mode(join(d.dir, 'links.json')), 0o600);
    const j = JSON.parse(readFileSync(join(d.dir, 'links.json'), 'utf8')) as { v: number; links: { deviceId: string }[] };
    assert.equal(j.v, 1);
    assert.equal(j.links.length, 1);
  }
  assert.deepEqual(a.net.linkList().map((l) => l.deviceId), ['dev-b']);
  assert.deepEqual(b.net.linkList().map((l) => l.deviceId), ['dev-a']);
  // The tokens are paired: each side can call the other.
  assert.deepEqual(await a.net.call('dev-b', 'ping'), { version: '1.0.0', name: 'Mac dev-b' });
  assert.deepEqual(await b.net.call('dev-a', 'ping'), { version: '1.0.0', name: 'Mac dev-a' });
  // Each has the other's topics.
  await until(() => b.net.docs('dev-a', 'cards').u1, 'a’s card at b');
  await until(() => a.net.docs('dev-b', 'sessions').s1, 'b’s session at a');
  assert.deepEqual(b.net.docs('dev-a', 'cards'), { u1: { n: 1 } });
  assert.deepEqual(b.net.docs('dev-b', 'sessions'), { s1: { ok: true } }, 'a device’s own id reads its own topics');
  assert.deepEqual(b.net.all('cards'), [{ deviceId: 'dev-a', id: 'u1', doc: { n: 1 } }]);
  assert.deepEqual(b.net.all('sessions'), []);
  assert.deepEqual(b.net.all('sessions', { includeSelf: true }), [{ deviceId: 'dev-b', id: 's1', doc: { ok: true } }]);
  // devices(): itself first, then the other.
  assert.deepEqual(b.net.devices().map((d) => d.deviceId), ['dev-b', 'dev-a']);
  assert.equal(b.net.devices()[1].defaultName, 'Mac dev-a');
  // A's hello reached b, so b knows a's version and data format.
  await until(() => b.net.peerState('dev-a')?.hello, 'the hello');
  assert.equal(b.net.peerState('dev-a')?.hello?.schemaVersion, 2);
});

test('a wrong code, a code used twice and a code past ten minutes all fail, and link nothing', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  const c = device('dev-c');
  await Promise.all([a.net.start(), b.net.start(), c.net.start()]);
  assert.equal(await code(b.net.accept('nonsense')), 'bad_code', 'not a code at all');
  const first = a.net.offer().code;
  const address = decodeLinkCode(first)?.address as string;
  assert.equal(await code(b.net.accept(encodeLinkCode({ address, secret: 'wrong' }))), 'bad_code', 'a code with the wrong secret');
  assert.deepEqual(b.net.linkList(), []);
  await b.net.accept(first);
  assert.equal(await code(c.net.accept(first)), 'bad_code', 'used once, dead');
  assert.deepEqual(c.net.linkList(), []);
  assert.deepEqual(a.net.linkList().map((l) => l.deviceId), ['dev-b']);

  // Still good just inside ten minutes, dead just after.
  const inside = a.net.offer().code;
  a.clock.offset = 10 * 60_000 - 1_000;
  await c.net.accept(inside);
  assert.deepEqual(c.net.linkList().map((l) => l.deviceId), ['dev-a']);
  c.net.unlink('dev-a');
  a.net.unlink('dev-c');
  a.clock.offset = 0;
  const late = a.net.offer().code;
  a.clock.offset = 10 * 60_000 + 1_000;
  assert.equal(await code(c.net.accept(late)), 'bad_code', 'older than ten minutes');
  assert.deepEqual(c.net.linkList(), []);

  // A new offer withdraws the one before it.
  a.clock.offset = 0;
  const older = a.net.offer().code;
  const newer = a.net.offer().code;
  assert.equal(await code(c.net.accept(older)), 'bad_code', 'replaced by a newer offer');
  await c.net.accept(newer);
  assert.equal(a.net.linkList().some((l) => l.deviceId === 'dev-c'), true);
});

test('a device cannot be linked with itself, and an offer needs an address', async () => {
  const a = device('dev-a');
  await a.net.start();
  assert.equal(await code(a.net.accept(a.net.offer().code)), 'same_device');
  const n = device('dev-n', { address: false });
  await n.net.start();
  assert.equal(await code(Promise.resolve().then(() => n.net.offer())), 'no_address');
  assert.throws(() => n.net.offer(), /no address.*no Tailscale in this test/);
  assert.equal(await code(n.net.accept(a.net.offer().code)), 'no_address');
});

test('the snapshot arrives first and every change after it, in order, as change events', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await a.net.start();
  await b.net.start();
  a.net.topics.set('cards', 'c0', { n: 0 });
  const events: string[] = [];
  b.net.on('change', (id, topic) => events.push(`${id}:${topic}:${Object.keys(b.net.docs(id, topic)).length}`));
  await link(a, b);
  assert.deepEqual(events.slice(0, 1), ['dev-a:cards:1'], 'the snapshot is the first thing, with the card in it');
  for (let i = 1; i <= 10; i++) a.net.topics.set('cards', `c${i}`, { n: i });
  a.net.topics.set('sessions', 's', { ok: 1 });
  a.net.topics.delete('cards', 'c0');
  await until(() => Object.keys(b.net.docs('dev-a', 'cards')).length === 10 && b.net.docs('dev-a', 'sessions').s, 'all patches');
  assert.deepEqual(
    Object.keys(b.net.docs('dev-a', 'cards')).sort(),
    Array.from({ length: 10 }, (_v, i) => `c${i + 1}`).sort(),
  );
  const cards = events.filter((e) => e.startsWith('dev-a:cards:'));
  assert.deepEqual(
    cards.map((e) => Number(e.split(':')[2])),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 10],
    'one event per change, in the order they happened',
  );
  assert.ok(events.includes('dev-a:sessions:1'));
});

test('a follower reconnects after the other door restarts, and the mirror survives a restart of its own', async () => {
  const { a, b } = await pair();
  const port = a.net.port; // a door's port is free again once it stops; the restart below takes it back
  a.net.topics.set('cards', 'u1', { n: 1 });
  await until(() => b.net.docs('dev-a', 'cards').u1, 'the card at b');
  const states: boolean[] = [];
  b.net.on('state', (id, s) => {
    if (id === 'dev-a') states.push(s.online);
  });
  await a.net.stop();
  await until(() => !online(b, a), 'b to see a go');
  assert.equal(b.net.devices().find((d) => d.deviceId === 'dev-a')?.lastSeenAt === new Date(0).toISOString(), false);
  assert.deepEqual(b.net.docs('dev-a', 'cards'), { u1: { n: 1 } }, 'the last copy stays while it is away');
  // a comes back (the daemon restarted): same folder, same port, other contents.
  const a2 = device('dev-a', { dir: a.dir, port });
  a2.net.topics.set('cards', 'u2', { n: 2 });
  await startOn(a2);
  await until(() => online(b, a2), 'b to follow the restarted door');
  await until(() => b.net.docs('dev-a', 'cards').u2, 'the new snapshot');
  assert.deepEqual(b.net.docs('dev-a', 'cards'), { u2: { n: 2 } }, 'a snapshot replaces the copy');
  assert.equal(states[0], false, 'the first thing b heard was that a went away');
  assert.equal(states.at(-1), true, 'and the last that it was back');

  // b restarts while a is away: it still shows a's last copy, offline.
  await a2.net.stop();
  await b.net.stop();
  const b2 = device('dev-b', { dir: b.dir });
  await b2.net.start();
  assert.deepEqual(b2.net.docs('dev-a', 'cards'), { u2: { n: 2 } });
  assert.equal(b2.net.peerState('dev-a')?.online, false);
  assert.equal(b2.net.devices().length, 2);
});

test('calls: a result, a refusal with its code, an op the door does not know, and a crash that does not leak', async () => {
  const { a, b } = await pair();
  assert.deepEqual(await b.net.call('dev-a', 'record', { n: 7 }), { got: 7 });
  assert.deepEqual(a.received, [{ from: 'dev-b', op: 'record', args: { n: 7 } }]);
  await assert.rejects(b.net.call('dev-a', 'refuse'), (e: PeerError) => e.code === 'refused' && e.status === 409);
  await assert.rejects(b.net.call('dev-a', 'no.such.op'), (e: PeerError) => e.code === 'unknown_op' && e.status === 404 && /older ks-flow/.test(e.message));
  await assert.rejects(b.net.call('dev-a', 'constructor'), (e: PeerError) => e.code === 'unknown_op', 'a name on Object.prototype is no op');
  await assert.rejects(b.net.call('dev-a', 'crash'), (e: PeerError) => e.code === 'failed' && !/secret/.test(e.message));
  await assert.rejects(b.net.call('dev-z', 'ping'), (e: PeerError) => e.code === 'not_linked');
  // A refused call is never queued, even with queue: true.
  await assert.rejects(b.net.call('dev-a', 'refuse', {}, { queue: true }), (e: PeerError) => e.code === 'refused');
  assert.deepEqual(b.net.queued('dev-a'), []);
});

test('a call for a device that is away waits in the queue and is delivered, in order, when it is back', async () => {
  const gate = cuttable();
  const { a, b } = await pair({ fetchB: gate.fetch });
  gate.cut();
  await until(() => !online(b, a), 'b to see a go');
  await assert.rejects(b.net.call('dev-a', 'record', { n: 0 }), (e: PeerError) => e.code === 'away', 'without queue: away');
  for (const n of [1, 2, 3]) assert.deepEqual(await b.net.call('dev-a', 'record', { n }, { queue: true }), { queued: true });
  assert.equal(b.net.queued('dev-a').length, 3);
  assert.equal(readdirSync(join(b.dir, OUTBOX_DIR, 'dev-a')).length, 3);
  gate.restore();
  await until(() => a.received.length === 3, 'the three calls at a');
  assert.deepEqual(a.received.map((r) => r.args.n), [1, 2, 3]);
  await until(() => b.net.queued('dev-a').length === 0, 'the queue to empty');
});

test('a call file another process drops into the outbox while the device is online is delivered within seconds', async () => {
  const { a, b } = await pair();
  // The board and the CLIs write exactly this: a whole file, by temp file and rename, into peer-outbox/<device>/.
  const file = join(b.dir, OUTBOX_DIR, 'dev-a', `${Date.now()}-99999-0.json`);
  writeJsonAtomic(file, { v: 1, id: 'by-hand-1', op: 'record', args: { n: 7 }, createdAt: new Date().toISOString(), expiresAt: null });
  await until(() => a.received.some((r) => r.args.n === 7), 'the hand-made call at a', 10_000);
  await until(() => !existsSync(file), 'the file to be deleted once delivered', 10_000);
  assert.deepEqual(a.received.map((r) => r.from), ['dev-b']);
  // A second one, dropped later, goes the same way.
  writeJsonAtomic(join(b.dir, OUTBOX_DIR, 'dev-a', `${Date.now()}-99999-1.json`), { v: 1, id: 'by-hand-2', op: 'record', args: { n: 8 }, createdAt: new Date().toISOString(), expiresAt: null });
  await until(() => a.received.some((r) => r.args.n === 8), 'the second call', 10_000);
});

test('checkQueues() leaves a device that is away alone, and a file for a device that is not linked', async () => {
  const gate = cuttable();
  const { a, b } = await pair({ fetchB: gate.fetch });
  gate.cut();
  await until(() => !online(b, a), 'b to see a go');
  writeJsonAtomic(join(b.dir, OUTBOX_DIR, 'dev-a', `${Date.now()}-99999-0.json`), { v: 1, id: 'w', op: 'record', args: { n: 1 }, createdAt: new Date().toISOString(), expiresAt: null });
  writeJsonAtomic(join(b.dir, OUTBOX_DIR, 'dev-zzz', `${Date.now()}-99999-0.json`), { v: 1, id: 'z', op: 'record', args: {}, createdAt: new Date().toISOString(), expiresAt: null });
  b.net.checkQueues();
  await sleep(150); // nothing to wait for: it checks that nothing happens, and a late check is as good as an early one
  assert.equal(b.net.queued('dev-a').length, 1, 'waits for its device');
  assert.equal(readdirSync(join(b.dir, OUTBOX_DIR, 'dev-zzz')).length, 1, 'nobody to send it to: left as it is');
  gate.restore();
  await until(() => a.received.length === 1, 'delivery when it is back');
});

test('beforeRequest runs before an offer or an accept is carried out (not an unlink), and a throw refuses the request', async () => {
  const seen: string[] = [];
  let published = false;
  const a = device('dev-a', {
    address: false,
    beforeRequest: (req) => {
      seen.push(req.kind);
      if (req.id === 'boom') throw new PeerError('no_tailscale', 'Tailscale is off', 409);
      published = true;
    },
  });
  await a.net.start();
  ask(a.dir, { id: 'r1', kind: 'offer' });
  const r = await resultOf(a.dir, 'r1');
  assert.equal(r.ok, false, 'no address, so the offer is still refused: the hook cannot make one in this test');
  assert.deepEqual(seen, ['offer']);
  ask(a.dir, { id: 'boom', kind: 'accept', code: 'x' });
  assert.match((await resultOf(a.dir, 'boom')).error ?? '', /Tailscale is off/);
  ask(a.dir, { id: 'r3', kind: 'unlink', deviceId: 'dev-q' });
  await resultOf(a.dir, 'r3');
  assert.deepEqual(seen, ['offer', 'accept'], 'unlink does not publish anything');
  assert.equal(published, true);
});

test('a hook that makes the address lets the very first offer succeed', async () => {
  let address: string | null = null;
  const dir = tmpDir();
  const holder: { net?: PeerNet } = {};
  const net = new PeerNet({
    dataDir: dir,
    self: () => ({ deviceId: 'dev-a', name: 'A', version: '1', schemaVersion: 1 }),
    ops: {},
    address: () => address,
    doorPort: 0,
    pollMs: 20,
    beforeRequest: () => {
      address = `http://127.0.0.1:${holder.net?.port}`;
    },
    log: () => {},
  });
  holder.net = net;
  nets.push(net);
  await net.start();
  ask(dir, { id: 'first', kind: 'offer' });
  const r = await resultOf(dir, 'first');
  assert.equal(r.ok, true);
  assert.ok(r.code?.startsWith('ksl1.'));
});

test('a call that times out while the device still looks online is queued and tried again, not forgotten', async () => {
  let slowCalls = 0;
  const a = device('dev-a', {
    ops: {
      slow: () => {
        slowCalls++;
        return null;
      },
    },
  });
  // The first call to `slow` reaches a, but its answer never gets back to b in time: what b's fetch throws when its own time limit passes. No real wait, so a loaded machine cannot change what the test sees.
  let timedOut = false;
  const b = device('dev-b', {
    fetch: async (url, init) => {
      const res = await fetch(url, init);
      if (!timedOut && String(url).endsWith('/call')) {
        const sent = JSON.parse(String(init?.body ?? '{}')) as { op?: string };
        if (sent.op === 'slow') {
          timedOut = true;
          await res.arrayBuffer();
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        }
      }
      return res;
    },
  });
  await a.net.start();
  await b.net.start();
  await link(a, b);
  assert.deepEqual(await b.net.call('dev-a', 'slow', {}, { queue: true }), { queued: true });
  await until(() => slowCalls === 2 && b.net.queued('dev-a').length === 0, 'the second delivery and an empty queue');
  assert.equal(online(b, a), true, 'the stream was up all along');
});

test('a call made while older ones still wait goes behind them', async () => {
  const gate = cuttable();
  const { a, b } = await pair({ fetchB: gate.fetch });
  gate.cut();
  await until(() => !online(b, a), 'b to see a go');
  await b.net.call('dev-a', 'record', { n: 1 }, { queue: true });
  gate.restore();
  await until(() => online(b, a), 'b online again');
  await b.net.call('dev-a', 'record', { n: 2 }, { queue: true });
  await until(() => a.received.length === 2, 'both calls');
  assert.deepEqual(a.received.map((r) => r.args.n), [1, 2]);
});

test('a queued command expires after 15 minutes; a call that does not expire waits as long as it takes', async () => {
  // The door of a stays up the whole time: b's fetch is cut and given back, and the 15 minutes pass on b's injected clock.
  const gate = cuttable();
  const a = device('dev-a');
  const b = device('dev-b', { fetch: gate.fetch });
  await a.net.start();
  await b.net.start();
  await link(a, b);
  gate.cut();
  await until(() => !online(b, a), 'b to see a go');
  await b.net.call('dev-a', 'command.post', { doc: { uid: 'u1' } }, { queue: true });
  await b.net.call('dev-a', 'record', { n: 1 }, { queue: true });
  const q = b.net.queued('dev-a');
  assert.equal(q[0].expiresAt && Date.parse(q[0].expiresAt) - Date.parse(q[0].createdAt), 15 * 60_000);
  assert.equal(q[1].expiresAt, null);
  assert.equal(a.received.length, 0, 'nothing was delivered while b could not reach a');
  b.clock.offset = 15 * 60_000 + 1_000;
  gate.restore();
  await until(() => a.received.length === 1 && b.net.queued('dev-a').length === 0, 'the queue to empty');
  assert.deepEqual(a.received.map((r) => r.op), ['record'], 'the command was dropped, never sent');
});

test('a call that was queued and is then refused moves to failed/ and the rest goes on', async () => {
  const gate = cuttable();
  const { a, b } = await pair({ fetchB: gate.fetch });
  gate.cut();
  await until(() => !online(b, a), 'b to see a go');
  await b.net.call('dev-a', 'refuse', {}, { queue: true }); // refused only when delivered: queued first
  await b.net.call('dev-a', 'record', { n: 2 }, { queue: true });
  assert.equal(b.net.queued('dev-a').length, 2);
  gate.restore();
  await until(() => a.received.length === 1 && b.net.queued('dev-a').length === 0, 'the queue to empty');
  const failed = readdirSync(join(b.dir, OUTBOX_DIR, 'failed'));
  assert.equal(failed.length, 1);
  const j = JSON.parse(readFileSync(join(b.dir, OUTBOX_DIR, 'failed', failed[0]), 'utf8')) as { op: string; error: { code: string } };
  assert.equal(j.op, 'refuse');
  assert.equal(j.error.code, 'refused');
});

test('a change from a device on an older data format is refused with needs_update; reads still work', async () => {
  const { a, b } = await pair({ schemaA: 2, schemaB: 1 });
  await until(() => a.net.peerState('dev-b')?.hello, 'a to know b’s data format');
  await assert.rejects(b.net.call('dev-a', 'record', { n: 1 }), (e: PeerError) => e.code === 'needs_update' && e.status === 409);
  assert.equal(a.received.length, 0);
  assert.ok(await b.net.call('dev-a', 'ping'));
  // The other way round (the newer device calling the older one) is fine.
  assert.deepEqual(await a.net.call('dev-b', 'record', { n: 3 }), { got: 3 });
  // What the caller sends with the call (x-ks-schema) is what counts: b's data format is 1 whatever its device topic says.
  b.net.topics.set('device', 'dev-b', { deviceId: 'dev-b', schemaVersion: 2 });
  await until(() => (a.net.docs('dev-b', 'device')['dev-b'] as { schemaVersion?: number } | undefined)?.schemaVersion === 2, 'the device topic at a');
  assert.equal(await code(b.net.call('dev-a', 'record', { n: 4 })), 'needs_update');
  assert.equal(a.received.length, 0);
});

test('M4: a queued change answered needs_update waits in the queue (not failed/, not thrown) and is delivered once the device writes the new data format', async () => {
  const bOpts = { schemaVersion: 1, needsUpdateRetryMs: 30 };
  const a = device('dev-a', { schemaVersion: 2 });
  const b = device('dev-b', bOpts);
  await a.net.start();
  await b.net.start();
  await link(a, b);
  await until(() => a.net.peerState('dev-b')?.hello, 'a to know b’s data format');
  // A direct call that asks to be queued: refused for the data format, so it waits.
  assert.deepEqual(await b.net.call('dev-a', 'record', { n: 1 }, { queue: true }), { queued: true });
  assert.equal(b.net.queued('dev-a').length, 1);
  // It is retried (the device is online), and refused again: still there, never in failed/.
  await sleep(150);
  assert.equal(a.received.length, 0);
  assert.equal(b.net.queued('dev-a').length, 1);
  assert.equal(existsSync(join(b.dir, OUTBOX_DIR, 'failed')) ? readdirSync(join(b.dir, OUTBOX_DIR, 'failed')).length : 0, 0, 'nothing in failed/');
  // A call without `queue` still throws it, as before.
  await assert.rejects(b.net.call('dev-a', 'record', { n: 9 }), (e: PeerError) => e.code === 'needs_update');
  // b is updated: the next retry delivers it.
  bOpts.schemaVersion = 2;
  await until(() => a.received.length === 1 && b.net.queued('dev-a').length === 0, 'the waiting change to be delivered');
  assert.deepEqual(a.received[0].args, { n: 1 });
});

test('37 M3: a person.write answered bad_request by a master on an older build waits in the queue (not failed/, not thrown), is named by oldMasters(), and is delivered once the master is updated; the name goes when the queue empties', async () => {
  const master = { updated: false };
  const a = device('dev-a', {
    version: '1.0.0',
    ops: {
      'person.write': (_from, args) => {
        if (!master.updated) throw new PeerError('bad_request', 'a field it does not know', 400);
        a.received.push({ from: 'dev-b', op: 'person.write', args });
        return { ok: true, applied: true };
      },
    },
  });
  const b = device('dev-b', { version: '1.1.0', needsUpdateRetryMs: 30 });
  await a.net.start();
  await b.net.start();
  await link(a, b);
  await until(() => b.net.peerState('dev-a')?.hello, 'b to know a’s version');
  const args = { coll: 'reminders', op: 'set', id: 'n1', doc: { uid: 'n1', text: 'x' } };
  assert.deepEqual(await b.net.call('dev-a', 'person.write', args, { queue: true }), { queued: true });
  assert.equal(b.net.queued('dev-a').length, 1);
  assert.deepEqual(b.net.oldMasters(), [{ deviceId: 'dev-a', version: '1.0.0' }]);
  // Retried (the device is online) and answered the same: still there, never in failed/.
  await sleep(150);
  assert.equal(a.received.length, 0);
  assert.equal(b.net.queued('dev-a').length, 1);
  assert.equal(existsSync(join(b.dir, OUTBOX_DIR, 'failed')) ? readdirSync(join(b.dir, OUTBOX_DIR, 'failed')).length : 0, 0, 'nothing in failed/');
  assert.equal(b.net.oldMasters().length, 1);
  // The master is updated: the next retry delivers it, and nothing is named any more.
  master.updated = true;
  await until(() => a.received.length === 1 && b.net.queued('dev-a').length === 0, 'the waiting change to be delivered');
  assert.deepEqual([a.received[0].args.coll, a.received[0].args.op, a.received[0].args.id], ['reminders', 'set', 'n1'], 'sent with the times it was queued with');
  assert.deepEqual(b.net.oldMasters(), []);
});

test('37 M3: a bad_request from a master on the same build (or a newer one) is final as before: thrown to the caller, nothing queued, nothing named', async () => {
  const a = device('dev-a', {
    version: '1.1.0',
    ops: {
      'person.write': () => {
        throw new PeerError('bad_request', 'a doc it refuses', 400);
      },
    },
  });
  const b = device('dev-b', { version: '1.1.0', needsUpdateRetryMs: 30 });
  await a.net.start();
  await b.net.start();
  await link(a, b);
  await until(() => b.net.peerState('dev-a')?.hello, 'b to know a’s version');
  await assert.rejects(b.net.call('dev-a', 'person.write', { coll: 'reminders', op: 'set', id: 'n1' }, { queue: true }), (e: PeerError) => e.code === 'bad_request');
  assert.deepEqual(b.net.oldMasters(), []);
  assert.equal(b.net.queued('dev-a').length, 0);
});

/** A raw call to a's door as b (the token a gave it), with the headers given. */
function rawCall(a: Dev, op: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  const link = new Links(join(a.dir, 'links.json')).get('dev-b');
  return raw(`http://127.0.0.1:${a.net.port}/door/v1/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ks-device': 'dev-b', authorization: `Bearer ${link?.tokenIn}`, ...headers },
    body: JSON.stringify({ op, args: { n: 7 } }),
  });
}
const errCode = (r: { body: string }): string => (JSON.parse(r.body) as { error?: { code: string } }).error?.code ?? '';

test('x-ks-schema: the header decides; with none, what is known; with nothing known, a change is refused and a read is not', async () => {
  const a = device('dev-a');
  await a.net.start();
  // dev-b is linked at a, but a has never heard from it: no hello, no device record.
  new Links(join(a.dir, 'links.json')).upsert({ deviceId: 'dev-b', name: 'Mac dev-b', address: 'http://127.0.0.1:9', tokenOut: 'x'.repeat(40), tokenIn: 'y'.repeat(40), linkedAt: new Date().toISOString() });
  const none = await rawCall(a, 'record');
  assert.equal(none.status, 409);
  assert.equal(errCode(none), 'needs_update');
  assert.match(JSON.parse(none.body).error.message, /not known here yet/);
  assert.equal(a.received.length, 0);
  assert.equal((await rawCall(a, 'ping')).status, 200, 'ping stays allowed');
  const older = await rawCall(a, 'record', { 'x-ks-schema': '1' });
  assert.equal(errCode(older), 'needs_update');
  assert.match(JSON.parse(older.body).error.message, /older data format \(1, this device 2\)/);
  const same = await rawCall(a, 'record', { 'x-ks-schema': '2' });
  assert.equal(same.status, 200);
  assert.deepEqual(a.received.map((r) => r.args.n), [7]);
  // A header that is not a whole number counts as none.
  assert.equal(errCode(await rawCall(a, 'record', { 'x-ks-schema': 'two' })), 'needs_update');
});

test('x-ks-schema: with no header, the caller’s hello (or device record) at the door is what is known', async () => {
  const { a } = await pair({ schemaA: 2, schemaB: 2 });
  await until(() => a.net.peerState('dev-b')?.hello, 'a to know b’s data format');
  assert.equal((await rawCall(a, 'record')).status, 200);
  assert.deepEqual(a.received.map((r) => r.args.n), [7]);
});

test('a wrong token, a device that is not linked, and a request from a web page are refused at the door', async () => {
  const { a, b } = await pair();
  const base = `http://127.0.0.1:${a.net.port}/door/v1`;
  const bToA = new Links(join(b.dir, 'links.json')).get('dev-a');
  assert.ok(bToA);
  const call = (headers: Record<string, string>) => raw(`${base}/call`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ op: 'record', args: { n: 99 } }) });
  assert.equal((await call({ 'x-ks-device': 'dev-b', authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await call({ 'x-ks-device': 'dev-x', authorization: `Bearer ${bToA.tokenOut}` })).status, 401);
  assert.equal((await call({ 'x-ks-device': 'dev-b', authorization: `Bearer ${bToA.tokenOut}`, origin: 'https://evil.example' })).status, 403);
  assert.equal(a.received.length, 0, 'none of them ran anything');
  assert.equal((await call({ 'x-ks-device': 'dev-b', authorization: `Bearer ${bToA.tokenOut}` })).status, 200);
  assert.equal(a.received.length, 1);
  assert.equal((await raw(`${base}/hello`, { headers: { origin: 'https://evil.example' } })).status, 403);
});

test('unlink: the other device is told it is not linked; with forget the last copy stays, without it is deleted', async () => {
  const { a, b } = await pair();
  a.net.topics.set('cards', 'u1', { n: 1 });
  b.net.topics.set('cards', 'u2', { n: 2 });
  await until(() => b.net.docs('dev-a', 'cards').u1 && a.net.docs('dev-b', 'cards').u2, 'cards both ways');
  const changes: string[] = [];
  a.net.on('change', (id, topic) => changes.push(`${id}:${topic}`));
  assert.equal(a.net.unlink('dev-b'), true);
  assert.equal(a.net.unlink('dev-b'), false);
  assert.deepEqual(a.net.linkList(), []);
  assert.equal(existsSync(join(a.dir, PEERS_DIR, 'dev-b')), false, 'deleted without forget');
  assert.deepEqual(a.net.devices().map((d) => d.deviceId), ['dev-a']);
  assert.ok(changes.includes('dev-b:cards'), 'consumers are told the cards are gone');
  await assert.rejects(a.net.call('dev-b', 'ping'), (e: PeerError) => e.code === 'not_linked');
  await until(() => b.net.peerState('dev-a')?.unlinked, 'b to learn it is unlinked');
  assert.equal(online(b, a), false);
  assert.match(b.net.peerState('dev-a')?.error ?? '', /not linked/);
  await assert.rejects(b.net.call('dev-a', 'ping'), (e: PeerError) => e.code === 'not_linked' || e.code === 'bad_token');
  assert.equal(a.received.length, 0);
  assert.deepEqual(b.net.docs('dev-a', 'cards'), { u1: { n: 1 } }, 'b keeps what it had');
  // Forget on b keeps the files and marks them.
  assert.equal(b.net.unlink('dev-a', { forget: true }), true);
  const state = JSON.parse(readFileSync(join(b.dir, PEERS_DIR, 'dev-a', 'state.json'), 'utf8')) as PeerStateFile;
  assert.equal(state.forgotten, true);
  assert.deepEqual(b.net.docs('dev-a', 'cards'), { u1: { n: 1 } });
  assert.equal(b.net.devices().find((d) => d.deviceId === 'dev-a')?.forgotten, true);
  assert.deepEqual(b.net.linkList(), []);
});

test('unlink drops what was waiting for that device; linking again clears a forget', async () => {
  const { a, b } = await pair();
  await a.net.stop();
  await until(() => !online(b, a), 'b to see a go');
  await b.net.call('dev-a', 'record', { n: 1 }, { queue: true });
  b.net.unlink('dev-a', { forget: true });
  assert.deepEqual(b.net.queued('dev-a'), []);
  // The same net comes back, still linked with b: its follower of b runs and retries (b no longer knows it), and b links again while it does.
  await startOn(a);
  await until(() => a.net.peerState('dev-b')?.unlinked === true, 'a to be told that b dropped it');
  await link(a, b);
  assert.equal(b.net.devices().find((d) => d.deviceId === 'dev-a')?.forgotten, undefined);
  assert.equal(a.received.length, 0, 'the dropped call was never sent');
});

test('door.json says where the door listens and how it is published', async () => {
  const a = device('dev-a');
  await a.net.start();
  const read = () => JSON.parse(readFileSync(join(a.dir, 'door.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(read().v, 1);
  assert.equal(read().port, a.net.port);
  assert.equal(read().tailnetPort, 8460);
  assert.equal(read().address, `http://127.0.0.1:${a.net.port}`);
  assert.equal(read().published, false);
  assert.equal(read().error, null);
  assert.ok(Date.parse(read().updatedAt as string) > 0);
  a.net.updateDoor({ published: false, error: 'HTTPS is not enabled' });
  assert.equal(read().error, 'HTTPS is not enabled');
  a.net.updateDoor({ published: true, error: null, tailnetPort: 9000 });
  assert.equal(read().published, true);
  assert.equal(read().tailnetPort, 9000);
});

const resultOf = async (dir: string, id: string): Promise<LinkResult> => {
  const file = join(dir, 'link-result.json');
  return until(() => {
    try {
      const j = JSON.parse(readFileSync(file, 'utf8')) as LinkResult;
      return j.id === id ? j : null;
    } catch {
      return null;
    }
  }, `the result of ${id}`);
};
const ask = (dir: string, req: Record<string, unknown>): void => writeJsonAtomic(join(dir, 'link-request.json'), { v: 1, at: new Date().toISOString(), ...req });

test('link-request.json: offer, accept and unlink are asked through a file and answered in link-result.json', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await a.net.start();
  await b.net.start();
  ask(a.dir, { id: 'r1', kind: 'offer' });
  const offered = await resultOf(a.dir, 'r1');
  assert.equal(offered.ok, true);
  assert.ok(offered.code?.startsWith('ksl1.'));
  assert.ok(Date.parse(offered.expiresAt as string) > Date.now());
  assert.equal(existsSync(join(a.dir, 'link-request.json')), false, 'the request is taken');
  ask(b.dir, { id: 'r2', kind: 'accept', code: 'nonsense' });
  const bad = await resultOf(b.dir, 'r2');
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? '', /link code/);
  ask(b.dir, { id: 'r3', kind: 'accept', code: offered.code });
  const accepted = await resultOf(b.dir, 'r3');
  assert.deepEqual(accepted.link, { deviceId: 'dev-a', name: 'Mac dev-a' });
  await until(() => online(a, b) && online(b, a), 'both online');
  ask(a.dir, { id: 'r4', kind: 'unlink', deviceId: 'dev-b', forget: true });
  assert.equal((await resultOf(a.dir, 'r4')).ok, true);
  assert.deepEqual(a.net.linkList(), []);
  assert.equal(a.net.devices().find((d) => d.deviceId === 'dev-b')?.forgotten, true);
  ask(a.dir, { id: 'r5', kind: 'unlink', deviceId: 'dev-b' });
  const again = await resultOf(a.dir, 'r5');
  assert.equal(again.ok, false);
  ask(a.dir, { id: 'r6', kind: 'unlink' });
  assert.equal((await resultOf(a.dir, 'r6')).ok, false);
  ask(a.dir, { id: 'r7', kind: 'shout' });
  assert.equal((await resultOf(a.dir, 'r7')).ok, false);
});

test('link-request.json: a request older than two minutes is not carried out, and an id is carried out once', async () => {
  const a = device('dev-a');
  await a.net.start();
  ask(a.dir, { id: 'old', kind: 'offer', at: new Date(Date.now() - 3 * 60_000).toISOString() });
  const old = await resultOf(a.dir, 'old');
  assert.equal(old.ok, false);
  assert.match(old.error ?? '', /older than two minutes/);
  ask(a.dir, { id: 'once', kind: 'offer' });
  const first = await resultOf(a.dir, 'once');
  ask(a.dir, { id: 'once', kind: 'offer' });
  await sleep(100);
  assert.deepEqual(await resultOf(a.dir, 'once'), first, 'the second request with that id changed nothing');
  assert.equal(existsSync(join(a.dir, 'link-request.json')), true, 'and was left where it is');
  // Garbage in the request file is not a crash.
  writeJsonAtomic(join(a.dir, 'link-request.json'), { not: 'a request' });
  await sleep(60);
  ask(a.dir, { id: 'after', kind: 'offer' });
  assert.equal((await resultOf(a.dir, 'after')).ok, true);
});

test('link-request.json is also served by checkRequests() when the poll is off', async () => {
  const dir = tmpDir();
  const holder: { net?: PeerNet } = {};
  const net = new PeerNet({
    dataDir: dir,
    self: () => ({ deviceId: 'dev-a', name: 'A', version: '1', schemaVersion: 1 }),
    ops: {},
    address: () => `http://127.0.0.1:${holder.net?.port}`,
    doorPort: 0,
    pollMs: 0,
    log: () => {},
  });
  holder.net = net;
  nets.push(net);
  await net.start();
  ask(dir, { id: 'x', kind: 'offer' });
  await sleep(80);
  assert.equal(existsSync(join(dir, 'link-result.json')), false, 'nothing watches the file');
  net.checkRequests();
  assert.equal((await resultOf(dir, 'x')).ok, true);
});

test('stop closes the door and every follower; the process has nothing left to wait for', async () => {
  const { a, b } = await pair();
  await a.net.stop();
  await b.net.stop();
  await assert.rejects(fetch(`http://127.0.0.1:${a.net.port || 1}/door/v1/hello`));
  await a.net.stop(); // a second stop is harmless
});

test('a door that cannot open (its port is taken): start does not throw, door.json and the answers say why, openDoor tries again', async () => {
  const taken = createServer();
  await new Promise<void>((r) => taken.listen(0, '127.0.0.1', () => r()));
  const port = (taken.address() as { port: number }).port;
  const a = device('dev-a', { port });
  try {
    await a.net.start();
    assert.equal(a.net.isDoorOpen, false);
    assert.match(a.net.doorError ?? '', new RegExp(`could not open on port ${port}`));
    assert.match(a.net.doorError ?? '', /taken/);
    const read = () => JSON.parse(readFileSync(join(a.dir, 'door.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(read().port, 0);
    assert.equal(read().address, null);
    assert.equal(read().published, false);
    assert.match(read().error as string, /could not open on port/);
    // A person asking to link gets the reason at once, not a time-out.
    ask(a.dir, { id: 'o1', kind: 'offer' });
    const offered = await resultOf(a.dir, 'o1');
    assert.equal(offered.ok, false);
    assert.match(offered.error ?? '', /could not open on port/);
    assert.match(offered.error ?? '', /ks-flow restart/);
    ask(a.dir, { id: 'o2', kind: 'accept', code: 'ksl1.x' });
    assert.match((await resultOf(a.dir, 'o2')).error ?? '', /could not open on port/);
    // Unlinking needs no door.
    ask(a.dir, { id: 'o3', kind: 'unlink', deviceId: 'dev-z' });
    assert.match((await resultOf(a.dir, 'o3')).error ?? '', /not linked/);
    // Still closed: the same answer; once the port is free, the next try opens it.
    assert.equal(await a.net.openDoor(), false);
    await new Promise<void>((r) => taken.close(() => r()));
    // The freed port can be held for a moment by another socket on this machine: try again until it opens.
    await until(() => a.net.openDoor(), 'the door to open on the freed port');
    assert.equal(a.net.isDoorOpen, true);
    assert.equal(a.net.doorError, null);
    assert.equal(read().port, port);
    assert.equal(read().error, null);
    ask(a.dir, { id: 'o4', kind: 'offer' });
    assert.equal((await resultOf(a.dir, 'o4')).ok, true);
  } finally {
    taken.close();
  }
});

test('a closed door is a problem entry only with a link or a link request; for a Mac with neither it is one log line and door.json', async () => {
  const taken = createServer();
  await new Promise<void>((r) => taken.listen(0, '127.0.0.1', () => r()));
  const port = (taken.address() as { port: number }).port;
  let asked = false;
  let links = 0;
  const wanted: boolean[] = [];
  const holder: { a?: Dev } = {};
  const a = device('dev-a', {
    port,
    afterRequest: (req) => {
      // What the daemon does after a request (daemon.ts afterRequest, doorOpenProblem).
      if (req.kind !== 'unlink' && !holder.a?.net.isDoorOpen) asked = true;
      wanted.push(doorProblemWanted({ open: !!holder.a?.net.isDoorOpen, links, asked }));
    },
  });
  holder.a = a;
  try {
    await a.net.start();
    // At start: closed, no link, nobody asked: no entry.
    assert.equal(doorProblemWanted({ open: a.net.isDoorOpen, links, asked }), false);
    assert.match(JSON.parse(readFileSync(join(a.dir, 'door.json'), 'utf8')).error as string, /could not open on port/, 'door.json still says why');
    // The first link request while closed: the entry appears.
    ask(a.dir, { id: 'o1', kind: 'offer' });
    assert.equal((await resultOf(a.dir, 'o1')).ok, false);
    await until(() => wanted.length === 1, 'the request to be carried out');
    assert.deepEqual(wanted, [true]);
    // An unlink asks nothing.
    asked = false;
    ask(a.dir, { id: 'o2', kind: 'unlink', deviceId: 'dev-z' });
    await until(() => wanted.length === 2, 'the unlink');
    assert.equal(wanted[1], false);
    // A Mac with a link has the entry without anyone asking; once the door opens, none.
    links = 1;
    assert.equal(doorProblemWanted({ open: false, links, asked: false }), true);
    assert.equal(doorProblemWanted({ open: true, links, asked: true }), false);
  } finally {
    taken.close();
  }
});

test('a request that needs the door tries to open it once more before it fails (a freed port is enough)', async () => {
  const taken = createServer();
  await new Promise<void>((r) => taken.listen(0, '127.0.0.1', () => r()));
  const port = (taken.address() as { port: number }).port;
  const a = device('dev-a', { port });
  await a.net.start();
  assert.equal(a.net.isDoorOpen, false);
  await new Promise<void>((r) => taken.close(() => r()));
  ask(a.dir, { id: 'again', kind: 'offer' });
  assert.equal((await resultOf(a.dir, 'again')).ok, true);
  assert.equal(a.net.isDoorOpen, true);
});

test('link-result.json is written with mode 0600, and afterRequest runs once per carried-out request', async () => {
  const after: string[] = [];
  const a = device('dev-a');
  (a.net as unknown as { opts: PeerNetOptions }).opts.afterRequest = (req) => after.push(`${req.kind}:${req.id}`);
  await a.net.start();
  ask(a.dir, { id: 'm1', kind: 'offer' });
  assert.equal((await resultOf(a.dir, 'm1')).ok, true);
  assert.equal(mode(join(a.dir, 'link-result.json')), 0o600);
  ask(a.dir, { id: 'm2', kind: 'unlink', deviceId: 'dev-z' });
  await resultOf(a.dir, 'm2');
  await until(() => after.length === 2, 'afterRequest twice');
  assert.deepEqual(after, ['offer:m1', 'unlink:m2']);
  assert.equal(a.net.hasOpenOffer(), true, 'the offered code is still open');
});

// ── the two clocks (lib/linked-time.ts): the door's hello carries its time ──────

test('the clocks: the follower compares the door\'s time at each hello, ahead and behind; a later hello within the limit says so; an older door that sends no time says nothing', async () => {
  const { ClockWatch } = await import('../linked-time.js');
  for (const offset of [10 * 60_000, -10 * 60_000]) {
    const a = device('dev-a');
    a.clock.offset = offset;
    const gate = cuttable();
    const b = device('dev-b', { fetch: gate.fetch });
    const seen: number[] = [];
    b.net.on('clock', (id, skew) => {
      if (id === 'dev-a') seen.push(skew);
    });
    await a.net.start();
    await b.net.start();
    await link(a, b);
    await until(() => seen.length >= 1, 'a hello');
    assert.ok(Math.abs(seen[0] - offset) < 5_000, `${seen[0]} ≈ ${offset}`);
    const watch = new ClockWatch();
    assert.equal(watch.seen('dev-a', seen[0]), 'raise');
    // A's clock is put right; B's next hello (after A comes back) is within the limit.
    a.clock.offset = 0;
    gate.cut();
    await until(() => !online(b, a), 'b to see a go');
    gate.restore();
    await until(() => seen.length >= 2, 'a later hello');
    assert.ok(Math.abs(seen[1]) < 5_000);
    assert.equal(watch.seen('dev-a', seen[1]), 'solve');
    // The stored hello does not carry the time (it changes at every hello).
    assert.equal((b.net.peerState('dev-a')?.hello as { now?: string } | null | undefined)?.now, undefined);
  }
  // An older door: its hello has no `now`.
  const old = device('dev-a');
  old.clock.offset = 60 * 60_000;
  const stripNow: PeerNetOptions['fetch'] = async (url, init) => {
    const res = await fetch(url, init);
    if (!String(url).endsWith('/hello')) return res;
    const j = (await res.json()) as Record<string, unknown>;
    delete j.now;
    return new Response(JSON.stringify(j), { status: res.status, headers: { 'content-type': 'application/json' } });
  };
  const nb = device('dev-b', { fetch: stripNow });
  const none: number[] = [];
  nb.net.on('clock', (_id, skew) => none.push(skew));
  await old.net.start();
  await nb.net.start();
  await link(old, nb);
  await until(() => !!nb.net.peerState('dev-a')?.hello, 'the hello');
  await sleep(50);
  assert.deepEqual(none, []);
});
