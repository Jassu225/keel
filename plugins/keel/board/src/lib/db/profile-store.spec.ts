// The profile half of the device store (devicestore.ts pushProjectProfile, saveProfileVersion,
// getProfileVersions) and the store-time marker (server-time.ts), over the in-memory DocDb.
import { strict as assert } from 'node:assert';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { defaultKsProjectRun } from '../projects.js';
import { applyMerge, composeMerge, pathName } from './merge.js';
import { planOp } from './write-plan.js';
import { MemoryDocDb } from './docdb.js';
import { docDeviceStore, profileVersionId, versionMs, versionsToPrune } from './devicestore.js';
import { readStamps, SERVER_TIME, withServerTime } from './server-time.js';
import { PROFILE_KEEP, ProjectRowMissingError } from './types.js';
import type { DocDb } from './types.js';

const made: string[] = [];
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const row = { uid: 'p', name: 'P', colour: '#fff', remotes: [], createdAt: 'x', createdBy: 'd' };
const A = { rules: ['k:a.md'] };
const B = { rules: ['k:b.md'], worktree: { dir: '/x' } };

test('SERVER_TIME: replaced by the store clock on the top level, nowhere else; Timestamps read back as ISO strings', () => {
  assert.deepEqual(withServerTime({ a: SERVER_TIME, b: { c: SERVER_TIME }, d: 1 }, () => 'NOW'), { a: 'NOW', b: { c: SERVER_TIME }, d: 1 });
  const data = { a: 1 };
  assert.equal(withServerTime(data, () => 'NOW'), data, 'no marker: the same object');
  assert.equal(withServerTime(undefined, () => 'NOW'), undefined);
  const ts = { toDate: () => new Date('2026-03-04T05:06:07.890Z') };
  assert.deepEqual(readStamps({ x: ts, y: 'k' }), { x: '2026-03-04T05:06:07.890Z', y: 'k' });
  const plain = { y: 1 };
  assert.equal(readStamps(plain), plain);
});

test('the marker survives the outbox\'s folding of two merges', () => {
  const folded = composeMerge({ data: { profile: A, profileUpdatedAt: SERVER_TIME }, replace: ['profile'] }, { data: { profileUpdatedBy: 'x' } });
  assert.equal(folded!.data!.profileUpdatedAt, SERVER_TIME);
});

test('MemoryDocDb stamps the marker with its own strictly increasing clock', async () => {
  const t = { v: Date.parse('2026-01-01T00:00:00.000Z') };
  const db = new MemoryDocDb({}, { now: () => t.v });
  await db.write([{ op: 'set', path: 'a/1', data: { at: SERVER_TIME } }]);
  await db.write([{ op: 'merge', path: 'a/1', data: { at2: SERVER_TIME } }]);
  const d = (await db.get('a/1'))!;
  assert.equal(d.at, '2026-01-01T00:00:00.000Z');
  assert.equal(d.at2, '2026-01-01T00:00:00.001Z');
});

test('pushProjectProfile: profile whole, the store time and device, the old profile kept as a version in the same write', async () => {
  const t = { v: Date.parse('2026-01-01T00:00:00.000Z') };
  const db = new MemoryDocDb({ 'projects/p': { ...row } }, { now: () => t.v });
  const store = docDeviceStore(db);
  const first = await store.pushProjectProfile({ id: 'p', profile: A, by: 'dev-a', expectUpdatedAt: null });
  assert.deepEqual(first, { status: 'ok', updatedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(db.batches.length, 1, 'no previous profile: just the project merge');
  assert.deepEqual(db.batches[0].map((o) => o.op), ['merge']);
  t.v += 5000;
  const second = await store.pushProjectProfile({ id: 'p', profile: B, by: 'dev-b', expectUpdatedAt: first.status === 'ok' ? first.updatedAt : null });
  assert.equal(second.status, 'ok');
  assert.deepEqual(db.batches[1].map((o) => `${o.op} ${o.path}`), [`set profileVersions/p-${Date.parse('2026-01-01T00:00:00.000Z')}`, 'merge projects/p']);
  const doc = (await db.get('projects/p'))!;
  assert.deepEqual(doc.profile, B);
  assert.equal(doc.profileUpdatedBy, 'dev-b');
  assert.equal(doc.name, 'P', 'the rest of the row is untouched');
  const versions = await store.getProfileVersions('p');
  assert.deepEqual(versions.map((v) => [v.profile, v.updatedBy, v.updatedAt]), [[A, 'dev-a', '2026-01-01T00:00:00.000Z']]);
});

test('pushProjectProfile: refuses a changed row (stale), a missing row, and queues when the store can not be read', async () => {
  const db = new MemoryDocDb({ 'projects/p': { ...row, profile: A, profileUpdatedAt: '2026-01-01T00:00:00.000Z', profileUpdatedBy: 'x' } });
  const store = docDeviceStore(db);
  const stale = await store.pushProjectProfile({ id: 'p', profile: B, by: 'me', expectUpdatedAt: '2025-12-31T00:00:00.000Z' });
  assert.equal(stale.status, 'stale');
  assert.equal(db.batches.length, 0, 'nothing written');
  await assert.rejects(() => store.pushProjectProfile({ id: 'nope', profile: B, by: 'me', expectUpdatedAt: null }), ProjectRowMissingError);
  // offline: get fails, the write goes (to the outbox) on what the caller saw, and the ack can not be seen
  const offline: DocDb = Object.assign(Object.create(db) as DocDb, {
    get: async () => {
      throw new Error('offline');
    },
    transactOps: async () => {
      throw new Error('offline');
    },
  });
  const q = await docDeviceStore(offline).pushProjectProfile({ id: 'p', profile: B, by: 'me', expectUpdatedAt: '2026-01-01T00:00:00.000Z', base: { ...row, profile: A, profileUpdatedAt: '2026-01-01T00:00:00.000Z', profileUpdatedBy: 'x' } });
  assert.deepEqual(q, { status: 'queued' });
  assert.ok(db.batches[0].some((o) => o.path.startsWith('profileVersions/')), 'the replaced profile is still kept');
  await assert.rejects(() => docDeviceStore(offline).pushProjectProfile({ id: 'p', profile: B, by: 'me', expectUpdatedAt: null }), /could not be read/);
});

test('versions: the id is the stamp in ms; the newest PROFILE_KEEP of a project stay, other projects are left alone', async () => {
  assert.equal(profileVersionId('a-b', 1700), 'a-b-1700');
  assert.equal(versionMs('a-b-1700'), 1700);
  const docs = [
    ...Array.from({ length: 13 }, (_, i) => ({ id: `p-${1000 + i}`, data: { projectId: 'p' } })),
    { id: 'p-x-9999999', data: { projectId: 'p-x' } },
  ];
  const drop = versionsToPrune(docs, 'p', PROFILE_KEEP);
  assert.deepEqual(drop, ['p-1002', 'p-1001', 'p-1000']);
  const db = new MemoryDocDb(Object.fromEntries(docs.map((d) => [`profileVersions/${d.id}`, d.data])));
  const store = docDeviceStore(db);
  await store.saveProfileVersion({ uid: 'p-2000', projectId: 'p', profile: A, updatedAt: 'z', updatedBy: 'me', replaced: true });
  const left = (await store.getProfileVersions('p')).map((v) => v.uid);
  assert.equal(left.length, PROFILE_KEEP);
  assert.equal(left[0], 'p-2000');
  assert.ok(db.docs.has('profileVersions/p-x-9999999'));
});

test('defaultKsProjectRun runs keel-project with stdin and hands back a non-zero exit as an answer', async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'ksrun-'));
  made.push(dir);
  writeFileSync(join(dir, 'keel-project'), '#!/bin/sh\nread line\necho "got:$1:$2:$line"\necho "problem" >&2\nexit 1\n');
  chmodSync(join(dir, 'keel-project'), 0o755);
  const before = process.env.KEEL_SCRIPTS_DIR;
  process.env.KEEL_SCRIPTS_DIR = dir;
  try {
    const r = await defaultKsProjectRun(10_000)(['sync-write', '--x'], dir, 'hello');
    assert.equal(r.code, 1);
    assert.ok(r.stdout.includes('got:sync-write:--x:hello'), r.stdout); // the login shell's startup files may print lines of their own
    assert.equal(r.stderr.trim(), 'problem');
  } finally {
    if (before === undefined) delete process.env.KEEL_SCRIPTS_DIR;
    else process.env.KEEL_SCRIPTS_DIR = before;
  }
});

test('pushProjectProfile: the stamp check and the write are one transaction: two pushes on the same stamp, one wins, the other is stale', async () => {
  const t = { v: Date.parse('2026-01-01T00:00:00.000Z') };
  const db = new MemoryDocDb({ 'projects/p': { ...row, profile: A, profileUpdatedAt: '2025-12-01T00:00:00.000Z', profileUpdatedBy: 'x' } }, { now: () => t.v });
  const store = docDeviceStore(db);
  const base = { id: 'p', expectUpdatedAt: '2025-12-01T00:00:00.000Z' };
  const [r1, r2] = await Promise.all([
    store.pushProjectProfile({ ...base, profile: B, by: 'dev-1' }),
    store.pushProjectProfile({ ...base, profile: { rules: ['k:c.md'] }, by: 'dev-2' }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), ['ok', 'stale']);
  const doc = (await db.get('projects/p'))!;
  assert.equal(doc.profileUpdatedBy, r1.status === 'ok' ? 'dev-1' : 'dev-2');
  assert.equal(db.batches.length, 1, 'the loser wrote nothing');
  // the winner's batch holds the version of what it replaced, in the same transaction as the profile
  assert.deepEqual(db.batches[0].map((o) => o.op), ['set', 'merge']);
});

test('pushProjectProfile: a transaction that cannot commit falls back to the queued write on the row it read', async () => {
  const db = new MemoryDocDb({ 'projects/p': { ...row, profile: A, profileUpdatedAt: '2026-01-01T00:00:00.000Z', profileUpdatedBy: 'x' } });
  let calls = 0;
  const flaky: DocDb = Object.assign(Object.create(db) as DocDb, {
    transactOps: async (path: string, fn: (cur: Record<string, unknown> | null) => unknown) => {
      calls++;
      await fn(await db.get(path)); // it decided (the row was read), then the commit failed
      throw new Error('commit failed: offline');
    },
  });
  const res = await docDeviceStore(flaky).pushProjectProfile({ id: 'p', profile: B, by: 'me', expectUpdatedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(calls, 1);
  assert.equal(res.status, 'ok', 'MemoryDocDb applies the queued write at once and the row shows it');
  assert.ok(db.batches[0].some((o) => o.path.startsWith('profileVersions/')));
});

test('a merge replaces a nested field whole by its path (`projectSettings.<id>.briefing`); the rest of the doc merges deep', () => {
  const base = { projectSettings: { p1: { briefing: { enabled: true, schedule: '09:00' }, reminders: { on: true }, updatedAt: 'a' }, p2: { briefing: { x: 1 } } }, other: 1 };
  const name = pathName('projectSettings', 'p1', 'briefing')!;
  assert.equal(name, 'projectSettings.p1.briefing');
  const out = applyMerge(base, { data: { projectSettings: { p1: { briefing: { enabled: false }, updatedAt: 'b' } } }, replace: [name] });
  assert.deepEqual(out.projectSettings, { p1: { briefing: { enabled: false }, reminders: { on: true }, updatedAt: 'b' }, p2: { briefing: { x: 1 } } });
  // a name with no value removes the key
  const gone = applyMerge(base, { data: { projectSettings: { p1: { updatedAt: 'b' } } }, replace: [name] });
  assert.deepEqual((gone.projectSettings as Record<string, unknown>).p1, { reminders: { on: true }, updatedAt: 'b' });
  assert.equal(pathName('a.b', 'c'), null, 'a key with a dot cannot be named');
  // the outbox keeps such a write as its own: it is never folded into another
  assert.equal(composeMerge({ data: { a: 1 }, replace: [name] }, { data: { b: 1 } }), null);
});

test('planOp: a nested replace is its own set with mergeFields (a path), the deep part separate; delete for a missing value', () => {
  const del = (): unknown => '<delete>';
  const op = { op: 'merge' as const, path: 'meta/settings', data: { projectSettings: { p1: { briefing: { enabled: false }, updatedAt: 'b' } }, version: '1' }, replace: ['projectSettings.p1.briefing', 'gone'] };
  const writes = planOp(op, op.data, del);
  assert.deepEqual(writes, [
    { kind: 'set', data: { projectSettings: { p1: { updatedAt: 'b' } }, version: '1' }, merge: true },
    { kind: 'set', data: { gone: '<delete>', projectSettings: { p1: { briefing: { enabled: false } } } }, mergeFields: [['gone'], ['projectSettings', 'p1', 'briefing']] },
  ]);
  // only a nested replace and nothing else deep: one write
  const only = { op: 'merge' as const, path: 'x/y', data: { a: { b: { c: { d: 1 } } } }, replace: ['a.b.c'] };
  assert.equal(planOp(only, only.data, del).length, 1);
  assert.deepEqual(planOp({ op: 'delete', path: 'x/y' }, {}, del), [{ kind: 'delete' }]);
  assert.deepEqual(planOp({ op: 'merge', path: 'x/y', data: { a: 1 } }, { a: 1 }, del), [{ kind: 'set', data: { a: 1 }, merge: true }]);
});

test('mergeSettings with a nested replace: the removed key goes from the store, the other projects stay; through the DeviceStore', async () => {
  const db = new MemoryDocDb({ 'meta/settings': { projectSettings: { p1: { briefing: { enabled: true, schedule: '09:00' }, updatedAt: 'a' }, p2: { briefing: { enabled: true } } } } });
  const store = docDeviceStore(db);
  await store.mergeSettings({ projectSettings: { p1: { briefing: { enabled: true }, updatedAt: 'b' } } } as never, { replace: ['projectSettings.p1.briefing'] });
  const ps = ((await db.get('meta/settings'))!.projectSettings) as Record<string, unknown>;
  assert.deepEqual(ps.p1, { briefing: { enabled: true }, updatedAt: 'b' });
  assert.deepEqual(ps.p2, { briefing: { enabled: true } });
  assert.deepEqual(db.batches[0][0].replace, ['projectSettings.p1.briefing']);
});
