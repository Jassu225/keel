// Tests for the per-project backup (docs/ks-flow-multi-project-spec.md D8, D9,
// D4; section 8 P3): the bucket layout and its parser, per-project listing and
// status with two projects in one bucket stand-in, the index's uids and
// filtering, the time-log fallback and the new-path write, and which project a
// backup / restore / archive call is about.
//
// KEEL_BOARD_DATA and KEEL_TIME_DIR are set before the modules load (some read them
// at import), so everything is imported dynamically after that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRATCH = realpathSync(mkdtempSync(join(tmpdir(), 'keel-board-p3-')));
process.env.KEEL_BOARD_DATA = join(SCRATCH, 'data');
process.env.KEEL_TIME_DIR = join(SCRATCH, 'keel-time');
process.env.KEEL_MEMORY_DIR = '';
mkdirSync(process.env.KEEL_BOARD_DATA, { recursive: true });
mkdirSync(process.env.KEEL_TIME_DIR, { recursive: true });

const archive = await import('./transcript-archive.js');
const index = await import('./archive-index.js');
const runs = await import('./backup-runs.js');
const proj = await import('./backup-project.js');
const { writeTracked } = await import('./projects.js');
const {
  applyCloudTimeLog,
  discoverTargets,
  isUnitTail,
  legacyTimeLogPath,
  parseObjectName,
  projectRoot,
  readableTimeLogPath,
  timeLogPath,
  unitPrefix,
  unitStatuses,
  unitsInObjects,
} = archive;
const { indexUid, loadArchiveIndex, saveUnit, unitsOfProject } = index;

import type { BackupRunDoc, BackupStore, BackupUnitDoc } from './db/types.js';
import type { GcsConfig } from './archive-core.js';

const A = 'karmasuite-k3f9x2';
const B = 'other-proj-7q1';
const gcs: GcsConfig = { bucket: 'b', prefix: 'keel-board' };
const gcsNoPrefix: GcsConfig = { bucket: 'b' };
const quiet = () => {};

// ── layout ──────────────────────────────────────────────────────────────────

test('projectRoot and unitPrefix: <prefix>/<projectId>/<safeId(unit)>/', () => {
  assert.equal(projectRoot(gcs, A), `keel-board/${A}/`);
  assert.equal(projectRoot(gcsNoPrefix, A), `${A}/`);
  assert.equal(unitPrefix(gcs, A, 'KAR-123'), `keel-board/${A}/KAR-123/`);
  assert.equal(unitPrefix(gcsNoPrefix, B, 'fix login/now'), `${B}/fix_login_now/`);
});

test('projectRoot refuses what is not a project id (an empty one would address the old flat layout)', () => {
  assert.throws(() => projectRoot(gcs, ''), /not a project id/);
  assert.throws(() => unitPrefix(gcs, 'Bad Id', 'KAR-1'), /not a project id/);
});

test('parseObjectName: project, unit and tail of the D8 layout', () => {
  assert.deepEqual(parseObjectName(gcs, `keel-board/${A}/KAR-1/transcript/s1.jsonl.zst`), { projectId: A, unit: 'KAR-1', tail: 'transcript/s1.jsonl.zst' });
  assert.deepEqual(parseObjectName(gcs, `keel-board/${A}/KAR-1/transcript/subagents/x.jsonl.zst`), { projectId: A, unit: 'KAR-1', tail: 'transcript/subagents/x.jsonl.zst' });
  assert.deepEqual(parseObjectName(gcs, `keel-board/${A}/KAR-1/workflow.tar.zst`), { projectId: A, unit: 'KAR-1', tail: 'workflow.tar.zst' });
  assert.deepEqual(parseObjectName(gcs, `keel-board/${A}/KAR-1/time-log.jsonl.zst`), { projectId: A, unit: 'KAR-1', tail: 'time-log.jsonl.zst' });
  assert.deepEqual(parseObjectName(gcs, `keel-board/${A}/KAR-1/manifest.json`), { projectId: A, unit: 'KAR-1', tail: 'manifest.json' });
  assert.deepEqual(parseObjectName(gcs, `keel-board/${A}/KAR-1/transcript.tar.zst`), { projectId: A, unit: 'KAR-1', tail: 'transcript.tar.zst' });
  assert.deepEqual(parseObjectName(gcsNoPrefix, `${B}/u/manifest.json`), { projectId: B, unit: 'u', tail: 'manifest.json' });
});

test('parseObjectName: null for the old flat layout, other prefixes, the safety copy and non-unit files', () => {
  // old layout: <prefix>/<unit>/…
  assert.equal(parseObjectName(gcs, 'keel-board/KAR-1/transcript/s1.jsonl.zst'), null); // an upper-case unit is no project id
  assert.equal(parseObjectName(gcs, 'keel-board/KAR-1/workflow.tar.zst'), null);
  // a lower-case unit name that IS a valid project id: only the tail tells the layouts apart
  assert.equal(parseObjectName(gcs, 'keel-board/fix-login/transcript/s1.jsonl.zst'), null);
  assert.equal(parseObjectName(gcs, 'keel-board/fix-login/workflow.tar.zst'), null);
  assert.equal(parseObjectName(gcs, 'keel-board/fix-login/manifest.json'), null);
  // outside the prefix, the safety copy, a loose file, a stray tail
  assert.equal(parseObjectName(gcs, `other/${A}/KAR-1/manifest.json`), null);
  assert.equal(parseObjectName(gcs, `keel-board/_legacy-backup/2026-11-01/KAR-1/manifest.json`), null);
  assert.equal(parseObjectName(gcs, `keel-board/${A}/notes.txt`), null);
  assert.equal(parseObjectName(gcs, `keel-board/${A}/KAR-1/readme.txt`), null);
  assert.equal(parseObjectName(gcsNoPrefix, 'KAR-1/workflow.tar.zst'), null);
});

test('isUnitTail', () => {
  for (const t of ['manifest.json', 'workflow.tar.zst', 'time-log.jsonl.zst', 'transcript.tar.zst', 'transcript/a.jsonl.zst']) assert.equal(isUnitTail(t), true, t);
  for (const t of ['', 'transcript/', 'transcript/a.jsonl', 'a.jsonl.zst', 'workflow', 'x/manifest.json']) assert.equal(isUnitTail(t), false, t);
});

// ── per-project listing ─────────────────────────────────────────────────────

const obj = (name: string, extra: Record<string, unknown> = {}) => ({ name, size: 10, updated: '2026-11-20T10:00:00Z', ...extra });

/** One bucket, two projects (and an old-layout unit and a safety copy): what a shared bucket holds. */
const BUCKET = [
  obj(`keel-board/${A}/KAR-1/transcript/s1.jsonl.zst`, { srcSize: 5, srcMtimeMs: 1000, srcTranscriptDir: '/t/a1', srcWorktree: '/w/a1' }),
  obj(`keel-board/${A}/KAR-1/transcript/s2.jsonl.zst`, { srcSize: 6, srcMtimeMs: 2000 }),
  obj(`keel-board/${A}/KAR-1/workflow.tar.zst`),
  obj(`keel-board/${A}/KAR-2/transcript/s9.jsonl.zst`),
  obj(`keel-board/${A}/_legacy-backup/x/y.zst`),
  obj(`keel-board/${B}/KAR-1/transcript/z1.jsonl.zst`, { srcSize: 1, srcMtimeMs: 1, srcTranscriptDir: '/t/b1' }),
  obj(`keel-board/${B}/TASK-7/time-log.jsonl.zst`),
  obj('keel-board/KAR-9/transcript/old.jsonl.zst'),
  obj('keel-board/_legacy-backup/2026-11-01/KAR-9/manifest.json'),
];

test('unitsInObjects: only the units under the project folder', () => {
  assert.deepEqual(unitsInObjects(gcs, A, BUCKET), ['KAR-1', 'KAR-2', '_legacy-backup']);
  assert.deepEqual(unitsInObjects(gcs, B, BUCKET), ['KAR-1', 'TASK-7']);
  assert.deepEqual(unitsInObjects(gcs, 'nobody-yet', BUCKET), []);
});

test('unitStatuses: two projects in one bucket do not see each other\'s units (same unit name in both)', async () => {
  const a = await unitStatuses(null, gcs, null, A, { objects: BUCKET });
  const b = await unitStatuses(null, gcs, null, B, { objects: BUCKET });
  assert.deepEqual(a.map((u) => u.identifier), ['KAR-1', 'KAR-2']); // the _legacy-backup folder is skipped
  assert.deepEqual(b.map((u) => u.identifier), ['KAR-1', 'TASK-7']);
  const a1 = a.find((u) => u.identifier === 'KAR-1')!;
  const b1 = b.find((u) => u.identifier === 'KAR-1')!;
  assert.equal(a1.cloudSessions, 2);
  assert.equal(b1.cloudSessions, 1);
  assert.equal(a1.transcriptDir, '/t/a1');
  assert.equal(b1.transcriptDir, '/t/b1');
});

test('unitStatuses: a listing of the whole bucket and a listing of the project folder give the same answer', async () => {
  const whole = await unitStatuses(null, gcs, null, A, { objects: BUCKET });
  const folder = await unitStatuses(null, gcs, null, A, { objects: BUCKET.filter((o) => o.name.startsWith(projectRoot(gcs, A))) });
  assert.deepEqual(folder, whole);
});

test('unitStatuses: the old flat unit KAR-9 shows in neither project', async () => {
  for (const id of [A, B]) assert.ok(!(await unitStatuses(null, gcs, null, id, { objects: BUCKET })).some((u) => u.identifier === 'KAR-9'));
});

// ── targets from a context ──────────────────────────────────────────────────

test('discoverTargets takes the project\'s roots (both clones), each repo\'s worktrees once', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  const r1 = join(SCRATCH, 'clone-1');
  const r2 = join(SCRATCH, 'clone-2');
  for (const r of [r1, r2]) {
    mkdirSync(r, { recursive: true });
    git(r, 'init', '-q');
  }
  const scope = { roots: [r1, r2, r1].map((root) => ({ root: realpathSync(root), commonDir: `${realpathSync(root)}/.git` })) };
  const targets = discoverTargets(scope);
  assert.deepEqual(
    targets.map((t) => t.worktreePath).sort(),
    [realpathSync(r1), realpathSync(r2)].sort(),
  );
  assert.deepEqual(discoverTargets({ roots: [] }), []);
});

// ── the index ───────────────────────────────────────────────────────────────

function unitDoc(projectId: string | undefined, identifier: string, uid?: string): BackupUnitDoc {
  return {
    uid: uid ?? (projectId ? `${projectId}~${identifier}` : identifier),
    ...(projectId ? { projectId } : {}),
    identifier,
    worktreePath: `/w/${identifier}`,
    transcriptDir: `/t/${identifier}`,
    sessions: {},
    workflow: null,
    lastArchivedAt: '2026-11-20T10:00:00Z',
  };
}

function memStore(docs: BackupUnitDoc[] = []): BackupStore & { units: Map<string, BackupUnitDoc>; written: BackupUnitDoc[] } {
  const units = new Map(docs.map((d) => [d.uid, d]));
  const written: BackupUnitDoc[] = [];
  return {
    units,
    written,
    // like Firestore: the project argument is ignored, every row comes back
    getBackupUnits: async () => [...units.values()],
    upsertBackupUnit: async (_p, doc) => {
      units.set(doc.uid, doc);
      written.push(doc);
    },
    getBackupRuns: async () => [],
    upsertBackupRun: async () => {},
  };
}

test('indexUid: <projectId>~<safeId(unit)>', () => {
  assert.equal(indexUid(A, 'KAR-123'), `${A}~KAR-123`);
  assert.equal(indexUid(A, 'fix login/now'), `${A}~fix_login_now`);
});

test('saveUnit writes the project uid and the projectId field', async () => {
  const store = memStore();
  const { uid: _u, ...unit } = unitDoc(undefined, 'KAR-5');
  await saveUnit(store, A, { ...unit, deviceId: 'dev-a', projectId: B }); // a stale projectId on the entry is overridden
  assert.equal(store.written.length, 1);
  assert.equal(store.written[0].uid, `${A}~KAR-5`);
  assert.equal(store.written[0].projectId, A);
  assert.equal(store.written[0].deviceId, 'dev-a');
});

test('loadArchiveIndex returns only that project\'s rows (Firestore ignores the project argument)', async () => {
  const store = memStore([
    unitDoc(A, 'KAR-1'),
    unitDoc(B, 'KAR-1'), // the same unit name in the other project
    unitDoc(B, 'TASK-7'),
    unitDoc(undefined, 'KAR-9'), // from before the project move: nobody's yet
  ]);
  const ia = await loadArchiveIndex(store, A);
  const ib = await loadArchiveIndex(store, B);
  assert.deepEqual(Object.keys(ia.units), ['KAR-1']);
  assert.equal(ia.units['KAR-1'].worktreePath, '/w/KAR-1');
  assert.deepEqual(Object.keys(ib.units).sort(), ['KAR-1', 'TASK-7']);
});

test('unitsOfProject: the projectId field, else the uid head; a bare uid belongs to none', () => {
  const rows = [
    unitDoc(A, 'KAR-1'),
    { ...unitDoc(undefined, 'KAR-2'), uid: `${A}~KAR-2` }, // written without the field
    unitDoc(B, 'KAR-3'),
    unitDoc(undefined, 'KAR-4'),
    { ...unitDoc(B, 'KAR-5'), uid: `${A}~KAR-5` }, // the field wins over the uid
  ];
  assert.deepEqual(unitsOfProject(rows, A).map((r) => r.identifier), ['KAR-1', 'KAR-2']);
  assert.deepEqual(unitsOfProject(rows, B).map((r) => r.identifier), ['KAR-3', 'KAR-5']);
});

test('listRuns keeps one project\'s runs (and runs with no project), ANY_PROJECT keeps all', async () => {
  const run = (uid: string, projectId?: string): BackupRunDoc => ({ uid, ...(projectId ? { projectId } : {}), startedAt: `2026-11-20T10:0${uid}:00Z`, trigger: 'daily', scope: 's', pid: 1, outcome: 'ok' });
  const store = { getBackupRuns: async () => [run('1', A), run('2', B), run('3')] } as unknown as BackupStore;
  assert.deepEqual((await runs.listRuns(store, A)).map((r) => r.uid), ['3', '1']);
  assert.deepEqual((await runs.listRuns(store, B)).map((r) => r.uid), ['3', '2']);
  assert.deepEqual((await runs.listRuns(store, '')).map((r) => r.uid), ['3', '2', '1']);
});

// ── time logs (D9) ──────────────────────────────────────────────────────────

const ev = (n: number) => JSON.stringify({ ts: `2026-11-20T10:00:0${n}Z`, event: 'Stop', session: 's', phase: 'x' });

test('time log paths: new <dir>/<projectId>/<unit>.jsonl, old <dir>/<unit>.jsonl', () => {
  assert.equal(timeLogPath(A, 'KAR-1'), join(process.env.KEEL_TIME_DIR!, A, 'KAR-1.jsonl'));
  assert.equal(legacyTimeLogPath('KAR-1'), join(process.env.KEEL_TIME_DIR!, 'KAR-1.jsonl'));
});

test('readableTimeLogPath: the new path, else the old one, else the new (missing)', () => {
  const unit = 'READ-1';
  assert.equal(readableTimeLogPath(A, unit), timeLogPath(A, unit)); // neither exists
  writeFileSync(legacyTimeLogPath(unit), `${ev(1)}\n`);
  assert.equal(readableTimeLogPath(A, unit), legacyTimeLogPath(unit)); // only the old one
  mkdirSync(join(process.env.KEEL_TIME_DIR!, A), { recursive: true });
  writeFileSync(timeLogPath(A, unit), `${ev(2)}\n`);
  assert.equal(readableTimeLogPath(A, unit), timeLogPath(A, unit)); // the new one wins
  assert.equal(readableTimeLogPath(B, unit), legacyTimeLogPath(unit)); // another project has no log of its own
});

test('applyCloudTimeLog: nothing local → written at the new path, the project folder created', () => {
  const unit = 'NEW-1';
  assert.ok(!existsSync(join(process.env.KEEL_TIME_DIR!, B)));
  const r = applyCloudTimeLog({ projectId: B, identifier: unit, cloud: `${ev(1)}\n${ev(2)}\n`, log: quiet });
  assert.equal(r.action, 'restored');
  assert.equal(readFileSync(timeLogPath(B, unit), 'utf8'), `${ev(1)}\n${ev(2)}\n`);
  assert.ok(!existsSync(legacyTimeLogPath(unit)));
});

test('applyCloudTimeLog: a merge into the old flat log writes the union to the NEW path and leaves the old file alone', () => {
  const unit = 'OLD-1';
  writeFileSync(legacyTimeLogPath(unit), `${ev(1)}\n`);
  const r = applyCloudTimeLog({ projectId: A, identifier: unit, cloud: `${ev(1)}\n${ev(2)}\n`, log: quiet });
  assert.deepEqual(r, { action: 'merged', added: 1 });
  assert.equal(readFileSync(timeLogPath(A, unit), 'utf8'), `${ev(1)}\n${ev(2)}\n`);
  assert.equal(readFileSync(legacyTimeLogPath(unit), 'utf8'), `${ev(1)}\n`);
  assert.equal(readableTimeLogPath(A, unit), timeLogPath(A, unit));
});

test('applyCloudTimeLog: a merge into the new log appends only the cloud-only events', () => {
  const unit = 'APP-1';
  mkdirSync(join(process.env.KEEL_TIME_DIR!, A), { recursive: true });
  writeFileSync(timeLogPath(A, unit), `${ev(1)}\n${ev(3)}`); // no trailing newline
  const r = applyCloudTimeLog({ projectId: A, identifier: unit, cloud: `${ev(1)}\n${ev(2)}\n`, log: quiet });
  assert.deepEqual(r, { action: 'merged', added: 1 });
  assert.equal(readFileSync(timeLogPath(A, unit), 'utf8'), `${ev(1)}\n${ev(3)}\n${ev(2)}\n`);
});

test('applyCloudTimeLog: current when the local log has every cloud event (no file is created from the old one)', () => {
  const unit = 'CUR-1';
  writeFileSync(legacyTimeLogPath(unit), `${ev(1)}\n${ev(2)}\n`);
  const r = applyCloudTimeLog({ projectId: A, identifier: unit, cloud: `${ev(2)}\n`, log: quiet });
  assert.deepEqual(r, { action: 'current', added: 0 });
  assert.ok(!existsSync(timeLogPath(A, unit)));
});

test('applyCloudTimeLog: overwrite replaces with the cloud copy at the new path', () => {
  const unit = 'OVR-1';
  writeFileSync(legacyTimeLogPath(unit), `${ev(1)}\n`);
  const r = applyCloudTimeLog({ projectId: A, identifier: unit, cloud: `${ev(2)}\n`, mode: 'overwrite', log: quiet });
  assert.equal(r.action, 'overwritten');
  assert.equal(readFileSync(timeLogPath(A, unit), 'utf8'), `${ev(2)}\n`);
});

// ── which project a call is about ───────────────────────────────────────────

const tracked = {
  '/a/.git': { id: A, name: 'karmasuite', root: '/a', backup: true },
  '/a2/.git': { id: A, name: 'karmasuite', root: '/a2', backup: true }, // a second clone of the same project
  '/b/.git': { id: B, name: 'other', root: '/b', backup: true },
};
const one = { '/a/.git': tracked['/a/.git'] };
const deps = {
  commonDirOf: (p: string) => (p.startsWith('/a/') ? '/a/.git' : p.startsWith('/b/') ? '/b/.git' : null),
  worktreesOf: (root: string) => (root === '/b' ? ['/b', '/elsewhere/b-wt'] : [root]),
};

test('chooseBackupProject: --project by id or by name (ignoring case), with its roots', () => {
  const byId = proj.chooseBackupProject({ arg: B, cwdCommonDir: '/a/.git', tracked });
  assert.ok(!('error' in byId));
  if ('error' in byId) return;
  assert.equal(byId.id, B);
  assert.equal(byId.why, '--project');
  assert.deepEqual(byId.scope.roots, [{ root: '/b', commonDir: '/b/.git' }]);
  const byName = proj.chooseBackupProject({ arg: 'KarmaSuite', cwdCommonDir: null, tracked });
  assert.ok(!('error' in byName));
  if ('error' in byName) return;
  assert.equal(byName.id, A);
  assert.deepEqual(byName.scope.roots.map((r) => r.root), ['/a', '/a2']);
  assert.equal(byName.root, '/a');
});

test('chooseBackupProject: --project for a project this Mac does not follow comes from the store\'s rows, with no roots', () => {
  const r = proj.chooseBackupProject({ arg: 'third', cwdCommonDir: null, tracked, rows: [{ id: 'third-proj', name: 'third' }] });
  assert.ok(!('error' in r));
  if ('error' in r) return;
  assert.deepEqual([r.id, r.root, r.scope.roots], ['third-proj', null, []]);
  const none = proj.chooseBackupProject({ arg: 'third', cwdCommonDir: null, tracked });
  assert.ok('error' in none);
  assert.match((none as { error: string }).error, /no project "third"/);
});

test('chooseBackupProject: the current folder\'s project, else the only one, else refuse', () => {
  const cwd = proj.chooseBackupProject({ cwdCommonDir: '/b/.git', tracked });
  assert.ok(!('error' in cwd));
  if (!('error' in cwd)) assert.deepEqual([cwd.id, cwd.why], [B, 'the current folder']);

  const only = proj.chooseBackupProject({ cwdCommonDir: null, tracked: one });
  assert.ok(!('error' in only));
  if (!('error' in only)) assert.deepEqual([only.id, only.why], [A, 'the only project this Mac follows']);

  const outside = proj.chooseBackupProject({ cwdCommonDir: '/elsewhere/.git', tracked });
  assert.ok('error' in outside);
  assert.match((outside as { error: string }).error, /none of the projects this Mac follows \(karmasuite, other\)/);

  const nothing = proj.chooseBackupProject({ cwdCommonDir: null, tracked: {} });
  assert.ok('error' in nothing);
  assert.match((nothing as { error: string }).error, /follows no project/);
});

test('chooseBackupProject: --worktree picks the project holding the path (common dir, else a root or worktree)', () => {
  const viaCommon = proj.chooseBackupProject({ worktree: '/a/wt/KAR-1', cwdCommonDir: '/b/.git', tracked, deps });
  assert.ok(!('error' in viaCommon));
  if (!('error' in viaCommon)) assert.deepEqual([viaCommon.id, viaCommon.why], [A, 'the worktree']); // not the cwd's B

  // the path's repository is not readable (about to go): its root, or a worktree listed under a root
  const isRoot = proj.chooseBackupProject({ worktree: '/b', cwdCommonDir: null, tracked, deps: { ...deps, commonDirOf: () => null } });
  assert.ok(!('error' in isRoot));
  if (!('error' in isRoot)) assert.equal(isRoot.id, B);
  const listed = proj.chooseBackupProject({ worktree: '/elsewhere/b-wt', cwdCommonDir: null, tracked, deps: { ...deps, commonDirOf: () => null } });
  assert.ok(!('error' in listed));
  if (!('error' in listed)) assert.equal(listed.id, B);
});

test('chooseBackupProject: a --worktree in no followed project is refused (never the only project, never the cwd\'s); --project wins over it', () => {
  const lost = proj.chooseBackupProject({ worktree: '/nowhere/wt', cwdCommonDir: '/a/.git', tracked: one, deps });
  assert.ok('error' in lost);
  assert.match((lost as { error: string }).error, /worktree \/nowhere\/wt is in none of the projects this Mac follows \(karmasuite\)/);
  const named = proj.chooseBackupProject({ arg: A, worktree: '/nowhere/wt', cwdCommonDir: null, tracked: one, deps });
  assert.ok(!('error' in named));
  if (!('error' in named)) assert.deepEqual([named.id, named.why], [A, '--project']);
});

test('resolveBackupProject reads tracked.json from the data folder; the store is asked only for a project this Mac does not follow', async () => {
  const dir = join(SCRATCH, 'resolve-data');
  mkdirSync(dir, { recursive: true });
  const ctx = (id: string, name: string, root: string, commonDir: string) => ({ id, name, roots: [{ root, commonDir }], worktreePaths: [], backup: true, linear: false, remotes: [] });
  writeTracked(dir, [ctx(A, 'karmasuite', '/a', '/a/.git'), ctx(B, 'other', '/b', '/b/.git')]);
  let asked = 0;
  const getRows = async () => {
    asked++;
    return [{ id: 'third-proj', name: 'third' }];
  };
  const cwdDeps = { ...deps, commonDirOf: () => '/b/.git' };

  const here = await proj.resolveBackupProject({ dataDir: dir, getRows, deps: cwdDeps });
  assert.ok(!('error' in here));
  if (!('error' in here)) assert.equal(here.id, B);
  const named = await proj.resolveBackupProject({ dataDir: dir, arg: 'karmasuite', getRows, deps: cwdDeps });
  assert.ok(!('error' in named));
  assert.equal(asked, 0);
  const third = await proj.resolveBackupProject({ dataDir: dir, arg: 'third', getRows, deps: cwdDeps });
  assert.ok(!('error' in third));
  assert.equal(asked, 1);
  const down = await proj.resolveBackupProject({ dataDir: dir, arg: 'third', getRows: async () => { throw new Error('offline'); }, deps: cwdDeps });
  assert.ok('error' in down);
  const empty = await proj.resolveBackupProject({ dataDir: join(SCRATCH, 'no-such-data'), getRows, deps: cwdDeps });
  assert.ok('error' in empty);
});

test('flagValue: --flag v, --flag=v, absent, valueless', () => {
  assert.equal(proj.flagValue(['--unit', 'K', '--project', 'p'], '--project'), 'p');
  assert.equal(proj.flagValue(['--project=p2'], '--project'), 'p2');
  assert.equal(proj.flagValue(['--unit', 'K'], '--project'), undefined);
  assert.equal(proj.flagValue(['--project', '--json'], '--project'), undefined);
  assert.equal(proj.flagValue(['--project'], '--project'), undefined);
});

// ── review round 25 L13: restore by unit id, any case ───────────────────────

test('matchUnitId: the same text first, else the only one equal ignoring case; none or two is null', () => {
  assert.equal(archive.matchUnitId('KAR-123', ['KAR-123', 'kar-123']), 'KAR-123');
  assert.equal(archive.matchUnitId('kar-123', ['KAR-123', 'KAR-12']), 'KAR-123');
  assert.equal(archive.matchUnitId('kar-123', ['KAR-123', 'Kar-123']), null, 'two spellings: ambiguous');
  assert.equal(archive.matchUnitId('kar-9', ['KAR-123']), null);
});

test('bucketUnitId: the folder as typed, upper or lower case by one small listing each; else the project\'s folder matched ignoring case', async () => {
  const gcs = { bucket: 'b', prefix: 'ks' };
  const objects = [
    `${archive.unitPrefix(gcs, 'karmasuite-k3f9x2', 'KAR-123')}manifest.json`,
    `${archive.unitPrefix(gcs, 'karmasuite-k3f9x2', 'MiXed-7')}manifest.json`,
    `${archive.unitPrefix(gcs, 'other-aaaaaa', 'kar-5')}manifest.json`,
  ].map((name) => ({ name }));
  const asked: string[] = [];
  const list = async (_g: unknown, prefix: string) => {
    asked.push(prefix);
    return objects.filter((o) => o.name.startsWith(prefix));
  };
  assert.equal(await archive.bucketUnitId(gcs, 'karmasuite-k3f9x2', 'kar-123', list), 'KAR-123');
  assert.equal(asked.length, 2, 'as typed, then upper case');
  assert.equal(await archive.bucketUnitId(gcs, 'karmasuite-k3f9x2', 'mixed-7', list), 'MiXed-7', 'the folder listing, matched ignoring case');
  assert.equal(await archive.bucketUnitId(gcs, 'karmasuite-k3f9x2', 'kar-5', list), null, 'another project\'s folder is not this one\'s');
});
