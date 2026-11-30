// The first-start copy's write gate (lib/copy-gate.ts): while the daemon says
// `copying`, every process of this device but the daemon holds its writes into
// the part; the daemon's own (the copy, the mark) and the flat layout are not
// held. Throwaway data folders only.
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { COPY_BLOCK, PORT_DOC, STORE_COPY_FILE, allowCopyWrites, copyBlock, copyHold, forgetPortReads, readCopyState, writeCopyState } from './copy-gate.js';
import { MemoryDocDb } from './db/docdb.js';
import { Outbox, type DocStore } from './db/outbox.js';
import { createMemoryProvider } from './db/providers/memory.js';
import { gatedProvider } from './copy-gate.js';
import { storeWriteBlock, writeVersionStatus, type VersionStatus } from './versioning.js';

const made: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ksf-gate-'));
  made.push(d);
  return d;
};
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
afterEach(() => {
  allowCopyWrites(false);
  forgetPortReads();
});

test('no file: nothing is copying (PocketBase never has one); copying holds; done lets go', () => {
  const dir = tmp();
  assert.equal(copyBlock(dir), null);
  assert.equal(readCopyState(dir), null);
  writeCopyState(dir, 'copying', 'the store does not answer');
  assert.equal(copyBlock(dir), COPY_BLOCK);
  assert.equal(readCopyState(dir)?.reason, 'the store does not answer');
  writeCopyState(dir, 'done');
  assert.equal(copyBlock(dir), null);
  assert.equal(readCopyState(dir)?.state, 'done');
  // A file that is not whole is no block.
  writeCopyState(dir, 'copying');
  assert.equal(copyBlock(dir), COPY_BLOCK);
  rmSync(join(dir, STORE_COPY_FILE));
  assert.equal(copyBlock(dir), null);
});

test('the sentence a person reads', () => {
  assert.equal(COPY_BLOCK, "ks-flow is copying its data into this Mac's own part of the store. Try again in a minute. If this stays, start ks-flow (ks-flow start).");
});

test('the daemon is not held by its own gate (the copy and the mark are its writes)', () => {
  const dir = tmp();
  writeCopyState(dir, 'copying');
  assert.equal(copyBlock(dir), COPY_BLOCK);
  allowCopyWrites(true);
  assert.equal(copyBlock(dir), null);
  allowCopyWrites(false);
  assert.equal(copyBlock(dir), COPY_BLOCK);
});

const PART = 'ksFlowDevices/dev-a';

/** A probe that counts its reads. */
function probe(answer: boolean | 'throws'): { read: () => Promise<boolean>; reads: () => number } {
  let n = 0;
  return {
    read: async () => {
      n++;
      if (answer === 'throws') throw new Error('the store does not answer');
      return answer;
    },
    reads: () => n,
  };
}

test('copyHold on a part: done opens, copying holds without a read, the flat layout is never held', async () => {
  const dir = tmp();
  const pr = probe(false);
  writeCopyState(dir, 'copying');
  assert.equal(await copyHold(dir, { prefix: PART, probe: pr.read }), COPY_BLOCK);
  writeCopyState(dir, 'done');
  assert.equal(await copyHold(dir, { prefix: PART, probe: pr.read }), null);
  writeCopyState(dir, 'copying');
  assert.equal(await copyHold(dir, { prefix: '', probe: pr.read }), null);
  assert.equal(pr.reads(), 0, 'the file decided every time');
});

test('copyHold with no file: no meta/port holds, meta/port there opens after exactly one read (and stays open)', async () => {
  const dir = tmp();
  const missing = probe(false);
  assert.equal(await copyHold(dir, { prefix: PART, probe: missing.read }), COPY_BLOCK);
  assert.equal(missing.reads(), 1);
  // A miss is not read again at every write.
  assert.equal(await copyHold(dir, { prefix: PART, probe: missing.read }), COPY_BLOCK);
  assert.equal(missing.reads(), 1);
  // Later it is looked at again (the daemon may have finished).
  const later = probe(true);
  const t0 = Date.now() + 60_000;
  assert.equal(await copyHold(dir, { prefix: PART, probe: later.read, now: () => t0 }), null);
  for (let i = 0; i < 5; i++) assert.equal(await copyHold(dir, { prefix: PART, probe: later.read, now: () => t0 + i }), null);
  assert.equal(later.reads(), 1, 'remembered for the life of the process');
});

test('copyHold with no file: a part that cannot be read is held; the daemon is never held', async () => {
  const dir = tmp();
  assert.equal(await copyHold(dir, { prefix: PART, probe: probe('throws').read }), COPY_BLOCK);
  allowCopyWrites(true);
  const pr = probe(false);
  assert.equal(await copyHold(dir, { prefix: PART, probe: pr.read }), null);
  assert.equal(pr.reads(), 0);
});

test('PocketBase is unchanged: no file is open, copying holds (gatedProvider)', async () => {
  const dir = tmp();
  const p = gatedProvider(createMemoryProvider(), () => copyBlock(dir));
  await p.writer().upsertReminder('proj', { uid: 'r1', projectId: 'proj', kind: 'note', createdAt: 'x' } as never);
  writeCopyState(dir, 'copying');
  await assert.rejects(p.writer().upsertReminder('proj', { uid: 'r2', projectId: 'proj', kind: 'note', createdAt: 'x' } as never), /not written \(ks-flow is copying its data/);
  assert.equal((await p.writer().getReminders('proj')).length, 1, 'reads still go through');
});

test('an outbox with the copy gate THROWS a CLI’s write while copying, never drops or queues it; the copy done, it is taken', async () => {
  const dir = tmp();
  const db = new MemoryDocDb();
  const store: DocStore = { apply: (ops) => db.write(ops) };
  const ob = new Outbox(join(dir, 'outbox'), store, { held: () => copyHold(dir, { prefix: PART, probe: async () => (await db.get(`${PART}/${PORT_DOC}`)) !== null }), log: () => {} });
  const op = { op: 'set' as const, path: `${PART}/backupUnits/u1`, data: { uid: 'u1' } };
  // No file and no meta/port: held.
  await assert.rejects(ob.write([op]), /not written \(ks-flow is copying its data into this Mac's own part of the store\. Try again in a minute\. If this stays, start ks-flow \(ks-flow start\)\.\)/);
  writeCopyState(dir, 'copying');
  await assert.rejects(ob.write([op]), /not written \(ks-flow is copying/);
  assert.equal(ob.dropped, 0, 'not dropped: the caller must know');
  assert.equal(await db.get(`${PART}/backupUnits/u1`), null, 'nothing reached the part');
  assert.equal(ob.pending(), 0, 'and nothing was queued to be sent later behind the copy’s back');
  writeCopyState(dir, 'done');
  assert.equal(await ob.copyHold(), null);
  await ob.write([op]);
  assert.deepEqual(await db.get(`${PART}/backupUnits/u1`), { uid: 'u1' });
});

test('with no file and meta/port in the part, the outbox opens after exactly one read', async () => {
  const dir = tmp();
  const db = new MemoryDocDb();
  await db.write([{ op: 'set', path: `${PART}/${PORT_DOC}`, data: { from: 'flat' } }]);
  let reads = 0;
  const ob = new Outbox(join(dir, 'outbox'), { apply: (ops) => db.write(ops) }, {
    held: () =>
      copyHold(dir, {
        prefix: PART,
        probe: async () => {
          reads++;
          return (await db.get(`${PART}/${PORT_DOC}`)) !== null;
        },
      }),
    log: () => {},
  });
  for (let i = 0; i < 3; i++) await ob.write([{ op: 'set', path: `${PART}/backupUnits/u${i}`, data: { uid: `u${i}` } }]);
  assert.equal(reads, 1);
  assert.deepEqual(await db.get(`${PART}/backupUnits/u2`), { uid: 'u2' });
});

test('behind on the data format still drops (the daemon’s old path, kept): a write is neither thrown nor queued', async () => {
  const dir = tmp();
  const db = new MemoryDocDb();
  const ob = new Outbox(join(dir, 'outbox'), { apply: (ops) => db.write(ops) }, { blocked: () => storeWriteBlock(dir), log: () => {} });
  writeVersionStatus(dir, { readOnly: true, schemaVersion: 1, storeSchemaVersion: 2 } as unknown as VersionStatus);
  await ob.write([{ op: 'set', path: `${PART}/x/1`, data: { uid: '1' } }]);
  assert.equal(ob.dropped, 1);
  assert.equal(ob.pending(), 0);
});

test('gatedProvider: a read that calls a helper of its store (this.first) is not held; a write is', async () => {
  const dir = tmp();
  class Briefing {
    private first(): string {
      return 'row';
    }
    async getDailyLog(): Promise<string> {
      return this.first();
    }
    async upsertDailyLog(): Promise<string> {
      return this.first();
    }
  }
  const base = createMemoryProvider();
  const p = gatedProvider({ ...base, briefing: () => new Briefing() as never }, () => copyBlock(dir));
  writeCopyState(dir, 'copying');
  assert.equal(await (p.briefing() as unknown as Briefing).getDailyLog(), 'row');
  await assert.rejects((p.briefing() as unknown as Briefing).upsertDailyLog(), /not written/);
  writeCopyState(dir, 'done');
  assert.equal(await (p.briefing() as unknown as Briefing).upsertDailyLog(), 'row');
});
