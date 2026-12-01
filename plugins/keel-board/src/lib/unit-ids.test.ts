// lib/unit-ids.ts: the exit codes of `keel-board projects list|set-prefix|next-unit`
// over the in-memory store (spec 8.10): 0 answered, 1 refused, 2 can't answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDocDb } from './db/docdb.js';
import { docDeviceStore } from './db/devicestore.js';
import type { DeviceStore, ProjectDoc } from './db/types.js';
import { unitIdsCommand } from './unit-ids.js';

const proj = (uid: string, over: Partial<ProjectDoc> = {}): ProjectDoc => ({
  uid,
  name: uid.split('-')[0],
  colour: '#3b82f6',
  remotes: [],
  createdAt: '2026-11-30T10:00:00.000Z',
  createdBy: 'dev-a',
  ...over,
});

async function store(): Promise<DeviceStore> {
  const s = docDeviceStore(new MemoryDocDb());
  await s.createProjectIfAbsent(proj('alpha-aaaaaa'));
  await s.createProjectIfAbsent(proj('beta-bbbbbb', { unitPrefix: 'BET' }));
  return s;
}

const json = { json: true };

test('projects list --json: every row with its uid, name and prefix (null when none)', async () => {
  const r = await unitIdsCommand(await store(), 'list', [], json);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.out!), [
    { uid: 'alpha-aaaaaa', name: 'alpha', unitPrefix: null },
    { uid: 'beta-bbbbbb', name: 'beta', unitPrefix: 'BET' },
  ]);
  const plain = await unitIdsCommand(await store(), 'list', [], { json: false });
  assert.match(plain.out!, /^alpha-aaaaaa\talpha\t-\nbeta-bbbbbb\tbeta\tBET$/);
});

test('projects set-prefix: 0 written (upper-cased); 1 for a taken or invalid prefix; 2 for a missing row or usage', async () => {
  const s = await store();
  const ok = await unitIdsCommand(s, 'set-prefix', ['alpha-aaaaaa', 'agw'], json);
  assert.equal(ok.code, 0);
  assert.deepEqual(JSON.parse(ok.out!), { uid: 'alpha-aaaaaa', unitPrefix: 'AGW' });
  assert.equal((await s.getProjects()).find((p) => p.uid === 'alpha-aaaaaa')?.unitPrefix, 'AGW');
  const taken = await unitIdsCommand(s, 'set-prefix', ['alpha-aaaaaa', 'bet'], json);
  assert.equal(taken.code, 1);
  assert.match(taken.err!, /BET is already used by project beta-bbbbbb/);
  for (const bad of ['1AB', 'ABCDE', 'A-B', '']) {
    const r = await unitIdsCommand(s, 'set-prefix', ['alpha-aaaaaa', bad], json);
    assert.equal(r.code, bad ? 1 : 2, bad);
  }
  assert.equal((await unitIdsCommand(s, 'set-prefix', ['nope-cccccc', 'ZZ'], json)).code, 2);
  assert.equal((await unitIdsCommand(s, 'set-prefix', ['alpha-aaaaaa'], json)).code, 2);
});

test('projects next-unit: {number}; --at-least lifts it; no row or a bad --at-least is 2', async () => {
  const s = await store();
  assert.deepEqual(JSON.parse((await unitIdsCommand(s, 'next-unit', ['alpha-aaaaaa'], json)).out!), { number: 1 });
  assert.deepEqual(JSON.parse((await unitIdsCommand(s, 'next-unit', ['alpha-aaaaaa'], { json: true, atLeast: '5' })).out!), { number: 5 });
  assert.deepEqual(JSON.parse((await unitIdsCommand(s, 'next-unit', ['alpha-aaaaaa'], json)).out!), { number: 6 });
  assert.equal((await unitIdsCommand(s, 'next-unit', ['nope-cccccc'], json)).code, 2);
  for (const bad of ['0', 'x', '1.5']) assert.equal((await unitIdsCommand(s, 'next-unit', ['alpha-aaaaaa'], { json: true, atLeast: bad })).code, 2, bad);
  assert.equal((await unitIdsCommand(s, 'next-unit', [], json)).code, 2);
  assert.equal((await unitIdsCommand(s, 'bogus', [], json)).code, 2);
});

test('a store that cannot answer or be written is exit 2, never 1', async () => {
  const s = await store();
  const down = new Error('offline');
  const broken: DeviceStore = { ...s, getProjects: async () => { throw down; }, setUnitPrefix: async () => { throw down; }, nextUnitNumber: async () => { throw down; } };
  assert.equal((await unitIdsCommand(broken, 'list', [], json)).code, 2);
  const set = await unitIdsCommand(broken, 'set-prefix', ['alpha-aaaaaa', 'AGW'], json);
  assert.equal(set.code, 2);
  assert.match(set.err!, /offline/);
  assert.equal((await unitIdsCommand(broken, 'next-unit', ['alpha-aaaaaa'], json)).code, 2);
});

test('projects units: the unit ids of the project\'s cards (keel-start\'s fallback); a store that cannot be read is 2', async () => {
  const db = new MemoryDocDb({ 'workUnits/alpha-aaaaaa~ALP-3': { deviceId: 'a' }, 'workUnits/beta-bbbbbb~BET-1': { deviceId: 'b' } });
  const s = docDeviceStore(db);
  const r = await unitIdsCommand(s, 'units', ['alpha-aaaaaa'], json);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.out!), { units: ['ALP-3'] });
  assert.equal((await unitIdsCommand(s, 'units', [], json)).code, 2);
  const broken: DeviceStore = { ...s, getCardUnits: async () => { throw new Error('offline'); } };
  assert.deepEqual(await unitIdsCommand(broken, 'units', ['alpha-aaaaaa'], json), { code: 2, err: "can't read the store (offline)" });
});
