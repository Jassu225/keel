// lib/liveHub.ts: one listener per query for every tab, kept a while after the last one.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { attachedListeners, follow, type Attach, type Change, type Doc } from '@/lib/liveHub';

function source() {
  const s = { attached: 0, stopped: 0, next: (_d: Doc[], _c: Change[]) => {}, fail: (_e: Error) => {} };
  const attach: Attach = (next, fail) => {
    s.attached++;
    s.next = next;
    s.fail = fail;
    return () => void s.stopped++;
  };
  return { s, attach };
}
const tab = () => {
  const got: [number, number | null][] = [];
  const failed: string[] = [];
  return { got, failed, f: { onDocs: (d: Doc[], c: Change[] | null) => void got.push([d.length, c && c.length]), onFail: (e: Error) => void failed.push(e.message) } };
};
const ch = (id: string): Change => ({ id, data: { id }, removed: false });

test('two tabs share one listener; the second starts from memory; each gets the changes', () => {
  const { s, attach } = source();
  const a = tab();
  const b = tab();
  const fa = follow('q1', attach, a.f, 10);
  assert.equal(fa.fromMemory, false);
  assert.deepEqual(a.got, []);
  s.next([{ id: 1 }], [ch('1')]);
  const fb = follow('q1', attach, b.f, 10);
  assert.equal(fb.fromMemory, true);
  assert.equal(s.attached, 1);
  s.next([{ id: 1 }, { id: 2 }], [ch('2')]);
  assert.deepEqual(a.got, [[1, null], [2, 1]]);
  assert.deepEqual(b.got, [[1, null], [2, 1]]);
  fa.leave();
  fa.leave(); // twice is once
  s.next([], []);
  assert.equal(a.got.length, 2, 'a closed tab gets nothing more');
  assert.equal(b.got.length, 3);
  fb.leave();
});

test('a reload keeps the listener; it stops once nobody came back', async () => {
  const { s, attach } = source();
  const one = follow('q2', attach, tab().f, 40);
  s.next([{}], []);
  one.leave();
  await sleep(10);
  const t = tab();
  const two = follow('q2', attach, t.f, 40);
  await sleep(60);
  assert.deepEqual([s.attached, s.stopped, t.got.length], [1, 0, 1]);
  two.leave();
  await sleep(60);
  assert.equal(s.stopped, 1);
  const before = attachedListeners();
  follow('q2', attach, tab().f, 1).leave();
  assert.equal(s.attached, 2);
  assert.equal(attachedListeners(), before + 1);
  await sleep(10);
});

test('a listener that fails tells every tab once; the next follower attaches a new one', () => {
  const { s, attach } = source();
  const a = tab();
  const b = tab();
  const fa = follow('q3', attach, a.f, 10);
  follow('q3', attach, b.f, 10);
  const old = s.next;
  s.fail(new Error('gone'));
  assert.deepEqual([a.failed, b.failed], [['gone'], ['gone']]);
  const c = tab();
  const fc = follow('q3', attach, c.f, 10);
  assert.equal(s.attached, 2);
  old([{}], []); // a late snapshot of the dead one reaches nobody
  fa.leave(); // nor does its old follower's leaving stop the new one
  assert.deepEqual([c.got, s.stopped], [[], 0]);
  fc.leave();
});
