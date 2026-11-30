import { strict as assert } from 'node:assert';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { AwayQueue, COMMAND_TTL_MS, FUTURE_RETRY_MS, type QueuedEntry, listQueue, queuedDevices } from './away-queue.js';
import { cleanTmp, sleep, tmpDir } from './peer-kit.test.js';
import { PeerError } from './protocol.js';

after(cleanTmp);

const mk = (o: { now?: () => number } = {}): { q: AwayQueue; dir: string } => {
  const dir = tmpDir();
  return { q: new AwayQueue({ dir, now: o.now }), dir };
};

test('enqueue writes one file per call in the shape of the spec; only command.post expires', () => {
  const t = Date.parse('2026-11-29T12:00:00.000Z');
  const { q, dir } = mk({ now: () => t });
  const cmd = q.enqueue('dev-b', { op: 'command.post', args: { doc: { uid: 'u1' } } });
  const other = q.enqueue('dev-b', { op: 'person.write', args: { id: 'r1' } });
  const files = readdirSync(join(dir, 'dev-b')).sort();
  assert.equal(files.length, 2);
  for (const f of files) assert.match(f, /^\d+-\d+-\d+\.json$/);
  const j = JSON.parse(readFileSync(join(dir, 'dev-b', cmd.file), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(j).sort(), ['args', 'createdAt', 'expiresAt', 'id', 'op', 'v']);
  assert.equal(j.v, 1);
  assert.equal(j.createdAt, '2026-11-29T12:00:00.000Z');
  assert.equal(j.expiresAt, new Date(t + COMMAND_TTL_MS).toISOString());
  assert.equal(COMMAND_TTL_MS, 15 * 60_000);
  assert.equal(other.expiresAt, null);
  assert.deepEqual(q.enqueue('dev-b', { op: 'x', expiresAt: '2030-01-01T00:00:00.000Z' }).expiresAt, '2030-01-01T00:00:00.000Z');
  assert.deepEqual(q.devices(), ['dev-b']);
  assert.deepEqual(readdirSync(join(dir, 'dev-b')).filter((f) => f.endsWith('.tmp')), []);
});

test('enqueue refuses a device id that is not one', () => {
  const { q } = mk();
  assert.throws(() => q.enqueue('../x', { op: 'ping' }), (e: PeerError) => e instanceof PeerError);
  assert.throws(() => q.enqueue('failed', { op: 'ping' }), (e: PeerError) => e instanceof PeerError);
});

test('list: in file order (time, then sequence, then process), not name order', () => {
  const { q, dir } = mk();
  const put = (name: string, op: string): void => {
    mkdirSync(join(dir, 'dev-b'), { recursive: true });
    writeFileSync(join(dir, 'dev-b', name), JSON.stringify({ v: 1, id: name, op, args: {}, createdAt: '', expiresAt: null }));
  };
  put('1000-5-10.json', 'c');
  put('1000-5-9.json', 'b');
  put('999-7-100.json', 'a');
  put('1000-6-9.json', 'b2');
  assert.deepEqual(q.list('dev-b').map((e) => e.op), ['a', 'b', 'b2', 'c']);
});

test('list and queuedDevices tolerate missing, empty, corrupt and foreign files', () => {
  const { q, dir } = mk();
  assert.deepEqual(q.list('dev-b'), []);
  assert.deepEqual(queuedDevices(join(dir, 'nowhere')), []);
  mkdirSync(join(dir, 'dev-b'), { recursive: true });
  writeFileSync(join(dir, 'dev-b', '1-1-1.json'), '{"v":1,"op":');
  writeFileSync(join(dir, 'dev-b', '2-1-1.json'), '{"nothing":true}');
  writeFileSync(join(dir, 'dev-b', 'notes.txt'), 'x');
  writeFileSync(join(dir, 'dev-b', '3-1-1.json.tmp'), '{}');
  assert.deepEqual(q.list('dev-b'), []);
  assert.deepEqual(q.devices(), []);
  assert.deepEqual(listQueue(dir, '../x'), []);
  q.enqueue('dev-c', { op: 'ping' });
  assert.deepEqual(q.devices(), ['dev-c']);
});

test('flush delivers in order and deletes what was delivered', async () => {
  const { q, dir } = mk();
  for (const n of [1, 2, 3]) q.enqueue('dev-b', { op: 'person.write', args: { n } });
  const sent: unknown[] = [];
  const r = await q.flush('dev-b', async (c) => {
    sent.push(c.args.n);
  });
  assert.deepEqual(sent, [1, 2, 3]);
  assert.deepEqual(r, { delivered: 3, expired: 0, failed: 0, stopped: null });
  assert.deepEqual(q.list('dev-b'), []);
  assert.deepEqual(readdirSync(join(dir, 'dev-b')), []);
});

test('flush: "away" stops it and keeps the call and everything after it', async () => {
  const { q } = mk();
  for (const n of [1, 2, 3]) q.enqueue('dev-b', { op: 'x', args: { n } });
  const sent: unknown[] = [];
  const r = await q.flush('dev-b', async (c) => {
    if (c.args.n === 2) throw new PeerError('away', 'no answer', 0);
    sent.push(c.args.n);
  });
  assert.deepEqual(sent, [1]);
  assert.equal(r.stopped, 'away');
  assert.deepEqual(q.list('dev-b').map((e) => e.args.n), [2, 3]);
  // Later, the device is back.
  const again: unknown[] = [];
  await q.flush('dev-b', async (c) => {
    again.push(c.args.n);
  });
  assert.deepEqual(again, [2, 3]);
});

test('flush: a refusal moves that call to failed/ with the reason and goes on', async () => {
  const { q, dir } = mk();
  for (const n of [1, 2, 3]) q.enqueue('dev-b', { op: 'x', args: { n } });
  const sent: unknown[] = [];
  const r = await q.flush('dev-b', async (c) => {
    if (c.args.n === 2) throw new PeerError('refused', 'no', 409);
    sent.push(c.args.n);
  });
  assert.deepEqual(sent, [1, 3]);
  assert.deepEqual(r, { delivered: 2, expired: 0, failed: 1, stopped: null });
  assert.deepEqual(q.list('dev-b'), []);
  const failed = readdirSync(join(dir, 'failed'));
  assert.equal(failed.length, 1);
  assert.match(failed[0], /^dev-b-\d+-\d+-\d+\.json$/);
  const j = JSON.parse(readFileSync(join(dir, 'failed', failed[0]), 'utf8')) as { op: string; args: unknown; error: unknown; failedAt: string };
  assert.equal(j.op, 'x');
  assert.deepEqual(j.args, { n: 2 });
  assert.deepEqual(j.error, { code: 'refused', message: 'no' });
  assert.ok(Date.parse(j.failedAt) > 0);
  assert.deepEqual(q.devices(), [], 'failed/ is not a device');
});

test('M4: a call answered needs_update is not final: it stays queued (never failed/), the flush stops like for an away device, the rest wait in order, and the call is sent after the update', async () => {
  const { q, dir } = mk();
  for (const n of [1, 2, 3]) q.enqueue('dev-b', { op: n === 2 ? 'person.write' : 'x', args: n === 2 ? { coll: 'reminders', id: 'r', n } : { n } });
  const sent: unknown[] = [];
  let updated = false;
  const send = async (c: QueuedEntry): Promise<void> => {
    if (c.args.n === 2 && !updated) throw new PeerError('needs_update', 'update it', 409);
    sent.push(c.args.n);
  };
  const r = await q.flush('dev-b', send);
  assert.deepEqual(r, { delivered: 1, expired: 0, failed: 0, stopped: 'needs_update' });
  assert.deepEqual(sent, [1]);
  assert.deepEqual(q.list('dev-b').map((e) => e.args.n), [2, 3], 'the refused call and the one behind it stay, in order');
  assert.equal(readdirSync(dir).includes('failed'), false, 'nothing went to failed/');
  // A second flush before the update: the same, nothing lost.
  assert.equal((await q.flush('dev-b', send)).stopped, 'needs_update');
  assert.deepEqual(q.list('dev-b').map((e) => e.args.n), [2, 3]);
  // The device is updated: both are sent, in order.
  updated = true;
  assert.deepEqual(await q.flush('dev-b', send), { delivered: 2, expired: 0, failed: 0, stopped: null });
  assert.deepEqual(sent, [1, 2, 3]);
  assert.deepEqual(q.list('dev-b'), []);
});

test('37 M3: a person.write answered bad_request stays queued (stopped bad_request, never failed/) when the queue may keep it, and is sent after the update; any other op, or a refusal the queue may not keep, is final as before', async () => {
  let keep = true;
  const dir = tmpDir();
  const q = new AwayQueue({ dir, keepBadRequest: () => keep });
  for (const n of [1, 2, 3]) q.enqueue('dev-b', { op: n === 3 ? 'x' : 'person.write', args: { coll: 'reminders', id: `r${n}`, n } });
  const sent: unknown[] = [];
  let updated = false;
  const send = async (c: QueuedEntry): Promise<void> => {
    if (c.op === 'person.write' && c.args.n === 2 && !updated) throw new PeerError('bad_request', 'unknown field', 400);
    sent.push(c.args.n);
  };
  const r = await q.flush('dev-b', send);
  assert.deepEqual(r, { delivered: 1, expired: 0, failed: 0, stopped: 'bad_request' });
  assert.deepEqual(q.list('dev-b').map((e) => e.args.n), [2, 3], 'the refused call and the one behind it stay, in order');
  assert.equal(readdirSync(dir).includes('failed'), false, 'nothing went to failed/');
  updated = true;
  assert.deepEqual(await q.flush('dev-b', send), { delivered: 2, expired: 0, failed: 0, stopped: null });
  assert.deepEqual(sent, [1, 2, 3]);
  // The queue may not keep it (the master is not older): moved to failed/ as any refusal, and the flush goes on.
  keep = false;
  updated = false;
  q.enqueue('dev-b', { op: 'person.write', args: { coll: 'reminders', id: 'r2', n: 2 } });
  q.enqueue('dev-b', { op: 'x', args: { n: 4 } });
  assert.deepEqual(await q.flush('dev-b', send), { delivered: 1, expired: 0, failed: 1, stopped: null });
  assert.equal(readdirSync(join(dir, 'failed')).length, 1);
  // With no say at all, the default keeps it.
  const plain = new AwayQueue({ dir: tmpDir() });
  plain.enqueue('dev-b', { op: 'person.write', args: { n: 2 } });
  assert.equal((await plain.flush('dev-b', send)).stopped, 'bad_request');
  // Another op's bad_request is never kept.
  const other = new AwayQueue({ dir: tmpDir() });
  other.enqueue('dev-b', { op: 'x', args: { n: 5 } });
  assert.deepEqual(await other.flush('dev-b', async () => { throw new PeerError('bad_request', 'no', 400); }), { delivered: 0, expired: 0, failed: 1, stopped: null });
});

test('flush: a call past its expiry is dropped without being sent', async () => {
  let t = Date.parse('2026-11-29T12:00:00.000Z');
  const { q } = mk({ now: () => t });
  q.enqueue('dev-b', { op: 'command.post', args: { n: 1 } });
  q.enqueue('dev-b', { op: 'person.write', args: { n: 2 } });
  t += COMMAND_TTL_MS - 1;
  q.enqueue('dev-b', { op: 'command.post', args: { n: 3 } });
  t += 1;
  const sent: unknown[] = [];
  const r = await q.flush('dev-b', async (c) => {
    sent.push(c.args.n);
  });
  assert.deepEqual(sent, [2, 3], 'the first command expired exactly at its time; the second one is fresh');
  assert.deepEqual(r, { delivered: 2, expired: 1, failed: 0, stopped: null });
});

test('flush: something that is not a refusal stops it and keeps the call', async () => {
  const { q } = mk();
  q.enqueue('dev-b', { op: 'x' });
  const r = await q.flush('dev-b', async () => {
    throw new Error('a bug');
  });
  assert.equal(r.stopped, 'error');
  assert.equal(q.list('dev-b').length, 1);
});

test('flush: two at once are one, and a call added while it runs goes out in the same flush', async () => {
  const { q } = mk();
  q.enqueue('dev-b', { op: 'x', args: { n: 1 } });
  const sent: unknown[] = [];
  const send = async (c: QueuedEntry): Promise<void> => {
    sent.push(c.args.n);
    if (c.args.n === 1) {
      q.enqueue('dev-b', { op: 'x', args: { n: 2 } });
      await sleep(20);
    }
  };
  const a = q.flush('dev-b', send);
  const b = q.flush('dev-b', send);
  assert.equal(a, b);
  const r = await a;
  assert.deepEqual(sent, [1, 2]);
  assert.equal(r.delivered, 2);
  assert.deepEqual(q.list('dev-b'), []);
  // A new flush after it ended starts fresh.
  q.enqueue('dev-b', { op: 'x', args: { n: 3 } });
  await q.flush('dev-b', send);
  assert.deepEqual(sent, [1, 2, 3]);
});

test('clear drops what waits for a device', () => {
  const { q } = mk();
  q.enqueue('dev-b', { op: 'x' });
  q.enqueue('dev-c', { op: 'x' });
  q.clear('dev-b');
  assert.deepEqual(q.devices(), ['dev-c']);
  assert.doesNotThrow(() => q.clear('dev-never'));
  assert.doesNotThrow(() => q.clear('../x'));
});

test('adopt: a call whose id is in the target folder already is not written again (a stop between adopt and remove), and the source file is removed after', () => {
  const { q } = mk({ now: () => 1_000 });
  const made = q.enqueue('dev-x', { op: 'person.write', args: { id: 'n1' } });
  const first = q.adopt('dev-y', made);
  assert.equal(q.list('dev-y').length, 1);
  // The stop: the source file was not removed. The next pass finds the call in both folders and adopts it again.
  assert.equal(q.list('dev-x').length, 1);
  const second = q.adopt('dev-y', q.list('dev-x')[0]);
  assert.equal(second.file, first.file, 'the call that is there comes back');
  q.remove('dev-x', made.file);
  assert.deepEqual(q.list('dev-x'), []);
  assert.equal(q.list('dev-y').length, 1, 'one copy');
  assert.equal(q.list('dev-y')[0].id, made.id);
});

test('adopt: calls with another id, or the same id with another op or arguments, are all kept', () => {
  const { q } = mk({ now: () => 1_000 });
  const a = q.enqueue('dev-x', { op: 'person.write', args: { id: 'n1' }, id: 'same' });
  const b = q.enqueue('dev-x', { op: 'person.write', args: { id: 'n2' }, id: 'same' });
  const c = q.enqueue('dev-x', { op: 'master.request', args: { id: 'n1' }, id: 'same' });
  const d = q.enqueue('dev-x', { op: 'person.write', args: { id: 'n1' } });
  for (const e of [a, b, c, d]) q.adopt('dev-y', e);
  assert.equal(q.list('dev-y').length, 4);
});

// ── section 34: G (the entry's time is sent for a write with none) and F (`future` stays) ──

test('G: a person.write with no time of its own is sent with the time its entry was made; one that has a time, and other ops, are sent as they are', async () => {
  const t = Date.parse('2026-11-30T08:00:00.000Z');
  const { q } = mk({ now: () => t });
  q.enqueue('dev-b', { op: 'person.write', args: { coll: 'reminders', op: 'set', id: 'n1', doc: { kind: 'note' } } });
  q.enqueue('dev-b', { op: 'person.write', args: { coll: 'reminders', op: 'patch', id: 'n1', doc: { done: true, updatedAt: '2026-11-30T07:00:00.000Z' } } });
  q.enqueue('dev-b', { op: 'person.write', args: { coll: 'reminders', op: 'delete', id: 'n2' } });
  q.enqueue('dev-b', { op: 'command.post', args: { doc: { uid: 'c1' } } });
  const sent: unknown[] = [];
  await q.flush('dev-b', async (c) => void sent.push(c.args));
  assert.deepEqual(sent, [
    { coll: 'reminders', op: 'set', id: 'n1', doc: { kind: 'note', fieldAt: { kind: '2026-11-30T08:00:00.000Z', setAt: '2026-11-30T08:00:00.000Z' }, updatedAt: '2026-11-30T08:00:00.000Z' } },
    { coll: 'reminders', op: 'patch', id: 'n1', doc: { done: true, fieldAt: { done: '2026-11-30T07:00:00.000Z' }, updatedAt: '2026-11-30T07:00:00.000Z' } },
    { coll: 'reminders', op: 'delete', id: 'n2', updatedAt: '2026-11-30T08:00:00.000Z' },
    { doc: { uid: 'c1' } },
  ]);
});

test('F: a person.write the master answers `future` to stays in the queue, is skipped until FUTURE_RETRY_MS has passed and then sent again; the calls behind it go ahead; any other drop is removed', async () => {
  let t = Date.parse('2026-11-30T08:00:00.000Z');
  const { q } = mk({ now: () => t });
  q.enqueue('dev-b', { op: 'person.write', args: { coll: 'reminders', op: 'set', id: 'fast', doc: { kind: 'note' } } });
  q.enqueue('dev-b', { op: 'person.write', args: { coll: 'reminders', op: 'set', id: 'older', doc: { kind: 'note' } } });
  q.enqueue('dev-b', { op: 'person.write', args: { coll: 'reminders', op: 'set', id: 'fine', doc: { kind: 'note' } } });
  let future = true;
  const sent: string[] = [];
  const send = async (c: QueuedEntry): Promise<unknown> => {
    const id = String(c.args.id);
    sent.push(id);
    if (id === 'fast' && future) return { ok: true, applied: false, reason: 'future' };
    if (id === 'older') return { ok: true, applied: false, reason: 'older' };
    return { ok: true, applied: true };
  };
  const r = await q.flush('dev-b', send);
  assert.deepEqual(sent, ['fast', 'older', 'fine'], 'the ones behind it went ahead, and the flush ended');
  assert.deepEqual(r, { delivered: 2, expired: 0, failed: 0, stopped: null, held: 1 });
  const left = q.list('dev-b');
  assert.deepEqual(left.map((e) => e.args.id), ['fast']);
  assert.equal(left[0].notBefore, new Date(t + FUTURE_RETRY_MS).toISOString());
  // Soon after: it is skipped (not sent), and nothing is held or delivered.
  sent.length = 0;
  t += FUTURE_RETRY_MS - 1_000;
  assert.deepEqual(await q.flush('dev-b', send), { delivered: 0, expired: 0, failed: 0, stopped: null });
  assert.deepEqual(sent, []);
  // After the wait, with the master's clock now right: it is sent again, and delivered.
  t += 2_000;
  future = false;
  assert.deepEqual(await q.flush('dev-b', send), { delivered: 1, expired: 0, failed: 0, stopped: null });
  assert.deepEqual(sent, ['fast']);
  assert.deepEqual(q.list('dev-b'), []);
  // The kept call keeps its place when it is handed to a new master's folder (adopt keeps `notBefore`).
  const e = q.enqueue('dev-b', { op: 'person.write', args: { coll: 'reminders', op: 'delete', id: 'x' } });
  const kept = { ...e, notBefore: '2026-11-30T09:00:00.000Z' };
  const adopted = q.adopt('dev-c', kept);
  assert.equal(adopted.notBefore, '2026-11-30T09:00:00.000Z');
  assert.equal(q.list('dev-c')[0].notBefore, '2026-11-30T09:00:00.000Z');
});
