// The records a plugin's board page reads (lib/pluginRecords.ts, lib/pluginRecordsHub.ts): what a query may hold, the
// `records` parameter the live stream is opened with, newest-first order, and both shapes of a PocketBase row.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { matchesQuery, newestFirst, parseRecordsParam, pbRowToRecord, queryKey, recordsParam, validQuery, MAX_QUERIES, type PluginRecord } from '@/lib/pluginRecords';
import { subscribeRecords } from '@/lib/pluginRecordsHub';
import type { BoardConfig } from '@/lib/types';

const q = { plugin: 'keel-messaging', collection: 'messages', projectId: 'karma-ccc333' };

test('validQuery: plugin, collection and project id shapes; device optional', () => {
  assert.deepEqual(validQuery(q), q);
  assert.deepEqual(validQuery({ ...q, device: 'abc_12-X' }), { ...q, device: 'abc_12-X' });
  assert.equal(validQuery({ ...q, plugin: '../x' }), null);
  assert.equal(validQuery({ ...q, collection: 'Messages' }), null);
  assert.equal(validQuery({ ...q, projectId: 'a' }), null);
  assert.equal(validQuery({ ...q, device: 'a b' }), null);
  assert.equal(validQuery({ ...q, projectId: undefined }), null);
  assert.equal(validQuery(null), null);
});

test('recordsParam / parseRecordsParam: the stream parameter round-trips; anything off is refused whole', () => {
  const qs = [q, { ...q, collection: 'rules', device: 'dev1' }];
  assert.deepEqual(parseRecordsParam(recordsParam(qs)), qs);
  assert.equal(parseRecordsParam(null), null);
  assert.equal(parseRecordsParam('not json'), null);
  assert.equal(parseRecordsParam('[]'), null);
  assert.equal(parseRecordsParam('{}'), null);
  assert.equal(parseRecordsParam(JSON.stringify([q, { ...q, plugin: 'a/b' }])), null);
  assert.equal(parseRecordsParam(JSON.stringify(Array.from({ length: MAX_QUERIES + 1 }, () => q))), null);
});

test('queryKey: one text per distinct query', () => {
  assert.equal(queryKey(q), queryKey({ ...q }));
  assert.notEqual(queryKey(q), queryKey({ ...q, device: 'd' }));
});

test('matchesQuery: every filter must hold (the outbox overlay must not leak other plugins\' queued records)', () => {
  const rec = { ...q, device: 'd1', uid: 'u' };
  assert.equal(matchesQuery(rec, q), true);
  assert.equal(matchesQuery(rec, { ...q, device: 'd1' }), true);
  assert.equal(matchesQuery(rec, { ...q, device: 'd2' }), false);
  assert.equal(matchesQuery({ ...rec, plugin: 'other' }, q), false);
  assert.equal(matchesQuery({ ...rec, collection: 'x' }, q), false);
  assert.equal(matchesQuery({ ...rec, projectId: 'other-proj' }, q), false);
});

test('newestFirst: createdAt descending, uid breaking ties, capped', () => {
  const docs = [
    { uid: 'a', createdAt: '2026-12-01T10:00:00Z' },
    { uid: 'c', createdAt: '2026-12-03T10:00:00Z' },
    { uid: 'b', createdAt: '2026-12-03T10:00:00Z' },
  ];
  assert.deepEqual(newestFirst(docs).map((d) => d.uid), ['c', 'b', 'a']);
  assert.deepEqual(newestFirst(docs, 2).map((d) => d.uid), ['c', 'b']);
});

test('pbRowToRecord: the whole record in `data`, or its fields as columns with the plugin\'s object in `data`', () => {
  const record: PluginRecord = { uid: 'u1', ...q, device: 'd1', data: { text: 'hi' }, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z', createdBy: 'devA' };
  assert.deepEqual(pbRowToRecord({ id: 'pbid', uid: 'u1', data: record }), record);
  assert.deepEqual(pbRowToRecord({ id: 'pbid', ...record }), record);
  // columns only: no device, created/updated from PocketBase's own fields
  assert.deepEqual(pbRowToRecord({ id: 'pbid', plugin: 'p', collection: 'c', projectId: 'karma-ccc333', data: { n: 1 }, created: 'x', updated: 'y' }), {
    uid: 'pbid',
    plugin: 'p',
    collection: 'c',
    projectId: 'karma-ccc333',
    data: { n: 1 },
    createdAt: 'x',
    updatedAt: 'y',
    createdBy: '',
  });
  assert.equal(pbRowToRecord({ id: 'pbid', data: {} }), null);
});

// ── the hub: Firestore goes through the one stream every tab shares ──────────

class FakeEventSource {
  static OPEN = 1;
  static CLOSED = 2;
  static all: FakeEventSource[] = [];
  readyState = 1;
  onerror: (() => void) | null = null;
  private handlers = new Map<string, Array<(ev: { data: string }) => void>>();
  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
  addEventListener(name: string, fn: (ev: { data: string }) => void): void {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), fn]);
  }
  emit(name: string, data: unknown): void {
    for (const fn of this.handlers.get(name) ?? []) fn({ data: JSON.stringify(data) });
  }
  close(): void {
    this.readyState = 2;
  }
}

const cfg = { dbProvider: 'firestore' } as BoardConfig;
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

test('the hub: hooks mounting together open ONE stream (scope pluginRecords) carrying every query; snaps reach the right listener, newest first', async () => {
  (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
  const other = { ...q, collection: 'rules' };
  const got: Record<string, string[]> = {};
  const stops = [
    subscribeRecords(cfg, q, (rs) => (got.messages = rs.map((r) => r.uid))),
    subscribeRecords(cfg, other, (rs) => (got.rules = rs.map((r) => r.uid))),
  ];
  await tick();
  assert.equal(FakeEventSource.all.length, 1);
  const url = new URL(`http://x${FakeEventSource.all[0].url}`);
  assert.equal(url.pathname, '/api/store/live');
  assert.equal(url.searchParams.get('scope'), 'pluginRecords');
  assert.deepEqual(parseRecordsParam(url.searchParams.get('records')), [q, other]);

  const es = FakeEventSource.all[0];
  es.emit('snap', { key: 'pluginRecords.r1', idField: 'uid', docs: [{ uid: 'r-old', createdAt: '2026-01-01' }, { uid: 'r-new', createdAt: '2026-02-01' }] });
  es.emit('snap', { key: 'pluginRecords.r0', idField: 'uid', docs: [{ uid: 'm1', createdAt: '2026-01-01' }] });
  assert.deepEqual(got, { rules: ['r-new', 'r-old'], messages: ['m1'] });

  // one hook goes: the stream reopens with the remaining query only
  stops[0]();
  await tick();
  assert.equal(FakeEventSource.all.length, 2);
  assert.deepEqual(parseRecordsParam(new URL(`http://x${FakeEventSource.all[1].url}`).searchParams.get('records')), [other]);
  stops[1]();
  await tick();
});
