// The first start on Firestore (lib/first-copy.ts; docs/ks-flow-links-spec.md
// section 13): each device copies its own data from the flat layout 0.9 wrote
// into its own part of the database. One MemoryDocDb holds the flat layout and
// every part; each device has a temp data folder for its board-settings.json.
// Nothing here touches a real store or a real data folder.
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { MemoryDocDb } from './db/docdb.js';
import { Outbox, type DocStore } from './db/outbox.js';
import { createMemoryProvider } from './db/providers/memory.js';
import { DEFAULT_FIRESTORE_ROOT, devicePrefix } from './db/rooted.js';
import type { DbProvider } from './db/types.js';
import { firstCopy, PORT_PATH, readPort, type FirstCopyResult } from './first-copy.js';
import { runPortStore, stableJson, type StoreIdentity } from './port-store.js';
import { readBoardSettings, writeBoardSettings } from './sharedsettings.js';
import type { CodeVersion } from './versioning.js';

const made: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ksf-copy-'));
  made.push(d);
  return d;
};
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const P = 'proj';
const A = 'dev-a';
const B = 'dev-b';
const C = 'dev-c';
const D = 'dev-d';
const ROOT = DEFAULT_FIRESTORE_ROOT;
const part = (id: string): string => devicePrefix(ROOT, id);
const T = (n: number): string => new Date(Date.UTC(2026, 10, 29, 12, 0, n)).toISOString();
const RELEASE: CodeVersion = { version: '0.10.0', schemaVersion: 2, dev: false, devReason: null };
const DEV: CodeVersion = { version: '0.10.0', schemaVersion: 2, dev: true, devReason: 'branch multi-project' };
const FLAT_ID: StoreIdentity = { provider: 'memory', id: 'db', root: '' };
const partId = (id: string): StoreIdentity => ({ provider: 'memory', id: 'db', root: part(id) });

const BLOCKS = { briefing: { enabled: true }, notes: { enabled: true }, reminders: { enabled: true }, gcsArchive: { enabled: false }, transcriptBackup: { enabled: true } };

type Doc = Record<string, unknown>;
const owned = (deviceId?: string): Doc => (deviceId ? { deviceId } : {});

/** The flat layout as 0.9 left it: three devices' rows (D never starts here), rows with no device, person-level rows, another app's collection. */
function flatFixture(o: { settings?: boolean; devices?: boolean } = {}): Record<string, Doc> {
  const withDevices = o.devices !== false;
  const dev = (id: string): Doc => (withDevices ? owned(id) : {});
  const f: Record<string, Doc> = {
    'workUnits/KAR-1': { unitId: 'KAR-1', ...dev(A), title: 'one', updatedAt: T(1) },
    'workUnits/KAR-2': { unitId: 'KAR-2', ...dev(B), title: 'two', updatedAt: T(1) },
    'workUnits/KAR-4': { unitId: 'KAR-4', ...dev(D), title: 'four', updatedAt: T(1) },
    'workUnits/KAR-9': { unitId: 'KAR-9', title: 'orphan', updatedAt: T(1) },
    'sessions/S-a': { sessionId: 'S-a', ...dev(A), inProject: true, updatedAt: T(1) },
    'sessions/S-b': { sessionId: 'S-b', ...dev(B), inProject: true, updatedAt: T(1) },
    'sessions/S-n': { sessionId: 'S-n', inProject: true, updatedAt: T(1) },
    'backupUnits/U-a': { uid: 'U-a', ...dev(A), identifier: 'U-a', sessions: {}, lastArchivedAt: T(1) },
    'backupUnits/U-b': { uid: 'U-b', ...dev(B), identifier: 'U-b', sessions: {}, lastArchivedAt: T(1) },
    'backupUnits/U-n': { uid: 'U-n', identifier: 'U-n', sessions: {}, lastArchivedAt: T(1) },
    'backupRuns/R-a': { uid: 'R-a', ...dev(A), startedAt: T(2), trigger: 'daily', scope: 'x', pid: 1 },
    'backupRuns/R-b': { uid: 'R-b', ...dev(B), startedAt: T(3), trigger: 'daily', scope: 'x', pid: 1 },
    'backupRuns/R-n': { uid: 'R-n', startedAt: T(4), trigger: 'daily', scope: 'x', pid: 1 },
    'masterEvents/E-a': { uid: 'E-a', ...dev(A), at: T(5), kind: 'start', reason: 'x', by: 'daemon' },
    'masterEvents/E-d': { uid: 'E-d', ...dev(D), at: T(6), kind: 'start', reason: 'x', by: 'daemon' },
    'masterEvents/E-n': { uid: 'E-n', at: T(7), kind: 'start', reason: 'x', by: 'daemon' },
    'deviceCommands/c-a': { uid: 'c-a', ...(withDevices ? { to: A } : {}), command: 'ping', createdAt: T(8), status: 'ok' },
    'deviceCommands/c-b': { uid: 'c-b', ...(withDevices ? { to: B } : {}), command: 'ping', createdAt: T(9), status: 'ok' },
    'reminders/r1': { uid: 'r1', projectId: P, kind: 'note', text: 'note 1', createdAt: T(1) },
    'reminders/r2': { uid: 'r2', projectId: P, kind: 'custom', unitId: 'KAR-1', createdAt: T(1) },
    'briefingItems/i1': { uid: 'i1', status: 'open', dueAt: T(9), groupKey: 'g', updatedAt: T(1) },
    'briefingRuns/br1': { uid: 'br1', startedAt: T(1), status: 'ok' },
    'dailyLogs/2026-11-28': { uid: '2026-11-28', date: '2026-11-28', updatedAt: T(1) },
    'slack_names/U1': { uid: 'U1', name: 'Ana' },
    'slack_names/C1': { uid: 'C1', name: 'general' },
    // Another app's collection in the same database: never read, never copied.
    'slack_user_tokens/x': { secret: 'not ours' },
  };
  if (withDevices) {
    f[`devices/${A}`] = { deviceId: A, name: 'Mac A', label: 'A' };
    f[`devices/${B}`] = { deviceId: B, name: 'Mac B', label: 'B' };
    f[`devices/${D}`] = { deviceId: D, name: 'Mac D', label: 'D' };
  }
  if (o.settings !== false) f['meta/settings'] = { ...BLOCKS, masterDeviceId: A, sharedUpdatedAt: T(10), schemaVersion: 1, version: '0.9.3' };
  return f;
}

interface Dev {
  id: string;
  dir: string;
  part: DbProvider;
  flat: DbProvider;
}

function device(db: MemoryDocDb, id: string, file: Doc = {}): Dev {
  const dir = tmp();
  writeBoardSettings(dir, file);
  return { id, dir, part: createMemoryProvider({ db, prefix: part(id) }), flat: createMemoryProvider({ db }) };
}

function copy(d: Dev, o: { code?: CodeVersion; outbox?: Pick<Outbox, 'pending' | 'flush'> | null; partProvider?: DbProvider } = {}): Promise<FirstCopyResult> {
  return firstCopy({
    flat: d.flat,
    part: o.partProvider ?? d.part,
    self: d.id,
    projectId: P,
    dataDir: d.dir,
    code: o.code ?? RELEASE,
    outbox: o.outbox ?? null,
    flatIdentity: FLAT_ID,
    partIdentity: partId(d.id),
    now: () => new Date(T(30)),
  });
}

/** The docs of one part, by path relative to it (meta/port and meta/settings left out). */
function partDocs(db: MemoryDocDb, id: string): string[] {
  const pre = `${part(id)}/`;
  return [...db.docs.keys()]
    .filter((k) => k.startsWith(pre))
    .map((k) => k.slice(pre.length))
    .filter((k) => k !== PORT_PATH && k !== 'meta/settings')
    .sort();
}

/** The flat layout's bytes: every doc outside the parts, keys sorted. */
function flatBytes(db: MemoryDocDb, opts: { withoutMark?: boolean } = {}): string {
  const out: Record<string, unknown> = {};
  for (const [k, v] of db.docs) {
    if (k.startsWith(`${ROOT}/`)) continue;
    let doc = v;
    if (opts.withoutMark && k === 'meta/settings') {
      const { schemaVersion: _s, version: _v, versionBy: _b, versionAt: _a, markedFrom: _f, unmarkedAt: _u, unmarkedBy: _w, ...rest } = v as Doc;
      doc = rest;
    }
    out[k] = doc;
  }
  return stableJson(out);
}

const A_TAKES = [
  'backupRuns/R-a', 'backupRuns/R-n', 'backupUnits/U-a', 'backupUnits/U-n', 'briefingItems/i1', 'briefingRuns/br1',
  'dailyLogs/2026-11-28', 'deviceCommands/c-a', `devices/${A}`, 'masterEvents/E-a', 'masterEvents/E-n',
  'reminders/r1', 'reminders/r2', 'sessions/S-a', 'sessions/S-n', 'slack_names/C1', 'slack_names/U1', 'workUnits/KAR-1', 'workUnits/KAR-9',
].sort();
const B_TAKES = ['backupRuns/R-b', 'backupUnits/U-b', 'deviceCommands/c-b', `devices/${B}`, 'sessions/S-b', 'slack_names/C1', 'slack_names/U1', 'workUnits/KAR-2'].sort();

test('first copy as the master device: its own rows, the rows with no device, the person-level rows and the shared blocks', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = device(db, A);
  const r = await copy(a);
  assert.equal(r.state, 'copied');
  assert.deepEqual(partDocs(db, A), A_TAKES);
  if (r.state !== 'copied') return;
  assert.equal(r.port.master, true);
  assert.equal(r.port.from, 'flat');
  assert.deepEqual(r.port.counts, {
    workUnits: 2, sessions: 2, backupUnits: 2, backupRuns: 2, masterEvents: 2, deviceCommands: 1,
    reminders: 2, briefingItems: 1, briefingRuns: 1, dailyLogs: 1, slackNames: 2, record: 1,
  });
  // The rows with no device are stamped with this device.
  assert.equal((await db.get(`${part(A)}/workUnits/KAR-9`))?.deviceId, A);
  // The master device from the flat meta/settings, into the file with no masterAt; the blocks too.
  const file = readBoardSettings(a.dir);
  assert.equal(file.masterDeviceId, A);
  assert.equal('masterAt' in file, false);
  assert.deepEqual(file.notes, BLOCKS.notes);
  assert.deepEqual((await db.get(`${part(A)}/meta/settings`))?.briefing, BLOCKS.briefing);
  assert.ok(await readPort(a.part));
});

test('sessions not in the project are left out, and meta/port counts the ones that were this device’s to take', async () => {
  const lines: string[] = [];
  const mk = (): MemoryDocDb =>
    new MemoryDocDb({
      ...flatFixture(),
      'sessions/S-a-out': { sessionId: 'S-a-out', deviceId: A, inProject: false, updatedAt: T(1) },
      'sessions/S-a-out2': { sessionId: 'S-a-out2', deviceId: A, inProject: false, updatedAt: T(1) },
      'sessions/S-b-out': { sessionId: 'S-b-out', deviceId: B, inProject: false, updatedAt: T(1) },
      'sessions/S-n-out': { sessionId: 'S-n-out', inProject: false, updatedAt: T(1) },
    });
  // The master takes its own and those of no device.
  const db = mk();
  const a = device(db, A);
  const r = await firstCopy({ flat: a.flat, part: a.part, self: A, projectId: P, dataDir: a.dir, code: RELEASE, outbox: null, flatIdentity: FLAT_ID, partIdentity: partId(A), now: () => new Date(T(30)), log: (l) => lines.push(l) });
  assert.equal(r.state, 'copied');
  if (r.state !== 'copied') return;
  assert.deepEqual(r.port.left, { sessions: 3 });
  assert.ok(lines.some((l) => /3 session\(s\) of this device that are not in the project were not copied/.test(l)), lines.join('\n'));
  assert.deepEqual((await readPort(a.part))?.left, { sessions: 3 }, 'written into meta/port');
  assert.equal(partDocs(db, A).some((k) => k.includes('-out')), false, 'none of them was copied');
  assert.equal(r.port.counts.sessions, 2, 'the counts are unchanged');
  // Another device: only its own.
  const db2 = mk();
  const b = device(db2, B);
  const rb = await copy(b);
  assert.equal(rb.state, 'copied');
  if (rb.state === 'copied') assert.deepEqual(rb.port.left, { sessions: 1 });
  // A flat layout with none: zero, said nowhere.
  const db3 = new MemoryDocDb(flatFixture());
  const c = device(db3, A);
  const none: string[] = [];
  const r3 = await firstCopy({ flat: c.flat, part: c.part, self: A, projectId: P, dataDir: c.dir, code: RELEASE, outbox: null, flatIdentity: FLAT_ID, partIdentity: partId(A), now: () => new Date(T(30)), log: (l) => none.push(l) });
  if (r3.state === 'copied') assert.deepEqual(r3.port.left, { sessions: 0 });
  assert.equal(none.some((l) => /not in the project/.test(l)), false);
});

test('onCopying is called when the part has no meta/port, and not once it has', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = device(db, A);
  let n = 0;
  const run = (): Promise<FirstCopyResult> => firstCopy({ flat: a.flat, part: a.part, self: A, projectId: P, dataDir: a.dir, code: RELEASE, outbox: null, flatIdentity: FLAT_ID, partIdentity: partId(A), onCopying: () => void n++, now: () => new Date(T(30)) });
  assert.equal((await run()).state, 'copied');
  assert.equal(n, 1);
  assert.equal((await run()).state, 'done');
  assert.equal(n, 1, 'a part that was copied is not "copying"');
});

test('first copy as another device: its own rows and the Slack names only; no person-level rows, no rows without a device', async () => {
  const db = new MemoryDocDb(flatFixture());
  const b = device(db, B);
  const r = await copy(b);
  assert.equal(r.state, 'copied');
  assert.deepEqual(partDocs(db, B), B_TAKES);
  if (r.state === 'copied') assert.equal(r.port.master, false);
  assert.equal(readBoardSettings(b.dir).masterDeviceId, A, 'the master device named in the flat meta/settings');
  assert.equal(readBoardSettings(b.dir).notes, undefined, 'the shared blocks are the master’s to copy');
});

test('first copy on a brand-new device: takes nothing of anyone’s, is not the master', async () => {
  const db = new MemoryDocDb(flatFixture());
  const c = device(db, C);
  const r = await copy(c);
  assert.equal(r.state, 'copied');
  assert.deepEqual(partDocs(db, C), ['slack_names/C1', 'slack_names/U1']);
  if (r.state === 'copied') assert.equal(r.port.master, false);
  assert.equal(readBoardSettings(c.dir).masterDeviceId, A);
});

test('first copy with a master already named in board-settings.json: the file wins over the flat meta/settings', async () => {
  const db = new MemoryDocDb(flatFixture());
  const b = device(db, B, { masterDeviceId: B, masterAt: T(20) });
  const r = await copy(b);
  assert.equal(r.state, 'copied');
  if (r.state === 'copied') assert.equal(r.port.master, true);
  assert.ok(partDocs(db, B).includes('reminders/r1'));
  assert.equal(readBoardSettings(b.dir).masterAt, T(20), 'the person’s choice is kept');
});

test('first copy on an empty flat layout (a new Firestore project): copies nothing, meta/port with zero counts, this device is the master', async () => {
  const db = new MemoryDocDb();
  const c = device(db, C);
  const r = await copy(c);
  assert.equal(r.state, 'copied');
  assert.deepEqual(partDocs(db, C), []);
  if (r.state !== 'copied') return;
  assert.ok(Object.values(r.port.counts).every((n) => n === 0), JSON.stringify(r.port.counts));
  assert.equal(r.port.master, true);
  assert.equal(readBoardSettings(c.dir).masterDeviceId, C);
  assert.equal(r.marked, null, 'no flat meta/settings: nothing to mark');
  // Nothing at all was written to the flat layout.
  assert.deepEqual([...db.docs.keys()].filter((k) => !k.startsWith(`${ROOT}/`)), []);
});

test('first copy on a store from before devices (no meta/settings, no deviceId anywhere): this device is the master and takes every row', async () => {
  const db = new MemoryDocDb(flatFixture({ settings: false, devices: false }));
  const before = flatBytes(db);
  const c = device(db, C);
  const r = await copy(c);
  assert.equal(r.state, 'copied');
  const every = [...db.docs.keys()].filter((k) => !k.startsWith(`${ROOT}/`) && !k.startsWith('slack_user_tokens/') && k !== 'deviceCommands/c-a' && k !== 'deviceCommands/c-b').sort();
  assert.deepEqual(partDocs(db, C).filter((k) => !k.startsWith('deviceCommands/')), every);
  // Commands with no `to` are rows with no device too.
  assert.deepEqual(partDocs(db, C).filter((k) => k.startsWith('deviceCommands/')), ['deviceCommands/c-a', 'deviceCommands/c-b']);
  assert.equal(readBoardSettings(c.dir).masterDeviceId, C);
  assert.equal(flatBytes(db), before, 'nothing in the flat layout changed (no meta/settings: no mark)');
});

test('two devices starting 0.10 in the same minute: every flat row lands in exactly one part, another device’s in none, nothing twice', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = device(db, A);
  const b = device(db, B);
  const [ra, rb] = await Promise.all([copy(a), copy(b)]);
  assert.equal(ra.state, 'copied');
  assert.equal(rb.state, 'copied');
  const inA = new Set(partDocs(db, A));
  const inB = new Set(partDocs(db, B));
  for (const k of db.docs.keys()) {
    if (k.startsWith(`${ROOT}/`) || k === 'meta/settings' || k.startsWith('slack_names/')) continue;
    const n = (inA.has(k) ? 1 : 0) + (inB.has(k) ? 1 : 0);
    const of = (db.docs.get(k) as Doc).deviceId ?? (db.docs.get(k) as Doc).to;
    if (of === D || k === `devices/${D}` || k.startsWith('slack_user_tokens/')) assert.equal(n, 0, `${k}: another device’s row is in no part`);
    else assert.equal(n, 1, `${k}: in exactly one part`);
  }
  // The person-level rows and the rows with no device went to the master only.
  assert.ok(inA.has('reminders/r1') && !inB.has('reminders/r1'));
  assert.ok(inA.has('workUnits/KAR-9') && !inB.has('workUnits/KAR-9'));
});

/** A database that stops taking writes to one part after `n` of them (the Mac went to sleep half way). */
class CutOff extends MemoryDocDb {
  left: number | null = null;
  constructor(seed: Record<string, Doc>, private prefix: string) {
    super(seed);
  }
  private tick(paths: string[]): void {
    if (this.left === null || !paths.some((p) => p.startsWith(this.prefix))) return;
    if (this.left <= 0) throw Object.assign(new Error('offline'), { code: 'UNAVAILABLE' });
    this.left--;
  }
  override async write(ops: Parameters<MemoryDocDb['write']>[0]): Promise<void> {
    this.tick(ops.map((o) => o.path));
    return super.write(ops);
  }
  override async create(path: string, data: Doc): Promise<boolean> {
    this.tick([path]);
    return super.create(path, data);
  }
}

test('a copy cut off half way leaves no meta/port and no mark; the next start writes the same rows, none doubled or lost', async () => {
  const db = new CutOff(flatFixture(), `${part(A)}/`);
  const a = device(db, A);
  const flatBefore = flatBytes(db);
  db.left = 5;
  const first = await copy(a);
  assert.equal(first.state, 'waiting');
  assert.equal(await readPort(a.part), null, 'no meta/port');
  assert.equal(flatBytes(db), flatBefore, 'the cut-off run did not mark');
  const half = partDocs(db, A);
  assert.ok(half.length > 0 && half.length < A_TAKES.length, `half way: ${half.length}`);
  db.left = null;
  const second = await copy(a);
  assert.equal(second.state, 'copied');
  assert.deepEqual(partDocs(db, A), A_TAKES, 'every row once');
  // A third start finds meta/port: nothing is copied again.
  const writes = db.batches.length;
  const third = await copy(a);
  assert.equal(third.state, 'done');
  assert.equal(db.batches.length, writes);
});

test('the outbox not empty: the copy waits; once 0.9’s flat entry is sent, the copy reads it', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = device(db, A);
  let online = false;
  const store: DocStore = {
    async apply(ops) {
      if (!online) throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
      await db.write(ops);
    },
  };
  const ob = new Outbox(join(tmp(), 'outbox'), store, { log: () => {}, settleMs: 0 });
  await ob.write([{ op: 'set', path: 'reminders/r9', data: { uid: 'r9', projectId: P, kind: 'note', text: 'written offline by 0.9', createdAt: T(1) } }]);
  assert.equal(ob.pending(), 1);
  const r = await copy(a, { outbox: ob });
  assert.equal(r.state, 'waiting');
  if (r.state === 'waiting') assert.match(r.reason, /outbox/);
  assert.deepEqual(partDocs(db, A), [], 'nothing copied while it waits');
  online = true;
  const r2 = await copy(a, { outbox: ob });
  assert.equal(r2.state, 'copied');
  assert.equal((await db.get('reminders/r9'))?.text, 'written offline by 0.9', 'sent to the flat layout');
  assert.ok(partDocs(db, A).includes('reminders/r9'), 'and copied with the rest');
});

test('the flat layout is byte-identical after every copy, apart from the mark', async () => {
  const db = new MemoryDocDb(flatFixture());
  const before = flatBytes(db, { withoutMark: true });
  for (const id of [A, B, C]) assert.notEqual((await copy(device(db, id))).state, 'waiting');
  assert.equal(flatBytes(db, { withoutMark: true }), before);
});

test('the mark: a release build raises the flat meta/settings once its copy is done; a dev build never; a later release build marks a part a dev build copied', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = device(db, A);
  const dev = await copy(a, { code: DEV });
  assert.equal(dev.state, 'copied');
  assert.equal(dev.state === 'copied' && dev.marked, null);
  assert.equal((await db.get('meta/settings'))?.schemaVersion, 1, 'a dev build copies but never marks');
  const rel = await copy(a, { code: RELEASE });
  assert.equal(rel.state, 'done');
  const s = await db.get('meta/settings');
  assert.deepEqual([s?.schemaVersion, s?.version, s?.versionBy, s?.versionAt], [2, '0.10.0', A, T(30)]);
  assert.equal((await readPort(a.part))?.markedAt, T(30));
  // Only upward: a newer 0.9.x … never lowers it; a second start does not mark again.
  const writesBefore = db.batches.length;
  const again = await copy(a, { code: RELEASE });
  assert.equal(again.state === 'done' && again.marked, null);
  assert.equal(db.batches.length, writesBefore);
});

test('a part a store switch filled (meta/port.from is `switch`) never marks the flat layout, on any build, at any start; one the first copy made (`flat`) marks', async () => {
  for (const from of ['switch', 'flat'] as const) {
    const db = new MemoryDocDb(flatFixture());
    const a = device(db, A);
    await a.part.docDb!().create(PORT_PATH, { from, at: T(1), counts: {}, master: true, masterDeviceId: A, deviceId: A, markedAt: null });
    const flatBefore = flatBytes(db);
    const writesBefore = db.batches.length;
    // A dev build, a release build, and the release build again at a later start.
    for (const code of [DEV, RELEASE, RELEASE]) {
      const r = await copy(a, { code });
      assert.equal(r.state, 'done');
      if (from === 'switch') assert.equal(r.state === 'done' && r.marked, null);
    }
    const port = await readPort(a.part);
    if (from === 'switch') {
      assert.equal(port?.markedAt, null, 'the part never records a mark');
      assert.equal(flatBytes(db), flatBefore, 'the flat layout is untouched');
      assert.equal((await db.get('meta/settings'))?.schemaVersion, 1);
      assert.equal(db.batches.length, writesBefore, 'not one write');
    } else {
      assert.equal(port?.markedAt, T(30));
      assert.equal((await db.get('meta/settings'))?.schemaVersion, 2);
    }
  }
});

test('the mark comes after meta/port: a release build marks in the same run as its copy, never before', async () => {
  const db = new MemoryDocDb(flatFixture());
  const b = device(db, B);
  const r = await copy(b);
  assert.equal(r.state, 'copied');
  assert.equal(r.state === 'copied' && r.marked?.schemaVersion, 2);
  assert.ok(await readPort(b.part));
});

test('the first copy is a merge, never an exact set: a row the part already holds and the flat layout does not survives it, and a newer one is kept', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = device(db, A);
  // A cut-off earlier copy, or a store used before: a card only here, a card newer here, a note only here, a note edited here.
  await a.part.writer().upsertWorkUnit(P, { unitId: 'KAR-ONLY-HERE', deviceId: A, title: 'mine', updatedAt: T(1) } as never);
  await a.part.writer().upsertWorkUnit(P, { unitId: 'KAR-1', deviceId: A, title: 'newer here', updatedAt: T(99) } as never);
  await a.part.writer().upsertReminder(P, { uid: 'r-only-here', projectId: P, kind: 'note', text: 'mine', createdAt: T(1) } as never);
  // Edited here after the flat copy was made (a later time: an equal one is broken by the value, section 37).
  await a.part.writer().upsertReminder(P, { uid: 'r1', projectId: P, kind: 'note', text: 'edited here', createdAt: T(1), updatedAt: T(2) } as never);
  const r = await copy(a);
  assert.equal(r.state, 'copied');
  const units = (await a.part.source().getWorkUnits(P, A)).map((u) => u.unitId).sort();
  assert.deepEqual(units, ['KAR-1', 'KAR-9', 'KAR-ONLY-HERE']);
  assert.equal((await a.part.source().getWorkUnits(P, A)).find((u) => u.unitId === 'KAR-1')?.title, 'newer here');
  assert.deepEqual((await a.part.writer().getReminders(P)).map((x) => x.uid).sort(), ['r-only-here', 'r1', 'r2']);
  assert.equal((await a.part.writer().getReminders(P)).find((x) => x.uid === 'r1')?.text, 'edited here');
  assert.ok(r.state === 'copied' && r.import.colls.every((c) => !c.exact && c.remove.length === 0));
});

test('port-store unmark: the flat data format back to 1; needs a terminal or --yes; refuses without Firestore or without a flat meta/settings', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = device(db, A);
  await copy(a);
  assert.equal((await db.get('meta/settings'))?.schemaVersion, 2);
  const deps = (o: { tty?: boolean; flat?: boolean; yes?: boolean } = {}) => ({
    dataDir: a.dir,
    self: A,
    projectId: P,
    provider: a.part,
    identity: partId(A),
    flat: o.flat === false ? undefined : { provider: a.flat, identity: FLAT_ID },
    isTTY: o.tty ?? false,
    confirm: async () => o.yes ?? false,
    schemaVersion: 2,
    daemonSign: async () => null,
    now: () => new Date(T(40)),
  });
  const noTty = await runPortStore(['unmark'], deps());
  assert.equal(noTty.code, 1);
  assert.match(noTty.err.join(' '), /terminal, or pass --yes/);
  const no = await runPortStore(['unmark'], deps({ tty: true, yes: false }));
  assert.equal(no.code, 1);
  assert.equal((await db.get('meta/settings'))?.schemaVersion, 2, 'answered no: nothing changed');
  const pb = await runPortStore(['unmark', '--yes'], deps({ flat: false }));
  assert.equal(pb.code, 1);
  assert.match(pb.err.join(' '), /for a Firestore store/);
  const ok = await runPortStore(['unmark', '--yes'], deps());
  assert.equal(ok.code, 0, ok.err.join(' '));
  assert.match(ok.out[0], /data format 1 \(it was 2\), version 0\.9\.3 \(it was 0\.10\.0\)/);
  assert.match(ok.out.join(' '), /0\.9 on this database now writes to the old layout again/);
  assert.match(ok.out.join(' '), /no longer starts its update/);
  assert.equal((await db.get('meta/settings'))?.schemaVersion, 1);
  // A restart of the device that marked does not undo it.
  assert.equal((await copy(a)).state, 'done');
  assert.equal((await db.get('meta/settings'))?.schemaVersion, 1);
  // No flat meta/settings: refused.
  const empty = new MemoryDocDb();
  const e = device(empty, C);
  const none = await runPortStore(['unmark', '--yes'], { ...deps(), flat: { provider: e.flat, identity: FLAT_ID } });
  assert.equal(none.code, 1);
  assert.match(none.err.join(' '), /no meta\/settings/);
});

test('port-store export: without --own it reads the flat layout and says so first; --own reads this device’s part', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = device(db, A);
  await copy(a);
  const base = {
    dataDir: a.dir,
    self: A,
    projectId: P,
    provider: a.part,
    identity: partId(A),
    flat: { provider: a.flat, identity: FLAT_ID },
    schemaVersion: 2,
    daemonSign: async () => null,
    now: () => new Date(T(50)),
  };
  const whole = await runPortStore(['export', '--out', join(tmp(), 'b1')], base);
  assert.equal(whole.code, 0, whole.err.join(' '));
  assert.match(whole.out[0], /^Read the flat layout of the Firestore database: the old shared data ks-flow 0\.9 wrote, not this device's part/);
  assert.ok(whole.out.some((l) => l.includes('device-dev-d.json')), 'every device’s file, from the flat layout');
  const own = await runPortStore(['export', '--own', '--out', join(tmp(), 'b2')], base);
  assert.equal(own.code, 0, own.err.join(' '));
  assert.match(own.out[0], /^Exported this device only/);
  assert.ok(!own.out.some((l) => l.includes('device-dev-b.json')));
});

// ── unmark as a whole way back, and mark by hand ─────────────────────────────

const portDeps = (a: Dev, o: { tty?: boolean; flat?: boolean; yes?: boolean; version?: string; part?: DbProvider } = {}) => ({
  dataDir: a.dir,
  self: a.id,
  projectId: P,
  provider: o.part ?? a.part,
  identity: partId(a.id),
  flat: o.flat === false ? undefined : { provider: a.flat, identity: FLAT_ID },
  isTTY: o.tty ?? false,
  confirm: async () => o.yes ?? false,
  schemaVersion: 2,
  version: o.version ?? '0.10.0',
  daemonSign: async () => null,
  now: () => new Date(T(40)),
});

const numbers = async (db: MemoryDocDb): Promise<[unknown, unknown]> => {
  const s = await db.get('meta/settings');
  return [s?.schemaVersion, s?.version];
};

test('the mark records what it replaced: meta/port.markedFrom for this device, markedFrom in the flat meta/settings once, never overwritten', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = device(db, A);
  await copy(a);
  assert.deepEqual((await readPort(a.part))?.markedFrom, { schemaVersion: 1, version: '0.9.3' });
  assert.deepEqual((await db.get('meta/settings'))?.markedFrom, { schemaVersion: 1, version: '0.9.3' });
  // Another device, later, on a newer release: its own record is the original numbers, and the flat layout's record is not touched.
  const b = device(db, B);
  const newer: CodeVersion = { ...RELEASE, version: '0.10.1' };
  assert.equal((await copy(b, { code: newer })).state, 'copied');
  assert.deepEqual(await numbers(db), [2, '0.10.1']);
  assert.deepEqual((await readPort(b.part))?.markedFrom, { schemaVersion: 1, version: '0.9.3' });
  assert.deepEqual((await db.get('meta/settings'))?.markedFrom, { schemaVersion: 1, version: '0.9.3' });
  // A device whose mark changed nothing records no markedFrom.
  const c = device(db, C);
  await copy(c, { code: newer });
  assert.equal((await readPort(c.part))?.markedFrom, undefined);
  assert.ok((await readPort(c.part))?.markedAt);
});

test('unmark puts BOTH numbers back and says a person did it; no daemon on any device marks that layout afterwards', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = device(db, A);
  await copy(a);
  assert.deepEqual(await numbers(db), [2, '0.10.0']);
  const r = await runPortStore(['unmark', '--yes'], portDeps(a));
  assert.equal(r.code, 0, r.err.join(' '));
  assert.deepEqual(await numbers(db), [1, '0.9.3']);
  const s = await db.get('meta/settings');
  assert.deepEqual([s?.unmarkedAt, s?.unmarkedBy], [T(40), A]);
  assert.match(r.out.join('\n'), /writes to the old layout again/);
  assert.match(r.out.join('\n'), /no longer starts its update/);
  assert.match(r.out.join('\n'), /ks-flow port-store mark/);
  // A second device that has not marked yet copies, and does not mark: the layout is left as the person put it.
  const flatBefore = flatBytes(db);
  const b = device(db, B);
  const rb = await copy(b);
  assert.equal(rb.state, 'copied');
  assert.equal(rb.state === 'copied' && rb.marked, null);
  assert.equal(rb.state === 'copied' && rb.unmarked, true, 'the daemon says so in its log');
  assert.equal(flatBytes(db), flatBefore, 'the flat layout is untouched');
  assert.equal((await readPort(b.part))?.markedAt, null, 'and not remembered as marked');
  const writes = db.batches.length;
  // …at any later start, on any device, a release build or not.
  for (const code of [RELEASE, { ...RELEASE, version: '0.11.0' }]) {
    for (const dev of [a, b]) {
      const again = await copy(dev, { code });
      assert.equal(again.state, 'done');
      assert.equal(again.state === 'done' && again.marked, null);
    }
  }
  assert.deepEqual(await numbers(db), [1, '0.9.3']);
  assert.equal(db.batches.length, writes, 'not one more write at any later start');
});

test('unmark from a device that never marked uses the flat layout’s own record; with no record at all the format goes to 1 and the version stays', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = device(db, A);
  await copy(a);
  const b = device(db, B);
  await copy(b); // B's mark changed nothing (A marked the same release): no markedFrom of its own
  assert.equal((await readPort(b.part))?.markedFrom, undefined);
  const r = await runPortStore(['unmark', '--yes'], portDeps(b));
  assert.equal(r.code, 0, r.err.join(' '));
  assert.deepEqual(await numbers(db), [1, '0.9.3']);
  // A layout marked by a build that wrote no record: only the data format can be put back.
  const old = new MemoryDocDb(flatFixture());
  await old.write([{ op: 'merge', path: 'meta/settings', data: { schemaVersion: 2, version: '0.10.0' } }]);
  const c = device(old, C);
  await c.part.docDb!().create(PORT_PATH, { from: 'flat', at: T(1), counts: {}, master: false, masterDeviceId: A, deviceId: C, markedAt: T(2) });
  const r2 = await runPortStore(['unmark', '--yes'], portDeps(c));
  assert.equal(r2.code, 0, r2.err.join(' '));
  assert.deepEqual(await numbers(old), [1, '0.10.0']);
  assert.match(r2.out.join('\n'), /No record says what the mark replaced/);
});

test('mark by hand: after an unmark it marks again and clears unmarkedAt; needs a terminal or --yes', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = device(db, A);
  await copy(a);
  await runPortStore(['unmark', '--yes'], portDeps(a));
  assert.deepEqual(await numbers(db), [1, '0.9.3']);
  const noTty = await runPortStore(['mark'], portDeps(a));
  assert.equal(noTty.code, 1);
  assert.match(noTty.err.join(' '), /terminal, or pass --yes/);
  const no = await runPortStore(['mark'], portDeps(a, { tty: true, yes: false }));
  assert.equal(no.code, 1);
  assert.deepEqual(await numbers(db), [1, '0.9.3'], 'answered no: nothing changed');
  const ok = await runPortStore(['mark', '--yes'], portDeps(a));
  assert.equal(ok.code, 0, ok.err.join(' '));
  assert.deepEqual(await numbers(db), [2, '0.10.0']);
  const s = await db.get('meta/settings');
  assert.deepEqual([s?.unmarkedAt, s?.unmarkedBy], [null, null], 'cleared');
  assert.deepEqual(s?.markedFrom, { schemaVersion: 1, version: '0.9.3' }, 'the record of the first mark stays');
  // Daemons mark again from here on (a device that had not yet marked does).
  const b = device(db, B);
  const rb = await copy(b);
  assert.equal(rb.state, 'copied');
  assert.ok((await readPort(b.part))?.markedAt);
  // Marking again with nothing to change says so.
  const again = await runPortStore(['mark', '--yes'], portDeps(a));
  assert.equal(again.code, 0);
  assert.match(again.out.join(' '), /already marked/);
});

test('mark by hand refuses on PocketBase, with no flat meta/settings, and while this device’s copy is not done', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = device(db, A);
  const pb = await runPortStore(['mark', '--yes'], portDeps(a, { flat: false }));
  assert.equal(pb.code, 1);
  assert.match(pb.err.join(' '), /for a Firestore store/);
  const notDone = await runPortStore(['mark', '--yes'], portDeps(a));
  assert.equal(notDone.code, 1);
  assert.match(notDone.err.join(' '), /copy into its own part .* is not done/);
  assert.deepEqual(await numbers(db), [1, '0.9.3']);
  const empty = new MemoryDocDb();
  const e = device(empty, C);
  const none = await runPortStore(['mark', '--yes'], portDeps(e));
  assert.equal(none.code, 1);
  assert.match(none.err.join(' '), /no meta\/settings/);
  // A part a store switch filled is not this Mac's old home.
  const sw = new MemoryDocDb(flatFixture());
  const s = device(sw, A);
  await s.part.docDb!().create(PORT_PATH, { from: 'switch', at: T(1), counts: {}, master: true, masterDeviceId: A, deviceId: A, markedAt: null });
  const rs = await runPortStore(['mark', '--yes'], portDeps(s));
  assert.equal(rs.code, 1);
  assert.match(rs.err.join(' '), /store move/);
});

test('the flat layout is byte-identical through mark, unmark and mark again, apart from the mark’s own fields', async () => {
  const db = new MemoryDocDb(flatFixture());
  const before = flatBytes(db, { withoutMark: true });
  const a = device(db, A);
  await copy(a);
  await runPortStore(['unmark', '--yes'], portDeps(a));
  await runPortStore(['mark', '--yes'], portDeps(a));
  await runPortStore(['unmark', '--yes'], portDeps(a));
  assert.equal(flatBytes(db, { withoutMark: true }), before);
  // Only meta/settings was ever written in the flat layout.
  for (const batch of db.batches) for (const o of batch) if (!o.path.startsWith(`${ROOT}/`)) assert.equal(o.path, 'meta/settings');
});
