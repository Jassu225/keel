// app/api/store/live and the board's Desk references, over a fake Firestore: the real
// route and the real transaction run (test/fakeFirestore.ts).
import { strict as assert } from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Firestore } from 'firebase-admin/firestore';
import { FakeFirestore } from './fakeFirestore';

const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-live-'));
Object.assign(process.env, { KEEL_BOARD_DATA: dir, DB_PROVIDER: 'firestore', FIRESTORE_MODE: 'emulator', FIREBASE_PROJECT_ID: 'fake', KEEL_TRY: '' });
const fake = new FakeFirestore();
fake.install(Firestore.prototype);
const { GET } = await import('@/app/api/store/live/route');
const { createWithDeskRefs } = await import('@/lib/deskRefs');
const { serverConfig } = await import('@/lib/serverdb');

/** One open tab: its events so far. */
async function openTab(scope = 'board') {
  const ctl = new AbortController();
  const res = await GET(new Request(`http://127.0.0.1/api/store/live?scope=${scope}`, { signal: ctl.signal }));
  assert.equal(res.status, 200);
  const events: { event: string; data: { key?: string; docs?: unknown[]; set?: unknown[]; del?: string[]; online?: boolean } }[] = [];
  void (async () => {
    let buf = '';
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      buf += dec.decode(r.value, { stream: true });
      const parts = buf.split('\n\n');
      buf = parts.pop()!;
      for (const p of parts) {
        const m = /^event: (\w+)\ndata: (.*)$/s.exec(p);
        if (m) events.push({ event: m[1], data: JSON.parse(m[2]) });
      }
    }
  })().catch(() => {});
  return { events, close: () => ctl.abort(), of: (event: string, key?: string) => events.filter((e) => e.event === event && (!key || e.data?.key === key)) };
}

test('the fake is what the board reads', () => {
  assert.deepEqual([serverConfig().dbProvider, serverConfig().dataDir], ['firestore', dir]);
});

test('a second tab and a reload attach no listener, start with everything, and every tab gets each change', async () => {
  fake.set('workUnits/p~A', { uid: 'p~A', unitId: 'A' });
  fake.set('workUnits/p~B', { uid: 'p~B', unitId: 'B' });
  fake.set('meta/settings', { version: '1' });
  const a = await openTab();
  await sleep(60);
  assert.equal(a.of('snap', 'board.workUnits').at(-1)!.data.docs!.length, 2);
  assert.equal(a.of('ready').length, 1);
  assert.equal(a.of('status').at(-1)!.data.online, true);
  const attached = fake.attached.length;
  assert.equal(attached, 6, 'one listener per query of the board');

  const b = await openTab();
  await sleep(60);
  assert.equal(fake.attached.length, attached, 'the second tab reads nothing again');
  assert.equal(b.of('snap', 'board.workUnits').at(-1)!.data.docs!.length, 2);
  assert.equal(b.of('ready').length, 1);
  assert.equal(b.of('status').at(-1)!.data.online, true, 'the store answered');

  fake.set('workUnits/p~A', { uid: 'p~A', unitId: 'A', title: 'new' });
  fake.delete('workUnits/p~B');
  await sleep(450);
  for (const t of [a, b]) {
    const d = t.of('delta', 'board.workUnits');
    assert.equal(d.length, 1);
    assert.deepEqual(d[0].data.set, [{ uid: 'p~A', unitId: 'A', title: 'new' }]);
    assert.deepEqual(d[0].data.del, ['p~B']);
  }

  a.close();
  b.close();
  await sleep(20);
  const c = await openTab(); // a reload
  await sleep(60);
  assert.equal(fake.attached.length, attached, 'nor does a reload');
  assert.equal(c.of('snap', 'board.workUnits').at(-1)!.data.docs!.length, 1);
  c.close();
});

test('data from memory while the store does not answer is shown, but not called online', async () => {
  const doc = Firestore.prototype.doc;
  Firestore.prototype.doc = ((p: string) => ({ ...fake.doc(p), get: async () => Promise.reject(new Error('UNAVAILABLE')) })) as never;
  try {
    const t = await openTab();
    await sleep(60);
    assert.equal(t.of('ready').length, 1);
    assert.equal(t.of('status').some((e) => e.data.online), false);
    t.close();
  } finally {
    Firestore.prototype.doc = doc;
  }
});

test('items added to one Desk card at the same moment get different references; new cards take one number each', async () => {
  fake.set('projects/kar', { uid: 'kar', unitPrefix: 'KS', nextDesk: 7 });
  const item = (uid: string, groupKey: string) => ({ uid, key: uid, groupKey, projectId: 'kar', status: 'open', receivedAt: '2026-12-01T00:00:00Z' }) as never;
  const row = { uid: 'kar', unitPrefix: 'KS' } as never;
  const made = await Promise.all([...['a', 'b', 'c', 'd'].map((u) => createWithDeskRefs(item(u, 'g1'), row)), createWithDeskRefs(item('e', 'g2'), row)]);
  const refs = made.map((m) => m.ref!);
  assert.equal(new Set(refs).size, 5, refs.join(' '));
  assert.equal(new Set(made.slice(0, 4).map((m) => m.groupRef)).size, 1);
  assert.deepEqual(made.slice(0, 4).map((m) => m.ref!.split('.')[1]).sort(), ['1', '2', '3', '4']);
  assert.equal(fake.docs.get('projects/kar')!.nextDesk, 9, 'two cards, two numbers');
  assert.ok(fake.retries > 0, 'they did race');
  for (const m of made) assert.equal(fake.docs.get(`briefingItems/${m.uid}`)!.ref, m.ref);
});
