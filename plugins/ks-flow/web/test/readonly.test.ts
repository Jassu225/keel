// The board's write gate (lib/readonly.ts): behind on the data format, or the
// daemon still copying this device's data into its part of the store
// (src/lib/copy-gate.ts, the daemon's own code loaded by path as the other
// cross-checks do).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COPY_BLOCK, copyHoldFor, forgetPartReads, readOnlyReason, readOnlyResponse, copying } from '@/lib/readonly';
import { tempDataDir, writeJson, writeRaw } from './helpers';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

test('the board answers 409 with the copy sentence while store-copy.json says copying, and goes on when it says done or is not there', async () => {
  const t = tempDataDir();
  const prev = process.env.KS_FLOW_DATA;
  process.env.KS_FLOW_DATA = t.dir;
  try {
    assert.equal(readOnlyReason(t.dir), null);
    assert.equal(await readOnlyResponse(), null);
    writeJson(join(t.dir, 'store-copy.json'), { v: 1, state: 'copying', reason: null, updatedAt: new Date().toISOString() });
    assert.equal(copying(t.dir), true);
    assert.equal(readOnlyReason(t.dir), "ks-flow is copying its data into this Mac's own part of the store. Try again in a minute. If this stays, start ks-flow (ks-flow start).");
    const res = await readOnlyResponse();
    assert.equal(res?.status, 409);
    assert.deepEqual(await res?.json(), { error: COPY_BLOCK, readOnly: true, copying: true });
    writeJson(join(t.dir, 'store-copy.json'), { v: 1, state: 'done', updatedAt: new Date().toISOString() });
    assert.equal(readOnlyReason(t.dir), null);
    writeRaw(join(t.dir, 'store-copy.json'), '{"v":1,"sta');
    assert.equal(readOnlyReason(t.dir), null, 'a half file is no block');
    // Behind on the data format comes first, with its own sentence.
    writeJson(join(t.dir, 'store-copy.json'), { v: 1, state: 'copying', updatedAt: '' });
    writeJson(join(t.dir, 'version-status.json'), { readOnly: true, schemaVersion: 1, storeSchemaVersion: 2 });
    assert.match(readOnlyReason(t.dir) ?? '', /behind on the data format/);
  } finally {
    if (prev === undefined) delete process.env.KS_FLOW_DATA;
    else process.env.KS_FLOW_DATA = prev;
    t.done();
  }
});

test('the board’s file name and sentence are the daemon’s', async () => {
  const gate = (await import(pathToFileURL(join(process.cwd(), '..', 'src', 'lib', 'copy-gate.ts')).href)) as { STORE_COPY_FILE: string; COPY_BLOCK: string };
  const web = await import('@/lib/readonly');
  assert.equal(web.STORE_COPY_FILE, gate.STORE_COPY_FILE);
  assert.equal(web.COPY_BLOCK, gate.COPY_BLOCK);
});

test('a Firestore part with no store-copy.json: held until its meta/port is read once, then open for the life of the process; PocketBase never asks', async () => {
  const t = tempDataDir();
  forgetPartReads();
  let reads = 0;
  const probe = (answer: boolean | 'throws') => async (): Promise<boolean> => {
    reads++;
    if (answer === 'throws') throw new Error('the store does not answer');
    return answer;
  };
  try {
    // PocketBase: no file is open, and nothing is read.
    assert.equal(await copyHoldFor({ dataDir: t.dir, firestore: false, probe: probe(false) }), null);
    assert.equal(reads, 0);
    // Firestore, no file, no meta/port: held; one read, not one per write.
    assert.equal(await copyHoldFor({ dataDir: t.dir, firestore: true, probe: probe(false) }), COPY_BLOCK);
    assert.equal(await copyHoldFor({ dataDir: t.dir, firestore: true, probe: probe(false) }), COPY_BLOCK);
    assert.equal(reads, 1);
    // Unreadable: held. (Later than the recheck delay, so it is read again.)
    const later = Date.now() + 60_000;
    assert.equal(await copyHoldFor({ dataDir: t.dir, firestore: true, probe: probe('throws'), now: () => later }), COPY_BLOCK);
    assert.equal(reads, 2);
    // meta/port there: open after one read, and remembered.
    const later2 = later + 60_000;
    assert.equal(await copyHoldFor({ dataDir: t.dir, firestore: true, probe: probe(true), now: () => later2 }), null);
    for (let i = 0; i < 4; i++) assert.equal(await copyHoldFor({ dataDir: t.dir, firestore: true, probe: probe(false) }), null);
    assert.equal(reads, 3);
    // The file decides when there is one: copying holds without a read, done opens without a read.
    forgetPartReads();
    writeJson(join(t.dir, 'store-copy.json'), { v: 1, state: 'copying', updatedAt: '' });
    assert.equal(await copyHoldFor({ dataDir: t.dir, firestore: true, probe: probe(true) }), COPY_BLOCK);
    writeJson(join(t.dir, 'store-copy.json'), { v: 1, state: 'done', updatedAt: '' });
    assert.equal(await copyHoldFor({ dataDir: t.dir, firestore: true, probe: probe(false) }), null);
    assert.equal(reads, 3);
  } finally {
    forgetPartReads();
    t.done();
  }
});
