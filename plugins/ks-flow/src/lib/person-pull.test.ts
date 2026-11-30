// The person-level rows live on the master only (lib/person-pull.ts,
// docs/ks-flow-links-spec.md section 35, "no drop, no purge, a pull by digest
// with no clock"): the pure decisions, the puller, and the cases end to end
// with linked Macs in one process (each its own in-memory store, data folder,
// PeerNet with the daemon's op table, device record, take-over and puller,
// wired the way daemon.ts wires them; the doors are http://127.0.0.1:<port>).
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { createMemoryProvider } from './db/providers/memory.js';
import type { DbProvider, ReminderDoc } from './db/types.js';
import { fetchPersonExport, importPerson, MasterTakeover, personBundle } from './master-takeover.js';
import { personDigest } from './person-digest.js';
import { withPersonLock } from './person-lock.js';
import {
  countRows,
  type HolderRecord,
  PersonPuller,
  PULL_STUCK_MS,
  PULLED_ONCE,
  pullDue,
  pulledDigestOf,
  type PulledEntry,
  pullTargets,
  rowsDigest,
} from './person-pull.js';
import { isDeleted, reminderTombstone } from './person-rows.js';
import { PeerNet } from './peer/net.js';
import { buildOps, type OpsDeps, personAccess, READ_ONLY_OPS } from './peer/ops.js';
import { cleanTmp, tmpDir, until } from './peer/peer-kit.test.js';
import { type Doc, PeerError } from './peer/protocol.js';
import { DeviceRecord, TOPICS } from './peer/publish.js';
import { readPersonRows } from './port-store.js';

after(cleanTmp);
const nets: PeerNet[] = [];
after(async () => {
  for (const n of nets.splice(0)) await n.stop();
});

const P = 'proj';
const T = (s: string): string => new Date(Date.UTC(2026, 10, 30, 12, 0, Number(s))).toISOString();

// ── the pure decisions ────────────────────────────────────────────────────────

/** A `pulledDigest` entry: the export's digest and the record's seen at that pull. */
const E = (exp: string, record: string | null = null): PulledEntry => ({ export: exp, record });

test('pullDue: an older build (no digest) is pulled once; an empty digest never; the digest last pulled not again; any other digest yes; never this device; no clock is read', () => {
  const self = 'dev-m';
  // An older build: no digest in its record.
  assert.equal(pullDue({ self, rec: { deviceId: 'old' }, pulledDigest: {} }).due, true);
  assert.equal(pullDue({ self, rec: { deviceId: 'old' }, pulledDigest: { old: E(PULLED_ONCE) } }).due, false, 'once');
  assert.equal(pullDue({ self, rec: { deviceId: 'old', personRows: 0 }, pulledDigest: {} }).due, false, 'no rows');
  // A digest.
  assert.equal(pullDue({ self, rec: { deviceId: 'y', personDigest: '' }, pulledDigest: {} }).due, false, 'empty: none');
  assert.equal(pullDue({ self, rec: { deviceId: 'y', personDigest: 'd1' }, pulledDigest: {} }).due, true, 'never pulled');
  assert.equal(pullDue({ self, rec: { deviceId: 'y', personDigest: 'd1' }, pulledDigest: { y: E('d1', 'd1') } }).due, false, 'the one last pulled');
  assert.equal(pullDue({ self, rec: { deviceId: 'y', personDigest: 'd2' }, pulledDigest: { y: E('d1', 'd1') } }).due, true, 'a row landed after the pull');
  assert.equal(pullDue({ self, rec: { deviceId: 'y', personDigest: '' }, pulledDigest: { y: E('d1', 'd1') } }).due, false);
  assert.equal(pullDue({ self, rec: { deviceId: self, personDigest: 'd1' }, pulledDigest: {} }).due, false, 'this device');
  // Times in the record (an older build's stoppedMasterAt, pulledFrom) decide nothing.
  const withTimes = { deviceId: 'y', personDigest: 'd1', stoppedMasterAt: T('1'), pulledFrom: { y: T('59') } } as unknown as HolderRecord;
  assert.equal(pullDue({ self, rec: withTimes, pulledDigest: { y: E('d1', 'd1') } }).due, false);
  assert.equal(pullDue({ self, rec: withTimes, pulledDigest: {} }).due, true);
});

test('H1/H2 (b): due only when the record’s digest differs from the export recorded AND from the record seen at the last pull', () => {
  const self = 'dev-m';
  // The record showed `stale` when the pull began and the export carried `truth`: the stale record is not a change.
  const pulled = { y: E('truth', 'stale') };
  assert.equal(pullDue({ self, rec: { deviceId: 'y', personDigest: 'stale' }, pulledDigest: pulled }).due, false, 'a stale record does not loop');
  assert.equal(pullDue({ self, rec: { deviceId: 'y', personDigest: 'truth' }, pulledDigest: pulled }).due, false, 'the record caught up with the export');
  assert.equal(pullDue({ self, rec: { deviceId: 'y', personDigest: 'later' }, pulledDigest: pulled }).due, true, 'a real change after the pull');
  // An entry with no record digest (the older shape, or an older build’s record) is compared with the export only.
  assert.equal(pullDue({ self, rec: { deviceId: 'y', personDigest: 'stale' }, pulledDigest: { y: E('truth') } }).due, true);
  assert.equal(pullDue({ self, rec: { deviceId: 'y', personDigest: 'truth' }, pulledDigest: { y: E('truth') } }).due, false);
});

test('pullTargets: linked devices that are due; an unlinked one never', () => {
  const records: HolderRecord[] = [
    { deviceId: 'a', personDigest: 'x' },
    { deviceId: 'b', personDigest: 'x' },
    { deviceId: 'c', personDigest: '' },
    { deviceId: 'gone', personDigest: 'x' },
  ];
  const t = pullTargets({ self: 'm', records, pulledDigest: { b: E('x', 'x') }, linked: (id) => id !== 'gone' });
  assert.deepEqual(t, [{ deviceId: 'a', digest: 'x' }]);
});

test('pulledDigestOf keeps the text entries (an empty digest too); countRows and rowsDigest read the four collections', () => {
  // The older shape (a text) reads as an export with no record digest; the new one as it is.
  assert.deepEqual(pulledDigestOf({ pulledDigest: { a: 'x', b: '', c: 3, d: null } }), { a: E('x'), b: E('') });
  assert.deepEqual(pulledDigestOf({ pulledDigest: { a: { export: 'x', record: 'r' }, b: { export: 'y' }, c: { export: 3 }, d: { record: 'r' }, e: { export: 'z', record: 7 } } }), { a: E('x', 'r'), b: E('y'), e: E('z') });
  assert.deepEqual(pulledDigestOf({ pulledDigest: ['x'] }), {});
  assert.deepEqual(pulledDigestOf(null), {});
  const rows = {
    reminders: [{ uid: 'n1', updatedAt: T('1') }, { uid: 'n2', updatedAt: T('2'), deletedAt: T('2') }],
    briefingItems: [{ uid: 'i1', updatedAt: T('3') }],
    briefingRuns: [],
    dailyLogs: [{ uid: 'd1' }],
  };
  assert.equal(countRows(rows), 4);
  assert.equal(rowsDigest({}), '', 'no rows: empty');
  assert.equal(
    rowsDigest(rows),
    personDigest([
      { coll: 'reminders', uid: 'n1', updatedAt: T('1') },
      { coll: 'reminders', uid: 'n2', updatedAt: T('2'), deletedAt: T('2') },
      { coll: 'briefingItems', uid: 'i1', updatedAt: T('3') },
      { coll: 'dailyLogs', uid: 'd1' },
    ]),
  );
  // A time that moves changes it; the order of rows does not.
  const moved = { ...rows, reminders: [{ uid: 'n1', updatedAt: T('9') }, rows.reminders[1]] };
  assert.notEqual(rowsDigest(moved), rowsDigest(rows));
  assert.equal(rowsDigest({ ...rows, reminders: [...rows.reminders].reverse() }), rowsDigest(rows));
});

// ── the export's digest ───────────────────────────────────────────────────────

test('fetchPersonExport reads the digest the export carried (the first page that says one); none: null; fetchPersonRows is unchanged', async () => {
  const pages: Record<string, unknown[]> = {
    reminders: [{ rows: [{ uid: 'a' }], next: 'a', digest: 'first' }, { rows: [{ uid: 'b' }], digest: 'second' }],
    briefingItems: [{ rows: [], digest: 'third' }],
    briefingRuns: [{ rows: [] }],
    dailyLogs: [{ rows: [] }],
  };
  const seen: string[] = [];
  const call = async (_op: string, args: Doc): Promise<unknown> => {
    seen.push(`${String(args.coll)}${args.after ? `>${String(args.after)}` : ''}`);
    return (pages[String(args.coll)] as unknown[]).shift();
  };
  const r = await fetchPersonExport(call, 1);
  assert.equal(r.digest, 'first');
  assert.deepEqual(r.rows.reminders.map((x) => x.uid), ['a', 'b']);
  assert.deepEqual(seen, ['reminders', 'reminders>a', 'briefingItems', 'briefingRuns', 'dailyLogs']);
  // An older build says none.
  const old = await fetchPersonExport(async () => ({ rows: [] }));
  assert.equal(old.digest, null);
});

// ── the puller (unit) ─────────────────────────────────────────────────────────

interface Rig {
  puller: PersonPuller;
  pulled: Record<string, PulledEntry>;
  calls: string[];
  imported: string[];
  stuck: { id: string; why: string; since: string }[];
  ok: string[];
  onPulled: number[];
  clock: { t: number };
  state: { away: boolean; master: boolean; digest: string | null; importOk: boolean; skippedFuture: number };
}

function rig(): Rig {
  const r: Rig = {
    pulled: {},
    calls: [],
    imported: [],
    stuck: [],
    ok: [],
    onPulled: [],
    clock: { t: Date.parse(T('0')) },
    state: { away: false, master: true, digest: 'carried', importOk: true, skippedFuture: 0 },
    puller: undefined as never,
  };
  r.puller = new PersonPuller({
    self: 'm',
    call: async (id, _op, args) => {
      r.calls.push(`${id}:${String(args.coll)}`);
      if (r.state.away) throw new PeerError('away', `${id} does not answer`, 503);
      return { rows: [], ...(r.state.digest === null ? {} : { digest: r.state.digest }) };
    },
    importRows: async (from) => {
      r.imported.push(from);
      return r.state.importOk ? { ok: true, counts: {}, ...(r.state.skippedFuture ? { skippedFuture: r.state.skippedFuture } : {}) } : { ok: false, why: 'a row was not written' };
    },
    pulledDigest: () => r.pulled,
    recordPulled: async (id, d) => {
      r.pulled = { ...r.pulled, [id]: d };
    },
    onPulled: () => void r.onPulled.push(1),
    may: () => r.state.master,
    onStuck: (id, why, since) => void r.stuck.push({ id, why, since: since.toISOString() }),
    onOk: (id) => void r.ok.push(id),
    now: () => new Date(r.clock.t),
  });
  return r;
}

const look = (r: Rig, records: HolderRecord[], o: { linked?: (id: string) => boolean; online?: (id: string) => boolean } = {}): Promise<void> =>
  r.puller.look({ records: () => records, linked: o.linked ?? (() => true), online: o.online });

test('the puller records the digest the export carried, not the record’s; with none on the export it records the record’s; an older build’s record and export: pulled once', async () => {
  const r = rig();
  const rec: HolderRecord[] = [{ deviceId: 'y', personDigest: 'from-record' }];
  await look(r, rec);
  assert.deepEqual(r.pulled, { y: E('carried', 'from-record') }, 'a row that landed between the record and the export is in the export’s digest; the record seen is kept with it');
  // The record moves on to a digest the export did not carry: pulled again.
  rec[0] = { deviceId: 'y', personDigest: 'newer' };
  r.state.digest = null;
  await look(r, rec);
  assert.equal(r.imported.length, 2);
  assert.deepEqual(r.pulled, { y: E('newer', 'newer') }, 'an export with no digest: the record’s');
  // Equal now: nothing is pulled.
  r.calls.length = 0;
  await look(r, rec);
  assert.deepEqual(r.calls, []);
  // An older build: its record has no digest and its export none: pulled once.
  await look(r, [{ deviceId: 'old' }]);
  assert.deepEqual(r.pulled.old, E(PULLED_ONCE), 'an older build: no record digest');
  r.calls.length = 0;
  await look(r, [{ deviceId: 'old' }]);
  assert.deepEqual(r.calls, [], 'once');
});

test('the puller: a failed pull is not recorded and waits (tried again when the device is back); an offline device is not tried; one at a time; the master only', async () => {
  const r = rig();
  const rec: HolderRecord[] = [{ deviceId: 'y', personDigest: 'd1' }];
  r.state.away = true;
  await look(r, rec);
  assert.deepEqual(r.pulled, {}, 'a failed pull is not recorded');
  assert.match(String(r.puller.failure('y')), /does not answer/);
  // Tried again only after its wait, or once it is back.
  r.state.away = false;
  r.calls.length = 0;
  await look(r, rec);
  assert.deepEqual(r.calls, []);
  r.puller.back('y');
  await look(r, rec, { online: () => false });
  assert.deepEqual(r.calls, [], 'a device that is not online is not tried');
  await look(r, rec);
  assert.equal(r.pulled.y.export, 'carried');
  assert.equal(r.puller.failure('y'), null);
  // The merge failing is a failure too, and not recorded.
  r.state.importOk = false;
  r.pulled = {};
  r.puller.back('y');
  await look(r, rec);
  assert.deepEqual(r.pulled, {});
  assert.match(String(r.puller.failure('y')), /a row was not written/);
  // Not the master: nothing.
  r.state.master = false;
  r.state.importOk = true;
  r.puller.back('y');
  r.calls.length = 0;
  await look(r, rec);
  assert.deepEqual(r.calls, []);
});

test('H: a pull that has kept failing for an hour names the device once (again only when the reason changes); a success, an unlink, or no longer being due clears it; coming back does not restart the hour', async () => {
  const r = rig();
  const rec: HolderRecord[] = [{ deviceId: 'y', personDigest: 'd1' }];
  r.state.away = true;
  await look(r, rec);
  assert.deepEqual(r.stuck, []);
  // 59 minutes, a flap (the device comes back and is away again): not yet.
  r.clock.t += PULL_STUCK_MS - 60_000;
  r.puller.back('y');
  await look(r, rec);
  assert.deepEqual(r.stuck, []);
  // Past the hour since the first failure: named, once.
  r.clock.t += 2 * 60_000;
  r.puller.back('y');
  await look(r, rec);
  const stuck = (): Rig['stuck'] => r.stuck;
  assert.equal(stuck().length, 1);
  assert.equal(stuck()[0].id, 'y');
  assert.match(stuck()[0].why, /does not answer/);
  assert.equal(stuck()[0].since, T('0'));
  r.clock.t += 60_000;
  r.puller.back('y');
  await look(r, rec);
  assert.equal(r.stuck.length, 1, 'not said again for the same reason');
  // A different reason is said.
  r.state.away = false;
  r.state.importOk = false;
  r.puller.back('y');
  await look(r, rec);
  assert.equal(r.stuck.length, 2);
  assert.match(stuck()[1].why, /a row was not written/);
  // A success clears it.
  r.state.importOk = true;
  r.puller.back('y');
  await look(r, rec);
  assert.deepEqual(r.ok, ['y']);
  // Fails again for an hour, then the device is unlinked: cleared (the daemon closes the entry).
  r.state.away = true;
  r.pulled = {};
  r.clock.t += 10_000;
  await look(r, rec);
  r.clock.t += PULL_STUCK_MS + 1_000;
  r.puller.back('y');
  await look(r, rec);
  assert.equal(r.stuck.length, 3);
  r.ok.length = 0;
  await look(r, rec, { linked: () => false });
  assert.deepEqual(r.ok, ['y'], 'unlinked: cleared by the next look');
  // forget() clears one device, or every device (this Mac stopped being the master).
  r.state.away = true;
  await look(r, rec);
  r.ok.length = 0;
  r.puller.forget('y');
  assert.deepEqual(r.ok, ['y']);
  r.puller.forget('y');
  r.puller.forget();
  assert.deepEqual(r.ok, ['y'], 'nothing failing: nothing to clear');
});

test('H1: a record whose digest stays stale does not make the master pull again and again; the record catching up changes nothing; a real change after the pull is pulled', async () => {
  const r = rig();
  r.state.digest = 'truth';
  const rec: HolderRecord[] = [{ deviceId: 'y', personDigest: 'stale' }];
  await look(r, rec);
  assert.equal(r.imported.length, 1);
  assert.deepEqual(r.pulled, { y: E('truth', 'stale') });
  // Look after look, the record still says `stale` (the old rule compared it with `truth` every time).
  r.calls.length = 0;
  for (let i = 0; i < 4; i++) await look(r, rec);
  assert.deepEqual(r.calls, [], 'no export asked');
  assert.equal(r.imported.length, 1);
  // The record is made true (the device republished it with the export's digest): still nothing.
  rec[0] = { deviceId: 'y', personDigest: 'truth' };
  await look(r, rec);
  assert.deepEqual(r.calls, []);
  // A real change after the pull: pulled, once, and the new entry is kept.
  r.state.digest = 'after';
  rec[0] = { deviceId: 'y', personDigest: 'changed' };
  await look(r, rec);
  assert.equal(r.imported.length, 2);
  assert.deepEqual(r.pulled, { y: E('after', 'changed') });
  r.calls.length = 0;
  await look(r, rec);
  assert.deepEqual(r.calls, []);
});

test('H2: a late row on a device whose record still showed the recorded digest is pulled once its record is recounted', async () => {
  const r = rig();
  r.state.digest = 'e1';
  const rec: HolderRecord[] = [{ deviceId: 'y', personDigest: 'e1' }];
  await look(r, rec);
  assert.deepEqual(r.pulled, { y: E('e1', 'e1') });
  // A row lands on y after its export: the record shows the old digest, nothing is pulled (the 10-minute recount is what corrects it).
  r.calls.length = 0;
  await look(r, rec);
  assert.deepEqual(r.calls, []);
  r.state.digest = 'e2';
  rec[0] = { deviceId: 'y', personDigest: 'e2' };
  await look(r, rec);
  assert.equal(r.imported.length, 2);
  assert.deepEqual(r.pulled, { y: E('e2', 'e2') });
});

test('a pull in the older shape (a text in pulledDigest) is compared with the export only; the next pull writes the new shape', async () => {
  const r = rig();
  r.pulled = pulledDigestOf({ pulledDigest: { y: 'old-text' } });
  const rec: HolderRecord[] = [{ deviceId: 'y', personDigest: 'old-text' }];
  await look(r, rec);
  assert.deepEqual(r.calls, [], 'equal to the text: not due');
  rec[0] = { deviceId: 'y', personDigest: 'moved' };
  await look(r, rec);
  assert.deepEqual(r.pulled, { y: E('carried', 'moved') });
});

test('M1 (item 6): rows the merge skipped for a time ahead of the clock: the pull is not recorded, it waits and is tried again, and the cause is said after an hour', async () => {
  const r = rig();
  const rec: HolderRecord[] = [{ deviceId: 'y', personDigest: 'd1' }];
  r.state.skippedFuture = 2;
  await look(r, rec);
  assert.deepEqual(r.pulled, {}, 'no digest recorded');
  assert.deepEqual(r.onPulled, [1], 'what was merged is still counted');
  assert.match(String(r.puller.failure('y')), /ahead of this Mac's clock/);
  // Waits, then tried again, and the clock fixed: recorded.
  r.calls.length = 0;
  await look(r, rec);
  assert.deepEqual(r.calls, [], 'not at once');
  r.clock.t += PULL_STUCK_MS + 1_000;
  r.state.skippedFuture = 0;
  await look(r, rec);
  assert.deepEqual(r.pulled, { y: E('carried', 'd1') });
  assert.equal(r.puller.failure('y'), null);
  // Kept failing: the hour names it.
  const q = rig();
  q.state.skippedFuture = 1;
  await look(q, rec);
  q.clock.t += PULL_STUCK_MS + 1_000;
  q.puller.back('y');
  await look(q, rec);
  assert.equal(q.stuck.length, 1);
  assert.match(q.stuck[0].why, /ahead of this Mac's clock/);
});

// ── linked Macs, wired as the daemon wires them ──────────────────────────────

const note = (uid: string, text: string, updatedAt: string = new Date().toISOString()): ReminderDoc =>
  ({ uid, projectId: P, kind: 'note', text, createdAt: updatedAt, updatedAt }) as ReminderDoc;

const total = async (p: DbProvider): Promise<number> => countRows(await readPersonRows(p, P));
const liveIds = async (p: DbProvider): Promise<string[]> => (await p.writer().getReminders(P)).filter((r) => !isDeleted(r)).map((r) => r.uid).sort();
const allIds = async (p: DbProvider): Promise<string[]> => (await p.writer().getReminders(P)).map((r) => r.uid).sort();

interface Mac {
  id: string;
  dir: string;
  provider: DbProvider;
  net: PeerNet;
  record: DeviceRecord;
  /** The master this Mac's settings name now (each Mac learns on its own). */
  view: { master: string };
  takeover: MasterTakeover;
  puller: PersonPuller;
  count: number | null;
  /** Export calls this Mac made to another (who). */
  exports: string[];
  /** The digests this Mac's door handed to onExportDigest that its record did not carry (it republished the record with each). */
  republished: string[];
  /** While true, this Mac's take-over does not reach the old master (it gave up waiting: unlinked for a while). */
  takeoverBlind: boolean;
}

/** `skew`: how far this Mac's clock is from the real one (ms), in its door, its queue and its puller. */
function mac(id: string, master: string, o: { dir?: string; provider?: DbProvider; port?: number; skew?: number } = {}): Mac {
  const dir = o.dir ?? tmpDir();
  const provider = o.provider ?? createMemoryProvider();
  const skew = o.skew ?? 0;
  const holder: { m?: Mac } = {};
  const m = (): Mac => holder.m!;
  const net: PeerNet = new PeerNet({
    dataDir: dir,
    self: () => ({ deviceId: id, name: `Mac ${id}`, version: '2.0.0', schemaVersion: 2 }),
    ops: buildOps({
      self: () => ({ deviceId: id, name: `Mac ${id}`, version: '2.0.0' }),
      isMaster: () => m().view.master === id,
      takingOver: () => m().takeover.sentence(),
      addCommand: async () => true,
      commandPosted: () => {},
      masterRequest: async () => null,
      ...personAccess({ projectId: P, writer: provider.writer(), briefing: provider.briefing(), topics: { set: () => true, delete: () => true } }),
      // daemon.ts onExportDigest: a digest the record does not carry goes into the record.
      onExportDigest: (digest) => {
        if ((m().record.get().personDigest ?? '') === digest) return;
        m().republished.push(digest);
        void m().record.patch({ personDigest: digest });
      },
      setName: () => {},
      setLabel: () => {},
      devices: () => [],
      cardInUse: () => null,
      releaseCard: async () => {},
    }),
    readOnlyOps: READ_ONLY_OPS,
    address: () => `http://127.0.0.1:${net.port}`,
    doorPort: o.port ?? 0,
    retryMs: [20],
    idleMs: 5_000,
    heartbeatMs: 40,
    callTimeoutMs: 10_000,
    writeEveryMs: 20,
    pollMs: 0,
    now: () => Date.now() + skew,
    log: () => {},
  });
  nets.push(net);
  const record = new DeviceRecord({ self: id, topics: net.topics, write: (p) => provider.devices().mergeDevice(id, p) });
  const takeover = new MasterTakeover({
    dataDir: dir,
    self: id,
    projectId: P,
    provider,
    identity: { provider: 'memory', id },
    linked: (x) => !m().takeoverBlind && net.linkList().some((l) => l.deviceId === x),
    name: (x) => `Mac ${x}`,
    call: (x, op, args) => net.call(x, op, args),
    recordDigest: (x) => {
      const d = net.docs(x, TOPICS.device)[x] as { personDigest?: unknown } | undefined;
      return typeof d?.personDigest === 'string' ? d.personDigest : null;
    },
    recordPulled: async (x, entry) => {
      await record.patch({ pulledDigest: { ...pulledDigestOf(record.get()), [x]: entry } });
    },
  });
  const puller = new PersonPuller({
    self: id,
    call: (x, op, args) => {
      if (op === 'person.export' && args.after === undefined && args.coll === 'reminders') m().exports.push(x);
      return net.call(x, op, args);
    },
    importRows: (from, rows) =>
      importPerson({ provider, projectId: P, self: id, dataDir: dir, target: { provider: 'memory', id }, bundle: personBundle({ self: id, from: { provider: 'peer', device: from }, rows, now: new Date(Date.now() + skew) }) }),
    pulledDigest: () => pulledDigestOf(record.get()),
    recordPulled: async (x, entry) => {
      await record.patch({ pulledDigest: { ...pulledDigestOf(record.get()), [x]: entry } });
    },
    may: () => m().view.master === id && !takeover.taking(),
    onPulled: () => void countOn(m()),
    now: () => new Date(Date.now() + skew),
    pageLimit: 2,
  });
  holder.m = { id, dir, provider, net, record, view: { master }, takeover, puller, count: null, exports: [], republished: [], takeoverBlind: false };
  record.seed(null);
  return holder.m;
}

/** daemon.ts countPersonRows: the count and the digest into the record. */
async function countOn(m: Mac): Promise<void> {
  const rows = await readPersonRows(m.provider, P);
  m.count = countRows(rows);
  await m.record.patch({ personRows: m.count, personDigest: rowsDigest(rows) });
}

/** A master change as this Mac learns it (daemon.ts onMasterDeviceChanged). */
async function learn(m: Mac, master: string): Promise<void> {
  const before = m.view.master;
  m.view.master = master;
  if (m.takeover.begin(before, master)) await m.takeover.run();
  await countOn(m);
}

/** The records of the Macs this one is linked with, as it last got them (daemon.ts linkedRecords). */
function records(m: Mac): HolderRecord[] {
  return m.net
    .linkList()
    .map((l) => m.net.docs(l.deviceId, TOPICS.device)[l.deviceId])
    .filter((d): d is Doc => !!d)
    .map((d) => d as unknown as HolderRecord);
}

/** daemon.ts lookPersonRows on the master. */
async function pullOn(m: Mac): Promise<void> {
  await m.puller.look({ records: () => records(m), linked: (x) => m.net.linkList().some((l) => l.deviceId === x), online: (x) => m.net.peerState(x)?.online === true });
  await countOn(m);
}

/** The daemon's start for a Mac (main(): the take-over's startup, the record, the count, the door). */
async function startMac(m: Mac): Promise<void> {
  const due = m.takeover.startup(m.view.master);
  await countOn(m);
  await m.net.start();
  if (due) await m.takeover.run();
}

async function linkMacs(a: Mac, b: Mac): Promise<void> {
  const { code } = a.net.offer();
  await b.net.accept(code);
  await until(() => a.net.peerState(b.id)?.online && b.net.peerState(a.id)?.online, 'both online');
}

/** `a` holds `b`'s record as `b` has it now (its device topic came over). */
async function sees(a: Mac, b: Mac, what: string, ok: (r: HolderRecord) => boolean): Promise<void> {
  await until(() => {
    const d = a.net.docs(b.id, TOPICS.device)[b.id] as unknown as HolderRecord | undefined;
    return d && ok(d);
  }, what);
}

const digestOf = async (m: Mac): Promise<string> => rowsDigest(await readPersonRows(m.provider, P));

test('A → B → A: Y master with note N → Z master (pulls Y) → Y keeps every row → N deleted on Z, an old tombstone on Z is not purged → master back to Y: N stays deleted; no row left either store', async () => {
  const y = mac('dev-y', 'dev-y');
  const z = mac('dev-z', 'dev-y');
  await y.provider.writer().upsertReminder(P, note('N', 'the note'));
  // An old tombstone (200 days) on the future master: nothing purges it.
  const old = new Date(Date.now() - 200 * 86_400_000).toISOString();
  await z.provider.writer().upsertReminder(P, reminderTombstone(null, 'ancient', P, old));
  await startMac(y);
  await startMac(z);
  await linkMacs(y, z);
  assert.equal(y.record.get().personRows, 1);
  assert.equal(y.record.get().personDigest, await digestOf(y));

  // Z becomes the master: its take-over pulls Y. Y learns it is not the master: it keeps its row.
  await learn(z, 'dev-z');
  assert.equal(z.takeover.state()?.state, 'done');
  assert.deepEqual(await liveIds(z.provider), ['N']);
  await learn(y, 'dev-z');
  assert.deepEqual(await allIds(y.provider), ['N'], 'Y keeps it (an inert copy)');
  await sees(z, y, "Y's digest", (r) => r.personDigest === y.record.get().personDigest);
  // L5: the take-over recorded the digest Y's export carried (with the record's it saw): the puller does not pull Y once more.
  const took = pulledDigestOf(z.record.get())['dev-y'];
  assert.equal(took?.export, y.record.get().personDigest);
  assert.equal(took?.record, y.record.get().personDigest);
  z.exports.length = 0;
  await pullOn(z);
  assert.deepEqual(z.exports, [], 'no extra pull after the take-over');
  assert.deepEqual(await allIds(y.provider), ['N'], 'still there: the master pulled, and nothing is dropped');

  // N deleted on Z (a tombstone).
  const prev = (await z.provider.writer().getReminders(P)).find((x) => x.uid === 'N') ?? null;
  await z.provider.writer().upsertReminder(P, reminderTombstone(prev, 'N', P, new Date().toISOString()));
  assert.deepEqual(await allIds(z.provider), ['N', 'ancient'], 'both tombstones are there: nothing is purged');

  // The master goes back to Y: Y takes over from Z; Y's own stale live copy of N loses to Z's newer tombstone.
  await learn(z, 'dev-y');
  await learn(y, 'dev-y');
  assert.equal(y.takeover.state()?.state, 'done');
  assert.deepEqual(await liveIds(y.provider), [], 'N stays deleted');
  assert.deepEqual(await allIds(y.provider), ['N', 'ancient']);
  assert.deepEqual(await allIds(z.provider), ['N', 'ancient'], 'Z keeps its rows too');
});

test('A → B → A with rows on both: neither Mac’s store ever loses a row, and every note reaches whichever is the master', async () => {
  const a = mac('dev-a', 'dev-a');
  const b = mac('dev-b', 'dev-a');
  await a.provider.writer().upsertReminder(P, note('a1', 'made on A'));
  await b.provider.writer().upsertReminder(P, note('b0', 'B held this before'));
  await startMac(a);
  await startMac(b);
  await linkMacs(a, b);
  const seen = { a: new Set<string>(await allIds(a.provider)), b: new Set<string>(await allIds(b.provider)) };
  const check = async (): Promise<void> => {
    for (const [k, m] of [['a', a], ['b', b]] as const) {
      const now = new Set(await allIds(m.provider));
      for (const id of seen[k]) assert.ok(now.has(id), `${k} lost ${id}`);
      for (const id of now) seen[k].add(id);
    }
  };

  // A is the master and pulls B's b0 (B's digest differs from nothing).
  await sees(a, b, "B's digest", (r) => typeof r.personDigest === 'string' && r.personDigest !== '');
  await pullOn(a);
  assert.deepEqual(await liveIds(a.provider), ['a1', 'b0']);
  await check();

  // B becomes the master (takes A's rows), then writes a note; A learns it is not the master.
  await learn(b, 'dev-b');
  await learn(a, 'dev-b');
  await b.provider.writer().upsertReminder(P, note('b1', 'made on B'));
  await countOn(b);
  await check();
  await sees(b, a, "A's digest", (r) => r.personDigest === a.record.get().personDigest);
  await pullOn(b);
  assert.deepEqual(await liveIds(b.provider), ['a1', 'b0', 'b1']);
  await check();

  // A writes a stale note while it still thinks it is the master (a row on the non-master), then the master is set back to A.
  await a.provider.writer().upsertReminder(P, note('a2', 'written on A late'));
  await countOn(a);
  await check();
  await learn(b, 'dev-a');
  await learn(a, 'dev-a');
  assert.deepEqual(await liveIds(a.provider), ['a1', 'a2', 'b0', 'b1'], 'every note is on A');
  assert.deepEqual(await liveIds(b.provider), ['a1', 'b0', 'b1'], 'B keeps its copies');
  await check();
  // A pulls B's anything-new; B holds what A has plus its own: nothing is lost on either.
  await sees(a, b, "B's digest after", (r) => r.personDigest === b.record.get().personDigest);
  await pullOn(a);
  await check();
});

test('a row that lands on the source after a pull changes its digest and is pulled next time; an unchanged source is not asked again', async () => {
  const x = mac('dev-x', 'dev-x');
  const y = mac('dev-y', 'dev-x');
  await y.provider.writer().upsertReminder(P, note('early', 'before'));
  await startMac(x);
  await startMac(y);
  await linkMacs(x, y);
  await sees(x, y, "Y's digest", (r) => typeof r.personDigest === 'string' && r.personDigest !== '');
  await pullOn(x);
  assert.deepEqual(await liveIds(x.provider), ['early']);
  const first = pulledDigestOf(x.record.get())['dev-y']?.export;
  assert.ok(first);
  x.exports.length = 0;
  await pullOn(x);
  assert.deepEqual(x.exports, [], 'nothing changed: not asked');

  // Y goes on writing (it still holds itself to be the master, or just learned it is not): no time to wait for.
  await y.provider.writer().upsertReminder(P, note('late', 'written after the pull'));
  await countOn(y);
  assert.notEqual(y.record.get().personDigest, first);
  await sees(x, y, "Y's new digest", (r) => r.personDigest === y.record.get().personDigest);
  await pullOn(x);
  assert.deepEqual(x.exports, ['dev-y']);
  assert.deepEqual(await liveIds(x.provider), ['early', 'late']);
  assert.equal(pulledDigestOf(x.record.get())['dev-y']?.export, y.record.get().personDigest);
  // Y is not dropped, whatever happens: it still holds both.
  assert.deepEqual(await allIds(y.provider), ['early', 'late']);
});

test('H1/H2 (a): a stale record digest is made true by the export that finds it out, and the master pulls the device once, not again and again', async () => {
  const x = mac('dev-x', 'dev-x');
  const y = mac('dev-y', 'dev-x');
  await y.provider.writer().upsertReminder(P, note('n1', 'counted'));
  await startMac(x);
  await startMac(y);
  await linkMacs(x, y);
  await sees(x, y, "Y's digest", (r) => typeof r.personDigest === 'string' && r.personDigest !== '');
  const counted = String(y.record.get().personDigest);
  // A row lands on Y after its count and the record is not recounted (a failed recount, a write after the count).
  await y.provider.writer().upsertReminder(P, note('n2', 'landed after the count'));
  assert.equal(y.record.get().personDigest, counted);
  assert.notEqual(await digestOf(y), counted);
  await pullOn(x);
  assert.deepEqual(await liveIds(x.provider), ['n1', 'n2'], 'the export read the rows, not the record');
  // The door handed Y's record the digest it computed: the record is true again, and it reached the master.
  assert.deepEqual(y.republished, [await digestOf(y)]);
  assert.equal(y.record.get().personDigest, await digestOf(y));
  await sees(x, y, "Y's republished digest", (r) => r.personDigest === y.record.get().personDigest);
  // The pull recorded the record digest seen when it began and the export's; neither is the current record's, yet it is not due.
  const e = pulledDigestOf(x.record.get())['dev-y'];
  assert.equal(e?.export, await digestOf(y));
  assert.equal(e?.record, counted);
  x.exports.length = 0;
  for (let i = 0; i < 3; i++) await pullOn(x);
  assert.deepEqual(x.exports, [], 'not pulled again');
  assert.deepEqual(y.republished, [await digestOf(y)], 'nor republished again');
  // A real change after the pull is pulled once Y's record says so.
  await y.provider.writer().upsertReminder(P, note('n3', 'a real change'));
  await countOn(y);
  await sees(x, y, "Y's changed digest", (r) => r.personDigest === y.record.get().personDigest);
  await pullOn(x);
  assert.deepEqual(x.exports, ['dev-y']);
  assert.deepEqual(await liveIds(x.provider), ['n1', 'n2', 'n3']);
});

test('person.export hands the digest it computed to onExportDigest once per fresh read (not once per page); a throw there does not fail the export', async () => {
  const rows = [{ uid: 'a', updatedAt: T('1') }, { uid: 'b', updatedAt: T('2') }];
  const seen: string[] = [];
  const ops = buildOps({
    self: () => ({ deviceId: 'd', name: 'D', version: '2.0.0' }),
    isMaster: () => false,
    addCommand: async () => true,
    commandPosted: () => {},
    masterRequest: async () => null,
    personWrite: async () => {},
    personGet: async () => null,
    personRaw: async () => null,
    personExport: async (c) => (c === 'reminders' ? (rows as unknown as Doc[]) : []),
    onExportDigest: (d) => {
      seen.push(d);
      if (seen.length === 1) throw new Error('the record could not be patched');
    },
    setName: () => {},
    setLabel: () => {},
    devices: () => [],
    cardInUse: () => null,
    releaseCard: async () => {},
  } as OpsDeps);
  const call = (args: Doc): Promise<{ rows: unknown[]; digest?: string }> => ops['person.export']({} as never, args) as Promise<{ rows: unknown[]; digest?: string }>;
  const first = await call({ coll: 'reminders', limit: 1 });
  const want = rowsDigest({ reminders: rows });
  assert.equal(first.digest, want);
  assert.deepEqual(seen, [want]);
  // The other pages and collections of the same export reuse the snapshot: no second call.
  await call({ coll: 'reminders', after: 'a', limit: 1 });
  await call({ coll: 'briefingItems' });
  assert.deepEqual(seen, [want]);
  // A new export (its first page again) is a fresh read.
  await call({ coll: 'reminders' });
  assert.deepEqual(seen, [want, want]);
});

test('no clock is read: with the two Macs’ clocks a day apart (and a year), the pulls still happen, once per change', async () => {
  for (const skew of [86_400_000, -365 * 86_400_000]) {
    const m = mac('dev-m', 'dev-m', { skew });
    const y = mac('dev-y', 'dev-m', { skew: -skew });
    await y.provider.writer().upsertReminder(P, note('n1', 'one'));
    await startMac(m);
    await startMac(y);
    await linkMacs(m, y);
    await sees(m, y, "Y's digest", (r) => typeof r.personDigest === 'string' && r.personDigest !== '');
    await pullOn(m);
    assert.deepEqual(await liveIds(m.provider), ['n1'], `skew ${skew}`);
    m.exports.length = 0;
    await pullOn(m);
    assert.deepEqual(m.exports, [], 'equal digest: not pulled, whatever the clocks say');
    await y.provider.writer().upsertReminder(P, note('n2', 'two'));
    await countOn(y);
    await sees(m, y, "Y's new digest", (r) => r.personDigest === y.record.get().personDigest);
    await pullOn(m);
    assert.deepEqual(await liveIds(m.provider), ['n1', 'n2'], `skew ${skew}`);
    assert.equal(await total(y.provider), 2);
    await m.net.stop();
    await y.net.stop();
  }
});

test('only the master pulls: a Mac that is not the master asks nobody, whatever the records say', async () => {
  const m = mac('dev-m', 'dev-m');
  const y = mac('dev-y', 'dev-m');
  await y.provider.writer().upsertReminder(P, note('n', 'held by Y'));
  await startMac(m);
  await startMac(y);
  await linkMacs(m, y);
  await sees(m, y, "Y's digest", (r) => typeof r.personDigest === 'string' && r.personDigest !== '');
  m.view.master = 'dev-y';
  await pullOn(m);
  assert.deepEqual(m.exports, [], 'not the master: no pull');
  m.view.master = 'dev-m';
  await pullOn(m);
  assert.deepEqual(m.exports, ['dev-y']);
  assert.deepEqual(await liveIds(m.provider), ['n']);
});

// ── the code: nothing drops, nothing purges ──────────────────────────────────

test('the code has no drop, no handed file, no purge and no clock in the pull: the names are gone from person-pull.ts and the daemon, and the daemon does not call purgeTombstones', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const pull = readFileSync(join(here, 'person-pull.ts'), 'utf8');
  const daemon = readFileSync(join(here, '..', 'daemon.ts'), 'utf8');
  for (const name of ['dropPersonRows', 'keepHanded', 'dropDue', 'stoppedMasterNext', 'stoppedMasterAt', 'pulledStamp', 'handed-', 'removePersonRow', 'pulledFrom']) {
    assert.equal(pull.includes(name), false, `person-pull.ts still names ${name}`);
    assert.equal(daemon.includes(name), false, `daemon.ts still names ${name}`);
  }
  for (const name of ['purgeTombstones', 'PURGE_EVERY_MS', 'purgeTombstonesTick', 'tombstones:', 'dropTick', 'dropNow']) assert.equal(daemon.includes(name), false, `daemon.ts still names ${name}`);
  // The pull's decision reads no time: no Date, no timeMs, in the decision functions.
  const decision = pull.slice(pull.indexOf('export function pullDue'), pull.indexOf('// ── the pull'));
  assert.doesNotMatch(decision, /Date|timeMs|now\(/);
  // Nothing removes a row from the store in person-pull.ts.
  assert.doesNotMatch(pull, /\bdelete(Reminder|BriefingItem|BriefingRun|DailyLog)\b/);
});

// ── one writer of person rows at a time (section 36, M2) ─────────────────────

test('37 M4: the pull’s and the take-over’s merge import takes the person lock per row: it waits for a holder before its first row, and a holder queued behind a second import runs between its rows; nothing is left held', async () => {
  const provider = createMemoryProvider();
  const dir = tmpDir();
  const bundle = personBundle({
    self: 'dev-z',
    from: { provider: 'peer', device: 'dev-y' },
    rows: { reminders: [note('n1', 'held back')], briefingItems: [], briefingRuns: [], dailyLogs: [] } as never,
    now: new Date(),
  });
  const run = (): ReturnType<typeof importPerson> => importPerson({ provider, projectId: P, self: 'dev-z', dataDir: dir, target: { provider: 'memory', id: 'dev-z' }, bundle });
  let release!: () => void;
  const holder = withPersonLock(() => new Promise<void>((r) => (release = r)));
  let done = false;
  const imported = run().then((r) => {
    done = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(done, false, 'the import waits while another writer holds the lock (its row is written under it)');
  assert.deepEqual(await allIds(provider), [], 'and has written nothing');
  release();
  await holder;
  const r = await imported;
  assert.equal(r.ok, true);
  assert.deepEqual(await allIds(provider), ['n1']);
  // The lock is free afterwards (a holder behind an import that has begun runs between its rows, not after them: 37 M4 below).
  const second = personBundle({
    self: 'dev-z',
    from: { provider: 'peer', device: 'dev-y' },
    rows: { reminders: [note('n2', 'second')], briefingItems: [], briefingRuns: [], dailyLogs: [] } as never,
    now: new Date(),
  });
  const again = importPerson({ provider, projectId: P, self: 'dev-z', dataDir: dir, target: { provider: 'memory', id: 'dev-z' }, bundle: second });
  assert.equal((await again).ok, true);
  assert.deepEqual(await allIds(provider), ['n1', 'n2']);
  assert.equal(await withPersonLock(() => 'free'), 'free');
});

test('37 M4: the person lock is taken in one place per writer: the daemon’s auto-unpause and the merge import’s per-row write; importPerson and the take-over hold none (no lock inside another)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const daemon = readFileSync(join(here, '..', 'daemon.ts'), 'utf8');
  const takeover = readFileSync(join(here, 'master-takeover.ts'), 'utf8');
  const port = readFileSync(join(here, 'port-store.ts'), 'utf8');
  // daemon.ts: exactly one use, the unpause's read → tombstone.
  assert.equal((daemon.match(/withPersonLock\(/g) ?? []).length, 1);
  assert.match(daemon, /withPersonLock\(\(\) => tombstoneIfStill\(/);
  // master-takeover.ts: none (the whole import is no longer under it).
  assert.equal((takeover.match(/withPersonLock\(/g) ?? []).length, 0);
  // port-store.ts: exactly one use, around one row's re-read, merge and write inside the person-level write loop.
  assert.equal((port.match(/withPersonLock\(/g) ?? []).length, 1);
  const loop = port.slice(port.indexOf('for (const planned of rows)'));
  assert.match(loop.slice(0, 900), /await withPersonLock\(async \(\) => \{\s+const base = await personBase\(/);
});
