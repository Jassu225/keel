// Tests for lib/ownership.ts (no takeover) and the decisions of lib/card-owner.ts
// (card-owner / card-move) with two devices, each with its own store (the
// in-memory DocDb fake, one per device). The links' side of it:
// card-owner-cli.test.ts and peer/wiring.test.ts; both devices in one database,
// each in its own part: device-parts.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDocDb } from './db/docdb.js';
import { docDeviceStore } from './db/devicestore.js';
import { CardOwners } from './ownership.js';
import { cardOwnerFrom, moveCardVia, startDecision } from './card-owner.js';
import { isLiveCard, deviceMap } from './liveunits.js';
import type { DeviceDoc, WorkUnitDoc } from './db/types.js';

const A = { deviceId: 'dev-a', defaultName: 'Laptop A' };
const B = { deviceId: 'dev-b', defaultName: 'Laptop B' };

function lookupFrom(db: MemoryDocDb) {
  const store = docDeviceStore(db);
  return async (unitId: string) => {
    const c = await store.getWorkUnit(unitId);
    return { exists: !!c, deviceId: c?.deviceId ?? null };
  };
}

test('ownership: a card another device owns is never written; own and new cards are', async () => {
  const db = new MemoryDocDb({
    'workUnits/KAR-1': { unitId: 'KAR-1', deviceId: 'dev-b' },
    'workUnits/KAR-2': { unitId: 'KAR-2', deviceId: 'dev-a' },
    'workUnits/KAR-3': { unitId: 'KAR-3' },
  });
  const logs: string[] = [];
  const owners = new CardOwners('dev-a', lookupFrom(db), (m) => logs.push(m));
  assert.deepEqual(await owners.decide('KAR-1'), { write: false, owner: 'dev-b' });
  assert.deepEqual(await owners.decide('KAR-2'), { write: true, owner: null });
  assert.deepEqual(await owners.decide('KAR-3'), { write: true, owner: null }, 'no owner yet: written (and stamped)');
  assert.deepEqual(await owners.decide('KAR-4'), { write: true, owner: null }, 'a new card');
  await owners.decide('KAR-1');
  assert.equal(logs.filter((l) => l.includes('KAR-1')).length, 1, 'skipping is logged once per card');
  owners.wrote('KAR-3');
  assert.equal(owners.known('KAR-3'), 'dev-a');
});

test('ownership: seeded owners need no read; a moved card follows set()', async () => {
  let reads = 0;
  const owners = new CardOwners('dev-a', async () => {
    reads++;
    return { exists: false, deviceId: null };
  });
  owners.seed([{ unitId: 'KAR-1', deviceId: 'dev-b' }, { unitId: 'KAR-2', deviceId: 'dev-a' }, { unitId: 'KAR-3' }]);
  assert.equal((await owners.decide('KAR-1')).write, false);
  assert.equal((await owners.decide('KAR-2')).write, true);
  assert.equal((await owners.decide('KAR-3')).write, true);
  assert.equal(reads, 0);
  owners.set('KAR-1', 'dev-a'); // card-move here
  assert.equal((await owners.decide('KAR-1')).write, true);
  owners.set('KAR-2', 'dev-c'); // moved away
  assert.equal((await owners.decide('KAR-2')).write, false);
});

test('ownership: an owner the store cannot tell (offline) is not written, and asked again later', async () => {
  let fail = true;
  const owners = new CardOwners('dev-a', async () => {
    if (fail) throw new Error('UNAVAILABLE');
    return { exists: true, deviceId: 'dev-b' };
  });
  assert.equal((await owners.decide('KAR-9')).write, false);
  assert.equal(owners.known('KAR-9'), undefined);
  fail = false;
  assert.deepEqual(await owners.decide('KAR-9'), { write: false, owner: 'dev-b' });
});

/**
 * Two devices, each with its own store (on Firestore: its own part of one
 * database). dev-b holds the card and publishes it; dev-a sees it through the
 * link (its `cards` topic) and the devices' records.
 */
function twoDevices(card: Partial<WorkUnitDoc>, b: Partial<DeviceDoc> = {}) {
  const doc = { unitId: 'KAR-1', worktreeDir: '/wt/KAR-1', deviceId: 'dev-b', ...card } as unknown as WorkUnitDoc;
  const stores = {
    'dev-a': new MemoryDocDb({}),
    'dev-b': new MemoryDocDb({ [`workUnits/${doc.unitId}`]: doc as unknown as Record<string, unknown> }),
  };
  const devices = [
    { deviceId: 'dev-a', defaultName: 'Laptop A', worktreePaths: ['/wt/A'] },
    { deviceId: 'dev-b', defaultName: 'Laptop B', name: 'Work Mac', worktreePaths: ['/wt/KAR-1'], lastSeenAt: 'T', ...b },
  ] as DeviceDoc[];
  return { stores, devices };
}
type Two = ReturnType<typeof twoDevices>;

/** What a device publishes as its `cards` topic: its own store's cards. */
async function linkedFor(t: Two, self: string) {
  const out: Array<{ deviceId: string; id: string; doc: Record<string, unknown> }> = [];
  for (const [id, db] of Object.entries(t.stores)) {
    if (id === self) continue;
    for (const d of await db.list('workUnits')) out.push({ deviceId: id, id: d.id, doc: d.data });
  }
  return out;
}

/** `cardOwner` as the CLI decides it: this device's own row, the linked device's cards, the records. */
async function ownerOf(t: Two, self: typeof A, unitId: string) {
  const store = docDeviceStore(t.stores[self.deviceId as 'dev-a' | 'dev-b']);
  const own = (await store.getWorkUnit(unitId)) ?? (await store.getWorkUnit(unitId.toUpperCase()));
  return cardOwnerFrom({ unitId, self, own, linked: await linkedFor(t, self.deviceId), devices: t.devices });
}

/** `card-move`: the old owner releases (deletes its row), this device writes the card on the refresh. */
async function move(t: Two, self: typeof A, unitId: string) {
  const released: string[] = [];
  const refreshed: string[] = [];
  const info = await ownerOf(t, self, unitId);
  const res = await moveCardVia({
    info,
    release: async (owner, id) => {
      released.push(`${owner}:${id}`);
      await docDeviceStore(t.stores[owner as 'dev-a' | 'dev-b']).deleteWorkUnit(id);
    },
    refresh: (id) => void refreshed.push(id),
  });
  for (const id of refreshed) {
    const card = (await linkedFor(t, '')).find((c) => c.id === id)?.doc ?? { unitId: id, worktreeDir: '/wt/KAR-1' };
    await t.stores[self.deviceId as 'dev-a' | 'dev-b'].write([{ op: 'set', path: `workUnits/${id}`, data: { ...card, unitId: id, deviceId: self.deviceId } }]);
  }
  return { res, released, refreshed };
}

test('card-move: the old owner is asked to release first; nothing is written into its store from here', async () => {
  const t = twoDevices({}, { worktreePaths: [] });
  const before = t.stores['dev-b'].batches.length;
  const info = await ownerOf(t, A, 'KAR-1');
  const steps: string[] = [];
  const res = await moveCardVia({
    info,
    release: async (owner, id) => void steps.push(`release ${owner}:${id}`),
    refresh: (id) => void steps.push(`refresh ${id}`),
  });
  assert.equal(res.moved, true);
  assert.deepEqual(steps, ['release dev-b:KAR-1', 'refresh KAR-1']);
  assert.equal(t.stores['dev-b'].batches.length, before, 'the old owner’s store is not written by the mover');
});

test('card-move: when the old owner refuses, nothing is refreshed and its row stays', async () => {
  const t = twoDevices({}, { worktreePaths: [] });
  const refreshed: string[] = [];
  const res = await moveCardVia({
    info: await ownerOf(t, A, 'KAR-1'),
    release: async () => {
      throw Object.assign(new Error('in use'), { code: 'in_use' });
    },
    refresh: (id) => void refreshed.push(id),
  });
  assert.equal(res.moved, false);
  assert.match(res.message, /still in use on Work Mac/);
  assert.deepEqual(refreshed, []);
  assert.equal((await docDeviceStore(t.stores['dev-b']).getWorkUnit('KAR-1'))!.deviceId, 'dev-b');
  assert.equal(await docDeviceStore(t.stores['dev-a']).getWorkUnit('KAR-1'), null);
});

test('card-owner: another device that still has the worktree → refuse', async () => {
  const t = twoDevices({});
  const info = await ownerOf(t, A, 'KAR-1');
  assert.equal(info.deviceId, 'dev-b');
  assert.equal(info.device, 'Work Mac', 'the name you gave it wins');
  assert.equal(info.ownerHasWorktree, true);
  assert.equal(info.ownerHasLiveSession, false);
  assert.equal(info.ownerLastSeenAt, 'T');
  assert.equal(info.local, false);
  assert.deepEqual(startDecision(info), { action: 'refuse', message: 'KAR-1 is on Work Mac: remove it there first' });
  const { res, released, refreshed } = await move(t, A, 'KAR-1');
  assert.equal(res.moved, false);
  assert.deepEqual([released, refreshed], [[], []], 'the owner is not asked, nothing is written');
  assert.equal((await docDeviceStore(t.stores['dev-b']).getWorkUnit('KAR-1'))!.deviceId, 'dev-b');
});

test('card-owner: a live session on the owner also refuses (worktree gone or not)', async () => {
  const t = twoDevices({ worktreeDir: null, liveSessions: [{ pid: 1, sessionId: 's', cwd: '/x', procStart: 'p', startedAt: 't', tmuxPane: null, name: null }] });
  const info = await ownerOf(t, A, 'kar-1');
  assert.equal(info.unitId, 'KAR-1', 'found under its stored (upper-case) id');
  assert.equal(info.ownerHasWorktree, false);
  assert.equal(info.ownerHasLiveSession, true);
  assert.equal(startDecision(info).action, 'refuse');
});

test('card-move: the owner no longer has the worktree → released there, written here, with the message', async () => {
  const t = twoDevices({}, { worktreePaths: [] });
  const { res, released, refreshed } = await move(t, A, 'KAR-1');
  assert.equal(res.moved, true);
  assert.equal(res.message, 'moving KAR-1 from Work Mac to Laptop A');
  assert.deepEqual(released, ['dev-b:KAR-1']);
  assert.deepEqual(refreshed, ['KAR-1']);
  assert.equal(await docDeviceStore(t.stores['dev-b']).getWorkUnit('KAR-1'), null, 'gone from the old owner');
  const mine = await docDeviceStore(t.stores['dev-a']).getWorkUnit('KAR-1');
  assert.equal(mine!.deviceId, 'dev-a');
  assert.equal(mine!.worktreeDir, '/wt/KAR-1');
  // now it is this device's: nothing more to do
  assert.equal(startDecision(await ownerOf(t, A, 'KAR-1')).action, 'none');
  // and from B's side it is on A, which lists no such worktree → B may move it back
  assert.equal(startDecision(await ownerOf(t, B, 'KAR-1')).action, 'move');
});

test('card-move: a forgotten owner counts as gone; a card of this device or none at all is left alone', async () => {
  const info = await ownerOf(twoDevices({}, { forgotten: true }), A, 'KAR-1');
  assert.equal(info.ownerForgotten, true);
  assert.equal(startDecision(info).action, 'move');

  const t = twoDevices({});
  await t.stores['dev-a'].write([{ op: 'set', path: 'workUnits/KAR-5', data: { unitId: 'KAR-5' } }]);
  const writes = t.stores['dev-a'].batches.length;
  assert.equal(startDecision(await ownerOf(t, A, 'KAR-5')).action, 'none');
  assert.equal(startDecision(await ownerOf(t, A, 'KAR-6')).action, 'none');
  assert.equal((await move(t, A, 'KAR-5')).res.moved, false);
  assert.equal(t.stores['dev-a'].batches.length, writes);
});

test('isLiveCard: per owner, any number of devices; forgotten and unknown owners are not live', () => {
  const devices = deviceMap([
    { deviceId: 'a', worktreePaths: ['/wt/1'] },
    { deviceId: 'b', worktreePaths: ['/wt/1', '/wt/2'] },
    { deviceId: 'c', worktreePaths: ['/wt/3'], forgotten: true },
  ] as DeviceDoc[]);
  assert.equal(isLiveCard({ deviceId: 'a', worktreeDir: '/wt/1' }, devices), true);
  assert.equal(isLiveCard({ deviceId: 'a', worktreeDir: '/wt/2' }, devices), false, 'the same path on another device does not count');
  assert.equal(isLiveCard({ deviceId: 'b', worktreeDir: '/wt/2' }, devices), true);
  assert.equal(isLiveCard({ deviceId: 'c', worktreeDir: '/wt/3' }, devices), false);
  assert.equal(isLiveCard({ deviceId: 'z', worktreeDir: '/wt/1' }, devices), false);
  assert.equal(isLiveCard({ deviceId: 'a', worktreeDir: null }, devices), false);
  assert.equal(isLiveCard({ worktreeDir: '/wt/9' }, devices, new Set(['/wt/9'])), true, 'no owner yet: the legacy worktrees');
  assert.equal(isLiveCard({ worktreeDir: '/wt/9' }, devices), false);
});

test('ownership: forget() makes the next decision look the card up again; ownedBy lists a device’s cards', async () => {
  const answers = new Map<string, string | null>([['KAR-1', 'dev-b']]);
  let reads = 0;
  const owners = new CardOwners('dev-a', async (u) => {
    reads++;
    const o = answers.get(u) ?? null;
    return { exists: o !== null, deviceId: o };
  });
  owners.seed([{ unitId: 'KAR-2', deviceId: 'dev-b' }, { unitId: 'KAR-3', deviceId: 'dev-a' }]);
  assert.deepEqual((await owners.decide('KAR-1')).write, false);
  assert.deepEqual(owners.ownedBy('dev-b').sort(), ['KAR-1', 'KAR-2']);
  // KAR-1 was moved here (card.release on dev-b): the lookup now says so.
  answers.set('KAR-1', 'dev-a');
  assert.deepEqual((await owners.decide('KAR-1')).write, false, 'still the cached owner');
  owners.forget('KAR-1');
  assert.deepEqual(await owners.decide('KAR-1'), { write: true, owner: null });
  assert.equal(reads, 2);
  assert.deepEqual(owners.ownedBy('dev-b'), ['KAR-2']);
});
