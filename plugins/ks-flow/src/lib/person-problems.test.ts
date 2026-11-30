// What the sender of a person-level change holds and reports (docs/ks-flow-links-spec.md
// section 35): D (a held `future` entry holds every later entry of the same row), E (a
// change the master did not apply is reported), 8 (the daemon's own `person.write` holds a
// `future` answer), and the texts and keys of the quiet problems (D, E, H).
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import type { ErrorEntry } from './errors-log.js';
import { AwayQueue, FUTURE_RETRY_MS, type QueuedEntry } from './peer/away-queue.js';
import { outboxDir } from './peer/layout.js';
import { PeerNet } from './peer/net.js';
import { PersonQueueKeeper, droppedReason } from './peer/person-queue.js';
import { cleanTmp, tmpDir, until } from './peer/peer-kit.test.js';
import type { Doc } from './peer/protocol.js';
import {
  DROPPED_KEEP_MS,
  droppedKey,
  droppedText,
  expiredDropped,
  HELD_KEY,
  HELD_OWN_TEXT,
  heldText,
  pullStuckKey,
  pullStuckText,
  reasonWords,
  rowWord,
} from './person-problems.js';

after(cleanTmp);
const nets: PeerNet[] = [];
after(async () => {
  for (const n of nets.splice(0)) await n.stop();
});

const wr = (op: string, id: string, extra: Doc = {}, coll = 'reminders'): Doc => ({ coll, op, id, ...extra });

// ── the texts and keys ────────────────────────────────────────────────────────

test('the texts and keys of the quiet problems', () => {
  assert.equal(HELD_KEY, 'person:held');
  assert.equal(heldText('Mac B'), 'A change made on this Mac waits until the clocks of this Mac and Mac B agree.');
  assert.match(HELD_OWN_TEXT, /waits until this Mac's clock/);
  assert.equal(droppedKey('reminders', 'n1'), 'person:dropped:reminders:n1');
  assert.equal(pullStuckKey('dev-y'), 'person:pull:dev-y');
  assert.match(pullStuckText('Mac Y', 'Mac Y does not answer', new Date('2026-11-30T12:00:00Z')), /^The notes and Briefing Mac Y holds have not been pulled since .* \(Mac Y does not answer\)\.$/);
  assert.equal(rowWord('reminders', 'note'), 'note');
  assert.equal(rowWord('reminders', 'custom'), 'reminder');
  assert.equal(rowWord('reminders'), 'reminder');
  assert.equal(rowWord('briefingItems'), 'Briefing item');
  assert.equal(droppedText('reminders', 'note', 'older'), "A change to note made on this Mac was not applied: the master's copy was changed later.");
  assert.equal(droppedText('briefingItems', undefined, 'future'), "A change to Briefing item made on this Mac was not applied: the time of the change is ahead of the master's clock.");
  // A master drops nothing for a missing or deleted row any more (section 37, item 5): an older master's word is shown as it came.
  assert.match(reasonWords('missing'), /the master said "missing"/);
  assert.match(reasonWords('odd'), /"odd"/);
});

test('E: a drop is reported for a final reason only: older, missing, deleted and others, never for future or an applied write', () => {
  assert.equal(droppedReason({ ok: true, applied: false, reason: 'older' }), 'older');
  assert.equal(droppedReason({ ok: true, applied: false, reason: 'deleted' }), 'deleted');
  assert.equal(droppedReason({ ok: true, applied: false }), 'unknown');
  assert.equal(droppedReason({ ok: true, applied: false, reason: 'future' }), null);
  assert.equal(droppedReason({ ok: true, applied: true }), null);
  assert.equal(droppedReason({ ok: true }), null, 'an older master says nothing');
  assert.equal(droppedReason(null), null);
});

test('E: the entry stays 7 days, then the daemon closes it; other entries and closed ones are left', () => {
  const at = Date.parse('2026-11-30T12:00:00Z');
  const e = (key: string, ageMs: number, resolvedAt: string | null = null): ErrorEntry => ({ key, title: 't', message: 'm', firstAt: new Date(at - ageMs).toISOString(), lastAt: '', count: 1, resolvedAt });
  const open = [
    e('person:dropped:reminders:old', DROPPED_KEEP_MS + 1),
    e('person:dropped:reminders:new', DROPPED_KEEP_MS - 60_000),
    e('person:dropped:reminders:closed', DROPPED_KEEP_MS * 2, '2026-11-30T00:00:00Z'),
    e('person:held', DROPPED_KEEP_MS * 3),
    e('person:pull:dev-y', DROPPED_KEEP_MS * 3),
  ];
  assert.deepEqual(expiredDropped(open, at), ['person:dropped:reminders:old']);
});

// ── D in the away queue ───────────────────────────────────────────────────────

const mk = (now: () => number): { q: AwayQueue } => ({ q: new AwayQueue({ dir: join(tmpDir(), 'peer-outbox'), now }) });

test('D: a held future entry holds a later patch and delete of the same row, in the queue; another row goes on; later, in order', async () => {
  let t = Date.parse('2026-11-30T08:00:00.000Z');
  const { q } = mk(() => t);
  q.enqueue('dev-b', { op: 'person.write', args: wr('set', 'R', { doc: { kind: 'note' } }) });
  q.enqueue('dev-b', { op: 'person.write', args: wr('patch', 'R', { doc: { done: true } }) });
  q.enqueue('dev-b', { op: 'person.write', args: wr('set', 'S', { doc: { kind: 'note' } }) });
  q.enqueue('dev-b', { op: 'person.write', args: wr('delete', 'R') });
  q.enqueue('dev-b', { op: 'person.write', args: wr('set', 'R', { doc: { kind: 'note' } }, 'briefingItems') });
  let future = true;
  const sent: string[] = [];
  const send = async (c: QueuedEntry): Promise<unknown> => {
    sent.push(`${String(c.args.op)}:${String(c.args.coll)}/${String(c.args.id)}`);
    if (future && c.args.op === 'set' && c.args.id === 'R' && c.args.coll === 'reminders') return { ok: true, applied: false, reason: 'future' };
    return { ok: true, applied: true };
  };
  const r = await q.flush('dev-b', send);
  assert.deepEqual(sent, ['set:reminders/R', 'set:reminders/S', 'set:briefingItems/R'], 'S and the other collection’s R went on; the patch and the delete of R did not');
  assert.equal(r.delivered, 2);
  assert.equal(r.held, 1);
  assert.deepEqual(q.list('dev-b').map((e) => `${String(e.args.op)}:${String(e.args.id)}`), ['set:R', 'patch:R', 'delete:R']);
  assert.equal(q.heldForFuture(), 1, 'one entry is held for the clock (the two behind it wait for it)');

  // A new change of the row, added now, is held too (a flush before the wait).
  q.enqueue('dev-b', { op: 'person.write', args: wr('patch', 'R', { doc: { text: 'x' } }) });
  sent.length = 0;
  t += FUTURE_RETRY_MS - 1_000;
  await q.flush('dev-b', send);
  assert.deepEqual(sent, [], 'nothing of R is sent before the wait is over');

  // The clocks agree now: all of R, in the order they were made.
  t += 2_000;
  future = false;
  await q.flush('dev-b', send);
  assert.deepEqual(sent, ['set:reminders/R', 'patch:reminders/R', 'delete:reminders/R', 'patch:reminders/R']);
  assert.deepEqual(q.list('dev-b'), []);
  assert.equal(q.heldForFuture(), 0);
});

test('D: an entry for another op is never held behind a person.write', async () => {
  const t = Date.parse('2026-11-30T08:00:00.000Z');
  const { q } = mk(() => t);
  q.enqueue('dev-b', { op: 'person.write', args: wr('set', 'R') });
  q.enqueue('dev-b', { op: 'command.post', args: { id: 'R', coll: 'reminders', doc: { uid: 'c1' } } });
  const sent: string[] = [];
  await q.flush('dev-b', async (c) => {
    sent.push(c.op);
    return c.op === 'person.write' ? { ok: true, applied: false, reason: 'future' } : null;
  });
  assert.deepEqual(sent, ['person.write', 'command.post']);
});

// ── D and E in the waiting-note queue ─────────────────────────────────────────

function keeper(apply: (a: Doc) => Promise<unknown>, dropped: { id: string; why: string }[] = []): { k: PersonQueueKeeper; q: AwayQueue } {
  const q = new AwayQueue({ dir: join(tmpDir(), 'peer-outbox') });
  const k = new PersonQueueKeeper({
    queue: q,
    self: 'dev-b',
    master: () => 'dev-b',
    taking: () => false,
    linked: () => true,
    apply,
    kick: () => {},
    onDropped: (call, why) => void dropped.push({ id: String(call.args.id), why }),
  });
  return { k, q };
}

test('D: in the waiting-note pass a note kept for future holds every later note of the same row; other rows are written; later all of R, in order', async () => {
  const applied: string[] = [];
  let future = true;
  const { k, q } = keeper(async (a) => {
    applied.push(`${String(a.op)}:${String(a.id)}`);
    return future && a.id === 'R' && a.op === 'set' ? { ok: true, applied: false, reason: 'future' } : { ok: true, applied: true };
  });
  q.enqueue('dev-a', { op: 'person.write', args: wr('set', 'R', { doc: { uid: 'R', kind: 'note' } }) });
  q.enqueue('dev-a', { op: 'person.write', args: wr('patch', 'R', { doc: { done: true } }) });
  q.enqueue('dev-a', { op: 'person.write', args: wr('set', 'S', { doc: { uid: 'S', kind: 'note' } }) });
  q.enqueue('dev-a', { op: 'person.write', args: wr('delete', 'R') });
  const r = await k.applyOwn();
  assert.deepEqual(applied, ['set:R', 'set:S'], 'the patch and the delete of R are not written before the set');
  assert.deepEqual(r, { applied: 1, failed: 0, kept: 3, blocked: null });
  assert.equal(k.heldForFuture(), 3);
  assert.deepEqual(q.list('dev-a').map((e) => `${String(e.args.op)}:${String(e.args.id)}`), ['set:R', 'patch:R', 'delete:R']);
  future = false;
  applied.length = 0;
  const r2 = await k.applyOwn();
  assert.deepEqual(applied, ['set:R', 'patch:R', 'delete:R']);
  assert.equal(r2.applied, 3);
  assert.equal(k.heldForFuture(), 0, 'nothing held any more');
});

test('E: a waiting note this Mac writes to its own store and the store drops is reported (not for future, not for an applied one)', async () => {
  const dropped: { id: string; why: string }[] = [];
  const answers: Record<string, unknown> = {
    a: { ok: true, applied: false, reason: 'older' },
    b: { ok: true, applied: false, reason: 'future' },
    c: { ok: true, applied: true },
    d: { ok: true, applied: false, reason: 'missing' },
  };
  const { k, q } = keeper(async (a) => answers[String(a.id)], dropped);
  for (const id of ['a', 'b', 'c', 'd']) q.enqueue('dev-a', { op: 'person.write', args: wr('patch', id, { doc: { done: true } }) });
  await k.applyOwn();
  assert.deepEqual(dropped, [{ id: 'a', why: 'older' }, { id: 'd', why: 'missing' }]);
  assert.deepEqual(q.list('dev-a').map((e) => e.args.id), ['b'], 'only the future one stays');
});

// ── 8 and E through the net ───────────────────────────────────────────────────

interface Dev {
  net: PeerNet;
  dir: string;
  id: string;
  clock: { offset: number };
  answers: unknown[];
  got: Doc[];
  seen: { id: string; args: Doc; answer: unknown }[];
  settled: string[];
}

function dev(id: string): Dev {
  const dir = tmpDir();
  const d: Dev = { net: undefined as never, dir, id, clock: { offset: 0 }, answers: [], got: [], seen: [], settled: [] };
  const holder: { net?: PeerNet } = {};
  const net = new PeerNet({
    dataDir: dir,
    self: () => ({ deviceId: id, name: `Mac ${id}`, version: '1.0.0', schemaVersion: 2 }),
    ops: {
      ping: () => ({ version: '1.0.0', name: `Mac ${id}` }),
      'person.write': (_from, args) => {
        d.got.push(args);
        return d.answers.length ? d.answers.shift() : { ok: true, applied: true };
      },
    },
    address: () => `http://127.0.0.1:${holder.net?.port}`,
    doorPort: 0,
    retryMs: [20],
    idleMs: 5_000,
    heartbeatMs: 40,
    callTimeoutMs: 10_000,
    writeEveryMs: 20,
    pollMs: 0,
    now: () => Date.now() + d.clock.offset,
    onPersonAnswer: (from, args, answer) => void d.seen.push({ id: from, args, answer }),
    onQueueSettled: (to) => void d.settled.push(to),
    log: () => {},
  });
  holder.net = net;
  d.net = net;
  nets.push(net);
  return d;
}

async function linkDevs(a: Dev, b: Dev): Promise<void> {
  await a.net.start();
  await b.net.start();
  const { code } = a.net.offer();
  await b.net.accept(code);
  await until(() => a.net.peerState(b.id)?.online && b.net.peerState(a.id)?.online, 'both online');
}

test('8: the daemon’s own person.write (net.call with queue) holds a future answer in its queue, with a wait, and sends it again after it; a later change of the same row waits behind it, another row goes on', async () => {
  const a = dev('dev-a');
  const m = dev('dev-m');
  await linkDevs(a, m);
  // The master answers future once.
  m.answers.push({ ok: true, applied: false, reason: 'future' });
  const first = await a.net.call('dev-m', 'person.write', wr('delete', 'R', { updatedAt: new Date().toISOString() }), { queue: true });
  assert.deepEqual(first, { queued: true }, 'held, not an error and not lost');
  const waiting = a.net.queued('dev-m');
  assert.equal(waiting.length, 1);
  assert.ok(waiting[0].notBefore && Date.parse(waiting[0].notBefore) > Date.now(), 'with its wait');
  assert.equal(a.net.heldForFuture(), 1);
  assert.ok(a.settled.includes('dev-m'), 'the daemon is told, to raise its quiet problem');

  // A later patch of the same row queues behind it and is not sent; another row goes on.
  await a.net.call('dev-m', 'person.write', wr('patch', 'R', { doc: { done: true, updatedAt: new Date().toISOString() } }), { queue: true });
  await a.net.call('dev-m', 'person.write', wr('set', 'S', { doc: { uid: 'S', kind: 'note', updatedAt: new Date().toISOString() } }), { queue: true });
  await until(() => m.got.some((g) => g.id === 'S'), 'S delivered');
  // The master has it; the caller takes it out of its queue a moment after the answer comes back.
  await until(() => !a.net.queued('dev-m').some((e) => e.args.id === 'S'), 'S gone from the caller’s queue');
  assert.deepEqual(m.got.map((g) => `${String(g.op)}:${String(g.id)}`), ['delete:R', 'set:S'], 'the patch of R did not go before the delete');
  assert.deepEqual(a.net.queued('dev-m').map((e) => `${String(e.args.op)}:${String(e.args.id)}`), ['delete:R', 'patch:R']);

  // The wait is over and the clocks agree: both go, in order.
  a.clock.offset += FUTURE_RETRY_MS + 1_000;
  a.net.kick('dev-m');
  await until(() => a.net.queued('dev-m').length === 0, 'the held ones delivered');
  assert.deepEqual(m.got.map((g) => `${String(g.op)}:${String(g.id)}`), ['delete:R', 'set:S', 'delete:R', 'patch:R']);
  assert.equal(a.net.heldForFuture(), 0);
});

test('E: an answer of applied: false with a final reason reaches the daemon for a direct call and for a queued one; future and applied ones come through the same hook (the daemon ignores them)', async () => {
  const a = dev('dev-a');
  const m = dev('dev-m');
  await linkDevs(a, m);
  // Direct: the master says older.
  m.answers.push({ ok: true, applied: false, reason: 'older' });
  const r = await a.net.call('dev-m', 'person.write', wr('patch', 'n1', { doc: { done: true } }), { queue: true });
  assert.deepEqual(r, { ok: true, applied: false, reason: 'older' }, 'the caller still sees the answer');
  assert.equal(a.seen.length, 1);
  assert.equal(droppedReason(a.seen[0].answer), 'older');
  assert.equal(a.seen[0].args.id, 'n1');
  // Queued: a change waiting in the queue; the answer comes from the flush.
  m.answers.push({ ok: true, applied: false, reason: 'deleted' });
  m.answers.push({ ok: true, applied: true });
  new AwayQueue({ dir: outboxDir(a.dir) }).enqueue('dev-m', { op: 'person.write', args: wr('patch', 'n2', { doc: { done: true } }) });
  a.net.kick('dev-m');
  await until(() => a.seen.length >= 2, 'the held one answered');
  assert.equal(droppedReason(a.seen[1].answer), 'deleted');
  // A call that is not a person.write does not reach it.
  const n = a.seen.length;
  await a.net.call('dev-m', 'ping', {});
  assert.equal(a.seen.length, n);
});

// ── the daemon's wiring ───────────────────────────────────────────────────────

test('the daemon wires them: the net’s hooks, the keeper’s onDropped, one quiet problem per kind, the keys cleared at start, the 7-day sweep', () => {
  const daemon = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'daemon.ts'), 'utf8');
  const fn = (name: string): string => {
    const at = daemon.indexOf(`function ${name}(`);
    assert.ok(at > 0, name);
    return daemon.slice(at, daemon.indexOf('\n}\n', at));
  };
  assert.match(daemon, /onPersonAnswer: \(_id, args, answer\) => \{\s*const why = droppedReason\(answer\);\s*if \(why\) reportNotApplied\(args, why\);/);
  assert.match(daemon, /onQueueSettled: \(\) => checkHeldFuture\(\)/);
  assert.match(daemon, /onDropped: \(call, why\) => reportNotApplied\(call\.args, why\)/);
  assert.match(fn('reportNotApplied'), /problem\(droppedKey\(coll, id\), DROPPED_TITLE, droppedText\(coll, kind, reason\), null, \{ notice: false \}\)/);
  const held = fn('checkHeldFuture');
  assert.match(held, /problem\(HELD_KEY, HELD_TITLE, text, null, \{ notice: false \}\)/);
  assert.match(held, /problemSolved\(HELD_KEY, true\)/);
  assert.match(daemon, /onStuck: \(id, why, since\) => problem\(pullStuckKey\(id\), PULL_STUCK_TITLE, pullStuckText\(personPeerName\(id\), why, since\), null, \{ notice: false \}\)/);
  assert.match(daemon, /onOk: \(id\) => problemSolved\(pullStuckKey\(id\), true\)/);
  assert.match(daemon, /if \(key\.startsWith\(PULL_STUCK_PREFIX\) \|\| key === HELD_KEY\) problemSolved\(key, true\)/);
  assert.match(fn('personHandTick'), /checkHeldFuture\(\);\s*sweepDropped\(\);/);
  assert.match(fn('sweepDropped'), /expiredDropped\(openErrors\(DATA_DIR\), Date\.now\(\)\)/);
  // An unlinked or forgotten Mac: its pull problem is closed.
  assert.match(daemon, /if \(st\?\.forgotten \|\| !net\.linkList\(\)\.some\(\(l\) => l\.deviceId === deviceId\)\) puller\.forget\(deviceId\)/);
  // Off the master no pull is failing.
  assert.match(fn('lookPersonRows'), /puller\.forget\(\);/);
});
