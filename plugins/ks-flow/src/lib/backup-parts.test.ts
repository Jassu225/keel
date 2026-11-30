// The backup index with two devices in one database, each in its own part
// (docs/ks-flow-links-spec.md section 12, part 2a, findings 1 and 2; section
// 13). The data and config folders are temp folders, set before the backup
// modules load (they resolve the data folder when loaded): nothing here reads
// or writes a real one, and the bucket is a fake.
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'ksf-bparts-'));
process.env.KS_FLOW_DATA = join(root, 'data');
process.env.KS_CONFIG_DIR = join(root, 'config');
process.env.KS_DEVICE_ID = 'dev-a';
after(() => rmSync(root, { recursive: true, force: true }));

const { MemoryDocDb } = await import('./db/docdb.js');
const { createMemoryProvider } = await import('./db/providers/memory.js');
const { devicePrefix, DEFAULT_FIRESTORE_ROOT } = await import('./db/rooted.js');
const { loadArchiveIndex, saveUnit } = await import('./archive-index.js');
const { reindexAll } = await import('./transcript-archive.js');

const P = 'proj';
const A = 'dev-a';
const B = 'dev-b';
const T = (n: number): string => new Date(Date.UTC(2026, 10, 29, 12, 0, n)).toISOString();

function parts() {
  const db = new MemoryDocDb();
  return {
    db,
    a: createMemoryProvider({ db, prefix: devicePrefix(DEFAULT_FIRESTORE_ROOT, A) }).backups(),
    b: createMemoryProvider({ db, prefix: devicePrefix(DEFAULT_FIRESTORE_ROOT, B) }).backups(),
  };
}

const session = (size: number) => ({ size, mtimeMs: size, object: `gs://b/main/${size}`, uploadedAt: T(size) });

test('the backup index: two devices with the same unit id each keep their own row across sweeps (finding 1)', async () => {
  const { db, a, b } = parts();
  // One sweep on each Mac: load the index (own part), upload, save the unit's entry.
  const sweep = async (store: typeof a, self: string, size: number): Promise<void> => {
    const idx = await loadArchiveIndex(store, P, self);
    const prev = idx.units.main?.sessions ?? {};
    await saveUnit(store, P, { deviceId: self, identifier: 'main', worktreePath: `/${self}/main`, transcriptDir: 't', sessions: { ...prev, [`s${size}.jsonl`]: session(size) }, workflow: null, lastArchivedAt: T(size) });
  };
  await sweep(a, A, 1);
  await sweep(b, B, 2);
  await sweep(a, A, 3);
  await sweep(b, B, 4);
  const ia = await loadArchiveIndex(a, P, A);
  const ib = await loadArchiveIndex(b, P, B);
  assert.deepEqual(Object.keys(ia.units.main.sessions).sort(), ['s1.jsonl', 's3.jsonl'], 'A’s row holds what A uploaded, nothing lost');
  assert.deepEqual(Object.keys(ib.units.main.sessions).sort(), ['s2.jsonl', 's4.jsonl']);
  assert.equal(ia.units.main.deviceId, A);
  assert.equal(ib.units.main.deviceId, B);
  assert.equal([...db.docs.keys()].filter((k) => k.endsWith('/backupUnits/main')).length, 2, 'one row per part');
});

test('backup --reindex: rows only for units this device owns or that no linked device owns; the other device’s are left alone (finding 2)', async () => {
  const { a, b } = parts();
  // B's own index: its live unit and the shared main checkout's name.
  await saveUnit(b, P, { deviceId: B, identifier: 'KAR-2', worktreePath: '/b/KAR-2', transcriptDir: 't', sessions: { 'x.jsonl': session(9) }, workflow: null, lastArchivedAt: T(9) });
  await saveUnit(b, P, { deviceId: B, identifier: 'main', worktreePath: '/b/main', transcriptDir: 't', sessions: {}, workflow: null, lastArchivedAt: T(9) });
  const bBefore = JSON.stringify(await b.getBackupUnits(P));
  const bucket = ['KAR-1', 'KAR-2', 'KAR-3', 'main'];
  const res = await reindexAll(
    null,
    { bucket: 'b', prefix: '' } as never,
    () => {},
    a,
    P,
    { self: A, devices: [{ deviceId: B, worktreePaths: ['/b/KAR-2'] }] },
    {
      bucketUnits: async () => bucket,
      reindexUnit: async (id: string) => ({ identifier: id, worktreePath: id === 'KAR-2' ? '/b/KAR-2' : `/gone/${id}`, transcriptDir: 't', sessions: {}, workflow: null, lastArchivedAt: T(1) }),
    } as never,
  );
  assert.deepEqual(res, { recovered: 3, skipped: 0, others: 1 });
  const mine = await a.getBackupUnits(P);
  assert.deepEqual(mine.map((u) => u.identifier).sort(), ['KAR-1', 'KAR-3', 'main']);
  assert.ok(mine.every((u) => u.deviceId === A), 'written into this device’s part, as its own');
  assert.equal(JSON.stringify(await b.getBackupUnits(P)), bBefore, 'B’s rows untouched, its owner kept');
});
