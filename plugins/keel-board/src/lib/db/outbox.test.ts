// Tests for lib/db/outbox.ts (offline mode) and the flusher's backoff, against
// a fake store — no Firestore, no emulator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Outbox, foldInto, isNetworkError, type DocStore, type OutboxEntry, type StoreOp } from './outbox.js';
import { applyMerge } from './merge.js';
import { SCHEMA_VERSION } from '../versioning.js';
import { flushTick, type FlusherState } from './outbox-flusher.js';

/** A fake Firestore: a map of path → doc. `mode` decides how apply() fails. */
class FakeStore implements DocStore {
  docs = new Map<string, Record<string, unknown>>();
  calls: StoreOp[][] = [];
  mode: 'ok' | 'offline' | 'hang' = 'ok';
  /** Paths whose write is refused as bad data. */
  poison = new Set<string>();
  async apply(ops: StoreOp[]): Promise<void> {
    this.calls.push(ops);
    if (this.mode === 'offline') throw Object.assign(new Error('14 UNAVAILABLE: No connection established'), { code: 14 });
    if (this.mode === 'hang') return new Promise(() => {});
    const bad = ops.find((o) => this.poison.has(o.path));
    if (bad) throw Object.assign(new Error('3 INVALID_ARGUMENT: bad doc'), { code: 3 });
    for (const o of ops) {
      if (o.op === 'delete') this.docs.delete(o.path);
      // Firestore's set merge: deep, `replace` fields whole (lib/db/merge.ts).
      else if (o.op === 'merge') this.docs.set(o.path, applyMerge(this.docs.get(o.path), { data: o.data, replace: o.replace }));
      else this.docs.set(o.path, { ...(o.data ?? {}) });
    }
  }
}

const quiet = () => {};
function setup(opts: { timeoutMs?: number; settleMs?: number; now?: () => number; storeSchema?: () => number | null } = {}) {
  const dir = join(mkdtempSync(join(tmpdir(), 'keel-board-outbox-')), 'outbox');
  const store = new FakeStore();
  const ob = new Outbox(dir, store, { log: quiet, timeoutMs: 50, settleMs: 0, ...opts });
  return { dir, store, ob };
}
const set = (path: string, data: Record<string, unknown>): StoreOp => ({ op: 'set', path, data });
const entries = (dir: string): OutboxEntry[] =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as OutboxEntry);

test('isNetworkError: gRPC UNAVAILABLE / DEADLINE_EXCEEDED and DNS errors yes; bad data no', () => {
  assert.equal(isNetworkError({ code: 14, message: 'x' }), true);
  assert.equal(isNetworkError({ code: 4, message: 'x' }), true);
  assert.equal(isNetworkError(Object.assign(new Error('getaddrinfo ENOTFOUND firestore.googleapis.com'), { code: 'ENOTFOUND' })), true);
  assert.equal(isNetworkError(new Error('request failed', { cause: { code: 'ECONNREFUSED' } })), true);
  assert.equal(isNetworkError({ code: 3, message: '3 INVALID_ARGUMENT: bad doc' }), false);
});

test('online + empty outbox: writes go straight through', async () => {
  const { dir, store, ob } = setup();
  await ob.write([set('reminders/a', { uid: 'a' })]);
  assert.deepEqual(store.docs.get('reminders/a'), { uid: 'a' });
  assert.equal(existsSync(dir), false);
});

test('network error: the write is queued, the caller sees success', async () => {
  const { dir, store, ob } = setup();
  store.mode = 'offline';
  await ob.write([set('reminders/a', { uid: 'a' })]);
  const q = entries(dir);
  assert.equal(q.length, 1);
  assert.equal(q[0].op, 'set');
  assert.equal(q[0].path, 'reminders/a');
  assert.equal(q[0].reason, 'network');
});

test('a hanging write times out and is queued as reason=timeout', async () => {
  const { dir, store, ob } = setup({ timeoutMs: 20 });
  store.mode = 'hang';
  await ob.write([set('workUnits/u', { unitId: 'u' })]);
  assert.equal(entries(dir)[0].reason, 'timeout');
});

test('bad data is not queued: it throws as before', async () => {
  const { dir, store, ob } = setup();
  store.poison.add('reminders/bad');
  await assert.rejects(ob.write([set('reminders/bad', { uid: 'bad' })]), /INVALID_ARGUMENT/);
  assert.equal(existsSync(dir), false);
});

test('ordering: while the outbox holds anything, new writes are queued, not written', async () => {
  const { dir, store, ob } = setup();
  store.mode = 'offline';
  await ob.write([set('reminders/a', { v: 1 })]);
  store.mode = 'ok'; // back online, but the queue is not empty
  await ob.write([set('reminders/a', { v: 2 })]);
  assert.equal(store.docs.has('reminders/a'), false);
  assert.deepEqual(
    entries(dir).map((e) => [e.reason, e.data?.v]),
    [
      ['network', 1],
      ['order', 2],
    ],
  );
  const r = await ob.flush();
  assert.equal(r.applied, 1);
  assert.deepEqual(store.docs.get('reminders/a'), { v: 2 }); // newest wins
  assert.equal(ob.pending(), 0);
});

test('flush coalesces per document: last set wins, a merge folds into the set before it, a delete removes', async () => {
  const { store, ob } = setup();
  store.mode = 'offline';
  await ob.write([set('sessions/s', { sessionId: 's', n: 1 })]);
  await ob.write([set('sessions/s', { sessionId: 's', n: 2 })]);
  await ob.write([{ op: 'merge', path: 'sessions/s', data: { archived: true } }]);
  await ob.write([set('reminders/x', { uid: 'x' })]);
  await ob.write([{ op: 'delete', path: 'reminders/x' }]);
  store.mode = 'ok';
  store.calls = [];
  const r = await ob.flush();
  assert.equal(r.applied, 2); // two documents
  assert.equal(store.calls.length, 1); // one batch
  assert.deepEqual(store.docs.get('sessions/s'), { sessionId: 's', n: 2, archived: true });
  assert.equal(store.docs.has('reminders/x'), false);
  assert.equal(ob.pending(), 0);
});

test('flush stops on a network failure and keeps every entry', async () => {
  const { store, ob } = setup();
  store.mode = 'offline';
  await ob.write([set('reminders/a', { v: 1 })]);
  await ob.write([set('reminders/b', { v: 1 })]);
  const r = await ob.flush();
  assert.equal(r.offline, true);
  assert.equal(r.applied, 0);
  assert.equal(ob.pending(), 2);
});

test('a refused (poison) write moves to failed/ and does not block the rest', async () => {
  const { dir, store, ob } = setup();
  store.mode = 'offline';
  await ob.write([set('reminders/bad', { v: 1 })]);
  await ob.write([set('reminders/good', { v: 1 })]);
  store.mode = 'ok';
  store.poison.add('reminders/bad');
  const r = await ob.flush();
  assert.equal(r.failed, 1);
  assert.equal(r.applied, 1);
  assert.deepEqual(store.docs.get('reminders/good'), { v: 1 });
  assert.equal(ob.pending(), 0);
  assert.equal(readdirSync(join(dir, 'failed')).filter((f) => f.endsWith('.json')).length, 1);
});

test('an unreadable file moves to failed/', async () => {
  const { dir, store, ob } = setup();
  store.mode = 'offline';
  await ob.write([set('reminders/a', { v: 1 })]);
  writeFileSync(join(dir, '0000000000000-0000001-000000.json'), '{not json');
  store.mode = 'ok';
  const r = await ob.flush();
  assert.equal(r.failed, 1);
  assert.equal(r.applied, 1);
  assert.equal(ob.pending(), 0);
});

test('a timed-out write is not flushed until it has settled (it may still land late)', async () => {
  let now = 1_000_000;
  const { store, ob } = setup({ timeoutMs: 20, settleMs: 70_000, now: () => now });
  store.mode = 'hang';
  await ob.write([set('workUnits/u', { v: 1 })]);
  store.mode = 'ok';
  let r = await ob.flush();
  assert.equal(r.settling, true);
  assert.equal(ob.pending(), 1);
  now += 71_000;
  r = await ob.flush();
  assert.equal(r.applied, 1);
  assert.equal(ob.pending(), 0);
});

test('flusher: backs off after a network failure, resets after success', async () => {
  const { store, ob } = setup();
  store.mode = 'offline';
  await ob.write([set('reminders/a', { v: 1 })]);
  const st: FlusherState = { backoffMs: 0, nextAt: 0 };
  await flushTick(ob, st, 0, quiet);
  assert.equal(st.backoffMs, 30_000);
  assert.equal(await flushTick(ob, st, 10_000, quiet), null); // still backing off
  await flushTick(ob, st, 30_000, quiet);
  assert.equal(st.backoffMs, 60_000);
  store.mode = 'ok';
  const r = await flushTick(ob, st, 90_000, quiet);
  assert.equal(r?.applied, 1);
  assert.equal(st.backoffMs, 0);
  assert.equal(await flushTick(ob, st, 91_000, quiet), null); // nothing queued
});

// ── data format (M1) and whole fields (M7) ──────────────────────────────────

/** Put an entry in the outbox as older code would have (no schemaVersion) or with a given one. */
function plant(dir: string, name: string, entry: Omit<OutboxEntry, 'at' | 'reason'> & { schemaVersion?: number }): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify({ at: '2026-11-30T10:00:00.000Z', reason: 'network', ...entry }));
}

test('a queued entry carries the data format of the code that queued it', async () => {
  const { dir, store, ob } = setup();
  store.mode = 'offline';
  await ob.write([set('reminders/a', { uid: 'a' })]);
  assert.equal(entries(dir)[0].schemaVersion, SCHEMA_VERSION);
});

test('flush: an entry below the store\'s data format (or with none: format 1) goes to failed/ with its reason, never written', async () => {
  const { dir, store, ob } = setup({ storeSchema: () => 2 });
  plant(dir, '1-0000001-000001.json', { op: 'set', path: 'workUnits/KAR-1', data: { unitId: 'KAR-1' } }); // no format: 1
  plant(dir, '2-0000001-000002.json', { op: 'set', path: 'workUnits/KAR-2', data: { unitId: 'KAR-2' }, schemaVersion: 1 });
  plant(dir, '3-0000001-000003.json', { op: 'set', path: 'workUnits/p~KAR-3', data: { unitId: 'KAR-3' }, schemaVersion: 2 });
  const r = await ob.flush();
  assert.equal(r.applied, 1);
  assert.equal(r.failed, 2);
  assert.deepEqual([...store.docs.keys()], ['workUnits/p~KAR-3']);
  assert.equal(ob.pending(), 0);
  const failed = readdirSync(join(dir, 'failed')).sort();
  assert.deepEqual(failed, ['1-0000001-000001.json', '2-0000001-000002.json']);
  const parked = JSON.parse(readFileSync(join(dir, 'failed', failed[0]), 'utf8')) as Record<string, unknown>;
  assert.equal(parked.path, 'workUnits/KAR-1');
  assert.match(String(parked.failedReason), /data format 1, the store is in 2/);
});

test('flush: the same entries are written when the store is still in their format', async () => {
  const { dir, store, ob } = setup({ storeSchema: () => 1 });
  plant(dir, '1-0000001-000001.json', { op: 'set', path: 'workUnits/KAR-1', data: { unitId: 'KAR-1' } });
  const r = await ob.flush();
  assert.equal(r.applied, 1);
  assert.ok(store.docs.has('workUnits/KAR-1'));
});

test('flush: nothing is flushed while the store\'s data format is not known (null)', async () => {
  let known: number | null = null;
  const { dir, store, ob } = setup({ storeSchema: () => known });
  plant(dir, '1-0000001-000001.json', { op: 'set', path: 'workUnits/KAR-1', data: { unitId: 'KAR-1' } });
  const r = await ob.flush();
  assert.equal(r.applied, 0);
  assert.equal(r.remaining, 1);
  assert.equal(store.calls.length, 0);
  known = 2;
  assert.equal((await ob.flush()).failed, 1);
});

test('a merge with whole (`replace`) fields is queued with them and folded exactly: a dropped project leaves the map', async () => {
  const { dir, store, ob } = setup();
  store.docs.set('devices/d1', { deviceId: 'd1', projectPath: '/a', projects: { a: { path: '/a' }, old: { path: '/o' } } });
  store.mode = 'offline';
  await ob.write([{ op: 'merge', path: 'devices/d1', data: { lastSeenAt: 't1', projects: { a: { path: '/a' }, old: { path: '/o' } } } }]);
  await ob.write([{ op: 'merge', path: 'devices/d1', data: { projects: { a: { path: '/a2' } } }, replace: ['projects', 'projectPath'] }]);
  await ob.write([{ op: 'merge', path: 'devices/d1', data: { lastSeenAt: 't2' } }]);
  assert.deepEqual(entries(dir)[1].replace, ['projects', 'projectPath']);
  store.mode = 'ok';
  store.calls = [];
  const r = await ob.flush();
  assert.equal(r.applied, 1);
  assert.equal(store.calls.length, 1);
  assert.equal(store.calls[0].length, 1, 'the three merges are one write');
  assert.deepEqual(store.docs.get('devices/d1'), { deviceId: 'd1', lastSeenAt: 't2', projects: { a: { path: '/a2' } } });
});

test('foldInto: a merge after a delete is a set of the merge alone; two merges one can\'t say stay in order', () => {
  const del: StoreOp = { op: 'delete', path: 'x/1' };
  assert.deepEqual(foldInto([del], { op: 'merge', path: 'x/1', data: { a: { b: 1 } }, replace: ['gone'] }), [{ op: 'set', path: 'x/1', data: { a: { b: 1 } } }]);
  const m1: StoreOp = { op: 'merge', path: 'x/1', data: { a: { b: 1 } } };
  const m2: StoreOp = { op: 'merge', path: 'x/1', data: { a: { b: { c: 2 } } } };
  assert.deepEqual(foldInto([m1], m2), [m1, m2]);
});

test("the board's outbox twin (web/lib/outbox.ts) stamps the same data format", () => {
  const web = readFileSync(new URL('../../../web/lib/outbox.ts', import.meta.url), 'utf8');
  const m = /export const SCHEMA_VERSION = (\d+);/.exec(web);
  assert.ok(m, 'web/lib/outbox.ts declares SCHEMA_VERSION');
  assert.equal(Number(m![1]), SCHEMA_VERSION);
  assert.match(web, /schemaVersion: SCHEMA_VERSION/);
});

test('flush reports the documents it wrote (appliedPaths)', async () => {
  const { ob, store } = setup();
  store.mode = 'offline';
  await ob.write([set('briefingItems/a', { uid: 'a' }), set('sessions/s', { id: 's' })]);
  store.mode = 'ok';
  const r = await ob.flush();
  assert.deepEqual([...(r.appliedPaths ?? [])].sort(), ['briefingItems/a', 'sessions/s']);
});
