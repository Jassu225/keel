// lib/unit-prefix-sync.ts: a registry-only prefix reaches the row; a refusal is one logged line and an error; a different prefix is never overwritten.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDocDb } from './db/docdb.js';
import { docDeviceStore } from './db/devicestore.js';
import type { ProjectDoc } from './db/types.js';
import type { ProjectContext } from './projects.js';
import { highestUnitNumber, syncUnitPrefixRows } from './unit-prefix-sync.js';

const proj = (uid: string, over: Partial<ProjectDoc> = {}): ProjectDoc => ({ uid, name: uid, colour: '#3b82f6', remotes: [], createdAt: 'x', createdBy: 'd', ...over });
const ctx = (id: string, unitPrefix?: string): ProjectContext => ({ id, name: id, roots: [], worktreePaths: [], backup: true, linear: false, remotes: [], ...(unitPrefix ? { unitPrefix } : {}) });

async function setup(rows: ProjectDoc[]) {
  const db = new MemoryDocDb();
  const store = docDeviceStore(db);
  for (const r of rows) await store.createProjectIfAbsent(r);
  const out = { logs: [] as string[], problems: [] as string[], solved: [] as string[], logged: new Set<string>(), allow: true };
  const run = async (contexts: ProjectContext[]) =>
    syncUnitPrefixRows(contexts, await store.getProjects(), {
      store,
      mayWrite: () => out.allow,
      log: (l) => out.logs.push(l),
      problem: (k, t, m) => out.problems.push(`${k} | ${t} | ${m}`),
      problemSolved: (k) => out.solved.push(k),
      logged: out.logged,
    });
  return { db, store, out, run };
}

test('a row with no prefix gets the registry\'s; nothing more once it has it', async () => {
  const s = await setup([proj('a-aaaaaa')]);
  await s.run([ctx('a-aaaaaa', 'AGW')]);
  assert.equal((await s.db.get('projects/a-aaaaaa'))?.unitPrefix, 'AGW');
  assert.match(s.out.logs[0], /unit prefix AGW put on projects\/a-aaaaaa/);
  const before = s.db.batches.length;
  await s.run([ctx('a-aaaaaa', 'AGW')]);
  assert.equal(s.db.batches.length, before);
  assert.deepEqual(s.out.solved.slice(-1), ['job:unit-prefix:a-aaaaaa']);
});

test('another project\'s prefix: refused, logged once, an error that names keel-project prefix; solved when it is fixed', async () => {
  const s = await setup([proj('a-aaaaaa'), proj('b-bbbbbb', { unitPrefix: 'AGW' })]);
  await s.run([ctx('a-aaaaaa', 'AGW')]);
  await s.run([ctx('a-aaaaaa', 'AGW')]);
  assert.equal((await s.db.get('projects/a-aaaaaa'))?.unitPrefix, undefined);
  assert.equal(s.out.logs.filter((l) => /refused by the store/.test(l)).length, 1, 'logged once');
  assert.equal(s.out.problems.length, 2, 'the error is kept up to date every time');
  assert.match(s.out.problems[0], /^job:unit-prefix:a-aaaaaa \| .* \| .*keel-project prefix <up to 4 letters or digits>/);
  await s.run([ctx('a-aaaaaa', 'XYZ')]);
  assert.equal((await s.db.get('projects/a-aaaaaa'))?.unitPrefix, 'XYZ');
  assert.ok(s.out.solved.includes('job:unit-prefix:a-aaaaaa'));
});

test('a row with a different prefix is left alone (logged once); no row, nothing to write, not allowed to write: skipped', async () => {
  const s = await setup([proj('a-aaaaaa', { unitPrefix: 'BEE' })]);
  await s.run([ctx('a-aaaaaa', 'AGW')]);
  await s.run([ctx('a-aaaaaa', 'AGW')]);
  assert.equal((await s.db.get('projects/a-aaaaaa'))?.unitPrefix, 'BEE');
  assert.equal(s.out.logs.length, 1);
  assert.match(s.out.logs[0], /differs from the store's BEE; the row is left as it is/);
  assert.equal(s.out.problems.length, 0);
  await s.run([ctx('nope-cccccc', 'ZZ'), ctx('a-aaaaaa')]);
  assert.equal(s.db.docs.has('projects/nope-cccccc'), false);
  const t = await setup([proj('a-aaaaaa')]);
  t.out.allow = false;
  await t.run([ctx('a-aaaaaa', 'AGW')]);
  assert.equal((await t.db.get('projects/a-aaaaaa'))?.unitPrefix, undefined);
});

test('a store that cannot be written: logged once, no error, tried again next time', async () => {
  const s = await setup([proj('a-aaaaaa')]);
  const down = new Error('offline');
  const sync = (store: { setUnitPrefix: () => Promise<void> }) =>
    syncUnitPrefixRows([ctx('a-aaaaaa', 'AGW')], [proj('a-aaaaaa')], { store, mayWrite: () => true, log: (l) => s.out.logs.push(l), problem: () => s.out.problems.push('p'), problemSolved: () => {}, logged: s.out.logged });
  await sync({ setUnitPrefix: async () => { throw down; } });
  await sync({ setUnitPrefix: async () => { throw down; } });
  assert.equal(s.out.logs.length, 1);
  assert.match(s.out.logs[0], /not put on the store yet \(offline\)/);
  assert.equal(s.out.problems.length, 0);
});

// ── review round 25 L11 (the store's prefix wins) and M1 (the counter follows what is seen) ──

test('L11: a row whose prefix differs, or a registry with none: the registry takes the store\'s (adopt); a failure is an error naming the command', async () => {
  const s = await setup([proj('a-aaaaaa', { unitPrefix: 'BEE' }), proj('b-bbbbbb', { unitPrefix: 'CEE' })]);
  const adopted: string[] = [];
  const deps = (ok: boolean) => ({
    store: s.store,
    mayWrite: () => true,
    log: (l: string) => s.out.logs.push(l),
    problem: (k: string, t: string, m: string) => s.out.problems.push(`${k} | ${t} | ${m}`),
    problemSolved: (k: string) => s.out.solved.push(k),
    logged: s.out.logged,
    adopt: (c: ProjectContext, p: string) => {
      adopted.push(`${c.id}=${p}`);
      return ok ? ({ ok: true } as const) : ({ ok: false, error: 'the list is not writable' } as const);
    },
  });
  await syncUnitPrefixRows([ctx('a-aaaaaa', 'AGW'), ctx('b-bbbbbb')], await s.store.getProjects(), deps(true));
  assert.deepEqual(adopted, ['a-aaaaaa=BEE', 'b-bbbbbb=CEE']);
  assert.equal((await s.db.get('projects/a-aaaaaa'))?.unitPrefix, 'BEE', 'the row is never changed to this Mac\'s');
  assert.match(s.out.logs.join('\n'), /unit prefix BEE taken from the store \(was AGW on this Mac\)/);
  await syncUnitPrefixRows([ctx('a-aaaaaa', 'AGW')], await s.store.getProjects(), deps(false));
  assert.match(s.out.problems[0], /^job:unit-prefix:a-aaaaaa \| .* \| .*keel-project prefix BEE --project a-aaaaaa --from-store/);
  await syncUnitPrefixRows([ctx('a-aaaaaa', 'BEE')], await s.store.getProjects(), deps(true));
  assert.equal(adopted.length, 3, 'agreeing: nothing to adopt');
});

test('M1: the counter is raised to 1 + the highest <PREFIX>-<n> seen (cards and folders, any case), only upward, from the row\'s prefix', async () => {
  const s = await setup([proj('a-aaaaaa', { unitPrefix: 'AGW', nextUnit: 3 }), proj('b-bbbbbb')]);
  const names: Record<string, string[]> = { 'a-aaaaaa': ['AGW-1', 'agw-7', 'KAR-99', 'old-slug'], 'b-bbbbbb': ['X-5'] };
  const run = () =>
    syncUnitPrefixRows([ctx('a-aaaaaa', 'AGW'), ctx('b-bbbbbb')], [], {
      store: s.store,
      mayWrite: () => s.out.allow,
      log: (l) => s.out.logs.push(l),
      problem: () => {},
      problemSolved: () => {},
      logged: s.out.logged,
      unitNames: (id) => names[id] ?? [],
    });
  // rows passed per call (as the daemon does: its listener's copy)
  const withRows = async () =>
    syncUnitPrefixRows([ctx('a-aaaaaa', 'AGW'), ctx('b-bbbbbb')], await s.store.getProjects(), {
      store: s.store,
      mayWrite: () => s.out.allow,
      log: (l) => s.out.logs.push(l),
      problem: () => {},
      problemSolved: () => {},
      logged: s.out.logged,
      unitNames: (id) => names[id] ?? [],
    });
  await run(); // no rows: nothing
  assert.equal((await s.db.get('projects/a-aaaaaa'))?.nextUnit, 3);
  await withRows();
  assert.equal((await s.db.get('projects/a-aaaaaa'))?.nextUnit, 8);
  assert.match(s.out.logs.join('\n'), /next unit number raised to AGW-8/);
  assert.equal((await s.db.get('projects/b-bbbbbb'))?.nextUnit, undefined, 'no prefix on the row: left alone');
  const before = s.db.batches.length;
  names['a-aaaaaa'] = ['AGW-2'];
  await withRows();
  assert.equal((await s.db.get('projects/a-aaaaaa'))?.nextUnit, 8, 'never lowered');
  assert.equal(s.db.batches.length, before);
  names['a-aaaaaa'] = ['AGW-20'];
  s.out.allow = false;
  await withRows();
  assert.equal((await s.db.get('projects/a-aaaaaa'))?.nextUnit, 8, 'not while the project may not be written');
});

test('highestUnitNumber: <PREFIX>-<n> ignoring case; 0 when none', () => {
  assert.equal(highestUnitNumber('AGW', ['agw-3', 'AGW-12', 'AGW-x', 'XAGW-40', 'AGW-5-b']), 12);
  assert.equal(highestUnitNumber('AGW', []), 0);
});
