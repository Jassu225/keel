// Person-level writes that wait for a master that is not the master any more
// (lib/peer/person-queue.ts; docs/ks-flow-links-spec.md section 23, part 1,
// finding 1). Two and three devices in one process, each with a memory store, a
// data folder and a PeerNet whose op table is the daemon's; no Tailscale, no
// real store or folder. A device is "away" for another when its fetch fails.
import { strict as assert } from 'node:assert';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { MemoryDocDb } from '../db/docdb.js';
import { Outbox, type DocStore, type StoreOp } from '../db/outbox.js';
import { createMemoryProvider } from '../db/providers/memory.js';
import { stampAll } from '../person-rows.js';
import { DEFAULT_FIRESTORE_ROOT, devicePrefix, refusePersonWrites } from '../db/rooted.js';
import type { DbProvider, ReminderDoc } from '../db/types.js';
import { PORT_PATH } from '../first-copy.js';
import { MasterTakeover, readTakeover, takeoverBlock } from '../master-takeover.js';
import { AwayQueue } from './away-queue.js';
import { PeerNet } from './net.js';
import { applyPersonWrite, buildOps, personAccess, READ_ONLY_OPS } from './ops.js';
import { PersonQueueKeeper } from './person-queue.js';
import { cleanTmp, sleep, tmpDir, until } from './peer-kit.test.js';
import { type Doc, PeerError } from './protocol.js';

after(cleanTmp);
const nets: PeerNet[] = [];
after(async () => {
  for (const n of nets.splice(0)) await n.stop();
});

const P = 'proj';
// A time in the past whatever the day the tests run: a time more than five minutes ahead of the receiver's clock is never stored (section 36, M1).
const note = (uid: string, text: string, createdAt = '2026-11-29T10:00:00.000Z'): Doc => ({ uid, projectId: P, kind: 'note', text, createdAt });
const wr = (uid: string, text: string): Doc => ({ coll: 'reminders', op: 'set', id: uid, doc: note(uid, text) });

interface Dev {
  id: string;
  dir: string;
  net: PeerNet;
  provider: DbProvider;
  /** Who this device's settings name as the master. */
  view: { master: string };
  /** While true, every call this device makes to another device's door fails (the other is away). */
  cut: { on: boolean; calls: number };
  taking: { on: boolean };
  /** While `on`, writing a waiting note whose id is `id` (any when unset) fails; `applied` lists every note written, in order. */
  applyFail: { on: boolean; id?: string; applied: string[] };
  keeper: PersonQueueKeeper;
  queue: AwayQueue;
  log: string[];
}

function device(id: string, master: string, o: { provider?: DbProvider; retryMs?: number } = {}): Dev {
  const dir = tmpDir();
  const provider = o.provider ?? createMemoryProvider();
  const holder: { net?: PeerNet; dev?: Dev } = {};
  const view = { master };
  const cut = { on: false, calls: 0 };
  const taking = { on: false };
  const applyFail: Dev['applyFail'] = { on: false, applied: [] };
  const log: string[] = [];
  const person = personAccess({ projectId: P, writer: provider.writer(), briefing: provider.briefing(), topics: { set: () => true, delete: () => true } });
  const net = new PeerNet({
    dataDir: dir,
    self: () => ({ deviceId: id, name: `Mac ${id}`, version: '2.0.0', schemaVersion: 2 }),
    ops: buildOps({
      self: () => ({ deviceId: id, name: `Mac ${id}`, version: '2.0.0' }),
      isMaster: () => view.master === id,
      takingOver: () => (taking.on ? 'taking over' : null),
      addCommand: async () => true,
      commandPosted: () => {},
      masterRequest: async () => null,
      ...person,
      setName: () => {},
      setLabel: () => {},
      devices: () => [],
      cardInUse: () => null,
      releaseCard: async () => {},
    }),
    readOnlyOps: READ_ONLY_OPS,
    address: () => `http://127.0.0.1:${holder.net?.port}`,
    fetch: async (url, init) => {
      if (String(url).endsWith('/door/v1/call')) cut.calls++;
      if (cut.on) throw new TypeError('fetch failed');
      return fetch(url, init);
    },
    doorPort: 0,
    retryMs: [o.retryMs ?? 20],
    idleMs: 5_000,
    heartbeatMs: 40,
    callTimeoutMs: 10_000,
    writeEveryMs: 20,
    pollMs: 0,
    log: (m) => log.push(m),
    onNotMaster: (from) => holder.dev?.keeper.onNotMaster(from),
  });
  holder.net = net;
  nets.push(net);
  const queue = new AwayQueue({ dir: join(dir, 'peer-outbox') });
  const keeper = new PersonQueueKeeper({
    queue,
    self: id,
    master: () => view.master,
    taking: () => taking.on,
    linked: (x) => net.linkList().some((l) => l.deviceId === x),
    apply: async (args) => {
      if (applyFail.on && (applyFail.id === undefined || applyFail.id === args.id)) throw new Error('the store does not answer');
      applyFail.applied.push(String(args.id));
      return applyPersonWrite(person, args);
    },
    kick: (x) => net.kick(x),
    log: (m) => log.push(m),
  });
  const dev: Dev = { id, dir, net, provider, view, cut, taking, applyFail, keeper, queue, log };
  holder.dev = dev;
  return dev;
}

async function link(a: Dev, b: Dev): Promise<void> {
  await a.net.start();
  await b.net.start();
  const { code } = a.net.offer();
  await b.net.accept(code);
  await until(() => a.net.peerState(b.id)?.online && b.net.peerState(a.id)?.online, 'both online');
}

const failedFiles = (d: Dev): string[] => {
  try {
    return readdirSync(join(d.dir, 'peer-outbox', 'failed'));
  } catch {
    return [];
  }
};
const texts = async (d: Dev): Promise<Record<string, string>> => Object.fromEntries((await d.provider.writer().getReminders(P)).map((r) => [r.uid, String(r.text)]));

/** The take-over as the daemon runs it: when it is no longer taking, the keeper reconciles. */
function takeoverOf(d: Dev, flat?: { provider: DbProvider; identity: { provider: 'memory'; id: string; root: string } }, identity: { provider: 'memory'; id: string; root?: string } = { provider: 'memory', id: d.id }): MasterTakeover {
  const t: MasterTakeover = new MasterTakeover({
    dataDir: d.dir,
    self: d.id,
    projectId: P,
    provider: d.provider,
    identity: identity as never,
    linked: (id) => d.net.linkList().some((l) => l.deviceId === id),
    name: (id) => `Mac ${id}`,
    call: (id, op, args) => d.net.call(id, op, args),
    flat: flat ?? null,
    applyWaiting: () => d.keeper.applyOwn(),
    onState: (s) => {
      d.taking.on = s.state === 'taking' && s.master === d.id;
      if (!d.taking.on) void d.keeper.reconcile();
    },
  });
  return t;
}

// ── the keeper alone ───────────────────────────────────────────────────────────

function fileAt(dir: string, deviceId: string, at: number, op: string, args: Doc): void {
  // A call made at a given time: the queue names its files after `now`.
  new AwayQueue({ dir, now: () => at }).enqueue(deviceId, { op, args });
}

function keeperAlone(o: { master: string; self?: string; taking?: () => boolean; linked?: string[]; apply?: (a: Doc) => Promise<unknown> }): { q: AwayQueue; k: PersonQueueKeeper; applied: Doc[]; kicked: string[]; dir: string } {
  const dir = tmpDir();
  const q = new AwayQueue({ dir });
  const applied: Doc[] = [];
  const kicked: string[] = [];
  const k = new PersonQueueKeeper({
    queue: q,
    self: o.self ?? 'dev-b',
    master: () => o.master,
    taking: o.taking ?? (() => false),
    linked: (id) => (o.linked ?? ['dev-a', 'dev-c']).includes(id),
    apply: o.apply ?? (async (a) => void applied.push(a)),
    kick: (id) => void kicked.push(id),
  });
  return { q, k, applied, kicked, dir };
}

test('the new master writes its waiting notes in the order they were made, from every old queue, and removes them', async () => {
  const { q, k, applied, dir } = keeperAlone({ master: 'dev-b' });
  fileAt(dir, 'dev-a', 3_000, 'person.write', { id: 'third' });
  fileAt(dir, 'dev-x', 1_000, 'person.write', { id: 'first' });
  fileAt(dir, 'dev-a', 2_000, 'person.write', { id: 'second' });
  fileAt(dir, 'dev-a', 2_500, 'command.post', { id: 'not a note' });
  const r = await k.reconcile();
  assert.deepEqual(applied.map((a) => a.id), ['first', 'second', 'third']);
  assert.equal(r.applied, 3);
  assert.deepEqual(q.list('dev-x'), []);
  assert.deepEqual(q.list('dev-a').map((e) => e.op), ['command.post']);
});

test('while the device takes the old master’s rows over it writes nothing: the exact import would remove it', async () => {
  let taking = true;
  const { q, k, applied, dir } = keeperAlone({ master: 'dev-b', taking: () => taking });
  fileAt(dir, 'dev-a', 1_000, 'person.write', { id: 'n1' });
  assert.equal((await k.reconcile()).applied, 0);
  assert.deepEqual(applied, []);
  assert.equal(q.list('dev-a').length, 1);
  taking = false;
  assert.equal((await k.reconcile()).applied, 1);
  assert.deepEqual(applied.map((a) => a.id), ['n1']);
});

test('a note that cannot be written stays in order; one that can never be written goes to failed/ with the reason', async () => {
  let fail: 'never' | 'now' | null = 'now';
  const { q, k, applied, dir } = keeperAlone({
    master: 'dev-b',
    apply: async (a) => {
      if (a.id === 'bad') throw new PeerError('bad_request', 'op is set or delete', 400);
      if (a.id === 'b' && fail === 'now') throw new Error('the store does not answer');
      applied.push(a);
    },
  });
  fileAt(dir, 'dev-a', 1_000, 'person.write', { id: 'a' });
  fileAt(dir, 'dev-a', 2_000, 'person.write', { id: 'bad' });
  fileAt(dir, 'dev-a', 3_000, 'person.write', { id: 'b' });
  fileAt(dir, 'dev-a', 4_000, 'person.write', { id: 'c' });
  const r = await k.reconcile();
  assert.deepEqual(applied.map((a) => a.id), ['a']);
  assert.equal(r.failed, 1);
  assert.deepEqual(q.list('dev-a').map((e) => e.args.id), ['b', 'c']);
  assert.equal(readdirSync(join(dir, 'failed')).length, 1);
  fail = null;
  await k.reconcile();
  assert.deepEqual(applied.map((a) => a.id), ['a', 'b', 'c']);
  assert.deepEqual(q.list('dev-a'), []);
});

test('not the master: waiting notes move to the new master’s queue, merged by the time they were made; master requests for others are dropped', async () => {
  const { q, k, kicked, dir } = keeperAlone({ master: 'dev-y', self: 'dev-b', linked: ['dev-y', 'dev-x'] });
  fileAt(dir, 'dev-x', 1_000, 'person.write', { id: 'x1' });
  fileAt(dir, 'dev-y', 2_000, 'person.write', { id: 'y2' });
  fileAt(dir, 'dev-x', 3_000, 'person.write', { id: 'x3' });
  fileAt(dir, 'dev-y', 4_000, 'person.write', { id: 'y4' });
  fileAt(dir, 'dev-x', 1_500, 'master.request', { uid: 'm-old' });
  fileAt(dir, 'dev-y', 4_500, 'master.request', { uid: 'm-new' });
  fileAt(dir, 'dev-x', 5_000, 'command.post', { doc: { uid: 'c' } });
  const r = await k.reconcile();
  assert.deepEqual(q.list('dev-y').filter((e) => e.op === 'person.write').map((e) => e.args.id), ['x1', 'y2', 'x3', 'y4']);
  // The master's own master request stays; the old master's is gone; other calls are left alone.
  assert.deepEqual(q.list('dev-y').filter((e) => e.op === 'master.request').map((e) => e.args.uid), ['m-new']);
  assert.deepEqual(q.list('dev-x').map((e) => e.op), ['command.post']);
  assert.deepEqual({ moved: r.moved, dropped: r.dropped }, { moved: 2, dropped: 1 });
  assert.deepEqual(kicked, ['dev-y']);
  // Said again: nothing more moves.
  assert.deepEqual(await k.reconcile(), { applied: 0, moved: 0, dropped: 0, failed: 0 });
});

test('not the master: a stop between adopting a note and removing the old file leaves one copy at the new master after the next pass', async () => {
  const { q, k, dir } = keeperAlone({ master: 'dev-y', self: 'dev-b', linked: ['dev-y', 'dev-x'] });
  fileAt(dir, 'dev-x', 1_000, 'person.write', { id: 'x1' });
  // The first pass got as far as writing the copy, then the daemon stopped.
  q.adopt('dev-y', q.list('dev-x')[0]);
  assert.equal(q.list('dev-x').length, 1);
  assert.equal(q.list('dev-y').length, 1);
  const r = await k.reconcile();
  assert.equal(r.moved, 1);
  assert.deepEqual(q.list('dev-x'), []);
  assert.deepEqual(q.list('dev-y').map((e) => e.args.id), ['x1']);
});

test('not the master and the new master is not linked: the notes stay where they are', async () => {
  const { q, k, dir } = keeperAlone({ master: 'dev-y', self: 'dev-b', linked: ['dev-x'] });
  fileAt(dir, 'dev-x', 1_000, 'person.write', { id: 'x1' });
  assert.equal((await k.reconcile()).moved, 0);
  assert.equal(q.list('dev-x').length, 1);
  assert.deepEqual(q.list('dev-y'), []);
});

// ── the queue and the net ──────────────────────────────────────────────────────

test('not_master from a door is not final for a person.write: the call stays queued and is retried once per retry delay', async () => {
  const a = device('dev-a', 'dev-b'); // A already thinks B is the master
  const b = device('dev-b', 'dev-a', { retryMs: 150 }); // B's settings have not converged
  await link(a, b);
  const r = await b.net.call('dev-a', 'person.write', wr('n1', 'hello'), { queue: true });
  assert.deepEqual(r, { queued: true });
  assert.equal(b.net.queued('dev-a').length, 1);
  b.cut.calls = 0;
  const t0 = Date.now();
  // Wait for the second try (the retry timer's own event) rather than for a second to pass, then count against the time that really went by.
  await until(() => b.cut.calls >= 2, 'the retry timer to try twice');
  await sleep(300);
  const elapsed = Date.now() - t0;
  // One try per retry delay (150 ms): far fewer than a spin would make.
  assert.ok(b.cut.calls <= Math.floor(elapsed / 150) + 2, `${b.cut.calls} calls in ${elapsed} ms`);
  assert.equal(b.net.queued('dev-a').length, 1);
  assert.deepEqual(failedFiles(b), []);
  assert.deepEqual(await texts(a), {});
});

test('a flush that gets not_master keeps the call; the queue never moves it to failed/', async () => {
  const dir = tmpDir();
  const q = new AwayQueue({ dir });
  q.enqueue('dev-a', { op: 'person.write', args: { id: 'n1' } });
  q.enqueue('dev-a', { op: 'master.request', args: { uid: 'm' } });
  const r = await q.flush('dev-a', async () => {
    throw new PeerError('not_master', 'not the master', 409);
  });
  assert.equal(r.stopped, 'not_master');
  assert.equal(q.list('dev-a').length, 2);
  assert.equal(existsSync(join(dir, 'failed')), false);
  // Another op's not_master is final as before.
  const r2 = await new AwayQueue({ dir: tmpDir() }).flush('dev-a', async () => {});
  assert.equal(r2.stopped, null);
});

test('unlinking a device keeps the person-level notes that waited for it and drops the rest', async () => {
  const a = device('dev-a', 'dev-a');
  const b = device('dev-b', 'dev-a');
  await link(a, b);
  b.cut.on = true;
  await b.net.call('dev-a', 'person.write', wr('n1', 'kept'), { queue: true });
  await b.net.call('dev-a', 'master.request', { uid: 'm', trigger: 'start', createdAt: 'x' }, { queue: true });
  assert.equal(b.net.queued('dev-a').length, 2);
  b.net.unlink('dev-a');
  assert.deepEqual(b.queue.list('dev-a').map((e) => e.op), ['person.write']);
});

// ── a master change on two and three devices ───────────────────────────────────

test('master away, note on B, B becomes the master: the note is in B’s store after the take-over, in order, nothing in failed/', async () => {
  const a = device('dev-a', 'dev-a');
  const b = device('dev-b', 'dev-a');
  await a.provider.writer().upsertReminder(P, note('old', 'A had this') as unknown as ReminderDoc);
  await link(a, b);
  b.cut.on = true;
  assert.deepEqual(await b.net.call('dev-a', 'person.write', wr('n1', 'first'), { queue: true }), { queued: true });
  assert.deepEqual(await b.net.call('dev-a', 'person.write', wr('n1', 'second'), { queue: true }), { queued: true });
  assert.deepEqual(await b.net.call('dev-a', 'person.write', wr('n2', 'other'), { queue: true }), { queued: true });
  // The settings name B now (A has seen it too).
  a.view.master = 'dev-b';
  b.view.master = 'dev-b';
  const t = takeoverOf(b);
  assert.equal(t.begin('dev-a', 'dev-b'), true);
  assert.equal(b.taking.on, true);
  // While taking: nothing is written from the queue.
  await b.keeper.reconcile();
  assert.deepEqual(await texts(b), {});
  b.cut.on = false;
  const s = await t.run();
  assert.equal(s?.state, 'done');
  await until(async () => (await texts(b)).n2, 'the notes in B’s store');
  assert.deepEqual(await texts(b), { old: 'A had this', n1: 'second', n2: 'other' });
  assert.deepEqual(b.net.queued('dev-a'), []);
  assert.deepEqual(failedFiles(b), []);
});

test('the take-over is done only once the waiting notes are written: a board write right after it wins, and the keeper’s tick changes nothing', async () => {
  const a = device('dev-a', 'dev-a');
  const b = device('dev-b', 'dev-a');
  await a.provider.writer().upsertReminder(P, note('old', 'A had this') as unknown as ReminderDoc);
  await link(a, b);
  b.cut.on = true;
  await b.net.call('dev-a', 'person.write', wr('n1', 'waiting'), { queue: true });
  b.cut.on = false;
  a.view.master = b.view.master = 'dev-b';
  const t = takeoverOf(b);
  assert.equal(t.begin('dev-a', 'dev-b'), true);
  const s = await t.run();
  assert.equal(s?.state, 'done');
  // No waiting: the note is in the store and the queue is empty by the time the take-over says done.
  assert.deepEqual(await texts(b), { old: 'A had this', n1: 'waiting' });
  assert.deepEqual(b.queue.list('dev-a'), []);
  assert.deepEqual(b.applyFail.applied, ['n1']);
  // The board edits the note in the first seconds after the take-over (its gate is open now): that is the newest.
  await b.provider.writer().upsertReminder(P, note('n1', 'edited on the board') as unknown as ReminderDoc);
  await b.keeper.reconcile();
  await b.keeper.reconcile();
  assert.equal((await texts(b)).n1, 'edited on the board');
  assert.deepEqual(b.applyFail.applied, ['n1'], 'written once');
});

test('a waiting note that cannot be written keeps the take-over taking (the gate stays closed); the retry, also after a restart, writes the rest once and does not import again', async () => {
  const a = device('dev-a', 'dev-a');
  const b = device('dev-b', 'dev-a');
  await a.provider.writer().upsertReminder(P, note('old', 'A had this') as unknown as ReminderDoc);
  await link(a, b);
  b.cut.on = true;
  await b.net.call('dev-a', 'person.write', wr('n1', 'first'), { queue: true });
  await b.net.call('dev-a', 'person.write', wr('n2', 'second'), { queue: true });
  await b.net.call('dev-a', 'person.write', wr('n3', 'third'), { queue: true });
  b.cut.on = false;
  a.view.master = b.view.master = 'dev-b';
  b.applyFail.on = true;
  b.applyFail.id = 'n2';
  const t = takeoverOf(b);
  assert.equal(t.begin('dev-a', 'dev-b'), true);
  const s = await t.run();
  assert.equal(s?.state, 'taking');
  assert.match(s?.error ?? '', /a waiting note could not be written: the store does not answer/);
  assert.equal(t.taking(), true);
  assert.equal(b.taking.on, true);
  assert.ok(takeoverBlock(b.dir, 'dev-b'), 'the board’s gate is closed');
  assert.equal(readTakeover(b.dir)?.rowsDone, true);
  // The first note was written, in order; the failed one and the one after it stay queued.
  assert.deepEqual(await texts(b), { old: 'A had this', n1: 'first' });
  assert.deepEqual(b.queue.list('dev-a').map((e) => e.args.id), ['n2', 'n3']);
  assert.deepEqual(failedFiles(b), []);
  const calls = b.cut.calls;
  // The tick while it still fails: the same state, nothing more written, nothing imported.
  assert.equal((await t.run())?.state, 'taking');
  assert.deepEqual(b.applyFail.applied, ['n1']);
  // The daemon restarts: the file says the rows are in, so the retry goes straight to the waiting notes.
  b.applyFail.on = false;
  const again = takeoverOf(b);
  assert.equal(again.startup('dev-b'), true);
  assert.equal(again.taking(), true);
  const done = await again.run();
  assert.equal(done?.state, 'done');
  assert.equal(done?.via, 'link');
  assert.equal(done?.rowsDone, undefined);
  assert.equal(b.cut.calls, calls, 'the old master was not asked for its rows again (that import would remove the notes written already)');
  assert.deepEqual(await texts(b), { old: 'A had this', n1: 'first', n2: 'second', n3: 'third' });
  assert.deepEqual(b.applyFail.applied, ['n1', 'n2', 'n3'], 'each written once');
  assert.deepEqual(b.queue.list('dev-a'), []);
  assert.equal(takeoverBlock(b.dir, 'dev-b'), null);
});

test('nobody to take the rows from: a waiting note that cannot be written keeps it taking too; then it ends as none with its note', async () => {
  const a = device('dev-a', 'dev-a');
  const b = device('dev-b', 'dev-a');
  await link(a, b);
  b.cut.on = true;
  await b.net.call('dev-a', 'person.write', wr('n1', 'kept'), { queue: true });
  b.view.master = 'dev-b';
  b.net.unlink('dev-a');
  b.applyFail.on = true;
  const t = takeoverOf(b);
  assert.equal(t.begin('dev-a', 'dev-b'), true);
  assert.equal((await t.run())?.state, 'taking');
  assert.equal(b.taking.on, true);
  assert.deepEqual(await texts(b), {});
  b.applyFail.on = false;
  const s = await t.run();
  assert.equal(s?.state, 'none');
  assert.match(s?.note ?? '', /could not be reached/);
  assert.deepEqual(await texts(b), { n1: 'kept' });
  assert.deepEqual(b.applyFail.applied, ['n1']);
});

test('the keeper’s own passes never write one note twice, however many overlap', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const { q, k, applied, dir } = keeperAlone({
    master: 'dev-b',
    apply: async (a) => {
      await gate;
      applied.push(a);
    },
  });
  fileAt(dir, 'dev-a', 1_000, 'person.write', { id: 'n1' });
  fileAt(dir, 'dev-a', 2_000, 'person.write', { id: 'n2' });
  const passes = [k.applyOwn(), k.applyOwn(), k.reconcile(), k.applyOwn()];
  release();
  await Promise.all(passes);
  assert.deepEqual(applied.map((a) => a.id), ['n1', 'n2']);
  assert.deepEqual(q.list('dev-a'), []);
});

test('the same with a third device: its waiting notes go to the new master and arrive in order', async () => {
  const a = device('dev-a', 'dev-a');
  const b = device('dev-b', 'dev-a');
  const c = device('dev-c', 'dev-a');
  await link(a, b);
  await link(a, c);
  await link(b, c);
  c.cut.on = true;
  b.cut.on = true;
  await c.net.call('dev-a', 'person.write', wr('c1', 'c first'), { queue: true });
  await b.net.call('dev-a', 'person.write', wr('b1', 'b only'), { queue: true });
  await c.net.call('dev-a', 'person.write', wr('c1', 'c second'), { queue: true });
  await c.net.call('dev-a', 'master.request', { uid: 'm', trigger: 'start', createdAt: new Date().toISOString() }, { queue: true });
  a.view.master = b.view.master = c.view.master = 'dev-b';
  // C's cut only reaches A; C reaches B.
  c.cut.on = false;
  // B takes over first, then C's keeper is told the master changed.
  const t = takeoverOf(b);
  t.begin('dev-a', 'dev-b');
  b.cut.on = false;
  assert.equal((await t.run())?.state, 'done');
  await c.keeper.reconcile();
  assert.deepEqual(c.queue.list('dev-a').filter((e) => e.op !== 'command.post'), []);
  await until(async () => (await texts(b)).c1 === 'c second', 'C’s notes at B, in order');
  assert.deepEqual(await texts(b), { b1: 'b only', c1: 'c second' });
  assert.deepEqual(failedFiles(b), []);
  assert.deepEqual(failedFiles(c), []);
  // The master request for the old master was dropped, not carried over.
  assert.deepEqual(c.queue.list('dev-b').filter((e) => e.op === 'master.request'), []);
});

test('the old master unlinked: the notes that waited for it are still written on the new master', async () => {
  const a = device('dev-a', 'dev-a');
  const b = device('dev-b', 'dev-a');
  await link(a, b);
  b.cut.on = true;
  await b.net.call('dev-a', 'person.write', wr('n1', 'kept'), { queue: true });
  b.view.master = 'dev-b';
  const t = takeoverOf(b);
  assert.equal(t.begin('dev-a', 'dev-b'), true);
  // Gone for good: unlinked while the take-over waits.
  b.net.unlink('dev-a');
  const s = await t.run();
  assert.equal(s?.state, 'none'); // "starts with what it has"
  await until(async () => (await texts(b)).n1, 'the note in B’s store');
  assert.deepEqual(await texts(b), { n1: 'kept' });
  assert.deepEqual(b.queue.list('dev-a'), []);
  assert.deepEqual(failedFiles(b), []);
});

test('from the flat layout: the notes are written after the flat rows came in', async () => {
  const db = new MemoryDocDb();
  const flat = createMemoryProvider({ db });
  const part = (id: string): string => devicePrefix(DEFAULT_FIRESTORE_ROOT, id);
  const partB = createMemoryProvider({ db, prefix: part('dev-b') });
  await flat.writer().upsertReminder(P, note('flat-row', 'from the flat layout') as unknown as ReminderDoc);
  await partB.docDb!().create(PORT_PATH, { from: 'flat', at: '2026-11-29T00:00:00.000Z', counts: {}, master: false, masterDeviceId: 'dev-a', deviceId: 'dev-b', markedAt: null });
  const a = device('dev-a', 'dev-a');
  const b = device('dev-b', 'dev-a', { provider: partB });
  await link(a, b);
  b.cut.on = true;
  await b.net.call('dev-a', 'person.write', wr('n1', 'waiting'), { queue: true });
  b.view.master = 'dev-b';
  b.net.unlink('dev-a');
  const t = takeoverOf(b, { provider: flat, identity: { provider: 'memory', id: 'db', root: '' } }, { provider: 'memory', id: 'db', root: part('dev-b') });
  t.begin('dev-a', 'dev-b');
  const s = await t.run();
  assert.equal(s?.via, 'flat');
  await until(async () => (await texts(b)).n1, 'the note in B’s part');
  assert.deepEqual(await texts(b), { 'flat-row': 'from the flat layout', n1: 'waiting' });
  assert.deepEqual(failedFiles(b), []);
});

test('the old master comes back and answers not_master: nothing is lost; the call is moved to the new master', async () => {
  const a = device('dev-a', 'dev-c'); // A knows C is the master now
  const b = device('dev-b', 'dev-a', { retryMs: 100 }); // B has not heard yet
  const c = device('dev-c', 'dev-c');
  await link(a, b);
  await link(a, c);
  await link(b, c);
  b.cut.on = true;
  await b.net.call('dev-a', 'person.write', wr('n1', 'waiting for A'), { queue: true });
  b.cut.on = false;
  // A answers not_master; B's settings still name A: the call stays, no spin.
  await until(() => b.log.some((l) => l.includes('still name it')), 'B to see the refusal');
  assert.equal(b.net.queued('dev-a').length, 1);
  assert.deepEqual(failedFiles(b), []);
  // B's settings catch up and name C (the daemon's master change reconciles at once).
  b.view.master = 'dev-c';
  await b.keeper.reconcile();
  await until(async () => (await texts(c)).n1, 'the note at C');
  assert.deepEqual(failedFiles(b), []);
  assert.deepEqual(b.net.queued('dev-a'), []);
  assert.deepEqual(await texts(a), {});
});

test('settings that changed before the refusal arrived: the refusal itself moves the call (no other trigger)', async () => {
  const a = device('dev-a', 'dev-c');
  const b = device('dev-b', 'dev-a', { retryMs: 100 });
  const c = device('dev-c', 'dev-c');
  await link(a, b);
  await link(a, c);
  await link(b, c);
  b.cut.on = true;
  await b.net.call('dev-a', 'person.write', wr('n1', 'x'), { queue: true });
  b.view.master = 'dev-c'; // nobody called reconcile
  b.cut.on = false;
  await until(async () => (await texts(c)).n1, 'the note at C');
  assert.deepEqual(failedFiles(b), []);
});

test('the refusal says the master is this device: the call is written to its own store', async () => {
  const a = device('dev-a', 'dev-b'); // A says: B is the master
  const b = device('dev-b', 'dev-a', { retryMs: 100 });
  await link(a, b);
  b.cut.on = true;
  await b.net.call('dev-a', 'person.write', wr('n1', 'mine now'), { queue: true });
  b.view.master = 'dev-b';
  b.cut.on = false;
  await until(async () => (await texts(b)).n1, 'the note in B’s store');
  assert.deepEqual(b.net.queued('dev-a'), []);
  assert.deepEqual(failedFiles(b), []);
});

// ── a person-level write in this device's own store outbox (review round 17, finding 13b) ─────

/** A store that is away until `online` is set; what lands in it is kept by path. */
class AwayStore implements DocStore {
  online = false;
  docs = new Map<string, Record<string, unknown>>();
  async apply(ops: StoreOp[]): Promise<void> {
    if (!this.online) throw Object.assign(new Error('14 UNAVAILABLE'), { code: 14 });
    for (const o of ops) o.op === 'delete' ? this.docs.delete(o.path) : this.docs.set(o.path, { ...(o.data ?? {}) });
  }
}

test('the old master’s queued note becomes a person.write to the new master, keeping its time, and lands there; the outbox entry is gone and nothing is in failed/', async () => {
  const a = device('dev-a', 'dev-b'); // A's settings now name B as the master: A is not the master any more
  const b = device('dev-b', 'dev-b');
  await link(a, b);
  const part = `${DEFAULT_FIRESTORE_ROOT}/dev-a`;
  const store = new AwayStore();
  const outboxDir = join(a.dir, 'outbox');
  const ob = new Outbox(outboxDir, store, { log: () => {}, timeoutMs: 50, settleMs: 0, store: { provider: 'firestore', project: 'p', mode: 'cloud', root: part }, refuse: refusePersonWrites(part, () => false) });
  ob.onRefused((e, file) => a.keeper.fromStoreOutbox({ path: e.path, op: e.op, data: e.data, at: e.at, file }));
  // Written while A was the master and offline: two notes and a card, queued in A's store outbox.
  const clock = { t: Date.parse('2026-11-29T10:00:00.000Z') };
  const timed = new Outbox(outboxDir, store, { log: () => {}, timeoutMs: 50, settleMs: 0, now: () => clock.t, store: { provider: 'firestore', project: 'p', mode: 'cloud', root: part } });
  await timed.write([{ op: 'set', path: `${part}/reminders/n1`, data: note('n1', 'written offline on A', '2026-11-29T10:00:00.000Z') }]);
  clock.t += 60_000;
  await timed.write([{ op: 'set', path: `${part}/workUnits/KAR-1`, data: { unitId: 'KAR-1' } }]);
  clock.t += 60_000;
  await timed.write([{ op: 'delete', path: `${part}/reminders/n0` }]);
  assert.equal(ob.pending(), 3);
  // The Mac is online again, but is not the master: the flusher hands the person-level ones on.
  store.online = true;
  const r = await ob.flush();
  assert.equal(r.failed, 0);
  assert.equal(r.applied, 1, 'the card is written');
  assert.ok(store.docs.has(`${part}/workUnits/KAR-1`));
  assert.equal(store.docs.has(`${part}/reminders/n1`), false, 'not into the store of a device that is not the master');
  assert.equal(ob.pending(), 0);
  assert.equal(existsSync(join(outboxDir, 'failed')), false, 'nothing was moved to failed/');
  // They reach B, the master, through the door, and are written there.
  await until(async () => (await texts(b)).n1, 'the note at B');
  assert.equal((await texts(b)).n1, 'written offline on A');
  await until(() => a.net.queued('dev-b').length === 0, 'both calls delivered');
  assert.deepEqual(failedFiles(a), []);
});

test('fromStoreOutbox: the call keeps the time the write was made and sorts among the master’s waiting calls by it; handed twice, it is one call', () => {
  const { q, k, kicked, dir } = keeperAlone({ master: 'dev-a', self: 'dev-b' });
  fileAt(dir, 'dev-a', Date.parse('2026-11-30T11:00:00.000Z'), 'person.write', wr('later-note', 'made at 11'));
  const at = '2026-11-30T10:00:00.000Z';
  const file = `${Date.parse(at)}-0004242-000007.json`;
  assert.equal(k.fromStoreOutbox({ path: 'ksFlowDevices/dev-b/reminders/n1', op: 'set', data: note('n1', 'made at 10'), at, file }), 'handed');
  assert.equal(k.fromStoreOutbox({ path: 'ksFlowDevices/dev-b/reminders/n1', op: 'set', data: note('n1', 'made at 10'), at, file }), 'handed');
  const calls = q.list('dev-a');
  assert.deepEqual(calls.map((c) => [c.op, c.args.id, c.createdAt]), [
    ['person.write', 'n1', at],
    ['person.write', 'later-note', calls[1].createdAt],
  ]);
  // The note carries no time of its own: the time the write was made (G).
  assert.deepEqual(calls[0].args, { coll: 'reminders', op: 'set', id: 'n1', doc: stampAll({ ...note('n1', 'made at 10'), uid: 'n1' }, at) });
  assert.equal(calls[0].expiresAt, null, 'a note waits as long as it takes');
  assert.ok(kicked.includes('dev-a'));
  // Delete of a reminder (queued by an older build) is carried too, with the time it was made: it wins or loses on the master by it.
  assert.equal(k.fromStoreOutbox({ path: 'ksFlowDevices/dev-b/reminders/n0', op: 'delete', at, file: `${Date.parse(at)}-0004242-000008.json` }), 'handed');
  assert.deepEqual(q.list('dev-a').find((c) => c.args.id === 'n0')?.args, { coll: 'reminders', op: 'delete', id: 'n0', updatedAt: at });
  assert.equal((JSON.parse(readFileSync(join(dir, 'dev-a', calls[0].file), 'utf8')) as { createdAt: string }).createdAt, at, 'on disk too');
});

test('fromStoreOutbox (section 36, H3): every person-level collection is carried; a merge is a patch at the entry’s time, an item delete a tombstone set; only another collection and a run’s or daily log’s delete are `no`; while the settings here still name this device the master it is `later`', () => {
  const { k, q } = keeperAlone({ master: 'dev-a', self: 'dev-b' });
  const at = '2026-11-30T10:00:00.000Z';
  const f = (n: number): string => `${Date.parse(at)}-0004242-${String(n).padStart(6, '0')}.json`;
  const path = (c: string, id: string): string => `ksFlowDevices/dev-b/${c}/${id}`;
  assert.equal(k.fromStoreOutbox({ path: path('briefingRuns', 'run1'), op: 'set', data: { uid: 'run1', status: 'ok', startedAt: at }, at, file: f(1) }), 'handed');
  assert.equal(k.fromStoreOutbox({ path: path('dailyLogs', '2026-11-30'), op: 'set', data: { uid: '2026-11-30', date: '2026-11-30' }, at, file: f(2) }), 'handed');
  assert.equal(k.fromStoreOutbox({ path: path('briefingItems', 'i1'), op: 'delete', at, file: f(3) }), 'handed');
  assert.equal(k.fromStoreOutbox({ path: path('reminders', 'n1'), op: 'merge', data: { text: 'x' }, at, file: f(4) }), 'handed');
  assert.equal(k.fromStoreOutbox({ path: path('dailyLogs', '2026-11-29'), op: 'merge', data: { logOff: { archived: 1 }, fieldAt: { logOff: '2026-11-30T09:00:00.000Z' } }, at, file: f(5) }), 'handed');
  const args = Object.fromEntries(q.list('dev-a').map((c) => [`${String(c.args.coll)}/${String(c.args.id)}`, c.args]));
  assert.deepEqual(args['briefingRuns/run1'], { coll: 'briefingRuns', op: 'set', id: 'run1', doc: stampAll({ uid: 'run1', status: 'ok', startedAt: at }, at) });
  assert.deepEqual(args['briefingItems/i1'], { coll: 'briefingItems', op: 'set', id: 'i1', doc: { uid: 'i1', deletedAt: at, fieldAt: { deletedAt: at }, updatedAt: at } });
  assert.deepEqual(args['reminders/n1'], { coll: 'reminders', op: 'patch', id: 'n1', doc: { text: 'x', fieldAt: { text: at }, updatedAt: at } });
  assert.deepEqual((args['dailyLogs/2026-11-29'].doc as Doc).fieldAt, { logOff: '2026-11-30T09:00:00.000Z' }, 'a field with its own time keeps it');
  // What person.write cannot carry: another collection; a delete of a run or daily log (never deleted by a person, no tombstones: a store move's removal).
  assert.equal(k.fromStoreOutbox({ path: path('workUnits', 'KAR-1'), op: 'set', data: {}, at, file: f(6) }), 'no');
  assert.equal(k.fromStoreOutbox({ path: path('briefingRuns', 'run1'), op: 'delete', at, file: f(7) }), 'no');
  assert.equal(k.fromStoreOutbox({ path: path('dailyLogs', '2026-11-30'), op: 'delete', at, file: f(8) }), 'no');
  assert.equal(q.list('dev-a').length, 5);
  const mine = keeperAlone({ master: 'dev-b', self: 'dev-b' });
  assert.equal(mine.k.fromStoreOutbox({ path: path('reminders', 'n1'), op: 'set', data: note('n1', 'x'), at, file: f(9) }), 'later');
  assert.deepEqual(mine.q.list('dev-b'), []);
});

test('H3: a daily log, a Briefing run, a note’s merge and a Briefing item delete waiting in the old master’s store outbox reach the new master and are written there; nothing goes to failed/', async () => {
  const a = device('dev-a', 'dev-b'); // A was the master; the settings name B now
  const b = device('dev-b', 'dev-b');
  const was = '2026-11-29T08:00:00.000Z';
  await b.provider.writer().upsertReminder(P, stampAll({ uid: 'n5', projectId: P, kind: 'note', text: 'on B', done: false, createdAt: was }, was) as unknown as ReminderDoc);
  await b.provider.briefing().upsertBriefingItem(P, stampAll({ uid: 'i1', key: 'slack:C1:1', groupKey: 'slack:C1:1', status: 'open', title: 'ask', createdAt: was }, was) as never);
  await link(a, b);
  const part = `${DEFAULT_FIRESTORE_ROOT}/dev-a`;
  const store = new AwayStore();
  const outboxDir = join(a.dir, 'outbox');
  const ob = new Outbox(outboxDir, store, { log: () => {}, timeoutMs: 50, settleMs: 0, store: { provider: 'firestore', project: 'p', mode: 'cloud', root: part }, refuse: refusePersonWrites(part, () => false) });
  ob.onRefused((e, file) => a.keeper.fromStoreOutbox({ path: e.path, op: e.op, data: e.data, at: e.at, file }));
  const clock = { t: Date.parse('2026-11-29T10:00:00.000Z') };
  const timed = new Outbox(outboxDir, store, { log: () => {}, timeoutMs: 50, settleMs: 0, now: () => clock.t, store: { provider: 'firestore', project: 'p', mode: 'cloud', root: part } });
  const log = { uid: '2026-11-29', date: '2026-11-29', logInAt: '2026-11-29T09:00:00.000Z', logOffAt: null, logIn: { plan: 1 }, logOff: null, sessions: [] };
  await timed.write([{ op: 'set', path: `${part}/dailyLogs/2026-11-29`, data: log }]);
  clock.t += 60_000;
  await timed.write([{ op: 'set', path: `${part}/briefingRuns/run1`, data: { uid: 'run1', trigger: 'schedule', slot: '06:00', startedAt: '2026-11-29T10:00:00.000Z', endedAt: '2026-11-29T10:01:00.000Z', status: 'ok', slackCursor: null, added: 1, updated: 0, summary: 'one', error: null } }]);
  clock.t += 60_000;
  await timed.write([{ op: 'merge', path: `${part}/reminders/n5`, data: { done: true } }]);
  clock.t += 60_000;
  await timed.write([{ op: 'delete', path: `${part}/briefingItems/i1` }]);
  assert.equal(ob.pending(), 4);
  store.online = true;
  const r = await ob.flush();
  assert.equal(r.failed, 0);
  assert.equal(ob.pending(), 0);
  assert.equal(existsSync(join(outboxDir, 'failed')), false, 'nothing was moved to failed/');
  await until(async () => !!(await b.provider.briefing().getBriefingRun(P, 'run1')) && !!(await b.provider.briefing().getDailyLog(P, '2026-11-29')), 'the run and the daily log at B');
  await until(() => a.net.queued('dev-b').length === 0, 'every call delivered');
  const got = (await b.provider.briefing().getDailyLog(P, '2026-11-29'))!;
  assert.deepEqual(got.logIn, { plan: 1 });
  assert.equal(got.updatedAt, '2026-11-29T10:00:00.000Z', 'the time the write was made');
  assert.equal((await b.provider.briefing().getBriefingRun(P, 'run1'))!.summary, 'one');
  const n5 = (await b.provider.writer().getReminders(P)).find((x) => x.uid === 'n5')!;
  assert.deepEqual([n5.text, n5.done, n5.fieldAt?.done], ['on B', true, '2026-11-29T10:02:00.000Z'], 'the merge is a patch of its field at its time');
  const i1 = (await b.provider.briefing().getBriefingItem(P, 'i1'))!;
  assert.equal(i1.deletedAt, '2026-11-29T10:03:00.000Z', 'the item delete is a tombstone at its time');
  assert.equal(i1.key, 'slack:C1:1', 'what names the item is kept');
  assert.equal(i1.title, undefined);
  assert.deepEqual(failedFiles(a), []);
});

test('the daemon hands the store outbox’s person-level entries to the keeper before the first flush; person.export no longer waits for them (section 33: a take-over merges)', () => {
  const daemon = readFileSync(join(import.meta.dirname, '..', '..', 'daemon.ts'), 'utf8');
  assert.ok(!/exportBusy|personComplete|personWritesWaiting/.test(daemon));
  assert.match(daemon, /provider\.outbox\?\.\(\)\?\.onRefused\(outboxHandOver\(personQueue\)\);/);
  const main = daemon.slice(daemon.indexOf('async function main()'));
  assert.ok(main.indexOf('wireOutboxHandOver();') > 0 && main.indexOf('wireOutboxHandOver();') < main.indexOf('await storeReady();'), 'wired before storeReady (the first copy flushes the outbox too)');
});

// ── section 34: F (a write dropped for `future` stays) and G (a write with no time gets its entry's time) ──

test('G: the new master writes a waiting set, patch or delete with no time of its own with the time its entry was made, not the time it applies it', async () => {
  const { k, applied, dir } = keeperAlone({ master: 'dev-b' });
  const made = Date.parse('2026-11-30T08:00:00.000Z');
  fileAt(dir, 'dev-a', made, 'person.write', { coll: 'reminders', op: 'set', id: 'n1', doc: { uid: 'n1', kind: 'note', createdAt: 'x' } });
  fileAt(dir, 'dev-a', made + 1_000, 'person.write', { coll: 'reminders', op: 'patch', id: 'n1', doc: { done: true } });
  fileAt(dir, 'dev-a', made + 2_000, 'person.write', { coll: 'reminders', op: 'delete', id: 'n2' });
  fileAt(dir, 'dev-a', made + 3_000, 'person.write', { coll: 'reminders', op: 'set', id: 'n3', doc: { uid: 'n3', kind: 'note', createdAt: 'x', updatedAt: '2026-11-30T07:00:00.000Z' } });
  await k.reconcile();
  const iso = (ms: number): string => new Date(ms).toISOString();
  assert.deepEqual(
    applied.map((a) => [a.id, (a.doc as Doc | undefined)?.updatedAt ?? a.updatedAt]),
    [['n1', iso(made)], ['n1', iso(made + 1_000)], ['n2', iso(made + 2_000)], ['n3', '2026-11-30T07:00:00.000Z']],
  );
});

test('F: a waiting note the new master drops for `future` stays in its queue (and is tried again at the next pass); any other drop is removed', async () => {
  let answer: unknown = { ok: true, applied: false, reason: 'future' };
  const { q, k, dir } = keeperAlone({ master: 'dev-b', apply: async () => answer });
  fileAt(dir, 'dev-a', 1_000, 'person.write', { coll: 'reminders', op: 'set', id: 'n1', doc: { uid: 'n1', kind: 'note', createdAt: 'x' } });
  const r = await k.applyOwn();
  assert.deepEqual(r, { applied: 0, failed: 0, kept: 1, blocked: null });
  assert.equal(q.list('dev-a').length, 1, 'still waiting');
  answer = { ok: true, applied: false, reason: 'older' };
  assert.equal((await k.applyOwn()).applied, 1);
  assert.equal(q.list('dev-a').length, 0, 'an older drop is removed as before');
  fileAt(dir, 'dev-a', 2_000, 'person.write', { coll: 'reminders', op: 'patch', id: 'n1', doc: { done: true } });
  answer = { ok: true, applied: false, reason: 'missing' };
  assert.equal((await k.applyOwn()).applied, 1);
  assert.equal(q.list('dev-a').length, 0);
  // A pass with nothing kept says nothing of it.
  fileAt(dir, 'dev-a', 3_000, 'person.write', { coll: 'reminders', op: 'delete', id: 'n1' });
  answer = { ok: true, applied: true };
  assert.deepEqual(await k.applyOwn(), { applied: 1, failed: 0, blocked: null });
});

test('G: a store-outbox write with no time of its own is handed over with the time it was made', () => {
  const { q, k } = keeperAlone({ master: 'dev-a', self: 'dev-b' });
  const at = '2026-11-30T10:00:00.000Z';
  assert.equal(k.fromStoreOutbox({ path: 'ksFlowDevices/dev-b/reminders/n1', op: 'set', data: { projectId: 'proj', kind: 'note', createdAt: 'T' }, at, file: `${Date.parse(at)}-0004242-000001.json` }), 'handed');
  assert.equal(((q.list('dev-a')[0].args.doc as Doc).updatedAt), at);
  const timed = '2026-11-30T09:00:00.000Z';
  assert.equal(k.fromStoreOutbox({ path: 'ksFlowDevices/dev-b/reminders/n2', op: 'set', data: { kind: 'note', createdAt: 'T', updatedAt: timed }, at, file: `${Date.parse(at)}-0004242-000002.json` }), 'handed');
  assert.equal(((q.list('dev-a').find((c) => c.args.id === 'n2')!.args.doc as Doc).updatedAt), timed);
});

test('F through the net: a note queued by a Mac whose clock is fast is dropped by the master as `future` but stays in the writer’s queue (not delivered, not failed/); a note with a good time behind it is delivered', async () => {
  const a = device('dev-a', 'dev-a');
  const b = device('dev-b', 'dev-a', { retryMs: 60 });
  await a.provider.writer().upsertReminder(P, { ...note('n1', 'stored on the master'), updatedAt: new Date(Date.now() - 3_600_000).toISOString() } as unknown as ReminderDoc);
  await link(a, b);
  b.cut.on = true;
  const fast = new Date(Date.now() + 3_600_000).toISOString();
  await b.net.call('dev-a', 'person.write', { coll: 'reminders', op: 'set', id: 'n1', doc: { ...note('n1', 'from a fast clock'), updatedAt: fast } }, { queue: true });
  await b.net.call('dev-a', 'person.write', { coll: 'reminders', op: 'set', id: 'n2', doc: { ...note('n2', 'fine'), updatedAt: new Date().toISOString() } }, { queue: true });
  b.cut.on = false;
  b.net.kick('dev-a');
  await until(async () => (await texts(a)).n2 === 'fine', 'the good note delivered');
  await until(() => b.net.queued('dev-a').length === 1, 'only the fast one is left');
  assert.equal(b.queue.list('dev-a')[0].args.id, 'n1');
  assert.ok(b.queue.list('dev-a')[0].notBefore, 'kept for later');
  assert.equal((await texts(a)).n1, 'stored on the master');
  assert.deepEqual(failedFiles(b), []);
});
