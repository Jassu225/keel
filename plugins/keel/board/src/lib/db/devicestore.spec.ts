// The projects collection: the shared `projects/{id}` rows (getProjects,
// createProjectIfAbsent) on the DocDb store (Firestore's code, run on the
// in-memory fake).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDocDb } from './docdb.js';
import { docDeviceStore } from './devicestore.js';
import { ProjectRowMissingError, UnitPrefixTakenError, type ProjectDoc } from './types.js';

const proj = (over: Partial<ProjectDoc> = {}): ProjectDoc => ({
  uid: 'karmasuite-k3f9x2',
  name: 'karmasuite',
  colour: '#3b82f6',
  remotes: ['github.com/acme/karmasuite'],
  createdAt: '2026-11-30T10:00:00.000Z',
  createdBy: 'dev-a',
  ...over,
});

test('docDeviceStore: createProjectIfAbsent creates once, never replaces; getProjects lists them with their ids', async () => {
  const db = new MemoryDocDb();
  const store = docDeviceStore(db);
  assert.deepEqual(await store.getProjects(), []);
  assert.equal(await store.createProjectIfAbsent(proj()), true);
  assert.equal(await store.createProjectIfAbsent(proj({ name: 'renamed', colour: '#ec4899' })), false, 'already there: false, untouched');
  assert.equal(await store.createProjectIfAbsent(proj({ uid: 'other-aaaaaa', name: 'other' })), true);
  const all = (await store.getProjects()).sort((a, b) => a.uid.localeCompare(b.uid));
  assert.deepEqual(all.map((p) => [p.uid, p.name, p.colour]), [
    ['karmasuite-k3f9x2', 'karmasuite', '#3b82f6'],
    ['other-aaaaaa', 'other', '#3b82f6'],
  ]);
  assert.deepEqual((await db.get('projects/karmasuite-k3f9x2'))?.remotes, ['github.com/acme/karmasuite']);
});

test('docDeviceStore: mergeDevice merges deep; `replace` writes a field whole and deletes one it does not carry (M7)', async () => {
  const db = new MemoryDocDb({
    'devices/d1': {
      deviceId: 'd1',
      label: 'A',
      projectPath: '/p',
      commonDir: '/p/.git',
      projects: { 'karmasuite-k3f9x2': { path: '/p', commonDir: '/p/.git', worktreePaths: [] }, 'gone-aaaaaa': { path: '/g', commonDir: '/g/.git', worktreePaths: [] } },
      master: { state: 'running', pid: 1, extra: 'x' },
    },
  });
  const store = docDeviceStore(db);
  const projects = { 'karmasuite-k3f9x2': { path: '/p', commonDir: '/p/.git', worktreePaths: ['/w'] } };
  // A plain merge keeps the project no longer followed (Firestore's deep merge).
  await store.mergeDevice('d1', { projects });
  assert.deepEqual(Object.keys((await store.getDevice('d1'))!.projects!).sort(), ['gone-aaaaaa', 'karmasuite-k3f9x2']);
  await store.mergeDevice('d1', { projects }, { replace: ['projects', 'projectPath', 'commonDir'] });
  const d = (await store.getDevice('d1'))!;
  assert.deepEqual(d.projects, projects);
  assert.equal('projectPath' in d, false);
  assert.equal('commonDir' in d, false);
  assert.equal(d.label, 'A', 'other fields untouched');
  assert.deepEqual(d.master, { state: 'running', pid: 1, extra: 'x' });
  await store.mergeDevice('d1', { master: { state: 'idle', heartbeatAt: null, bridgeSessionId: null, pid: null } }, { replace: ['master'] });
  assert.deepEqual((await store.getDevice('d1'))!.master, { state: 'idle', heartbeatAt: null, bridgeSessionId: null, pid: null });
});

// ── unit ids (spec 8.10): the prefix and the counter ─────────────────────────

test('docDeviceStore.setUnitPrefix: sets it in a transaction; another project with it (any case) refuses; a missing row refuses', async () => {
  const db = new MemoryDocDb();
  const store = docDeviceStore(db);
  await store.createProjectIfAbsent(proj());
  await store.createProjectIfAbsent(proj({ uid: 'other-aaaaaa', name: 'other' }));
  await store.setUnitPrefix('karmasuite-k3f9x2', 'AGW');
  assert.equal((await db.get('projects/karmasuite-k3f9x2'))?.unitPrefix, 'AGW');
  assert.deepEqual((await db.get('projects/karmasuite-k3f9x2'))?.remotes, ['github.com/acme/karmasuite'], 'a merge: the rest stays');
  await assert.rejects(store.setUnitPrefix('other-aaaaaa', 'AGW'), (e: unknown) => e instanceof UnitPrefixTakenError && e.otherId === 'karmasuite-k3f9x2');
  await assert.rejects(store.setUnitPrefix('other-aaaaaa', 'agw'), UnitPrefixTakenError);
  assert.equal((await db.get('projects/other-aaaaaa'))?.unitPrefix, undefined, 'nothing written on a refusal');
  await store.setUnitPrefix('karmasuite-k3f9x2', 'AGW');
  await store.setUnitPrefix('karmasuite-k3f9x2', 'KS');
  assert.equal((await db.get('projects/karmasuite-k3f9x2'))?.unitPrefix, 'KS', 'its own prefix can change, and be set again');
  await store.setUnitPrefix('other-aaaaaa', 'AGW');
  await assert.rejects(store.setUnitPrefix('nope-bbbbbb', 'ZZ'), ProjectRowMissingError);
  assert.equal(await db.get('projects/nope-bbbbbb'), null, 'no row made');
});

test('docDeviceStore.nextUnitNumber: max(counter, atLeast), then the counter moves past it; never backwards', async () => {
  const db = new MemoryDocDb();
  const store = docDeviceStore(db);
  await store.createProjectIfAbsent(proj());
  assert.equal(await store.nextUnitNumber('karmasuite-k3f9x2', 1), 1);
  assert.equal(await store.nextUnitNumber('karmasuite-k3f9x2', 1), 2);
  assert.equal((await db.get('projects/karmasuite-k3f9x2'))?.nextUnit, 3);
  assert.equal(await store.nextUnitNumber('karmasuite-k3f9x2', 10), 10, 'a Mac that saw higher numbers lifts it');
  assert.equal(await store.nextUnitNumber('karmasuite-k3f9x2', 4), 11, 'a lower atLeast never lowers it');
  assert.equal((await db.get('projects/karmasuite-k3f9x2'))?.nextUnit, 12);
  // Two at once: two different numbers.
  const [a, b] = await Promise.all([store.nextUnitNumber('karmasuite-k3f9x2', 1), store.nextUnitNumber('karmasuite-k3f9x2', 1)]);
  assert.notEqual(a, b);
  await assert.rejects(store.nextUnitNumber('nope-bbbbbb', 1), ProjectRowMissingError);
});

test('docDeviceStore: a store without transactions cannot hand out numbers (an ordinary error, not a refusal)', async () => {
  const db = new MemoryDocDb();
  (db as { transact?: unknown }).transact = undefined;
  const store = docDeviceStore(db);
  await store.createProjectIfAbsent(proj());
  await assert.rejects(store.nextUnitNumber('karmasuite-k3f9x2', 1), (e: unknown) => !(e instanceof ProjectRowMissingError) && /no transactions/.test((e as Error).message));
});


// ── review round 25 M1, L12: numbers never repeat ──────────────────────────

test('docDeviceStore.nextUnitNumber skips every number whose card exists (the row\'s prefix, upper case); none without a prefix to check by', async () => {
  const db = new MemoryDocDb({
    'workUnits/karmasuite-k3f9x2~AGW-1': { deviceId: 'a' },
    'workUnits/karmasuite-k3f9x2~AGW-2': { deviceId: 'b' },
    'workUnits/karmasuite-k3f9x2~AGW-4': { deviceId: 'b' },
    'workUnits/other-aaaaaa~AGW-3': { deviceId: 'b' },
  });
  const store = docDeviceStore(db);
  await store.createProjectIfAbsent(proj({ unitPrefix: 'AGW' }));
  // AGW-1 and AGW-2 were handed out offline (local highest + 1): the counter never knew.
  assert.equal(await store.nextUnitNumber('karmasuite-k3f9x2', 1), 3, 'past AGW-1 and AGW-2; another project\'s AGW-3 does not count');
  assert.equal(await store.nextUnitNumber('karmasuite-k3f9x2', 1), 5, 'past AGW-4');
  assert.equal((await db.get('projects/karmasuite-k3f9x2'))?.nextUnit, 6);
  const [a, b] = await Promise.all([store.nextUnitNumber('karmasuite-k3f9x2', 1), store.nextUnitNumber('karmasuite-k3f9x2', 1)]);
  assert.notEqual(a, b, 'two at once: two numbers');
  const bare = docDeviceStore(new MemoryDocDb({ 'workUnits/karmasuite-k3f9x2~AGW-1': {} }));
  await bare.createProjectIfAbsent(proj());
  assert.equal(await bare.nextUnitNumber('karmasuite-k3f9x2', 1), 1, 'no prefix on the row: nothing to check by');
});

test('docDeviceStore.raiseNextUnit: only upward; getCardUnits: the project\'s units, every device\'s', async () => {
  const db = new MemoryDocDb({
    'workUnits/karmasuite-k3f9x2~AGW-7': { deviceId: 'a' },
    'workUnits/karmasuite-k3f9x2~KAR-12': { deviceId: 'b' },
    'workUnits/other-aaaaaa~OTH-1': { deviceId: 'b' },
    'workUnits/BARE-1': { deviceId: 'b' },
  });
  const store = docDeviceStore(db);
  await store.createProjectIfAbsent(proj({ unitPrefix: 'AGW' }));
  assert.equal(await store.raiseNextUnit!('karmasuite-k3f9x2', 8), true);
  assert.equal((await db.get('projects/karmasuite-k3f9x2'))?.nextUnit, 8);
  assert.equal(await store.raiseNextUnit!('karmasuite-k3f9x2', 5), false, 'never lowered');
  assert.equal((await db.get('projects/karmasuite-k3f9x2'))?.nextUnit, 8);
  assert.equal(await store.nextUnitNumber('karmasuite-k3f9x2', 1), 8);
  await assert.rejects(store.raiseNextUnit!('nope-bbbbbb', 3), ProjectRowMissingError);
  assert.deepEqual((await store.getCardUnits!('karmasuite-k3f9x2')).sort(), ['AGW-7', 'KAR-12']);
});


test('docDeviceStore: setProjectSources merges the list into an existing row only', async () => {
  const store = docDeviceStore(new MemoryDocDb());
  await assert.rejects(store.setProjectSources('alpha-aaaaaa', ['slack']), /no project row|alpha-aaaaaa/);
  await store.createProjectIfAbsent(proj());
  await store.setProjectSources(proj().uid, ['slack', 'linear']);
  assert.deepEqual((await store.getProjects())[0].sources, ['slack', 'linear']);
  await store.setProjectSources(proj().uid, []);
  assert.deepEqual((await store.getProjects())[0].sources, []);
  assert.equal((await store.getProjects())[0].name, proj().name, 'the rest of the row is untouched');
});

