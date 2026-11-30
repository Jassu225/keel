import { test } from 'node:test';
import assert from 'node:assert/strict';
import { personDigest } from './person-digest.js';

const base = { coll: 'reminders', uid: 'n1', updatedAt: '2026-11-30T10:00:00.000Z', deletedAt: null };

test('personDigest: no rows is the empty string; the order of rows does not matter', () => {
  assert.equal(personDigest([]), '');
  const a = { ...base };
  const b = { ...base, uid: 'n2' };
  assert.equal(personDigest([a, b]), personDigest([b, a]));
});

test('personDigest: a field written with a time older than the row\'s largest still changes the digest', () => {
  const before = { ...base, fieldAt: { text: '2026-11-30T10:00:00.000Z', done: '2026-11-30T09:00:00.000Z' } };
  const after = { ...base, fieldAt: { text: '2026-11-30T10:00:00.000Z', done: '2026-11-30T09:30:00.000Z' } };
  assert.equal(before.updatedAt, after.updatedAt);
  assert.notEqual(personDigest([before]), personDigest([after]));
});

test('personDigest: the order of fieldAt entries does not matter; non-string entries are ignored', () => {
  const x = { ...base, fieldAt: { a: '2026-11-30T01:00:00.000Z', b: '2026-11-30T02:00:00.000Z' } };
  const y = { ...base, fieldAt: { b: '2026-11-30T02:00:00.000Z', a: '2026-11-30T01:00:00.000Z', c: 3 } };
  assert.equal(personDigest([x]), personDigest([y]));
});
