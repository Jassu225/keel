// Desk references (lib/briefing/refs.ts) and what `desk show` prints (show.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BriefingItemDoc, ProjectDoc } from '../db/types.js';
import { assignInGroup, cardNumber, groupRefOf, highestCard, itemIndex, parseDeskRef, refsInCard } from './refs.js';
import { DeskRefError, formatDeskRef, itemsOfRef, projectOfRef } from './show.js';

const item = (uid: string, receivedAt: string, extra: Partial<BriefingItemDoc> = {}): BriefingItemDoc =>
  ({
    uid,
    key: `grain:rec:${uid}`,
    groupKey: 'grain:rec',
    projectId: 'kar',
    kind: 'promise',
    title: `Do ${uid}`,
    why: 'from the call',
    receivedAt,
    clockStart: receivedAt,
    dueAt: '2026-12-12T08:00:00.000Z',
    dueRule: 'promise',
    status: 'open',
    archivedAt: null,
    ...extra,
  }) as BriefingItemDoc;

test('parseDeskRef: a card or an item, any case; nothing else', () => {
  assert.deepEqual(parseDeskRef('KS-D7'), { prefix: 'KS', card: 7, item: null });
  assert.deepEqual(parseDeskRef(' ks-d7.2 '), { prefix: 'KS', card: 7, item: 2 });
  for (const bad of ['KS-7', 'KAR-123', 'KS-D', 'KS-D0', 'KS-D7.0', 'TOOLONG-D1', 'KS-D7.2.1', ''])
    assert.equal(parseDeskRef(bad), null, bad);
  assert.equal(cardNumber('KS-D7'), 7);
  assert.equal(cardNumber('KS-D7.2'), null);
  assert.equal(itemIndex('KS-D7.2'), 2);
});

test('assignInGroup: oldest first after the card\'s highest index; a remembered one comes back as it was', () => {
  const members = [
    item('c', '2026-12-11T08:00:03Z'),
    item('a', '2026-12-11T08:00:01Z', { ref: 'KS-D7.1', groupRef: 'KS-D7', status: 'archived' }),
    item('b', '2026-12-11T08:00:02Z'),
  ];
  assert.equal(groupRefOf(members), 'KS-D7', 'an archived item still names the card');
  assert.deepEqual(assignInGroup(members, 'KS-D7'), [
    { uid: 'b', ref: 'KS-D7.2', groupRef: 'KS-D7' },
    { uid: 'c', ref: 'KS-D7.3', groupRef: 'KS-D7' },
  ]);
  // c lost its reference to a racing whole-doc write: it gets KS-D7.3 back, and b, new, comes after it.
  const remembered = { c: { ref: 'KS-D7.3', groupRef: 'KS-D7' } };
  assert.deepEqual(assignInGroup(members, 'KS-D7', remembered), [
    { uid: 'b', ref: 'KS-D7.4', groupRef: 'KS-D7' },
    { uid: 'c', ref: 'KS-D7.3', groupRef: 'KS-D7' },
  ]);
  // A card whose every item lost it is found again through what was remembered.
  assert.equal(groupRefOf([item('c', '2026-12-11T08:00:03Z')], remembered), 'KS-D7');
  assert.equal(groupRefOf([item('z', '2026-12-11T08:00:03Z')], remembered), null);
  assert.equal(highestCard([item('x', 't', { groupRef: 'KS-D4' })], remembered), 7);
});

test('desk show: the prefix names the project; a card lists its items in order, an item only itself', () => {
  const projects = [{ uid: 'kar', name: 'KarmaSuite', unitPrefix: 'KS' }, { uid: 'agw', name: 'AgentWorks', unitPrefix: 'AGW' }] as ProjectDoc[];
  const t = projectOfRef('ks-d7.2', projects);
  assert.equal(t.project.uid, 'kar');
  assert.equal(t.groupRef, 'KS-D7');
  assert.equal(t.itemRef, 'KS-D7.2');
  assert.throws(() => projectOfRef('XX-D1', projects), DeskRefError);
  assert.throws(() => projectOfRef('KS-12', projects), DeskRefError);

  const all = [
    item('b', '2026-12-11T08:00:02Z', { ref: 'KS-D7.2', groupRef: 'KS-D7' }),
    item('a', '2026-12-11T08:00:01Z', { ref: 'KS-D7.1', groupRef: 'KS-D7' }),
    item('o', '2026-12-11T08:00:01Z', { ref: 'KS-D7.1', groupRef: 'KS-D7', projectId: 'agw' }),
  ];
  assert.deepEqual(itemsOfRef(all, 'kar', 'KS-D7', null).map((i) => i.uid), ['a', 'b']);
  assert.deepEqual(itemsOfRef(all, 'kar', 'KS-D7', 'KS-D7.2').map((i) => i.uid), ['b']);
  const text = formatDeskRef('KS-D7', projects[0], itemsOfRef(all, 'kar', 'KS-D7', null), new Date('2026-12-15T00:00:00Z'));
  assert.match(text, /^# KS-D7 — typed on the Desk \(KarmaSuite\)/);
  assert.match(text, /## KS-D7\.1 · promise · open · due .* \(overdue\)\nDo a/);
  assert.match(text, /## KS-D7\.2 /);
});

test('fillDeskRefs: numbers the cards oldest first, joins a card, puts a dropped reference back, and reads nothing again while its write is pending', async () => {
  const { MemoryBriefing } = await import('../db/providers/memory.js');
  const { fillDeskRefs } = await import('./refs-job.js');
  const store = new MemoryBriefing();
  const put = (d: BriefingItemDoc) => store.upsertBriefingItem('any', d);
  await put(item('old', '2026-12-01T00:00:00Z', { groupKey: 'g1' }));
  await put(item('new', '2026-12-10T00:00:00Z', { groupKey: 'g2' }));
  await put(item('done', '2026-12-09T00:00:00Z', { groupKey: 'g2', ref: 'KS-D3.1', groupRef: 'KS-D3', status: 'archived' }));
  let counter = 4; // KS-D1..3 were handed out before
  const asked: number[] = [];
  const reads: string[] = [];
  const remembered = {};
  const written = new Set<string>();
  const deps = {
    store: {
      getBriefingItems: async (p: string, f?: { groupKey?: string }) => {
        reads.push(f?.groupKey ?? '*');
        return store.getBriefingItems(p, f);
      },
      claimBriefingItemRefs: store.claimBriefingItemRefs.bind(store),
    },
    storeProject: 'any',
    nextDesk: async (atLeast: number) => {
      asked.push(atLeast);
      const n = Math.max(counter, atLeast);
      counter = n + 1;
      return n;
    },
    remembered,
    saveRemembered: () => {},
    written,
  };
  const open = async () => store.getBriefingItems('any', { status: 'open' });
  assert.equal(await fillDeskRefs('kar', 'KS', await open(), deps), 2);
  const get = async (uid: string) => (await store.getBriefingItem('any', uid))!;
  assert.equal((await get('old')).ref, 'KS-D4.1', 'a new card: the counter\'s next number');
  assert.equal((await get('new')).ref, 'KS-D3.2', 'joins its card, archived item and all');
  assert.deepEqual(asked, [1], 'the floor: one past the highest card among the open items and this card (none open here)');

  // A listener copy that is behind (no ref yet) reads nothing again.
  reads.length = 0;
  const stale = [item('old', '2026-12-01T00:00:00Z', { groupKey: 'g1' })];
  assert.equal(await fillDeskRefs('kar', 'KS', stale, deps), 0);
  assert.deepEqual(reads, []);

  // Once caught up, a whole-doc write that dropped the reference gets the same one back.
  await fillDeskRefs('kar', 'KS', await open(), deps);
  const lost = await get('old');
  delete lost.ref;
  delete lost.groupRef;
  await put(lost);
  assert.equal(await fillDeskRefs('kar', 'KS', await open(), deps), 1);
  assert.equal((await get('old')).ref, 'KS-D4.1');
  assert.deepEqual(asked, [1], 'no new card number for it');
});

test('a whole-doc write of an item keeps its references (archive, due, edit spread the doc)', () => {
  const it = item('a', '2026-12-01T00:00:00Z', { ref: 'KS-D7.1', groupRef: 'KS-D7' });
  const archived = { ...it, status: 'archived' as const, archivedAt: '2026-12-15T00:00:00Z' };
  assert.equal(archived.ref, 'KS-D7.1');
  assert.equal(archived.groupRef, 'KS-D7');
});

test('claimBriefingItemRefs: one Mac wins; the other sees it was given and forgets its own', async () => {
  const { MemoryBriefing } = await import('../db/providers/memory.js');
  const { fillDeskRefs } = await import('./refs-job.js');
  const store = new MemoryBriefing();
  await store.upsertBriefingItem('any', item('x', '2026-12-01T00:00:00Z', { groupKey: 'gx' }));
  assert.equal(await store.claimBriefingItemRefs('any', 'x', { ref: 'KS-D1.1', groupRef: 'KS-D1' }), true);
  assert.equal(await store.claimBriefingItemRefs('any', 'x', { ref: 'KS-D2.1', groupRef: 'KS-D2' }), false);
  assert.equal((await store.getBriefingItem('any', 'x'))!.ref, 'KS-D1.1');
  // A Mac whose copy is behind (it still sees no reference) loses the claim and keeps nothing.
  const remembered: Record<string, { ref: string; groupRef: string }> = {};
  const lagging = {
    store: { getBriefingItems: async () => [item('x', '2026-12-01T00:00:00Z', { groupKey: 'gx' })], claimBriefingItemRefs: store.claimBriefingItemRefs.bind(store) },
    storeProject: 'any',
    nextDesk: async () => 5,
    remembered,
    saveRemembered: () => {},
    written: new Set<string>(),
  };
  assert.equal(await fillDeskRefs('kar', 'KS', [item('x', '2026-12-01T00:00:00Z', { groupKey: 'gx' })], lagging), 0);
  assert.deepEqual(remembered, {});
  assert.equal((await store.getBriefingItem('any', 'x'))!.ref, 'KS-D1.1');
});

test('fillDeskRefs with claimDeskRefs: a card number is used only when the claim wins; the card\'s other items join it', async () => {
  const { MemoryBriefing } = await import('../db/providers/memory.js');
  const { fillDeskRefs } = await import('./refs-job.js');
  const store = new MemoryBriefing();
  let counter = 1;
  const claimDeskRefs = async (_p: string, uid: string, card: { prefix: string; atLeast: number; remembered?: Record<string, { ref: string; groupRef: string }> }) => {
    const d = store.items.get(uid);
    if (!d || d.ref) return null; // the transaction: nothing taken
    const refs = refsInCard([...store.items.values()].filter((m) => m.groupKey === d.groupKey), uid, () => {
      const n = Math.max(counter, card.atLeast);
      counter = n + 1;
      return `${card.prefix}-D${n}`;
    }, card.remembered);
    store.items.set(uid, { ...d, ...refs });
    return refs;
  };
  await store.upsertBriefingItem('any', item('a1', '2026-12-01T00:00:00Z', { groupKey: 'ga' }));
  await store.upsertBriefingItem('any', item('a2', '2026-12-01T00:01:00Z', { groupKey: 'ga' }));
  await store.upsertBriefingItem('any', item('b1', '2026-12-02T00:00:00Z', { groupKey: 'gb' }));
  // Another Mac numbered b1 already; this Mac's copy is behind.
  store.items.set('b1', { ...store.items.get('b1')!, ref: 'KS-D9.1', groupRef: 'KS-D9' });
  const stale = [item('a1', '2026-12-01T00:00:00Z', { groupKey: 'ga' }), item('a2', '2026-12-01T00:01:00Z', { groupKey: 'ga' }), item('b1', '2026-12-02T00:00:00Z', { groupKey: 'gb' })];
  const deps = {
    store: {
      // gb's read is behind too (the other Mac wrote between this read and the claim).
      getBriefingItems: async (p: string, f?: { groupKey?: string }) =>
        f?.groupKey === 'gb' ? [item('b1', '2026-12-02T00:00:00Z', { groupKey: 'gb' })] : store.getBriefingItems(p, f),
      claimBriefingItemRefs: store.claimBriefingItemRefs.bind(store),
      claimDeskRefs,
    },
    storeProject: 'any',
    nextDesk: async () => {
      throw new Error('not used');
    },
    remembered: {},
    saveRemembered: () => {},
    written: new Set<string>(),
  };
  assert.equal(await fillDeskRefs('kar', 'KS', stale, deps), 2);
  assert.equal(store.items.get('a1')!.ref, 'KS-D1.1');
  assert.equal(store.items.get('a2')!.ref, 'KS-D1.2');
  assert.equal(store.items.get('b1')!.ref, 'KS-D9.1');
  assert.equal(counter, 2, 'b1 used no number');
});

test('refsInCard: the place after the highest; a remembered one comes back only while nobody took it; nextCard only for a new card', () => {
  const never = (): string => {
    throw new Error('the card has a number');
  };
  const x = item('x', '2026-12-01T00:00:00Z', { groupKey: 'g' });
  const y = item('y', '2026-12-01T00:01:00Z', { groupKey: 'g', ref: 'KS-D3.2', groupRef: 'KS-D3' });
  assert.deepEqual(refsInCard([x, y], 'x', never), { ref: 'KS-D3.3', groupRef: 'KS-D3' });
  assert.deepEqual(refsInCard([x], 'x', () => 'KS-D9'), { ref: 'KS-D9.1', groupRef: 'KS-D9' });
  assert.deepEqual(refsInCard([x, y], 'x', never, { x: { ref: 'KS-D3.1', groupRef: 'KS-D3' } }), { ref: 'KS-D3.1', groupRef: 'KS-D3' });
  assert.deepEqual(refsInCard([x, y], 'x', never, { x: { ref: 'KS-D3.2', groupRef: 'KS-D3' } }), { ref: 'KS-D3.3', groupRef: 'KS-D3' });
});
