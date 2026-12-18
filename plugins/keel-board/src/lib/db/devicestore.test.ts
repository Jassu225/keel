// The projects collection: the shared `projects/{id}` rows (getProjects,
// createProjectIfAbsent) on the DocDb store (Firestore's code, run on the
// in-memory fake) and on PocketBase (a fake client behind the real class).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDocDb } from './docdb.js';
import { docDeviceStore } from './devicestore.js';
import { createPocketbaseProvider } from './providers/pocketbase.js';
import { WriteGate } from './write-gate.js';
import { ProjectRowMissingError, UnitPrefixTakenError, type ProjectDoc } from './types.js';
import type { Config } from '../config.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A lock file in a throwaway folder (never the real data folder). */
const lockIn = (): (() => string) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-lock-'));
  return () => join(dir, 'next-unit.lock');
};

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

// A PocketBase client with just what PocketbaseDevices calls on `projects`.
function fakePb(rows: Array<{ id: string; key: string; data: Record<string, unknown> }>, cards: Array<{ id: string; key: string; data: Record<string, unknown> }> = []) {
  let n = rows.length;
  return {
    collection: (name: string) => {
      if (name === 'work_units') {
        return {
          getFullList: async () => cards,
          getFirstListItem: async (filter: string) => {
            const hit = cards.find((r) => filter === `key="${r.key}"`);
            if (!hit) throw Object.assign(new Error('not found'), { status: 404 });
            return hit;
          },
        };
      }
      assert.equal(name, 'projects');
      return {
        getFullList: async () => rows,
        getFirstListItem: async (filter: string) => {
          const hit = rows.find((r) => filter.includes(`"${r.key}"`));
          if (!hit) throw Object.assign(new Error('not found'), { status: 404 });
          return hit;
        },
        create: async (body: { key: string; data: Record<string, unknown> }) => {
          if (rows.some((r) => r.key === body.key)) throw Object.assign(new Error('unique'), { status: 400 });
          rows.push({ id: `r${++n}`, ...body });
        },
      };
    },
    filter: (_expr: string, params: { v: string }) => `key="${params.v}"`,
  };
}

test('PocketBase: projects rows by key; the retired meta/project row is not a project; a second create says false', async () => {
  const rows = [{ id: 'r1', key: '0123456789abcdef', data: { projectId: '0123456789abcdef', projectPath: '/p', commonDir: '/p/.git', updatedAt: 'x' } }];
  // An open write gate: the default one reads this machine's version-status.json.
  const store = createPocketbaseProvider({ pocketbaseUrl: 'http://127.0.0.1:1' } as Config, new WriteGate(() => null, () => {})).devices();
  (store as unknown as { pb: unknown }).pb = fakePb(rows);
  assert.deepEqual(await store.getProjects(), [], 'the legacy row is skipped');
  assert.equal(await store.createProjectIfAbsent(proj()), true);
  assert.equal(await store.createProjectIfAbsent(proj({ name: 'again' })), false);
  const all = await store.getProjects();
  assert.equal(all.length, 1);
  assert.deepEqual(all[0], proj());
  assert.equal(rows.length, 2, 'the legacy row stays beside it');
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

test('PocketBase: setUnitPrefix and nextUnitNumber read-modify-write the project row; the same refusals; writes off throws', async () => {
  const rows = [
    { id: 'r1', key: 'karmasuite-k3f9x2', data: proj() as unknown as Record<string, unknown> },
    { id: 'r2', key: 'other-aaaaaa', data: proj({ uid: 'other-aaaaaa', name: 'other', unitPrefix: 'OTH' }) as unknown as Record<string, unknown> },
    { id: 'r3', key: 'legacy', data: { projectId: 'x', projectPath: '/p' } },
  ];
  const pb = {
    ...fakePb(rows),
  };
  const collection = pb.collection;
  (pb as { collection: unknown }).collection = (name: string) => ({
    ...collection(name),
    update: async (id: string, body: { data: Record<string, unknown> }) => {
      Object.assign(rows.find((r) => r.id === id)!, body);
    },
  });
  const store = createPocketbaseProvider({ pocketbaseUrl: 'http://127.0.0.1:1' } as Config, new WriteGate(() => null, () => {})).devices();
  (store as unknown as { pb: unknown }).pb = pb;
  (store as unknown as { lockFile: () => string }).lockFile = lockIn();
  await store.setUnitPrefix('karmasuite-k3f9x2', 'AGW');
  assert.equal(rows[0].data.unitPrefix, 'AGW');
  assert.equal(rows[0].data.name, 'karmasuite', 'the rest of the row stays');
  await assert.rejects(store.setUnitPrefix('karmasuite-k3f9x2', 'oth'), UnitPrefixTakenError);
  await assert.rejects(store.setUnitPrefix('legacy', 'ZZ'), ProjectRowMissingError, 'the retired meta/project row is not a project');
  assert.equal(await store.nextUnitNumber('karmasuite-k3f9x2', 1), 1);
  assert.equal(await store.nextUnitNumber('karmasuite-k3f9x2', 7), 7);
  assert.equal(rows[0].data.nextUnit, 8);

  const off = createPocketbaseProvider({ pocketbaseUrl: 'http://127.0.0.1:1' } as Config, new WriteGate(() => 'read-only', () => {})).devices();
  (off as unknown as { pb: unknown }).pb = pb;
  await assert.rejects(off.nextUnitNumber('karmasuite-k3f9x2', 1), (e: unknown) => !(e instanceof ProjectRowMissingError) && /not written/.test((e as Error).message));
  assert.equal(rows[0].data.nextUnit, 8, 'nothing written');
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

test('PocketBase nextUnitNumber (L12): two calls at once get two numbers (a lock file around the read-modify-write); cards are skipped', async () => {
  const rows = [{ id: 'r1', key: 'karmasuite-k3f9x2', data: proj({ unitPrefix: 'AGW' }) as unknown as Record<string, unknown> }];
  const cards = [{ id: 'c1', key: 'karmasuite-k3f9x2~AGW-1', data: {} }];
  const base = fakePb(rows, cards);
  // Every read waits a little, so two unserialized calls would both read the same counter.
  const slow = <T>(v: T): Promise<T> => new Promise((r) => setTimeout(() => r(v), 15));
  const pb = {
    ...base,
    collection: (name: string) => {
      const c = base.collection(name) as Record<string, (...a: never[]) => Promise<unknown>>;
      return {
        ...c,
        getFirstListItem: async (f: string) => slow(structuredClone(await (c.getFirstListItem as (f: string) => Promise<unknown>)(f))),
        update: async (id: string, body: { data: Record<string, unknown> }) => {
          await slow(null);
          Object.assign(rows.find((r) => r.id === id)!, structuredClone(body));
        },
      };
    },
  };
  const store = createPocketbaseProvider({ pocketbaseUrl: 'http://127.0.0.1:1' } as Config, new WriteGate(() => null, () => {})).devices();
  (store as unknown as { pb: unknown }).pb = pb;
  const lock = lockIn();
  (store as unknown as { lockFile: () => string }).lockFile = lock;
  const got = await Promise.all([store.nextUnitNumber('karmasuite-k3f9x2', 1), store.nextUnitNumber('karmasuite-k3f9x2', 1), store.nextUnitNumber('karmasuite-k3f9x2', 1)]);
  assert.deepEqual(got.sort(), [2, 3, 4], 'AGW-1 has a card; then one number each');
  assert.equal(rows[0].data.nextUnit, 5);
  assert.equal(await store.raiseNextUnit!('karmasuite-k3f9x2', 9), true);
  assert.equal(await store.raiseNextUnit!('karmasuite-k3f9x2', 4), false);
  assert.equal(rows[0].data.nextUnit, 9);
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(lock()), false, 'the lock is gone afterwards');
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

test('docDeviceStore: setProjectPlugins merges the list into an existing row only, leaving sources and the rest alone', async () => {
  const store = docDeviceStore(new MemoryDocDb());
  await assert.rejects(store.setProjectPlugins('alpha-aaaaaa', ['keel']), /no project row|alpha-aaaaaa/);
  await store.createProjectIfAbsent(proj());
  await store.setProjectSources(proj().uid, ['slack']);
  await store.setProjectPlugins(proj().uid, ['keel', 'keel-messaging']);
  const row = (await store.getProjects())[0];
  assert.deepEqual(row.plugins, ['keel', 'keel-messaging']);
  assert.deepEqual(row.sources, ['slack']);
  assert.equal(row.name, proj().name);
});
