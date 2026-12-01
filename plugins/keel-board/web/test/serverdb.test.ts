// The board server's PocketBase writes (lib/serverdb.ts, review round 25 L1):
// refused while this device is read-only, as the Firestore path is; a merge
// writes only the fields asked, over a fresh read, never a stale one.
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mergeDeep, nextUnitLockPath, pbClient, pbMergeData, pbMergeLocked, pbWriteGate, PocketbaseTimeout, queuedWriteRefusal, settingsLockPath, withRequestTimeout, type PbRows } from '@/lib/serverdb';
import { PB_MERGE_BUDGET_MS, PB_REQUEST_TIMEOUT_MS } from '@/lib/fileLock';
import PocketBase from 'pocketbase';
import { SCHEMA_VERSION, writeOrQueue } from '@/lib/outbox';

const dir = (): string => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-serverdb-'));

test('pbWriteGate: throws a 409 error while read-only (any reason), nothing while writable or with no status file', () => {
  const d = dir();
  pbWriteGate({ dataDir: d });
  writeFileSync(join(d, 'version-status.json'), JSON.stringify({ readOnly: false }));
  pbWriteGate({ dataDir: d });
  writeFileSync(join(d, 'version-status.json'), JSON.stringify({ readOnly: true, readOnlyWhy: 'settings-unread', schemaVersion: 2, storeSchemaVersion: 0 }));
  assert.throws(() => pbWriteGate({ dataDir: d }), (e: unknown) => (e as { status?: number }).status === 409 && /starting/.test((e as Error).message));
  writeFileSync(join(d, 'version-status.json'), JSON.stringify({ readOnly: true, needsProjectMove: true }));
  assert.throws(() => pbWriteGate({ dataDir: d }), /project move/);
});

test('mergeDeep: maps merge, everything else is replaced', () => {
  assert.deepEqual(mergeDeep({ a: 1, b: { x: 1, y: 2 }, c: [1] }, { b: { y: 3 }, c: [2], d: null }), { a: 1, b: { x: 1, y: 3 }, c: [2], d: null });
});

/** One PocketBase row; `between` runs between the merge's two reads (another writer). */
function fake(data: Record<string, unknown>, between?: (row: { data: Record<string, unknown>; updated: string }) => void) {
  const row = { id: 'r1', key: 'settings', updated: 't0', data };
  let reads = 0;
  const writes: Array<Record<string, unknown>> = [];
  const pb: PbRows = {
    filter: (_e, p) => `key="${String(p.k)}"`,
    collection: () => ({
      getFirstListItem: async () => {
        reads++;
        if (reads === 1 && between) between(row);
        return structuredClone(row);
      },
      update: async (_id, body) => {
        writes.push(structuredClone(body));
        row.data = (body as { data: Record<string, unknown> }).data;
      },
    }),
  };
  return { pb, row, writes };
}

test('pbMergeData: only the fields asked, deep; a change made meanwhile (projectMove, schemaVersion) is kept, not written back from the older read', async () => {
  const f = fake({ masterDeviceId: 'a', schemaVersion: 1, briefing: { enabled: true, schedule: 'x' } });
  await pbMergeData(f.pb, 'meta', 'settings', { briefing: { enabled: false } });
  assert.deepEqual(f.row.data, { masterDeviceId: 'a', schemaVersion: 1, briefing: { enabled: false, schedule: 'x' } });

  const g = fake({ masterDeviceId: 'a', schemaVersion: 1 }, (row) => {
    // The move claims and raises the format between the board's read and its write.
    row.data = { ...row.data, schemaVersion: 2, projectMove: { by: 'b', state: 'running' } };
    row.updated = 't1';
  });
  await pbMergeData(g.pb, 'meta', 'settings', { masterDeviceId: 'c' });
  assert.deepEqual(g.row.data, { masterDeviceId: 'c', schemaVersion: 2, projectMove: { by: 'b', state: 'running' } });
  assert.equal(g.writes.length, 1);
});

// ── review round 26 M5 / M6 ─────────────────────────────────────────────────────

test('M5: a PocketBase merge into meta/settings holds <dataDir>/locks/meta-settings.lock (the file the daemon and the move take)', async () => {
  const d = dir();
  assert.equal(settingsLockPath(d), join(d, 'locks', 'meta-settings.lock'));
  assert.equal(nextUnitLockPath(d), join(d, 'locks', 'next-unit.lock'));
  const f = fake({ masterDeviceId: 'a' });
  const held: boolean[] = [];
  const update = f.pb.collection('meta').update;
  f.pb.collection = ((c) => () => ({ ...c, update: async (id: string, body: Record<string, unknown>) => { held.push(existsSync(settingsLockPath(d))); return update(id, body); } }))(f.pb.collection('meta'));
  await pbMergeLocked(settingsLockPath(d), f.pb, 'meta', 'settings', { masterDeviceId: 'b' });
  assert.deepEqual(held, [true]);
  assert.equal(existsSync(settingsLockPath(d)), false, 'released');
  assert.deepEqual(f.row.data, { masterDeviceId: 'b' });
});

const status = (d: string, s: Record<string, unknown>): void => writeFileSync(join(d, 'version-status.json'), JSON.stringify(s));

test('M6: under settings-unread writeOrQueue queues (reason held) without writing; behind or waiting for the move it refuses', async () => {
  const d = dir();
  status(d, { readOnly: true, readOnlyWhy: 'settings-unread', schemaVersion: 2, storeSchemaVersion: 0 });
  let applied = 0;
  await writeOrQueue(d, [{ op: 'set', path: 'reminders/r1', data: { a: 1 } }], async () => {
    applied++;
  });
  assert.equal(applied, 0);
  const files = readdirSync(join(d, 'outbox')).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  const e = JSON.parse(readFileSync(join(d, 'outbox', files[0]), 'utf8'));
  assert.deepEqual([e.reason, e.path, e.schemaVersion], ['held', 'reminders/r1', SCHEMA_VERSION]);
  for (const st of [{ readOnly: true, needsProjectMove: true, readOnlyWhy: 'needs-project-move' }, { readOnly: true, readOnlyWhy: 'schema-behind', schemaVersion: 2, storeSchemaVersion: 3 }]) {
    const d2 = dir();
    status(d2, st);
    await assert.rejects(writeOrQueue(d2, [{ op: 'set', path: 'reminders/r1', data: {} }], async () => {}), (x: unknown) => (x as { status?: number }).status === 409);
    assert.equal(existsSync(join(d2, 'outbox')), false);
  }
});

test('M6: queuedWriteRefusal lets an outbox route through on Firestore while the daemon starts; PocketBase and the other reasons get the 409', async () => {
  const d = dir();
  status(d, { readOnly: true, readOnlyWhy: 'settings-unread' });
  assert.equal(queuedWriteRefusal({ dataDir: d, dbProvider: 'firestore' }), null);
  const pb = queuedWriteRefusal({ dataDir: d, dbProvider: 'pocketbase' });
  assert.equal(pb?.status, 409);
  assert.doesNotMatch(String((await pb!.json()).error), /few seconds/);
  status(d, { readOnly: true, needsProjectMove: true, readOnlyWhy: 'needs-project-move' });
  assert.equal(queuedWriteRefusal({ dataDir: d, dbProvider: 'firestore' })?.status, 409);
  status(d, { readOnly: false });
  assert.equal(queuedWriteRefusal({ dataDir: d, dbProvider: 'pocketbase' }), null);
});

// ── review round 27 ───────────────────────────────────────────────────────────────

test('round 27: the board\'s PocketBase client cuts a request off after the shared timeout (30 s, as the daemon\'s); a request that never answers throws', async () => {
  assert.equal(PB_REQUEST_TIMEOUT_MS, 30_000);
  const pb = pbClient({ pocketbaseUrl: 'http://127.0.0.1:1', dataDir: dir() } as never);
  assert.ok(Object.prototype.hasOwnProperty.call(pb, 'send'), 'pbClient wraps send');
  // A short timeout on a client whose request hangs until aborted (no network).
  const hung = new PocketBase('http://127.0.0.1:1');
  (hung as unknown as { send: unknown }).send = (_path: string, o: { signal: AbortSignal }) =>
    new Promise((_r, rej) => o.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { isAbort: true }))));
  withRequestTimeout(hung, 30);
  const t0 = Date.now();
  await assert.rejects(hung.send('/api/x', {}), (e: unknown) => e instanceof PocketbaseTimeout && /within 30 ms/.test((e as Error).message));
  assert.ok(Date.now() - t0 < 2_000);
  // a caller's own signal still aborts it, as itself
  const ctl = new AbortController();
  const p = hung.send('/api/y', { signal: ctl.signal });
  ctl.abort();
  await assert.rejects(p, (e: unknown) => !(e instanceof PocketbaseTimeout));
});

test('round 27: a lock taken over before the merge writes: PocketBase is not written (the stale read is never put back)', async () => {
  const d = dir();
  const f = fake({ masterDeviceId: 'a', projectMove: { state: 'running' } });
  const get = f.pb.collection('meta').getFirstListItem;
  let reads = 0;
  f.pb.collection = ((c) => () => ({ ...c, getFirstListItem: async (q: string) => { const r = await get(q); if (++reads === 2) writeFileSync(settingsLockPath(d), JSON.stringify({ pid: 2 ** 22 + 12345, at: 'x', token: 'other' })); return r; } }))(f.pb.collection('meta'));
  await assert.rejects(pbMergeLocked(settingsLockPath(d), f.pb, 'meta', 'settings', { masterDeviceId: 'b' }), /the lock was lost before the write/);
  assert.equal(f.writes.length, 0);
  assert.deepEqual(f.row.data, { masterDeviceId: 'a', projectMove: { state: 'running' } });
  unlinkSync(settingsLockPath(d));
});

test('round 27: pbMergeData\'s retries are bounded in total time: past the budget it throws instead of writing a late read', async () => {
  assert.equal(PB_MERGE_BUDGET_MS, 60_000);
  let clock = 0;
  const f = fake({ a: 1 }, (row) => {
    row.data = { a: 2 }; // changes between the two reads every time: a retry each
  });
  let n = 0;
  const base = f.pb.collection('meta');
  f.pb.collection = (() => () => ({ ...base, getFirstListItem: async (q: string) => { const r = await base.getFirstListItem(q); clock += 20_000; if (++n % 2 === 1) r.updated = `u${n}`; return r; } }))();
  await assert.rejects(pbMergeData(f.pb, 'meta', 'settings', { b: 1 }, { now: () => clock }), /took longer than 60 s; nothing written/);
  assert.equal(f.writes.length, 0);
  // within the budget the merge writes as before
  const g = fake({ a: 1 });
  await pbMergeData(g.pb, 'meta', 'settings', { b: 1 }, { now: () => 0 });
  assert.deepEqual(g.row.data, { a: 1, b: 1 });
});
