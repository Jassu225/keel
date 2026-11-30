// lib/person-recount.test.ts — docs/ks-flow-links-spec.md section 37, M2 (no timed recount) and
// L6 (only person-level outbox entries count). Nothing here touches a real store or the network.
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Outbox, isPersonPath, type DocStore, type StoreOp } from './db/outbox.js';
import { RECOUNT_RETRY_MAX_MS, RECOUNT_RETRY_MIN_MS, Recounter } from './person-recount.js';

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ksflow-recount-'));
  dirs.push(d);
  return d;
};

/** A timer the test drives: nothing is scheduled but what it is asked for. */
function fakeTimers(): { setTimer: (fn: () => void, ms: number) => unknown; clearTimer: (h: unknown) => void; planned: Array<{ ms: number; fn: () => void; live: boolean }>; fire: () => void } {
  const planned: Array<{ ms: number; fn: () => void; live: boolean }> = [];
  return {
    planned,
    setTimer: (fn, ms) => {
      const t = { ms, fn, live: true };
      planned.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { live: boolean }).live = false;
    },
    fire: () => {
      const t = planned.filter((x) => x.live).pop();
      assert.ok(t, 'a timer is planned');
      t.live = false;
      t.fn();
    },
  };
}
const settle = (): Promise<void> => new Promise((r) => setImmediate(r));

test('37 M2: a count that works schedules nothing: no timer, no retry (a recount is asked for, never scheduled)', async () => {
  const t = fakeTimers();
  let counts = 0;
  const r = new Recounter({ count: async () => (counts++, true), ...t });
  await r.request();
  await r.request();
  assert.equal(counts, 2, 'each request counts');
  assert.deepEqual(t.planned, [], 'no timer was set');
  assert.equal(r.retryIn(), null);
});

test('37 M2: each trigger counts: a request while a count runs makes it run once more afterwards, however many come (one more count, after the write the request was for)', async () => {
  const t = fakeTimers();
  const log: string[] = [];
  let release!: () => void;
  let first = true;
  let started = 0;
  const r = new Recounter({
    count: async () => {
      const n = ++started;
      log.push(`start ${n}`);
      if (first) {
        first = false;
        await new Promise<void>((res) => (release = res));
      }
      log.push(`end ${n}`);
      return true;
    },
    ...t,
  });
  const a = r.request();
  await settle();
  const b = r.request();
  const c = r.request();
  const d = r.request();
  assert.deepEqual(log, ['start 1'], 'one count at a time');
  release();
  await Promise.all([a, b, c, d]);
  assert.deepEqual(log, ['start 1', 'end 1', 'start 2', 'end 2'], 'three requests in the meantime make one more count');
  assert.deepEqual(t.planned, []);
});

test('37 M2: a failed count is retried after 1 minute, then 2, 4, 8, 15, 15 (a retry, not a schedule); the first one that works stops the retries and resets the wait; a throw is a failure', async () => {
  const t = fakeTimers();
  let works = false;
  let throws = false;
  let counts = 0;
  const r = new Recounter({
    count: async () => {
      counts++;
      if (throws) throw new Error('boom');
      return works;
    },
    ...t,
  });
  await r.request();
  assert.deepEqual(t.planned.map((p) => p.ms), [60_000]);
  assert.equal(r.retryIn(), 60_000);
  const seen = [60_000];
  throws = true;
  for (let i = 0; i < 5; i++) {
    t.fire();
    await settle();
    seen.push(t.planned[t.planned.length - 1].ms);
  }
  assert.deepEqual(seen, [60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
  assert.equal(RECOUNT_RETRY_MIN_MS, 60_000);
  assert.equal(RECOUNT_RETRY_MAX_MS, 15 * 60_000);
  assert.equal(counts, 6);
  // It works at last: no further timer, and a later failure starts again at one minute.
  throws = false;
  works = true;
  t.fire();
  await settle();
  assert.equal(r.retryIn(), null);
  assert.equal(t.planned.filter((p) => p.live).length, 0, 'nothing planned');
  works = false;
  await r.request();
  assert.equal(t.planned[t.planned.length - 1].ms, 60_000, 'the wait starts again');
});

test('37 M2: a request made while a retry is planned counts at once and replaces the planned retry (never two)', async () => {
  const t = fakeTimers();
  let works = false;
  const r = new Recounter({ count: async () => works, ...t });
  await r.request();
  assert.equal(t.planned.filter((p) => p.live).length, 1);
  works = true;
  await r.request();
  assert.equal(t.planned.filter((p) => p.live).length, 0, 'the success cancelled the planned retry');
  assert.equal(r.retryIn(), null);
});

test('37 M2: stop forgets a planned retry', async () => {
  const t = fakeTimers();
  const r = new Recounter({ count: async () => false, ...t });
  await r.request();
  r.stop();
  assert.equal(t.planned.filter((p) => p.live).length, 0);
});

// ── the triggers the daemon wires (source checks: the daemon starts a process and cannot run here) ────

test('37 M2: the daemon has no timed recount: RECOUNT_EVERY_MS and recountDue are gone, the personHand tick does not count, and a failed first count is not retried by the heartbeat', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const daemon = readFileSync(join(here, '..', 'daemon.ts'), 'utf8');
  const pull = readFileSync(join(here, 'person-pull.ts'), 'utf8');
  assert.doesNotMatch(daemon, /recountDue|RECOUNT_EVERY_MS|personCountOkAt|personCountFailedAt/);
  assert.doesNotMatch(pull, /RECOUNT_EVERY_MS|recountDue/);
  const tick = daemon.slice(daemon.indexOf('async function personHandTick'), daemon.indexOf('async function personHandTick') + 700);
  assert.doesNotMatch(tick, /countPersonRows/);
  // PocketBase keeps its heartbeat count; Firestore never counts at the heartbeat.
  assert.match(daemon, /if \(cfg\.dbProvider === 'pocketbase'\) await countPersonRows\(\);/);
  // Every count goes through the one recounter (the backoff); nothing else schedules it.
  assert.match(daemon, /const recounter = new Recounter\(\{ count: countPersonRowsOnce \}\);/);
  assert.equal((daemon.match(/recounter\.request\(\)/g) ?? []).length, 1);
});

test('37 M2: the daemon recounts after the door’s writes, the auto-unpause and an outbox flush that wrote a person-level path', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const daemon = readFileSync(join(here, '..', 'daemon.ts'), 'utf8');
  // The door's person.write (and the waiting notes applied as the master) write through countedPersonDeps.personWrite.
  assert.match(daemon, /const countedPersonDeps: typeof personDeps = \{\s+\.\.\.personDeps,\s+async personWrite\(coll, op, id, doc\) \{\s+await personDeps\.personWrite\(coll, op, id, doc\);\s+personRowsChanged\(\);/);
  assert.match(daemon, /\.\.\.countedPersonDeps,/);
  assert.match(daemon, /apply: \(args\) => applyPersonWrite\(countedPersonDeps, args\)/);
  // The auto-unpause, when its tombstone was written.
  assert.match(daemon, /if \(r === 'written'\) personRowsChanged\(\);/);
  // The outbox's flush.
  assert.match(daemon, /outbox\?\.\(\)\?\.onPersonFlushed\(personRowsChanged\);/);
  // Start: the first count is asked for after the record is seeded, and only then do writes and flushes ask again.
  assert.match(daemon, /personRecountReady = true;\s+await countPersonRows\(\);/);
  assert.match(daemon, /function personRowsChanged\(\): void \{\s+if \(personRecountReady\) void countPersonRows\(\);/);
  // The pulls and take-overs recount where they end (onPulled, the take-over's end).
  assert.match(daemon, /onPulled: \(\) => \{\s+schedulePersonPublish\(\);\s+void countPersonRows\(\);/);
  assert.match(daemon, /if \(wasTaking && !taking\) void countPersonRows\(\);/);
});

// ── the outbox reports a flush that wrote a person-level path ────────────────────────────────────────

class FakeStore implements DocStore {
  online = false;
  docs = new Map<string, unknown>();
  async apply(ops: StoreOp[]): Promise<void> {
    if (!this.online) throw Object.assign(new Error('14 UNAVAILABLE: No connection established'), { code: 14 });
    for (const o of ops) this.docs.set(o.path, o.data);
  }
}
const PART = 'ksFlowDevices/dev-a';
const set = (path: string): StoreOp => ({ op: 'set', path, data: { uid: path } });

test('37 M2/L6: isPersonPath: a person-level document at any depth (the part’s or 0.9’s flat one); nothing else', () => {
  assert.equal(isPersonPath(`${PART}/reminders/r1`), true);
  assert.equal(isPersonPath(`${PART}/briefingItems/i1`), true);
  assert.equal(isPersonPath(`${PART}/briefingRuns/b1`), true);
  assert.equal(isPersonPath(`${PART}/dailyLogs/2026-11-30`), true);
  assert.equal(isPersonPath('reminders/r1'), true);
  assert.equal(isPersonPath(`${PART}/sessions/s1`), false);
  assert.equal(isPersonPath(`${PART}/workUnits/KAR-1`), false);
  assert.equal(isPersonPath(`${PART}/meta/settings`), false);
  assert.equal(isPersonPath(`${PART}/reminders`), false, 'a collection is not a document');
  assert.equal(isPersonPath('workUnits/reminders'), false, 'a document named like a collection');
});

test('37 M2: an outbox flush that wrote a person-level path says so (FlushResult.person) and calls the person handler once; one that wrote only sessions and cards does not', async () => {
  const store = new FakeStore();
  const ob = new Outbox(join(tmp(), 'outbox'), store, { log: () => {}, settleMs: 0, timeoutMs: 50 });
  let called = 0;
  ob.onPersonFlushed(() => called++);
  await ob.write([set(`${PART}/sessions/s1`)]);
  await ob.write([set(`${PART}/workUnits/KAR-1`)]);
  store.online = true;
  const plain = await ob.flush();
  assert.equal(plain.applied, 2);
  assert.equal(plain.person, undefined);
  assert.equal(called, 0, 'nothing person-level was written');
  store.online = false;
  await ob.write([set(`${PART}/sessions/s2`)]);
  await ob.write([set(`${PART}/reminders/r1`)]);
  await ob.write([set(`${PART}/briefingItems/i1`)]);
  store.online = true;
  const r = await ob.flush();
  assert.equal(r.applied, 3);
  assert.equal(r.person, true);
  assert.equal(called, 1, 'one call per flush');
  // Offline again: nothing applied, nothing said.
  store.online = false;
  await ob.write([set(`${PART}/reminders/r2`)]);
  const off = await ob.flush();
  assert.equal(off.offline, true);
  assert.equal(called, 1);
});

test('37 L6: pendingPerson counts only the waiting entries for person-level documents', async () => {
  const store = new FakeStore();
  const ob = new Outbox(join(tmp(), 'outbox'), store, { log: () => {}, settleMs: 0, timeoutMs: 50 });
  await ob.write([set(`${PART}/sessions/s1`)]);
  await ob.write([set(`${PART}/workUnits/KAR-1`)]);
  assert.deepEqual([ob.pending(), ob.pendingPerson()], [2, 0]);
  await ob.write([set(`${PART}/reminders/r1`)]);
  assert.deepEqual([ob.pending(), ob.pendingPerson()], [3, 1]);
});
