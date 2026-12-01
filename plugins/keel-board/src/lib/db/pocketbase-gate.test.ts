// lib/db/pocketbase-gate.test.ts — the PocketBase provider honours the write
// gate as the outbox does (H3), merges device rows deep with whole fields (M7),
// and keeps the retired meta/project row off every project id (M9). A fake
// client stands in for PocketBase; no server, no real store.
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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

// ── review round 26 M5 / L1: meta/settings on PocketBase ───────────────────────

/** The devices store over `pb`, its settings lock in a fresh folder; each write records whether the lock was held. */
function settingsStore(gate: WriteGate, pb: ReturnType<typeof fakePb>) {
  const devices = provider(gate, pb).devices;
  const lock = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-pbsettings-')), 'locks', 'meta-settings.lock');
  (devices as unknown as { settingsLockFile: () => string }).settingsLockFile = () => lock;
  const heldAt: string[] = [];
  const meta = pb.collection('meta');
  const slow = <A extends unknown[], R>(name: string, fn: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      await new Promise((r) => setTimeout(r, 5)); // another writer can come between read and write
      heldAt.push(`${name}:${existsSync(lock)}`);
      return fn(...a);
    };
  const orig = pb.collection.bind(pb);
  (pb as { collection: unknown }).collection = (name: string) =>
    name === 'meta'
      ? { ...meta, getFirstListItem: slow('get', meta.getFirstListItem), update: slow('update', meta.update), create: slow('create', meta.create) }
      : orig(name);
  return { devices, lock, heldAt };
}

test('M5: every meta/settings read-modify-write on PocketBase holds <dataDir>/locks/meta-settings.lock; two at once both land', async () => {
  const pb = fakePb({ meta: [{ id: 'm', key: 'settings', data: { masterDeviceId: 'd1', schemaVersion: 2, version: '1.0.0' } }] });
  const { devices, lock, heldAt } = settingsStore(new WriteGate(() => null, () => {}), pb);
  assert.match((provider(new WriteGate(() => null, () => {}), fakePb()).devices as unknown as { settingsLockFile: () => string }).settingsLockFile(), /\/locks\/meta-settings\.lock$/);
  await Promise.all([
    devices.mergeSettings({ briefing: { enabled: true } } as never),
    devices.raiseVersion!(() => ({ version: '2.0.0' })),
    devices.mergeSettings({ projectMove: { state: 'claimed' } } as never),
  ]);
  assert.deepEqual(pb.tables.meta[0].data, { masterDeviceId: 'd1', schemaVersion: 2, version: '2.0.0', briefing: { enabled: true }, projectMove: { state: 'claimed' } });
  assert.ok(heldAt.length >= 6 && heldAt.every((h) => h.endsWith(':true')), heldAt.join(' '));
  assert.equal(existsSync(lock), false, 'released');
});

test('L1: while writes only wait for the first settings read, the meta/settings create goes through (locked); other writes are dropped; behind, it throws', async () => {
  const pb = fakePb();
  const waiting = new WriteGate(() => 'starting', () => {}, Date.now, () => true);
  const { devices, heldAt } = settingsStore(waiting, pb);
  await devices.mergeSettings({ masterDeviceId: 'x' });
  assert.equal(pb.tables.meta, undefined, 'the merge was dropped');
  assert.equal(await devices.createSettings({ masterDeviceId: 'd1', schemaVersion: 2 } as never), true);
  assert.equal(await devices.createSettings({ masterDeviceId: 'd2', schemaVersion: 2 } as never), false, 'there already');
  assert.equal((pb.tables.meta[0].data as { masterDeviceId: string }).masterDeviceId, 'd1');
  assert.ok(heldAt.includes('create:true'));
  const behind = settingsStore(new WriteGate(() => 'behind', () => {}, Date.now, () => false), fakePb());
  await assert.rejects(behind.devices.createSettings({ masterDeviceId: 'd1' } as never), /not written \(behind\)/);
});

// ── review round 27: the lock is a lease on the holder's life, and every write checks it is still ours ───

/** After the merge's read of meta, the lock is "taken over" (its file now names another holder). */
function stealLockAfterRead(pb: ReturnType<typeof fakePb>, lock: string) {
  const orig = pb.collection.bind(pb);
  (pb as { collection: unknown }).collection = (name: string) => {
    const c = orig(name);
    return name !== 'meta' ? c : { ...c, getFirstListItem: async (f: string) => { const r = await c.getFirstListItem(f); writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: 'x', token: 'other' })); return r; } };
  };
}

test('round 27: a lock taken over before the write: mergeSettings, raiseVersion and createSettings abort and write nothing', async () => {
  for (const run of [
    (d: ReturnType<typeof settingsStore>['devices']) => d.mergeSettings({ briefing: { enabled: true } } as never),
    (d: ReturnType<typeof settingsStore>['devices']) => d.raiseVersion!(() => ({ version: '9.0.0' })),
  ]) {
    const pb = fakePb({ meta: [{ id: 'm', key: 'settings', data: { masterDeviceId: 'd1', version: '1.0.0', projectMove: { state: 'running' } } }] });
    const { devices, lock } = settingsStore(new WriteGate(() => null, () => {}), pb);
    stealLockAfterRead(pb, lock);
    await assert.rejects(run(devices), /the lock was lost before the write/);
    assert.deepEqual(pb.tables.meta[0].data, { masterDeviceId: 'd1', version: '1.0.0', projectMove: { state: 'running' } }, 'the stale read was not written over the claim');
    assert.ok(!pb.calls.includes('update meta'));
    assert.equal(JSON.parse(readFileSync(lock, 'utf8')).token, 'other', "the new holder's lock is left alone");
  }
  const pb = fakePb();
  const { devices, lock } = settingsStore(new WriteGate(() => null, () => {}), pb);
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: 'x' }));
  assert.equal(await devices.createSettings({ masterDeviceId: 'd1', schemaVersion: 2 } as never), true, 'a dead holder\'s lock is taken, the create goes through');
});

test('round 27: a live holder older than the stale age keeps the lock; the daemon waits, then gives up, and writes nothing', async () => {
  const pb = fakePb({ meta: [{ id: 'm', key: 'settings', data: { masterDeviceId: 'd1' } }] });
  const { devices, lock } = settingsStore(new WriteGate(() => null, () => {}), pb);
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: process.ppid, at: 'x', token: 't' }));
  const old = new Date(Date.now() - 60 * 60_000);
  utimesSync(lock, old, old);
  // (the real wait is 30 s: the test only checks the lock is respected, by racing it against a short timer)
  const outcome = await Promise.race([devices.mergeSettings({ briefing: { enabled: true } } as never).then(() => 'wrote', () => 'gave up'), new Promise((r) => setTimeout(() => r('still waiting'), 300))]);
  assert.equal(outcome, 'still waiting');
  assert.deepEqual(pb.tables.meta[0].data, { masterDeviceId: 'd1' });
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).token, 't');
  unlinkSync(lock); // let the pending merge finish before the test ends
  await new Promise((r) => setTimeout(r, 200));
});
