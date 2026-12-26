// Codex's session files in the backup (lib/transcript-archive.ts): uploaded whole beside Claude
// Code's, matched by the folder in their first line, seen by the status, put back where Codex
// looks; and what an older keel-board sees of it. A throwaway HOME, a stand-in bucket
// (fixtures/fake-gcs.mjs) and the real zstd. Codex itself continuing a restored one is tested in
// keel (codex-test/codex-backup.test.mjs).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
// @ts-expect-error plain JavaScript, shared with keel's tests
import { fakeGcs } from './fixtures/fake-gcs.mjs';
import type { GcsConfig } from './archive-core.js';
import type { BackupStore, BackupUnitDoc } from './db/types.js';

const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-cxbackup-')));
const cloud = (await fakeGcs()) as { url: string; objects: Map<string, { data: Buffer; metadata?: Record<string, string> }>; close(): Promise<void> };
Object.assign(process.env, { HOME: T, CODEX_HOME: join(T, '.codex'), KEEL_BOARD_DATA: join(T, 'data'), KEEL_TIME_DIR: join(T, 'time'), KEEL_MEMORY_DIR: '', STORAGE_EMULATOR_HOST: cloud.url });
mkdirSync(join(T, 'data'));
after(async () => { await cloud.close(); rmSync(T, { recursive: true, force: true }); });
const { isUnitTail, reindexUnit, restoreUnit, sweep, unitStatuses } = await import('./transcript-archive.js');
const { loadArchiveIndex } = await import('./archive-index.js');
const { resolveBinary } = await import('./archive-core.js');

const P = 'demo-aaaaaa';
const gcs: GcsConfig = { bucket: 'b', prefix: 'kb' };
const zstdPath = resolveBinary('zstd')!;
const wt = join(T, 'wt');
mkdirSync(wt);
const target = { identifier: 'DEM-1', worktreePath: wt, transcriptDir: join(T, '.claude/projects/-wt'), workflowDir: null };
const lines: string[] = [];
const log = (m: string): void => void lines.push(m);
const units = new Map<string, BackupUnitDoc>();
const store = { getBackupUnits: async () => [...units.values()], upsertBackupUnit: async (_p: string, d: BackupUnitDoc) => void units.set(d.uid, d) } as unknown as BackupStore;
const back = () => sweep({ targets: [target], gcs, zstdPath, sinceMs: 0, log, store, projectId: P });
const restore = (extra = {}) => restoreUnit({ projectId: P, target, gcs, zstdPath, log, ...extra });
const status = async () => (await unitStatuses(null, gcs, store, P)).find((u) => u.identifier === 'DEM-1')!;

const DAY = '2026/12/23';
const name = (id: string): string => `rollout-2026-12-23T08-00-00-${id}.jsonl`;
const rel = (id: string): string => `codex/${DAY}/${name(id)}`;
const file = (id: string): string => join(T, '.codex/sessions', DAY, name(id));
function put(path: string, text: string, at = '2026-12-23T09:00:00.123Z'): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, new Date(at), new Date(at));
}
const session = (id: string, cwd: string, extra = {}): string =>
  `${JSON.stringify({ type: 'session_meta', payload: { id, cwd, timestamp: '2026-12-23T08:00:00Z', source: 'cli', ...extra } })}\n{"type":"anything","n":"é"}\n`;

test('a round trip: uploaded whole beside Claude Code\'s, nothing twice, missing once gone, put back byte for byte', async () => {
  put(join(target.transcriptDir, 'c1.jsonl'), '{"claude":1}\n');
  put(file('main'), session('main', wt));
  put(file('sub'), session('sub', '/elsewhere', { source: { subagent: { thread_spawn: { parent_thread_id: 'main' } } } }));
  put(file('other'), session('other', '/other/wt'));
  const text = readFileSync(file('main'), 'utf8');

  const first = await back();
  assert.deepEqual(first.units[0].errors, []);
  assert.deepEqual([...first.units[0].uploaded].sort(), ['c1.jsonl', rel('main'), rel('sub')].sort());
  assert.ok(cloud.objects.has(`kb/${P}/DEM-1/transcript/c1.jsonl.zst`));
  assert.ok(cloud.objects.has(`kb/${P}/DEM-1/${rel('main')}.zst`));
  assert.ok(![...cloud.objects.keys()].some((n) => n.includes('other')), 'another folder\'s is not this unit\'s');
  assert.ok(first.units[0].uploads.some((u) => u.path === rel('main') && u.kind === 'session'));

  const doc = [...units.values()][0];
  assert.deepEqual(Object.keys(doc.sessions), ['c1.jsonl'], 'an older keel-board finds only its own files there');
  assert.deepEqual(Object.keys(doc.codexSessions!).sort(), [rel('main'), rel('sub')].sort());
  const manifest = JSON.parse(cloud.objects.get(`kb/${P}/DEM-1/manifest.json`)!.data.toString('utf8'));
  assert.deepEqual(Object.keys(manifest.sessions), ['c1.jsonl']);
  assert.equal(Object.keys((await loadArchiveIndex(store, P)).units['DEM-1'].sessions).length, 3);
  assert.equal(Object.keys((await reindexUnit(P, 'DEM-1', target, gcs, log))!.sessions).length, 3);

  assert.equal((await back()).uploadedCount, 0, 'unchanged');
  let s = await status();
  assert.deepEqual([s.localSessions, s.cloudSessions, s.missingCount, s.pendingCount], [3, 3, 0, 0]);

  rmSync(file('main'));
  rmSync(file('sub'));
  s = await status();
  assert.deepEqual([s.missingCount, s.missingCodex], [2, 2]);
  assert.equal((await back()).uploadedCount, 0);
  assert.ok(cloud.objects.has(`kb/${P}/DEM-1/${rel('main')}.zst`), 'a local delete never reaches the bucket');

  assert.deepEqual((await restore({ dryRun: true })).restored.sort(), [rel('main'), rel('sub')].sort());
  assert.ok(!existsSync(file('main')));
  const r = await restore();
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.restored.sort(), [rel('main'), rel('sub')].sort());
  assert.deepEqual(r.keptLocal, ['c1.jsonl']);
  assert.equal(readFileSync(file('main'), 'utf8'), text);
  assert.equal((await back()).uploadedCount, 0, 'a restored file counts as backed up');
});

test('files on this Mac win: a grown one is kept and uploaded, an archived or compressed one is not put back a second time', async () => {
  put(file('main'), `${readFileSync(file('main'), 'utf8')}{"more":1}\n`, '2026-12-23T10:00:00Z');
  assert.equal((await status()).pendingCount, 1);
  assert.deepEqual((await restore()).restored, []);
  assert.match(readFileSync(file('main'), 'utf8'), /more/);
  assert.deepEqual((await back()).units[0].uploaded, [rel('main')]);

  const archived = join(T, '.codex/archived_sessions', name('main'));
  mkdirSync(dirname(archived), { recursive: true });
  renameSync(file('main'), archived);
  assert.equal((await status()).missingCount, 0);
  assert.equal((await back()).uploadedCount, 0, 'the same object, wherever Codex keeps the file');
  assert.deepEqual((await restore()).restored, []);
  assert.ok(!existsSync(file('main')));

  renameSync(file('sub'), `${file('sub')}.zst`);
  assert.equal((await status()).missingCount, 0);
  assert.deepEqual((await restore()).restored, []);
  assert.equal((await back()).uploadedCount, 0);
  renameSync(`${file('sub')}.zst`, file('sub'));
  renameSync(archived, file('main'));
});

test('a session restored from a Mac with other paths is backed up again when it goes on', async () => {
  const moved = join(T, 'other-home/wt');
  mkdirSync(moved, { recursive: true });
  const there = { ...target, worktreePath: moved };
  put(file('main'), `${readFileSync(file('main'), 'utf8')}{"onB":1}\n`, '2026-12-23T11:00:00Z');
  const r = await sweep({ targets: [there], gcs, zstdPath, sinceMs: 0, log, store, projectId: P });
  assert.deepEqual(r.units[0].uploaded, [rel('main')]);
});

test('the daily run takes Codex sessions it never uploaded, however old; a known one only when it changed lately', async () => {
  const old = { identifier: 'DEM-3', worktreePath: join(T, 'wt3'), transcriptDir: join(T, '.claude/projects/-wt3'), workflowDir: null };
  put(file('three'), session('three', old.worktreePath), '2026-12-01T09:00:00Z');
  const daily = () => sweep({ targets: [old], gcs, zstdPath, sinceMs: Date.parse('2026-12-22T09:00:00Z'), log, store, projectId: P });
  assert.deepEqual((await daily()).units[0].uploaded, [rel('three')]);
  assert.equal((await daily()).uploadedCount, 0);
});

test('no Codex on this Mac: nothing of it is missing, and a restore leaves it in the bucket', async () => {
  renameSync(join(T, '.codex'), join(T, 'codex-away'));
  try {
    assert.equal((await status()).missingCount, 0);
    lines.length = 0;
    const r = await restore();
    assert.deepEqual([r.restored, r.errors], [[], []]);
    assert.ok(lines.some((l) => /2 Codex session file\(s\) left in the bucket/.test(l)));
    assert.ok(!existsSync(join(T, '.codex')));
  } finally {
    renameSync(join(T, 'codex-away'), join(T, '.codex'));
  }
});

test('a Codex-only ticket whose worktree and index are gone still says where it belongs; odd names in the bucket are never written', async () => {
  const only = { identifier: 'DEM-2', worktreePath: join(T, 'wt2'), transcriptDir: join(T, '.claude/projects/-wt2'), workflowDir: null };
  put(file('two'), session('two', only.worktreePath));
  await sweep({ targets: [only], gcs, zstdPath, sinceMs: 0, log, store, projectId: P });
  units.clear();
  const s = (await unitStatuses(null, gcs, store, P)).find((u) => u.identifier === 'DEM-2')!;
  assert.equal(s.worktreePath, only.worktreePath);
  assert.equal(s.missingCount, 0);
  const o = cloud.objects.get(`kb/${P}/DEM-2/${rel('two')}.zst`)!;
  cloud.objects.set(`kb/${P}/DEM-2/codex/../../../evil.jsonl.zst`, o);
  rmSync(file('two'));
  assert.deepEqual((await restoreUnit({ projectId: P, target: only, gcs, zstdPath, log })).restored, [rel('two')]);
  assert.equal(Math.floor(statSync(file('two')).mtimeMs), Date.parse('2026-12-23T09:00:00.123Z'));
  assert.equal(isUnitTail(`${rel('two')}.zst`), true);
  for (const t of ['codex/x.jsonl.zst', 'codex/2026/12/23/../../a.jsonl.zst', `${rel('two')}`]) assert.equal(isUnitTail(t), false, t);
});
