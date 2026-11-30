// docs/ks-flow-links-spec.md section 34, D and the lows (slice L): a non-master daemon lays its own
// queued person writes over the master's copy before it fires or notifies (`overlayQueued`), the master's
// auto-unpause reads the row again just before it writes, PocketBase's
// `deleteReminder` reports failures, and the daemon passes its store outbox to `personAccess`.
// The daemon itself is not importable in a test: its wiring is read from its source, and its firing
// decisions are run here over the same functions and filters it uses, with a real queue folder.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { owedNotices } from './briefing/notices.js';
import type { Config } from './config.js';
import { createMemoryProvider } from './db/providers/memory.js';
import { createPocketbaseProvider } from './db/providers/pocketbase.js';
import type { BriefingItemDoc, ReminderDoc, SessionWriter } from './db/types.js';
import { AwayQueue } from './peer/away-queue.js';
import { cleanTmp, tmpDir } from './peer/peer-kit.test.js';
import { overlayQueued, reminderTombstone, tombstoneIfStill } from './person-rows.js';
import { shouldFire } from './reminders-fired.js';

after(cleanTmp);

const P = 'proj';
const MASTER = 'dev-master';
const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const DAY = 86_400_000;
const at = (min: number): string => new Date(NOW + min * 60_000).toISOString();

const note = (uid: string, over: Partial<ReminderDoc> = {}): ReminderDoc => ({ uid, projectId: P, kind: 'note', text: `note ${uid}`, dueAt: at(-60), createdAt: at(-600), updatedAt: at(-300), ...over }) as ReminderDoc;
const pause = (sid: string, over: Partial<ReminderDoc> = {}): ReminderDoc => ({ uid: `pause:${sid}`, projectId: P, kind: 'pause', sessionId: sid, unitId: `KAR-${sid}`, pausedAt: at(-30), createdAt: at(-30), updatedAt: at(-30), ...over }) as ReminderDoc;

// ── the overlay ───────────────────────────────────────────────────────────────

/** The overlay at the test's clock. */
const ov: typeof overlayQueued = (d, q, c) => overlayQueued(d, q, c, 'uid', NOW);

const call = (op: 'set' | 'patch' | 'delete', coll: string, id: string, rest: Record<string, unknown> = {}): { op: string; args: Record<string, unknown> } => ({ op: 'person.write', args: { coll, op, id, ...rest } });

test('D: overlayQueued lays queued set, patch and delete over the master’s copy in queue order; a patch for no row does nothing; a null dueAt clears it; tombstones are gone', () => {
  const docs = [note('a'), note('b'), note('c'), note('gone', { deletedAt: at(-1) })];
  const out = ov(
    docs,
    [
      call('delete', 'reminders', 'a', { updatedAt: at(1) }),
      call('patch', 'reminders', 'b', { doc: { done: true, updatedAt: at(2) } }),
      call('patch', 'reminders', 'c', { doc: { dueAt: null, updatedAt: at(2) } }),
      call('patch', 'reminders', 'nobody', { doc: { done: true, updatedAt: at(2) } }),
      call('set', 'reminders', 'new', { doc: note('new', { text: 'made here' }) }),
      // A set, then a patch of the row that set made, then a delete of another that came back by a set.
      call('patch', 'reminders', 'new', { doc: { text: 'edited here', updatedAt: at(3) } }),
      // A set made after the delete (its time is later) brings the row back.
      call('set', 'reminders', 'a', { doc: note('a', { text: 'back', updatedAt: at(4) }) }),
    ],
    'reminders',
  );
  assert.deepEqual(out.map((r) => r.uid).sort(), ['a', 'b', 'c', 'new']);
  const by = (uid: string): ReminderDoc => out.find((r) => r.uid === uid) as ReminderDoc;
  assert.equal(by('a').text, 'back', 'deleted, then set again: the later write stands');
  assert.equal(by('b').done, true);
  assert.equal(by('b').text, 'note b', 'a patch changes only its fields');
  assert.equal('dueAt' in by('c'), false, 'a null dueAt removes the field');
  assert.equal(by('new').text, 'edited here');
  // A set of a tombstone shows nothing; a patch of a row a delete took out shows nothing.
  assert.deepEqual(ov([note('a')], [call('set', 'reminders', 'a', { doc: reminderTombstone(null, 'a', P, at(1)) })], 'reminders'), []);
  // A patch never brings a deleted row back, made before the delete or after it (section 36, M3); only a set does.
  assert.deepEqual(ov([note('a')], [call('delete', 'reminders', 'a'), call('patch', 'reminders', 'a', { doc: { done: true, updatedAt: at(-2) } })], 'reminders'), []);
  assert.deepEqual(ov([note('a')], [call('delete', 'reminders', 'a'), call('patch', 'reminders', 'a', { doc: { done: true, updatedAt: at(2) } })], 'reminders'), []);
});

test('D: overlayQueued reads only person.write calls for its own collection, and with none waiting it is the copy without its tombstones', () => {
  const docs = [note('a'), note('t', { deletedAt: at(-1) })];
  const other = [
    { op: 'command.post', args: { coll: 'reminders', op: 'delete', id: 'a' } },
    call('delete', 'briefingItems', 'a'),
    { op: 'person.write', args: { coll: 'reminders', op: 'delete' } },
    { op: 'person.write', args: { coll: 'reminders', op: 'set', id: 'a', doc: 'not an object' } },
  ];
  assert.deepEqual(ov(docs, other, 'reminders').map((r) => r.uid), ['a']);
  assert.deepEqual(ov(docs, [], 'reminders').map((r) => r.uid), ['a']);
  assert.deepEqual(ov([], [call('set', 'reminders', 'x', { doc: note('x') })], 'reminders').map((r) => r.uid), ['x']);
});

/** What the daemon's reminderTick fires from `reminders` (its filters, in its order), and which sessions and cards it takes as paused. */
function fires(reminders: ReminderDoc[], units: Array<{ unitId: string; sessionIds: string[] }> = []): { fired: string[]; pausedUnits: Set<string> } {
  const paused = new Set(reminders.filter((r) => r.kind === 'pause' && r.sessionId).map((r) => r.sessionId!));
  const pausedUnits = new Set(units.filter((u) => u.sessionIds.some((s) => paused.has(s))).map((u) => u.unitId));
  const fired: string[] = [];
  for (const r of reminders) {
    if ((r.kind !== 'custom' && r.kind !== 'note') || r.cleared || r.done || !r.dueAt) continue;
    if (r.kind === 'custom' && r.unitId && pausedUnits.has(r.unitId)) continue;
    if (!shouldFire(r, {}, NOW, { startup: true })) continue;
    fired.push(r.uid);
  }
  return { fired, pausedUnits };
}

/** This Mac's queue, on disk, as the daemon reads it (`net.queued(master)` is `AwayQueue.list`): what a non-master’s writes leave while the master is away. */
function queueWith(...calls: Array<{ op: string; args: Record<string, unknown> }>): AwayQueue {
  const q = new AwayQueue({ dir: join(tmpDir(), 'peer-outbox') });
  for (const c of calls) q.enqueue(MASTER, c);
  return q;
}

test('D: a note deleted, marked done or paused on this Mac while the master is away does not fire here; a patch is applied; the same copy with nothing waiting fires', () => {
  const copy = [note('del'), note('done'), note('moved'), note('later'), note('plain'), note('card', { kind: 'custom', unitId: 'KAR-7' })];
  const units = [{ unitId: 'KAR-7', sessionIds: ['s7'] }];
  // Nothing waiting: all six fire (the master's copy as it is).
  assert.deepEqual(fires(ov(copy, queueWith().list(MASTER), 'reminders'), units).fired.sort(), ['card', 'del', 'done', 'later', 'moved', 'plain']);
  const q = queueWith(
    call('delete', 'reminders', 'del', { updatedAt: at(1) }),
    call('patch', 'reminders', 'done', { doc: { done: true, updatedAt: at(2) } }),
    call('patch', 'reminders', 'moved', { doc: { dueAt: at(500), updatedAt: at(3) } }),
    call('patch', 'reminders', 'later', { doc: { text: 'new text', updatedAt: at(4) } }),
    // The card's session is paused here: its custom reminder is silent too.
    call('set', 'reminders', 'pause:s7', { doc: pause('s7') }),
  );
  const seen = ov(copy, q.list(MASTER), 'reminders');
  const r = fires(seen, units);
  assert.deepEqual(r.fired.sort(), ['later', 'plain']);
  assert.equal(r.pausedUnits.has('KAR-7'), true);
  assert.equal(seen.find((x) => x.uid === 'later')?.text, 'new text', 'the patch is applied');
  // An unpause made here (a queued delete of the pause row) lifts the pause at once: the card’s reminder fires again.
  const copyPaused = [...copy, pause('s7')];
  assert.equal(fires(ov(copyPaused, queueWith().list(MASTER), 'reminders'), units).fired.includes('card'), false);
  assert.equal(fires(ov(copyPaused, queueWith(call('delete', 'reminders', 'pause:s7', { updatedAt: at(1) })).list(MASTER), 'reminders'), units).fired.includes('card'), true);
});

/** An open ask whose clock ran 10:00 → 14:00 on Mon 26 Oct 2026 (local), so at 15:00 it is overdue. */
function ask(uid: string, over: Partial<BriefingItemDoc> = {}): BriefingItemDoc {
  const L = (h: number): string => new Date(2026, 9, 26, h).toISOString();
  return {
    uid,
    key: `slack:C1:${uid}`,
    groupKey: `slack:C1:${uid}`,
    kind: 'ask',
    title: `Ask ${uid}`,
    why: 'asked',
    source: { channel: 'D1', channelName: 'DM', ts: '1', threadTs: null, messageUrl: 'https://x/1', threadUrl: null, from: { id: 'U1', name: 'Asha' }, text: 'can you?', sentAt: L(10) },
    receivedAt: L(10),
    clockStart: L(10),
    dueAt: L(14),
    dueRule: 'dm',
    dueSetByYou: false,
    dueHistory: [],
    pushedCount: 0,
    fyiCap: false,
    quick: false,
    unit: null,
    links: [],
    evidence: [],
    linkedTo: null,
    status: 'open',
    archivedAt: null,
    resolution: null,
    archiveNote: null,
    createdBy: 'master',
    runId: null,
    createdAt: L(10),
    updatedAt: L(10),
    ...over,
  } as BriefingItemDoc;
}

test('D: an item archived on this Mac while the master is away sends no Briefing notice here; a pushed due time moves its notice; the rest is as before', () => {
  const now = new Date(2026, 9, 26, 15);
  const items = [ask('a'), ask('b'), ask('c')];
  const opts = { schedule: ['00:00', '06:00', '12:00', '18:00'], enabled: true };
  /** The daemon's briefingNoticeTick on a non-master: the copy with the queue laid over it, then the open ones. */
  const owed = (queue: ReturnType<typeof queueWith>): string[] =>
    owedNotices(ov(items, queue.list(MASTER), 'briefingItems').filter((i) => i.status === 'open'), now, {}, opts).map((o) => o.uid).sort();
  assert.deepEqual(owed(queueWith()), ['a', 'b', 'c']);
  const q = queueWith(
    call('patch', 'briefingItems', 'a', { doc: { status: 'archived', archivedAt: now.toISOString(), resolution: 'done', archiveNote: null, updatedAt: now.toISOString() } }),
    call('patch', 'briefingItems', 'b', { doc: { dueAt: new Date(2026, 9, 27, 9).toISOString(), dueSetByYou: true, pushedCount: 1, updatedAt: now.toISOString() } }),
  );
  assert.deepEqual(owed(q), ['c'], 'a archived, b pushed to tomorrow (calm again)');
  // Without the overlay (what the daemon did) the archived item still notified: the filter on `open` came first.
  assert.deepEqual(
    owedNotices(items.filter((i) => i.status === 'open'), now, {}, opts).map((o) => o.uid).sort(),
    ['a', 'b', 'c'],
  );
});

// ── the daemon (its source) ───────────────────────────────────────────────────

const daemon = readFileSync(join(import.meta.dirname, '..', 'daemon.ts'), 'utf8');
const fn = (name: string): string => {
  const at = daemon.indexOf(`function ${name}`);
  assert.ok(at > 0, name);
  return daemon.slice(at, daemon.indexOf('\n}\n', at));
};

test('the daemon passes its store outbox to personAccess, so person.write on the master compares with its own pending entry', () => {
  const start = daemon.indexOf('const personDeps = personAccess({');
  assert.ok(start > 0);
  const block = daemon.slice(start, daemon.indexOf('\n});', start));
  assert.match(block, /outbox: \(\) => provider\.outbox\?\.\(\) \?\? null,/);
});

test('D: a non-master daemon reads the master’s copy with its own queued writes laid over it, for reminders (firing, re-nag, pause, overdue) and for the Briefing notices', () => {
  const m = fn('masterDocs');
  assert.match(m, /overlayQueued\(Object\.values\(net\.docs\(master, TOPICS\[coll\]\)\)/);
  assert.match(m, /net\.queued\(master\), coll\)/);
  assert.match(m, /const master = currentMasterId\(\);/);
  assert.match(fn('readAllReminders'), /if \(!masterHere\(\)\) return masterCopyKnown\(\) \? masterDocs<ReminderDoc>\('reminders'\) : null;/);
  // The items: the queue first, then the open ones (an archive made here takes the item out).
  assert.match(fn('briefingNoticeTick'), /masterDocs<BriefingItemDoc>\('briefingItems'\)\.filter\(\(i\) => i\.status === 'open'\)/);
  // No other reader of the master's reminder or item topic in the daemon but the publishing side's own and the topics' fill.
  const raw = daemon.match(/net\.docs\([^)]*TOPICS\.(reminders|briefingItems)\)/g) ?? [];
  assert.deepEqual(raw, [], 'every read of the master’s two topics goes through masterDocs');
});

test('the auto-unpause re-reads the row before the tombstone and carries the tick’s time', () => {
  const del = fn('deleteReminderEverywhere');
  assert.match(del, /decidedAt: number = Date\.now\(\)/);
  assert.match(del, /new Date\(decidedAt\)\.toISOString\(\)/);
  assert.match(del, /if \(r === 'newer'\) log\(/);
  assert.match(fn('reminderTick'), /deleteReminderEverywhere\(pauseRec\.uid, pauseRec, now\)/);
});

// ── lows (a): the auto-unpause ────────────────────────────────────────────────

test('a: the master’s auto-unpause writes its tombstone only when the row, read again just now, still loses to it; a pause made again since the snapshot stays', async () => {
  const w = createMemoryProvider().writer();
  const decided = at(0);
  // The tick’s snapshot is the old pause row (made at -30); the store holds it unchanged: the tombstone goes in, at the decision’s time.
  const snapshot = pause('s1');
  await w.upsertReminder(P, snapshot);
  assert.equal(await tombstoneIfStill({ projectId: P, writer: w, uid: 'pause:s1', prev: snapshot, at: decided, now: NOW }), 'written');
  assert.deepEqual((await w.getReminders(P)).find((r) => r.uid === 'pause:s1'), reminderTombstone(snapshot, 'pause:s1', P, decided));
  // Paused again after the decision (a later updatedAt): the tombstone loses and the row is as the person left it.
  const again = pause('s2', { pausedAt: at(2), createdAt: at(2), updatedAt: at(2) });
  await w.upsertReminder(P, again);
  assert.equal(await tombstoneIfStill({ projectId: P, writer: w, uid: 'pause:s2', prev: pause('s2'), at: decided, now: NOW }), 'newer');
  // The row stays as the person left it: the delete is older than its set time and changes nothing (section 37).
  assert.deepEqual((await w.getReminders(P)).find((r) => r.uid === 'pause:s2'), again);
  // A delete at the set's very time hides it (deleted iff the delete is not older than the set); a later delete of a hidden row is still written (its time moves); a row the store never held still gets its tombstone from the snapshot.
  await w.upsertReminder(P, pause('s3', { updatedAt: decided }));
  assert.equal(await tombstoneIfStill({ projectId: P, writer: w, uid: 'pause:s3', prev: null, at: decided, now: NOW }), 'written');
  const dead = reminderTombstone(null, 'pause:s4', P, at(-5));
  await w.upsertReminder(P, dead);
  assert.equal(await tombstoneIfStill({ projectId: P, writer: w, uid: 'pause:s4', prev: pause('s4'), at: decided, now: NOW }), 'deleted');
  assert.deepEqual((await w.getReminders(P)).find((r) => r.uid === 'pause:s4'), { ...dead, updatedAt: decided, deletedAt: decided, fieldAt: { ...dead.fieldAt, deletedAt: decided } });
  assert.equal(await tombstoneIfStill({ projectId: P, writer: w, uid: 'pause:s5', prev: pause('s5'), at: decided, now: NOW }), 'written');
  assert.equal(isTomb((await w.getReminders(P)).find((r) => r.uid === 'pause:s5')), true);
});
const isTomb = (r: ReminderDoc | undefined): boolean => !!r?.deletedAt;

test('a: a reader’s view while the row changes between the first read and the write — the second read decides, not the first', async () => {
  const mem = createMemoryProvider().writer();
  let reads = 0;
  let collectionReads = 0;
  const w: Pick<SessionWriter, 'getReminder' | 'upsertReminder'> = {
    getReminder: async (p, uid) => {
      reads++;
      return mem.getReminder(p, uid);
    },
    upsertReminder: (p, d) => mem.upsertReminder(p, d),
  };
  (w as unknown as { getReminders: () => Promise<ReminderDoc[]> }).getReminders = async () => {
    collectionReads++;
    return [];
  };
  await mem.upsertReminder(P, pause('s1', { updatedAt: at(5) }));
  assert.equal(await tombstoneIfStill({ projectId: P, writer: w, uid: 'pause:s1', prev: pause('s1', { updatedAt: at(-30) }), at: at(0), now: NOW }), 'newer');
  assert.equal(reads, 1, 'one single read of the row at the moment of the write');
  assert.equal(collectionReads, 0, 'no read of the whole collection');
});

const OLD = (extra = 0): string => new Date(NOW - 100 * DAY - extra).toISOString();
const tomb = (uid: string, deletedAt: string): ReminderDoc => ({ uid, projectId: P, kind: 'note', createdAt: OLD(DAY), updatedAt: deletedAt, deletedAt });

// ── lows (c): PocketBase's deleteReminder reports failures ────────────────────

/** A throwaway HTTP listener on 127.0.0.1 that answers as PocketBase does for the `reminders` collection: one record, and a DELETE that answers with the given status. */
async function fakePocketbase(deleteStatus: number, row: ReminderDoc): Promise<{ provider: ReturnType<typeof createPocketbaseProvider>; seen: string[]; close: () => Promise<void> }> {
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    seen.push(`${req.method} ${(req.url ?? '').split('?')[0]}`);
    res.setHeader('content-type', 'application/json');
    if (req.method === 'DELETE') {
      res.statusCode = deleteStatus;
      res.end(deleteStatus === 204 ? '' : JSON.stringify({ code: deleteStatus, message: 'x', data: {} }));
      return;
    }
    res.end(JSON.stringify({ page: 1, perPage: 500, totalItems: 1, totalPages: 1, items: [{ id: 'rec1', uid: row.uid, projectKey: P, data: row }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    provider: createPocketbaseProvider({ pocketbaseUrl: `http://127.0.0.1:${port}` } as Config),
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('c: PocketBase’s deleteReminder throws when the removal fails (a store that does not answer is not "gone"); a row already gone (404) is not a failure', async () => {
  const bad = await fakePocketbase(500, tomb('old', OLD()));
  try {
    await assert.rejects(bad.provider.writer().deleteReminder(P, 'old'));
    assert.ok(bad.seen.includes('DELETE /api/collections/reminders/records/rec1'));
  } finally {
    await bad.close();
  }
  const gone = await fakePocketbase(404, tomb('old', OLD()));
  try {
    await gone.provider.writer().deleteReminder(P, 'old');
  } finally {
    await gone.close();
  }
  const fine = await fakePocketbase(204, tomb('old', OLD()));
  try {
    await fine.provider.writer().deleteReminder(P, 'old');
  } finally {
    await fine.close();
  }
});
