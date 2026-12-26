// lib/plugin-record-handover.ts: the hand-over state (pure) and the live listeners (RecordFeeds on a real
// LiveMirror and the in-memory store).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createMemoryProvider } from './db/providers/memory.js';
import type { PluginRecordDoc } from './db/types.js';
import { LiveMirror } from './live-mirror.js';
import { LATE_WINDOW_MS, RecordFeeds, baselineState, feedName, freshRecords, markHanded } from './plugin-record-handover.js';

const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();
const rec = (uid: string, createdAt: string, over: Partial<PluginRecordDoc> = {}): PluginRecordDoc => ({
  uid, plugin: 'my-plugin', collection: 'notes', projectId: 'proj-1', device: 'dev-a', data: {}, createdAt, updatedAt: createdAt, createdBy: 'x', ...over,
});

test('hand-over state: a baseline marks what is there as handed; only newer or late-but-unseen records are fresh, oldest first', () => {
  const st = baselineState([rec('old', iso(NOW - 3600_000)), rec('ancient', iso(NOW - 10 * LATE_WINDOW_MS))], NOW);
  assert.deepEqual(Object.keys(st.seen), ['old'], 'older than the window: skipped, not even kept');
  const now = [rec('c', iso(NOW + 2000)), rec('b', iso(NOW + 1000)), rec('old', iso(NOW - 3600_000)), rec('ancient', iso(NOW - 10 * LATE_WINDOW_MS)), rec('late', iso(NOW - 7200_000))];
  assert.deepEqual(freshRecords(st, now).map((r) => r.uid), ['late', 'b', 'c'], 'a record written offline hours ago is still new; the ancient one never is');
});

test('hand-over state: markHanded moves the floor behind the newest and keeps the set small', () => {
  let st = baselineState([], NOW);
  const early = rec('early', iso(NOW + 1000));
  st = markHanded(st, [early]);
  assert.deepEqual(Object.keys(st.seen), ['early']);
  const later = rec('later', iso(NOW + 3 * LATE_WINDOW_MS));
  st = markHanded(st, [later]);
  assert.deepEqual(Object.keys(st.seen), ['later'], 'early fell below the floor and is dropped');
  assert.equal(st.floor, iso(NOW + 2 * LATE_WINDOW_MS));
  assert.deepEqual(freshRecords(st, [early, later]), [], 'dropped does not mean new again: it is below the floor');
  // the state is plain JSON (it is kept in jobs-state.json)
  assert.deepEqual(JSON.parse(JSON.stringify(st)), st);
});

test('RecordFeeds: one listener per (plugin, collection), this Mac’s records only, attached through the mirror; dropped when no job needs it and back when one does', async () => {
  const store = createMemoryProvider().devices();
  const mirror = new LiveMirror();
  const got: Array<[string, string, string[]]> = [];
  const feeds = new RecordFeeds({ mirror, store, deviceId: 'dev-a', onRecords: (p, c, rs) => void got.push([p, c, rs.map((r) => r.uid)]) });
  const wanted = [{ plugin: 'my-plugin', collection: 'notes' }];
  feeds.sync(wanted);
  feeds.sync(wanted); // a second rediscovery: still one listener
  const name = feedName(wanted[0]);
  assert.equal(mirror.status()[0].name, name);
  assert.equal(mirror.status().length, 1);
  assert.notEqual(mirror.status()[0].state, 'off', 'attached at once, not at the next 15 s tick');
  assert.deepEqual(got.at(-1), ['my-plugin', 'notes', []]);
  await store.addPluginRecord!(rec('a', iso(NOW), { device: 'dev-a' }));
  await store.addPluginRecord!(rec('b', iso(NOW), { device: 'dev-b' }));
  await store.addPluginRecord!(rec('t', iso(NOW), { device: 'dev-a', collection: 'tasks' }));
  assert.ok(got.length > 1);
  assert.ok(got.every(([, , ids]) => ids.every((u) => u === 'a')), 'another Mac’s and another collection’s records never arrive');
  assert.deepEqual(got.at(-1)![2], ['a']);

  feeds.sync([]); // no armed job needs it any more
  assert.equal(mirror.status()[0].state, 'off');
  const n = got.length;
  await store.addPluginRecord!(rec('c', iso(NOW + 1), { device: 'dev-a' }));
  assert.equal(got.length, n, 'detached');

  feeds.sync(wanted);
  assert.equal(mirror.status().length, 1, 'the same entry is attached again, not added twice');
  assert.deepEqual(got.at(-1)![2].sort(), ['a', 'c']);
  mirror.stopAll();
});

test('RecordFeeds: a paused mirror (the Mac asleep) attaches nothing until it resumes', async () => {
  const store = createMemoryProvider().devices();
  const mirror = new LiveMirror();
  const got: string[][] = [];
  const feeds = new RecordFeeds({ mirror, store, deviceId: 'dev-a', onRecords: (_p, _c, rs) => void got.push(rs.map((r) => r.uid)) });
  mirror.pause();
  feeds.sync([{ plugin: 'my-plugin', collection: 'notes' }]);
  assert.equal(got.length, 0);
  assert.equal(mirror.status()[0].state, 'off');
  mirror.resume();
  assert.deepEqual(got, [[]]);
  mirror.stopAll();
});
