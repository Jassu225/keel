// lib/db/merge.test.ts — a merge write's effect (Firestore's set merge: deep;
// `replace` fields whole or deleted) and the outbox's folding of two merges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyMerge, composeMerge, deepMerge, type Doc, type MergePatch } from './merge.js';

test('deepMerge: maps merge key by key; values, arrays, null and an empty map replace', () => {
  const base = { a: { x: 1, y: { p: 1, q: 2 } }, arr: [1, 2], keep: 'k', empty: { z: 1 }, n: 5 };
  const out = deepMerge(base, { a: { y: { q: 3 }, w: 4 }, arr: [3], empty: {}, n: null });
  assert.deepEqual(out, { a: { x: 1, y: { p: 1, q: 3 }, w: 4 }, arr: [3], keep: 'k', empty: {}, n: null });
  assert.deepEqual(base.a.y, { p: 1, q: 2 }, 'the base is not changed');
  assert.deepEqual(deepMerge({ a: 'text' }, { a: { b: 1 } }), { a: { b: 1 } }, 'a map over a value replaces it');
});

test('applyMerge: a `replace` field is written whole, one missing from data is deleted', () => {
  const doc = {
    deviceId: 'd1',
    projects: { karmasuite: { path: '/a', commonDir: '/a/.git', worktreePaths: [] }, old: { path: '/o', commonDir: '/o/.git', worktreePaths: [] } },
    projectPath: '/a',
    commonDir: '/a/.git',
    label: 'A',
  };
  const out = applyMerge(doc, {
    data: { projects: { karmasuite: { path: '/a', commonDir: '/a/.git', worktreePaths: ['/w'] } }, lastSeenAt: 't' },
    replace: ['projects', 'projectPath', 'commonDir'],
  });
  assert.deepEqual(out, {
    deviceId: 'd1',
    projects: { karmasuite: { path: '/a', commonDir: '/a/.git', worktreePaths: ['/w'] } },
    label: 'A',
    lastSeenAt: 't',
  });
  // Without `replace` the dropped project would stay (Firestore's deep merge): the bug M7 fixed.
  const deep = applyMerge(doc, { data: { projects: { karmasuite: { path: '/a', commonDir: '/a/.git', worktreePaths: ['/w'] } } } });
  assert.ok('old' in (deep.projects as Doc));
  assert.deepEqual(applyMerge(null, { data: { a: 1 }, replace: ['gone'] }), { a: 1 }, 'onto no doc');
});

/** Every pair below: one merge must do what the two do in order, on each stored doc. */
const docs: Doc[] = [
  {},
  { a: { x: 1, y: 2 }, b: 'v', c: { deep: { k: 1 } } },
  { a: 'text', b: { m: 1 }, c: [1, 2] },
  { a: { x: { z: 9 } }, d: { e: 1 } },
];
const pairs: Array<[MergePatch, MergePatch]> = [
  [{ data: { a: { x: 2 } } }, { data: { a: { y: 3 } } }],
  [{ data: { a: { x: 2 } } }, { data: { a: 5 } }],
  [{ data: { a: 5 } }, { data: { a: { y: 3 } } }],
  [{ data: { a: {} } }, { data: { a: { y: 3 } } }],
  [{ data: { a: { x: 1 } }, replace: ['a'] }, { data: { a: { y: 3 } } }],
  [{ data: {}, replace: ['a'] }, { data: { a: { y: 3 } } }],
  [{ data: { b: { m: 2 } } }, { data: {}, replace: ['b'] }],
  [{ data: { c: { deep: { j: 2 } } } }, { data: { c: { deep: { k: 3 } }, d: { e: 2 } } }],
  [{ data: { a: { x: 1 } }, replace: ['a', 'b'] }, { data: { b: { n: 1 } }, replace: ['c'] }],
];

test('composeMerge: one merge doing the work of two, exactly, on every stored doc', () => {
  for (const [p1, p2] of pairs) {
    const both = composeMerge(p1, p2);
    assert.ok(both, `${JSON.stringify(p1)} then ${JSON.stringify(p2)} composes`);
    for (const d of docs) {
      assert.deepEqual(applyMerge(d, both!), applyMerge(applyMerge(d, p1), p2), `${JSON.stringify(p1)} then ${JSON.stringify(p2)} on ${JSON.stringify(d)}`);
    }
  }
});

test('composeMerge: null when one merge cannot say both (a nested value, then a map merged into it)', () => {
  assert.equal(composeMerge({ data: { a: { x: 1 } } }, { data: { a: { x: { y: 2 } } } }), null);
  assert.equal(composeMerge({ data: { a: { x: {} } } }, { data: { a: { x: { y: 2 } } } }), null);
});
