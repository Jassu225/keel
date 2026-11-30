// lib/port-store-37.test.ts — docs/ks-flow-links-spec.md section 37: M1 (the merge import lays this device's own
// pending outbox entry over the stored row), M4 (the person lock per row: lib/port-store.test.ts and
// lib/person-pull.test.ts hold the lock tests) and L6 (only person-level outbox entries make the import wait).
// Memory stores and a loopback-free fake outbox store only.
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { MemoryDocDb } from './db/docdb.js';
import { Outbox, type DocStore, type StoreOp } from './db/outbox.js';
import { createMemoryProvider } from './db/providers/memory.js';
import type { BriefingItemDoc, DbProvider, ReminderDoc } from './db/types.js';
import { importPerson, personBundle } from './master-takeover.js';
import { stampAll, stampChanged } from './person-rows.js';

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ksflow-port37-'));
  dirs.push(d);
  return d;
};

const P = 'proj';
const SELF = 'dev-a';
const PART = `ksFlowDevices/${SELF}`;
const T = (n: number): string => new Date(Date.UTC(2026, 10, 30, 12, 0, n)).toISOString();
const TARGET = { provider: 'memory', id: SELF } as never;

/** This device's part of a fake database, written through a real outbox whose store can be cut off. */
function offlineStore(): { provider: DbProvider; db: MemoryDocDb; ob: Outbox; state: { online: boolean } } {
  const db = new MemoryDocDb();
  const state = { online: true };
  const store: DocStore = {
    async apply(ops: StoreOp[]) {
      if (!state.online) throw Object.assign(new Error('getaddrinfo ENOTFOUND firestore.googleapis.com'), { code: 'ENOTFOUND' });
      await db.write(ops);
    },
  };
  const ob = new Outbox(join(tmp(), 'outbox'), store, { log: () => {}, settleMs: 0, timeoutMs: 50 });
  return { provider: createMemoryProvider({ db, prefix: PART, outbox: ob }), db, ob, state };
}

const item = (over: Record<string, unknown> = {}): BriefingItemDoc =>
  ({ uid: 'i1', key: 'slack:C:i1', groupKey: 'slack:C:i1', title: 'old title', dueAt: T(0), status: 'open', archivedAt: null, ...over }) as unknown as BriefingItemDoc;

const rowsOf = (items: BriefingItemDoc[]) => ({ reminders: [], briefingItems: items, briefingRuns: [], dailyLogs: [] }) as never;

function pull(provider: DbProvider, rows: ReturnType<typeof rowsOf>): ReturnType<typeof importPerson> {
  return importPerson({
    provider,
    projectId: P,
    self: SELF,
    dataDir: tmp(),
    target: TARGET,
    bundle: personBundle({ self: SELF, from: { provider: 'peer', device: 'dev-b' }, rows, now: new Date(T(60)) }),
    now: () => new Date(T(60)),
  });
}

test('37 M1 (round 22): an archive waiting in the master’s own outbox, then a pull bringing an older copy of the item, then the flush: the item ends archived (the import merges onto the stored row with the pending entry laid over it)', async () => {
  const { provider, state, ob } = offlineStore();
  const base = stampAll(item(), T(10));
  await provider.briefing().upsertBriefingItem(P, base); // stored while online
  // The store goes away; the master archives the item (the write waits in the outbox).
  state.online = false;
  const archived = stampChanged(base, { ...base, status: 'archived', archivedAt: T(30) }, T(30));
  await provider.briefing().upsertBriefingItem(P, archived);
  assert.equal(ob.pending(), 1);
  assert.equal((await provider.briefing().getBriefingItem(P, 'i1'))?.status, 'open', 'the store still holds the open copy');
  // A pull brings a copy of another Mac that is older than the archive (a title change at T(20)) and newer than the stored row.
  const incoming = stampChanged(base, { ...base, title: 'renamed on the other Mac' }, T(20));
  const r = await pull(provider, rowsOf([incoming]));
  assert.equal(r.ok, false, 'the import waits: a person-level write is in the outbox');
  assert.match((r as { why: string }).why, /person-level write\(s\) still wait in the outbox/);
  // What waits is the merged row (archive and title both), written after the archive entry.
  const last = ob.entries().pop()!.entry;
  assert.equal(last.path, `${PART}/briefingItems/i1`);
  assert.equal((last.data as Record<string, unknown>).status, 'archived', 'the entry the import queued keeps the archive');
  assert.equal((last.data as Record<string, unknown>).title, 'renamed on the other Mac');
  // The store comes back and the outbox flushes in order: the last write wins, and it is archived.
  state.online = true;
  const f = await ob.flush();
  assert.equal(f.remaining, 0);
  const end = await provider.briefing().getBriefingItem(P, 'i1');
  assert.equal(end?.status, 'archived');
  assert.equal(end?.archivedAt, T(30));
  assert.equal(end?.title, 'renamed on the other Mac');
});

test('37 M1: with nothing waiting in the outbox the import is as it was (the stored row is merged onto); a pending entry for another row changes nothing', async () => {
  const { provider, state, ob } = offlineStore();
  const base = stampAll(item(), T(10));
  const other = stampAll(item({ uid: 'i2', key: 'slack:C:i2', groupKey: 'slack:C:i2' }), T(10));
  await provider.briefing().upsertBriefingItem(P, base);
  await provider.briefing().upsertBriefingItem(P, other);
  const incoming = stampChanged(base, { ...base, title: 'renamed' }, T(20));
  const first = await pull(provider, rowsOf([incoming]));
  assert.equal(first.ok, true);
  assert.equal((await provider.briefing().getBriefingItem(P, 'i1'))?.title, 'renamed');
  // A waiting archive of i2 does not touch the pull of i1.
  state.online = false;
  await provider.briefing().upsertBriefingItem(P, stampChanged(other, { ...other, status: 'archived', archivedAt: T(30) }, T(30)));
  const incoming1 = stampChanged(incoming, { ...incoming, title: 'renamed again' }, T(40));
  await pull(provider, rowsOf([incoming1]));
  state.online = true;
  await ob.flush();
  assert.equal((await provider.briefing().getBriefingItem(P, 'i1'))?.title, 'renamed again');
  assert.equal((await provider.briefing().getBriefingItem(P, 'i1'))?.status, 'open');
  assert.equal((await provider.briefing().getBriefingItem(P, 'i2'))?.status, 'archived');
});

test('37 M1: a reminder’s waiting delete (a tombstone in the outbox) is kept by a pull that brings an older live copy', async () => {
  const { provider, state, ob } = offlineStore();
  const note = stampAll({ uid: 'n1', projectId: P, kind: 'note', text: 'a note', createdAt: T(5) } as ReminderDoc, T(10));
  await provider.writer().upsertReminder(P, note);
  state.online = false;
  // The master deletes the note: a tombstone at T(30), waiting.
  const tomb = { ...note, text: undefined, deletedAt: T(30), updatedAt: T(30), fieldAt: { ...(note as unknown as { fieldAt: Record<string, string> }).fieldAt, deletedAt: T(30) } } as unknown as ReminderDoc;
  await provider.writer().upsertReminder(P, tomb);
  const incoming = stampChanged(note, { ...note, text: 'edited elsewhere' }, T(20));
  await importPerson({
    provider,
    projectId: P,
    self: SELF,
    dataDir: tmp(),
    target: TARGET,
    bundle: personBundle({ self: SELF, from: { provider: 'peer', device: 'dev-b' }, rows: { reminders: [incoming], briefingItems: [], briefingRuns: [], dailyLogs: [] } as never, now: new Date(T(60)) }),
    now: () => new Date(T(60)),
  });
  state.online = true;
  await ob.flush();
  const end = (await provider.writer().getReminder(P, 'n1')) as unknown as { deletedAt?: string };
  assert.equal(end.deletedAt, T(30), 'the delete survived the older copy');
});

// ── L6 ────────────────────────────────────────────────────────────────────────

/** A store whose outbox holds `pending` writes of which `person` are person-level (the import reads only these figures and the gates). */
function outboxStub(pending: number, person: number): DbProvider {
  const base = createMemoryProvider();
  return {
    ...base,
    outbox: () => ({ writeBlock: () => null, copyHold: async () => null, pending: () => pending, pendingPerson: () => person, entries: () => [] }),
  } as unknown as DbProvider;
}

test('37 L6: the person import waits (not ok) only for person-level outbox entries: a session’s or a card’s waiting write does not make it wait', async () => {
  const rows = { reminders: [stampAll({ uid: 'n1', projectId: P, kind: 'note', text: 'x', createdAt: T(5) } as ReminderDoc, T(10))], briefingItems: [], briefingRuns: [], dailyLogs: [] } as never;
  const withSessions = await pull(outboxStub(3, 0), rows);
  assert.equal(withSessions.ok, true, '3 waiting writes, none person-level: ok');
  const withPerson = await pull(outboxStub(3, 1), rows);
  assert.equal(withPerson.ok, false);
  assert.match((withPerson as { why: string }).why, /1 person-level write\(s\) still wait in the outbox/);
  const none = await pull(outboxStub(0, 0), rows);
  assert.equal(none.ok, true);
});
