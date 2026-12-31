// Tests for lib/project-sources.ts: parsing project-context's line, the current
// project lookup (injected runner), and which project rows get a sources merge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentProject, parseProjectContext, projectPluginsMap, sourcesToPublish } from './project-sources.js';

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
  assert.deepEqual(sourcesToPublish(rows, found, 'mac-a', () => null), [
    { id: 'b', sources: ['grain', 'slack'] },
    { id: 'c', sources: [] },
  ]);
  assert.deepEqual(sourcesToPublish(rows, new Map(), 'mac-a', () => null), []);
});

test('sourcesToPublish: only the master device changes a row; any Mac fills one that has none', () => {
  const rows = [{ uid: 'a', sources: ['slack'] }, { uid: 'b' }];
  const found = new Map([['a', ['grain', 'slack']], ['b', ['slack']]]);
  const master = () => 'mac-a';
  assert.deepEqual(sourcesToPublish(rows, found, 'mac-a', master), [{ id: 'a', sources: ['grain', 'slack'] }, { id: 'b', sources: ['slack'] }]);
  assert.deepEqual(sourcesToPublish(rows, found, 'mac-b', master), [{ id: 'b', sources: ['slack'] }]);
});

test('projectPluginsMap: sorted, de-duplicated lists by project id; the signature is the same for the same lists in any order', () => {
  const a = projectPluginsMap(new Map([['b', ['keel', 'keel-board', 'keel']], ['a', []]]));
  assert.deepEqual(a.map, { a: [], b: ['keel', 'keel-board'] });
  const b = projectPluginsMap(new Map([['a', []], ['b', ['keel-board', 'keel']]]));
  assert.equal(a.sig, b.sig);
  assert.notEqual(a.sig, projectPluginsMap(new Map([['a', []], ['b', ['keel']]])).sig);
  assert.deepEqual(projectPluginsMap(new Map()).map, {});
});
