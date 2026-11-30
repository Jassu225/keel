// lib/linked-time.ts: a time from another Mac, read as a time; the two Macs'
// clocks, compared at each hello (ClockWatch), and the problem entry
// `clock:<deviceId>` (the reconciling itself: sharedsettings.test.ts; the
// hello: peer/net.test.ts).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { CLOCK_LIMIT_MS, ClockWatch, clockOff, clockProblemText, readTime, usableTime } from './linked-time.js';

test('readTime: none, ok, unreadable; a time is a time however far ahead', () => {
  assert.deepEqual(readTime(undefined), { state: 'none' });
  assert.deepEqual(readTime(null), { state: 'none' });
  assert.deepEqual(readTime(''), { state: 'none' });
  assert.deepEqual(readTime('2026-11-30T10:00:00+05:00'), { state: 'ok', ms: Date.parse('2026-11-30T05:00:00Z') });
  assert.equal(readTime('2026-11-30T11:59').state, 'unreadable', 'no zone: not read');
  assert.equal(readTime('Mon, 30 Nov 2026 11:00:00 GMT').state, 'unreadable');
  assert.equal(readTime(1764500000000).state, 'unreadable');
  assert.equal(usableTime('2099-01-01T00:00:00Z'), Date.parse('2099-01-01T00:00:00Z'));
});

test('two clocks: within five minutes either way is fine; more, ahead or behind, opens clock:<id> once, with a sentence that blames nobody; a later hello within the limit closes it', () => {
  assert.equal(clockOff(CLOCK_LIMIT_MS), false);
  assert.equal(clockOff(CLOCK_LIMIT_MS + 1), true);
  assert.equal(clockOff(-CLOCK_LIMIT_MS - 1), true);
  const w = new ClockWatch();
  assert.equal(w.seen('dev-b', 60_000), null);
  assert.equal(w.seen('dev-b', 10 * 60_000), 'raise', 'ahead by ten minutes');
  assert.equal(w.seen('dev-b', 11 * 60_000), null, 'once');
  assert.deepEqual([...w.skewed()], ['dev-b']);
  assert.equal(w.seen('dev-c', -10 * 60_000), 'raise', 'behind by ten minutes');
  assert.equal(w.seen('dev-b', 30_000), 'solve');
  assert.deepEqual([...w.skewed()], ['dev-c']);
  assert.equal(w.forget('dev-c'), true);
  assert.equal(w.forget('dev-c'), false);
  assert.equal(clockProblemText('Mac B'), "This Mac's clock and Mac B's differ by more than five minutes. Check the date and time on both.");
});
