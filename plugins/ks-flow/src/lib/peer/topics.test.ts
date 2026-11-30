import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { Patch } from './protocol.js';
import { Topics, applyPatch, cleanPatch, cleanSnapshot, emptySnapshot, stableJson } from './topics.js';

test('stableJson: key order never matters, array order does', () => {
  assert.equal(stableJson({ b: 1, a: { d: 1, c: 2 } }), stableJson({ a: { c: 2, d: 1 }, b: 1 }));
  assert.notEqual(stableJson([1, 2]), stableJson([2, 1]));
});

test('set: a change is one patch, the same document again is none', () => {
  const t = new Topics();
  const seen: Patch[] = [];
  t.subscribe((p) => seen.push(p));
  assert.equal(t.set('cards', 'u1', { a: 1, b: 2 }), true);
  assert.equal(t.set('cards', 'u1', { b: 2, a: 1 }), false);
  assert.equal(t.set('cards', 'u1', { a: 1, b: 3 }), true);
  assert.deepEqual(seen, [
    { topic: 'cards', set: { u1: { a: 1, b: 2 } } },
    { topic: 'cards', set: { u1: { a: 1, b: 3 } } },
  ]);
  assert.deepEqual(t.get('cards', 'u1'), { a: 1, b: 3 });
  assert.equal(t.get('cards', 'nope'), null);
});

test('set keeps its own copy: changing the argument later changes nothing', () => {
  const t = new Topics();
  const doc = { list: [1] };
  t.set('cards', 'u1', doc);
  doc.list.push(2);
  assert.deepEqual(t.get('cards', 'u1'), { list: [1] });
});

test('delete: a patch for a document that was there, none otherwise', () => {
  const t = new Topics();
  const seen: Patch[] = [];
  t.set('cards', 'u1', { a: 1 });
  t.subscribe((p) => seen.push(p));
  assert.equal(t.delete('cards', 'u1'), true);
  assert.equal(t.delete('cards', 'u1'), false);
  assert.equal(t.delete('other', 'x'), false);
  assert.deepEqual(seen, [{ topic: 'cards', del: ['u1'] }]);
});

test('replace: one patch with only what changed, none when nothing did', () => {
  const t = new Topics();
  t.set('cards', 'keep', { a: 1 });
  t.set('cards', 'change', { a: 1 });
  t.set('cards', 'gone', { a: 1 });
  const seen: Patch[] = [];
  t.subscribe((p) => seen.push(p));
  const patch = t.replace('cards', { keep: { a: 1 }, change: { a: 2 }, added: { a: 9 } });
  assert.deepEqual(patch, { topic: 'cards', set: { change: { a: 2 }, added: { a: 9 } }, del: ['gone'] });
  assert.deepEqual(seen, [patch]);
  assert.equal(t.replace('cards', { keep: { a: 1 }, change: { a: 2 }, added: { a: 9 } }), null);
  assert.equal(seen.length, 1);
  assert.deepEqual(Object.keys(t.docs('cards')).sort(), ['added', 'change', 'keep']);
});

test('snapshot is every topic; a subscriber that throws does not stop the others; unsubscribe works', () => {
  const t = new Topics();
  t.set('a', '1', { x: 1 });
  t.set('b', '2', { y: 2 });
  assert.deepEqual(t.snapshot(), { topics: { a: { '1': { x: 1 } }, b: { '2': { y: 2 } } } });
  const got: string[] = [];
  t.subscribe(() => {
    throw new Error('boom');
  });
  const off = t.subscribe((p) => got.push(p.topic));
  t.set('a', '3', {});
  off();
  t.set('a', '4', {});
  assert.deepEqual(got, ['a']);
});

test('set and replace refuse a topic or id that cannot travel', () => {
  const t = new Topics();
  assert.throws(() => t.set('../etc', 'x', {}), /not a topic name/);
  assert.throws(() => t.set('state', 'x', {}), /not a topic name/);
  assert.throws(() => t.set('cards', '__proto__', {}), /not a document id/);
  assert.throws(() => t.replace('cards', JSON.parse('{"__proto__": {}}')), /not a document id/);
});

test('a snapshot followed by the patches gives what the sender holds', () => {
  const sender = new Topics();
  sender.set('cards', 'a', { n: 0 });
  const copy = cleanSnapshot(JSON.parse(JSON.stringify(sender.snapshot())));
  sender.subscribe((p) => applyPatch(copy, cleanPatch(JSON.parse(JSON.stringify(p))) as Patch));
  sender.set('cards', 'b', { n: 1 });
  sender.set('cards', 'a', { n: 2 });
  sender.delete('cards', 'b');
  sender.set('sessions', 's', { ok: true });
  assert.deepEqual(copy, sender.snapshot());
});

test('cleanSnapshot and cleanPatch drop what is not well formed', () => {
  const hostile = JSON.parse('{"topics":{"cards":{"ok":{"a":1},"__proto__":{"x":1},"str":"no","arr":[1]},"../x":{"a":{}},"state":{"a":{}},"bad":"no"}}');
  assert.deepEqual(cleanSnapshot(hostile), { topics: { cards: { ok: { a: 1 } }, bad: {} } });
  assert.deepEqual(cleanSnapshot(null), emptySnapshot());
  assert.deepEqual(cleanSnapshot({ topics: [] }), emptySnapshot());
  assert.equal(cleanPatch({ topic: '../x' }), null);
  assert.equal(cleanPatch('x'), null);
  assert.deepEqual(cleanPatch({ topic: 'cards', set: { a: { n: 1 }, b: 3 }, del: ['x', 5, '__proto__'] }), { topic: 'cards', set: { a: { n: 1 } }, del: ['x'] });
  const snap = emptySnapshot();
  applyPatch(snap, { topic: 'cards', set: JSON.parse('{"__proto__":{"polluted":true}}') });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.deepEqual(snap, { topics: { cards: {} } });
});
