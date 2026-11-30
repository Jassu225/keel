// The projects collection: the shared `projects/{id}` rows (getProjects,
// createProjectIfAbsent) on the DocDb store (Firestore's code, run on the
// in-memory fake) and on PocketBase (a fake client behind the real class).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDocDb } from './docdb.js';
import { docDeviceStore } from './devicestore.js';
import { createPocketbaseProvider } from './providers/pocketbase.js';
import { WriteGate } from './write-gate.js';
import type { ProjectDoc } from './types.js';
import type { Config } from '../config.js';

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
function fakePb(rows: Array<{ id: string; key: string; data: Record<string, unknown> }>) {
  let n = rows.length;
  return {
    collection: (name: string) => {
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
