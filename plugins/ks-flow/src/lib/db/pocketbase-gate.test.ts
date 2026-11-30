// lib/db/pocketbase-gate.test.ts — the PocketBase provider honours the write
// gate as the outbox does (H3), merges device rows deep with whole fields (M7),
// and keeps the retired meta/project row off every project id (M9). A fake
// client stands in for PocketBase; no server, no real store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LEGACY_PROJECT_KEY, createPocketbaseProvider } from './providers/pocketbase.js';
import { WriteGate } from './write-gate.js';
import type { Config } from '../config.js';
import type { ProjectDoc } from './types.js';

const cfg = { pocketbaseUrl: 'http://127.0.0.1:1' } as Config;

type Row = { id: string; key: string; [k: string]: unknown };

/** A PocketBase client over in-memory tables: rows found by `<field>="<value>"` filters. */
function fakePb(tables: Record<string, Row[]> = {}) {
  let n = 0;
  const calls: string[] = [];
  const table = (name: string): Row[] => (tables[name] ??= []);
  const match = (filter: string) => {
    const m = /^(\w+)="(.*)"$/.exec(filter);
    return (r: Row) => !!m && String(r[m[1]]) === m[2];
  };
  return {
    calls,
    tables,
    filter: (expr: string, params: Record<string, unknown>) => `${expr.split('=')[0]}="${String(Object.values(params)[0])}"`,
    collection: (name: string) => ({
      getFullList: async () => {
        calls.push(`list ${name}`);
        return table(name);
      },
      getFirstListItem: async (filter: string) => {
        calls.push(`get ${name} ${filter}`);
        const hit = table(name).find(match(filter));
        if (!hit) throw Object.assign(new Error('not found'), { status: 404 });
        return hit;
      },
      create: async (body: Record<string, unknown>) => {
        calls.push(`create ${name}`);
        if (body.key !== undefined && table(name).some((r) => r.key === body.key)) throw Object.assign(new Error('unique'), { status: 400 });
        const row = { id: `r${++n}`, ...body } as Row;
        table(name).push(row);
        return row;
      },
      update: async (id: string, body: Record<string, unknown>) => {
        calls.push(`update ${name}`);
        const row = table(name).find((r) => r.id === id);
        if (!row) throw Object.assign(new Error('not found'), { status: 404 });
        Object.assign(row, body);
        return row;
      },
      delete: async (id: string) => {
        calls.push(`delete ${name}`);
        tables[name] = table(name).filter((r) => r.id !== id);
      },
    }),
  };
}

/** Put the fake client into every store the provider hands out. */
function provider(gate: WriteGate, pb: ReturnType<typeof fakePb>) {
  const p = createPocketbaseProvider(cfg, gate);
  const stores = { writer: p.writer(), source: p.source(), backups: p.backups(), briefing: p.briefing(), devices: p.devices() };
  for (const s of Object.values(stores)) (s as unknown as { pb: unknown }).pb = pb;
  return stores;
}

const proj = (over: Partial<ProjectDoc> = {}): ProjectDoc => ({
  uid: 'karmasuite-k3f9x2',
  name: 'karmasuite',
  colour: '#3b82f6',
  remotes: ['github.com/acme/karmasuite'],
  createdAt: '2026-11-30T10:00:00.000Z',
  createdBy: 'dev-a',
  ...over,
});

test('write gate closed (read-only): every PocketBase write is dropped and logged once, a create throws, a raise writes nothing', async () => {
  const logs: string[] = [];
  const gate = new WriteGate(() => 'needs the project move', (...a) => logs.push(a.join(' ')));
  const pb = fakePb();
  const s = provider(gate, pb);
  await s.writer.upsertWorkUnit('p', { uid: 'p~KAR-1', unitId: 'KAR-1' } as never);
  await s.writer.upsertSession('p', { sessionId: 's1' } as never);
  await s.writer.upsertMany('p', [{ sessionId: 's2' }, { sessionId: 's3' }] as never);
  await s.writer.markArchived('p', 's1');
  await s.writer.upsertReminder('p', { uid: 'r1' } as never);
  await s.writer.deleteReminder('p', 'r1');
  await s.writer.upsertProject({ projectId: 'p' } as never);
  await s.backups.upsertBackupUnit('p', { uid: 'u' } as never);
  await s.backups.upsertBackupRun('p', { uid: 'run', startedAt: 'x' } as never);
  await s.briefing.upsertBriefingItem('', { uid: 'i', dueAt: 'x' } as never);
  await s.devices.mergeDevice('d1', { label: 'A' });
  await s.devices.mergeSettings({ masterDeviceId: 'd1' });
  await s.devices.setWorkUnitOwner('p~KAR-1', 'd2');
  await assert.rejects(s.devices.createSettings({ masterDeviceId: 'd1' } as never), /not written \(needs the project move\)/);
  await assert.rejects(s.devices.createProjectIfAbsent(proj()), /not written/);
  assert.equal(await s.devices.raiseVersion!(() => ({ version: '9.9.9' })), null);
  assert.deepEqual(pb.calls, [], 'PocketBase was not called');
  assert.equal(gate.dropped, 17);
  assert.equal(logs.length, 1, 'logged once (at most every 5 min)');
  assert.match(logs[0], /dropped 1 write\(s\): needs the project move/);
});

test('write gate open: the same writes reach PocketBase; a device merge is deep with whole fields', async () => {
  const pb = fakePb({ devices: [{ id: 'd', key: 'd1', data: { deviceId: 'd1', projectPath: '/p', projects: { a: { path: '/a' }, old: { path: '/o' } }, master: { state: 'x', pid: 1 } } }] });
  const s = provider(new WriteGate(() => null, () => {}), pb);
  await s.devices.mergeDevice('d1', { projects: { a: { path: '/a', commonDir: '/a/.git', worktreePaths: [] } } }, { replace: ['projects', 'projectPath', 'commonDir'] });
  await s.devices.mergeDevice('d1', { master: { state: 'idle', heartbeatAt: null, bridgeSessionId: null, pid: null } });
  assert.deepEqual(pb.tables.devices[0].data, {
    deviceId: 'd1',
    projects: { a: { path: '/a', commonDir: '/a/.git', worktreePaths: [] } },
    master: { state: 'idle', heartbeatAt: null, bridgeSessionId: null, pid: null },
  });
});

test('M9: the retired meta/project row goes under its own key, never a project id; the source reads it there, and at the old key once', async () => {
  const pb = fakePb();
  const s = provider(new WriteGate(() => null, () => {}), pb);
  await s.writer.upsertProject({ projectId: 'karmasuite-k3f9x2', projectPath: '/p', commonDir: '/p/.git' } as never);
  assert.deepEqual(pb.tables.projects.map((r) => r.key), [LEGACY_PROJECT_KEY]);
  assert.equal((await s.source.getProject(''))?.projectPath, '/p');
  assert.equal(await s.devices.createProjectIfAbsent(proj()), true, 'the project id is free');
  assert.deepEqual((await s.devices.getProjects()).map((p) => p.uid), ['karmasuite-k3f9x2'], 'the legacy row is not a project');

  // Older code: the legacy row under a project id (or a hash) — still read there.
  const old = fakePb({ projects: [{ id: 'r1', key: '0123456789abcdef', data: { projectId: '0123456789abcdef', projectPath: '/q' } }] });
  const o = provider(new WriteGate(() => null, () => {}), old);
  assert.equal((await o.source.getProject('0123456789abcdef'))?.projectPath, '/q');
  assert.equal((await o.source.getProject(''))?.projectPath, '/q');
});

test('M9: a legacy row left under a project id is filled by createProjectIfAbsent (not "already there")', async () => {
  const pb = fakePb({ projects: [{ id: 'r1', key: 'karmasuite-k3f9x2', projectKey: 'karmasuite-k3f9x2', data: { projectId: 'karmasuite-k3f9x2', projectPath: '/p' } }] });
  const s = provider(new WriteGate(() => null, () => {}), pb);
  assert.deepEqual(await s.devices.getProjects(), []);
  assert.equal(await s.devices.createProjectIfAbsent(proj()), true);
  assert.deepEqual(await s.devices.getProjects(), [proj()]);
  assert.equal(await s.devices.createProjectIfAbsent(proj({ name: 'again' })), false, 'a project row is never replaced');
  assert.equal(pb.tables.projects.length, 1);
});
