// Tests for lib/project-sources.ts: parsing project-context's line, the current
// project lookup (injected runner), and which project rows get a sources merge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentProject, parseProjectContext, pluginsToPublish, sourcesToPublish } from './project-sources.js';

test('parseProjectContext: listed with sources, not listed, junk', () => {
  assert.deepEqual(parseProjectContext('{"listed":true,"id":"ks-1","root":"/r","sources":["slack","linear","slack"]}\n'), {
    listed: true,
    id: 'ks-1',
    root: '/r',
    sources: ['linear', 'slack'],
  });
  assert.deepEqual(parseProjectContext('{"listed":false}'), { listed: false, sources: [] });
  assert.deepEqual(parseProjectContext('{"listed":true,"id":"x"}'), { listed: true, id: 'x', sources: [] });
  assert.equal(parseProjectContext('nope'), null);
  assert.equal(parseProjectContext(null), null);
  assert.equal(parseProjectContext('[1]'), null);
});

test('currentProject: the runner decides; outside a listed project it is null', () => {
  assert.deepEqual(currentProject('/w', () => '{"listed":true,"id":"p","root":"/r","sources":["slack"]}'), { id: 'p', root: '/r', sources: ['slack'] });
  assert.equal(currentProject('/w', () => '{"listed":false}'), null);
  assert.equal(currentProject('/w', () => null), null);
});

test('sourcesToPublish: only rows whose sources differ; absent counts as none; unread projects are left alone', () => {
  const rows = [
    { uid: 'a', sources: ['slack', 'linear'] }, // same, any order
    { uid: 'b', sources: ['linear'] }, // differs
    { uid: 'c' }, // no field yet: written (even an empty list, once)
    { uid: 'd', sources: [] }, // empty both: nothing
    { uid: 'e', sources: ['slack'] }, // project-context failed: untouched
    { uid: 'f' }, // not followed here
  ];
  const found = new Map<string, string[]>([
    ['a', ['linear', 'slack']],
    ['b', ['grain', 'slack']],
    ['c', []],
    ['d', []],
    ['g', ['slack']], // no row: skipped
  ]);
  assert.deepEqual(sourcesToPublish(rows, found), [
    { id: 'b', sources: ['grain', 'slack'] },
    { id: 'c', sources: [] },
  ]);
  assert.deepEqual(sourcesToPublish(rows, new Map()), []);
});

test('pluginsToPublish: a write only when the row’s plugins differ (any order); absent counts as none and is written once; unread and row-less projects are left alone', () => {
  const rows = [
    { uid: 'a', plugins: ['keel-board', 'keel'] }, // same, any order
    { uid: 'b', plugins: ['keel'] }, // differs
    { uid: 'c' }, // no field yet
    { uid: 'd', plugins: [] }, // empty both
    { uid: 'e', plugins: ['keel'] }, // not read: untouched
  ];
  const found = new Map<string, string[]>([
    ['a', ['keel', 'keel-board']],
    ['b', ['keel', 'keel-messaging', 'keel']], // duplicates collapse
    ['c', []],
    ['d', []],
    ['g', ['keel']], // no row
  ]);
  assert.deepEqual(pluginsToPublish(rows, found), [
    { id: 'b', plugins: ['keel', 'keel-messaging'] },
    { id: 'c', plugins: [] },
  ]);
  // once published, the next pass writes nothing
  const after = rows.map((r) => ({ ...r, plugins: pluginsToPublish(rows, found).find((m) => m.id === r.uid)?.plugins ?? r.plugins }));
  assert.deepEqual(pluginsToPublish(after, found), []);
});

test('pluginsToPublish with `written`: Macs whose lists differ do not overwrite each other in a loop; a change of this Mac’s own list is written', () => {
  const written = new Map<string, string>();
  const mine = new Map([['a', ['keel', 'keel-board']]]);
  // pass 1: the row has another Mac's list -> written once
  let rows: Array<{ uid: string; plugins?: string[] }> = [{ uid: 'a', plugins: ['keel'] }];
  const first = pluginsToPublish(rows, mine, written);
  assert.deepEqual(first, [{ id: 'a', plugins: ['keel', 'keel-board'] }]);
  written.set('a', 'keel,keel-board'); // what the daemon does after the write
  // the other Mac overwrites it with its own list; this Mac's list is unchanged: no write, however many passes
  rows = [{ uid: 'a', plugins: ['keel'] }];
  for (let i = 0; i < 3; i++) assert.deepEqual(pluginsToPublish(rows, mine, written), []);
  // this Mac's own list changes: written again
  assert.deepEqual(pluginsToPublish(rows, new Map([['a', ['keel', 'keel-board', 'keel-messaging']]]), written), [{ id: 'a', plugins: ['keel', 'keel-board', 'keel-messaging'] }]);
  // a fresh daemon whose list already is on the row writes nothing and remembers it
  const fresh = new Map<string, string>();
  assert.deepEqual(pluginsToPublish([{ uid: 'a', plugins: ['keel-board', 'keel'] }], mine, fresh), []);
  assert.equal(fresh.get('a'), 'keel,keel-board');
  assert.deepEqual(pluginsToPublish([{ uid: 'a', plugins: ['keel'] }], mine, fresh), [], 'the other Mac then wins without a fight');
});
