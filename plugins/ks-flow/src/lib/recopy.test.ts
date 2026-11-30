// Back to ks-flow 0.9 after the first-start copy (lib/recopy.ts;
// docs/ks-flow-links-spec.md section 27). One MemoryDocDb holds the flat layout
// and each device's part; each device has a temp data folder. Nothing here
// touches a real store, a real data folder or a running daemon.
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { COPY_BLOCK, copyBlock, readCopyState, writeCopyState } from './copy-gate.js';
import { MemoryDocDb } from './db/docdb.js';
import { createMemoryProvider } from './db/providers/memory.js';
import { stampAll } from './person-rows.js';
import { DEFAULT_FIRESTORE_ROOT, devicePrefix, refusePersonWrites } from './db/rooted.js';
import { Outbox, type DocStore, type OutboxEntry, type StoreOp } from './db/outbox.js';
import type { DbProvider, DocDb } from './db/types.js';
import { readDeviceFile } from './device.js';
import { firstCopy, pickMaster, PORT_PATH, readPort } from './first-copy.js';
import { lockPath, MOVING_SENTENCE } from './move-lock.js';
import { stableJson, type StoreIdentity } from './port-store.js';
import { ranAfterCopy, recopyCheck, recopyGate, recopySentence, runKeepPart, runRecopy, type RecopyDeps } from './recopy.js';
import { readBoardSettings, writeBoardSettings } from './sharedsettings.js';
import type { CodeVersion } from './versioning.js';

const made: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ksf-recopy-'));
  made.push(d);
  return d;
};
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const P = 'proj';
const A = 'dev-a';
const B = 'dev-b';
const ROOT = DEFAULT_FIRESTORE_ROOT;
const part = (id: string): string => devicePrefix(ROOT, id);
/** Minutes after 2026-11-20 09:00 UTC. */
const M = (min: number): string => new Date(Date.UTC(2026, 10, 20, 9, min)).toISOString();
const RELEASE: CodeVersion = { version: '0.10.0', schemaVersion: 2, dev: false, devReason: null };
const BRANCH: CodeVersion = { version: '0.10.0', schemaVersion: 2, dev: true, devReason: 'branch multi-project' };
const FLAT_ID: StoreIdentity = { provider: 'memory', id: 'db', root: '' };
const partId = (id: string): StoreIdentity => ({ provider: 'memory', id: 'db', root: part(id) });
type Doc = Record<string, unknown>;

/** The flat layout as 0.9 left it: A (the master) and B, each heartbeating. */
function flatFixture(): Record<string, Doc> {
  return {
    'meta/settings': { masterDeviceId: A, sharedUpdatedAt: M(0), schemaVersion: 1, version: '0.9.3' },
    [`devices/${A}`]: { deviceId: A, name: 'Mac A', label: 'A', lastSeenAt: M(-1) },
    [`devices/${B}`]: { deviceId: B, name: 'Mac B', label: 'B', lastSeenAt: M(-1) },
    'workUnits/KAR-1': { unitId: 'KAR-1', deviceId: A, title: 'one', updatedAt: M(-5) },
    'workUnits/KAR-2': { unitId: 'KAR-2', deviceId: B, title: 'two', updatedAt: M(-5) },
    'reminders/r1': { uid: 'r1', projectId: P, kind: 'note', text: 'note 1', createdAt: M(-5) },
    'reminders/r2': { uid: 'r2', projectId: P, kind: 'note', text: 'note 2', createdAt: M(-5) },
    'slack_names/U1': { uid: 'U1', name: 'Ana' },
  };
}

interface Mac {
  id: string;
  dir: string;
  part: DbProvider;
  flat: DbProvider;
}

function mac(db: MemoryDocDb, id: string): Mac {
  const dir = tmp();
  writeBoardSettings(dir, {});
  return { id, dir, part: createMemoryProvider({ db, prefix: part(id) }), flat: createMemoryProvider({ db }) };
}

const copyOpts = (m: Mac, code: CodeVersion, at: string) => ({
  flat: m.flat,
  part: m.part,
  self: m.id,
  projectId: P,
  dataDir: m.dir,
  code,
  outbox: null,
  flatIdentity: FLAT_ID,
  partIdentity: partId(m.id),
  now: () => new Date(at),
});

/** The flat layout's bytes (every doc outside the parts). */
function flatBytes(db: MemoryDocDb): string {
  return stableJson(Object.fromEntries([...db.docs.entries()].filter(([k]) => !k.startsWith(`${ROOT}/`)).sort(([x], [y]) => (x < y ? -1 : 1))));
}
/** Every doc, the parts included. */
const allBytes = (db: MemoryDocDb): string => stableJson(Object.fromEntries([...db.docs.entries()].sort(([x], [y]) => (x < y ? -1 : 1))));

/**
 * The owner's trial: a branch build copied on day 0 (09:00) and never marked;
 * the trial wrote into the part; then back to 0.9, which wrote into the flat
 * layout and kept its heartbeat going until 10:00.
 */
async function trialThenBack(): Promise<{ db: MemoryDocDb; a: Mac; b: Mac }> {
  const db = new MemoryDocDb(flatFixture());
  const a = mac(db, A);
  const b = mac(db, B);
  assert.equal((await firstCopy(copyOpts(a, BRANCH, M(0)))).state, 'copied');
  assert.equal((await firstCopy(copyOpts(b, BRANCH, M(0)))).state, 'copied');
  assert.equal(db.docs.get('meta/settings')?.schemaVersion, 1, 'a branch build never marks');
  // The trial, in the parts.
  await a.part.writer().upsertReminder(P, { uid: 'trial-note', projectId: P, kind: 'note', text: 'made in the trial', createdAt: M(10) } as never);
  await a.part.writer().upsertWorkUnit(P, { unitId: 'KAR-T', deviceId: A, title: 'trial card', updatedAt: M(10) } as never);
  await b.part.writer().upsertWorkUnit(P, { unitId: 'KAR-TB', deviceId: B, title: 'trial card on B', updatedAt: M(10) } as never);
  // Back on 0.9: a new note, an edited note, a new card for each Mac, and the heartbeats.
  db.docs.set('reminders/r-09', { uid: 'r-09', projectId: P, kind: 'note', text: 'written on 0.9 later', createdAt: M(40) });
  db.docs.set('reminders/r1', { uid: 'r1', projectId: P, kind: 'note', text: 'note 1, edited on 0.9', createdAt: M(-5) });
  db.docs.set('workUnits/KAR-3', { unitId: 'KAR-3', deviceId: A, title: 'made on 0.9', updatedAt: M(41) });
  db.docs.set('workUnits/KAR-4', { unitId: 'KAR-4', deviceId: B, title: 'made on 0.9 by B', updatedAt: M(41) });
  db.docs.set(`devices/${A}`, { ...db.docs.get(`devices/${A}`), lastSeenAt: M(60) });
  db.docs.set(`devices/${B}`, { ...db.docs.get(`devices/${B}`), lastSeenAt: M(60) });
  return { db, a, b };
}

const check = (m: Mac, held = false, told: string[] = []) =>
  recopyCheck({ flat: m.flat, part: m.part, self: m.id, dataDir: m.dir, held, problem: (s) => told.push(s), heldStore: { self: { deviceId: m.id, defaultName: m.id }, running: { kind: 'firestore', project: 'p', mode: 'cloud' } } });

test('ranAfterCopy: a heartbeat more than two minutes after the copy (or the recopy); a part a move filled never', () => {
  assert.equal(ranAfterCopy({ from: 'flat', at: M(0) }, M(2)), null, 'two minutes: the heartbeat 0.9 sent as it stopped');
  assert.deepEqual(ranAfterCopy({ from: 'flat', at: M(0) }, M(3)), { copiedAt: M(0), lastSeenAt: M(3) });
  assert.equal(ranAfterCopy({ from: 'flat', at: M(0) }, M(-1)), null);
  assert.equal(ranAfterCopy({ from: 'flat', at: M(0), recopiedAt: M(60) }, M(61)), null, 'compared with the recopy');
  assert.equal(ranAfterCopy({ from: 'switch', at: M(0) }, M(60)), null);
  assert.equal(ranAfterCopy({ from: 'flat', at: M(0) }, undefined), null);
  assert.equal(ranAfterCopy({ from: 'flat', at: M(0) }, 'not a time'), null);
});

test('0.9 ran after the copy: the start check holds (device.json, then the gate with its sentence, store:recopy once); nothing is written to the store, nothing is marked', async () => {
  const { db, a } = await trialThenBack();
  const before = allBytes(db);
  const told: string[] = [];
  const r = await check(a, false, told);
  assert.equal(r.state, 'held');
  const sentence = "This Mac ran ks-flow 0.9 after its data was copied on 2026-11-20. What 0.9 wrote since is not in this Mac's part of the store. Run: ks-flow port-store recopy";
  assert.equal(recopySentence(M(0)), sentence);
  assert.deepEqual(told, [sentence]);
  const gate = readCopyState(a.dir);
  assert.equal(gate?.state, 'copying');
  assert.equal(gate?.sentence, sentence);
  assert.deepEqual(gate?.recopy, { copiedAt: M(0), lastSeenAt: M(60) });
  assert.equal(copyBlock(a.dir), sentence, 'every CLI and board write is held with it');
  assert.equal(readDeviceFile(a.dir)?.store?.held, 'recopy');
  // Looking again (every minute) tells nobody twice.
  assert.equal((await check(a, true, told)).state, 'held');
  assert.equal(told.length, 1);
  assert.equal(allBytes(db), before, 'not a byte written to the store, the flat layout not marked');
  assert.equal(db.docs.get('meta/settings')?.schemaVersion, 1);
  // The daemon: the check runs after the left-store check, before the first copy (which marks), on Firestore only.
  const daemon = readFileSync(join(import.meta.dirname, '..', 'daemon.ts'), 'utf8');
  const ready = daemon.slice(daemon.indexOf('async function storeReady()'));
  const order = ['await holdOnLeftStore();', 'if (!FLAT) {', 'await holdOnRecopy();', 'r = await firstCopy(firstCopyOptions());'].map((s) => ready.indexOf(s));
  assert.ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])), `order ${order}`);
  assert.match(daemon, /problem\('store:recopy', 'Store recopy', sentence\)/);
});

test('no hold: 0.9’s heartbeat older than the copy; a part a store move filled; no devices/<self> in the old layout; a part not copied yet. An unmarked old layout is checked like any other', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = mac(db, A);
  // Not copied yet: clear (the first copy runs next).
  assert.deepEqual(await check(a), { state: 'clear', opened: false });
  await firstCopy(copyOpts(a, BRANCH, M(0)));
  assert.deepEqual(await check(a), { state: 'clear', opened: false }, 'the heartbeat is from before the copy');
  db.docs.set(`devices/${A}`, { ...db.docs.get(`devices/${A}`), lastSeenAt: M(2) });
  assert.equal((await check(a)).state, 'clear', 'within two minutes');
  // A part a move filled: not checked, whatever the old layout says.
  db.docs.set(`devices/${A}`, { ...db.docs.get(`devices/${A}`), lastSeenAt: M(90) });
  db.docs.set(`${part(A)}/${PORT_PATH}`, { ...db.docs.get(`${part(A)}/${PORT_PATH}`), from: 'switch' });
  assert.equal((await check(a)).state, 'clear');
  db.docs.set(`${part(A)}/${PORT_PATH}`, { ...db.docs.get(`${part(A)}/${PORT_PATH}`), from: 'flat' });
  // An old layout with unmarkedAt (the way back to 0.9): checked.
  db.docs.set('meta/settings', { ...db.docs.get('meta/settings'), unmarkedAt: M(30), unmarkedBy: A });
  assert.equal((await check(a)).state, 'held');
  // No devices/<self> in the old layout: nothing to say; the hold this check wrote is opened again.
  db.docs.delete(`devices/${A}`);
  assert.deepEqual(await check(a), { state: 'clear', opened: true });
  assert.equal(readCopyState(a.dir)?.state, 'done');
  // PocketBase has no old layout: the daemon does not run the check there, and opens a recopy hold it finds.
  const daemon = readFileSync(join(import.meta.dirname, '..', 'daemon.ts'), 'utf8');
  assert.match(daemon, /if \(!FLAT\) \{\n\s+\/\/ No old layout here[^\n]*\n\s+try \{\n\s+if \(openCheckHold\(DATA_DIR, 'recopy'\)\)/);
  assert.match(daemon, /async function holdOnRecopy\(\): Promise<void> \{\n\s+if \(!FLAT\) return;/);
});

/** runRecopy's deps for a Mac: no terminal, ks-flow stopped. */
function deps(m: Mac, over: Partial<RecopyDeps> = {}): RecopyDeps & { said: string[] } {
  const said: string[] = [];
  return {
    dataDir: m.dir,
    self: m.id,
    projectId: P,
    provider: m.part,
    identity: partId(m.id),
    flat: { provider: m.flat, identity: FLAT_ID },
    schemaVersion: 2,
    isTTY: false,
    ask: async () => assert.fail('no question'),
    daemonSign: async () => null,
    now: () => new Date(M(120)),
    log: (l) => said.push(l),
    said,
    ...over,
  };
}

test('recopy refuses: without a terminal or --yes; while ks-flow runs; on PocketBase; on a part a move filled; with --yes and no terminal when it would remove rows', async () => {
  const { db, a } = await trialThenBack();
  const before = allBytes(db);
  assert.match((await runRecopy(deps(a), false)).err[0], /a person decides that\. Run it in a terminal, or pass --yes after the person agreed\. Nothing was changed\.$/);
  const running = await runRecopy(deps(a, { daemonSign: async () => 'the launchd agent com.ksflow.ingester is loaded, running, pid 42' }), true);
  assert.deepEqual(running.err, ['ks-flow is running (the launchd agent com.ksflow.ingester is loaded, running, pid 42). Run ks-flow stop first, then run this again. Nothing was changed.']);
  assert.equal((await runRecopy(deps(a, { flat: undefined }), true)).err[0], 'recopy is for a Firestore store. This Mac uses another store, which has no old layout to copy from. Nothing was changed.');
  // --yes without a terminal: it would remove the trial's rows, so it stops and says where to run it.
  const d = deps(a);
  const r = await runRecopy(d, true);
  assert.equal(r.code, 1);
  assert.deepEqual(r.err, ["It would remove 2 row(s) from this Mac's part. Without a terminal this stops here. Run it in a terminal: ks-flow port-store recopy", 'Nothing was changed.']);
  assert.ok(d.said.includes('  reminders: 1 to add, 1 to replace (0 newer here), 1 to remove'), d.said.join('\n'));
  assert.ok(d.said.includes('  workUnits: 1 to add, 0 to replace (0 newer here), 1 to remove'), d.said.join('\n'));
  // At a terminal, the person types something else.
  const no = await runRecopy(deps(a, { isTTY: true, ask: async () => 'y' }), false);
  assert.deepEqual(no.err, ['You did not type yes. Nothing was changed.']);
  // --yes at a terminal does not answer a removal: it still asks.
  const asked: string[] = [];
  await runRecopy(deps(a, { isTTY: true, ask: async (q) => (asked.push(q), 'no') }), true);
  assert.deepEqual(asked, ['Type yes to copy: ']);
  assert.equal(allBytes(db), before, 'nothing was written by any of them');
  // A part a move filled.
  db.docs.set(`${part(A)}/${PORT_PATH}`, { ...db.docs.get(`${part(A)}/${PORT_PATH}`), from: 'switch' });
  assert.match((await runRecopy(deps(a, { isTTY: true, ask: async () => 'yes' }), false)).err[0], /^Refused: this Mac's part was filled by a store move\./);
});

test('recopy on the master: 0.9’s later rows come, a row 0.9 changed is replaced, the trial’s rows go to the removed file; recopiedAt written with at kept; the old layout byte-identical; then the start check passes and a release build marks', async () => {
  const { db, a } = await trialThenBack();
  const told: string[] = [];
  assert.equal((await check(a, false, told)).state, 'held');
  const flat = flatBytes(db);
  const portBefore = (await readPort(a.part))!;
  const d = deps(a, { isTTY: true, ask: async () => 'yes' });
  const r = await runRecopy(d, false);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal(r.out[0], 'Copied again: 2 added, 1 replaced, 2 removed.');
  assert.match(r.out[1], /^The removed rows are kept in .*\/port\/removed-.*\.json\.$/);
  assert.deepEqual(r.out.slice(2), ['The old layout was not changed.', 'Start ks-flow now: ks-flow start']);
  assert.ok(d.said.includes('This Mac is the master: its notes, reminders and Briefing come too.'));
  // The part now holds what the old layout holds for A.
  const rem = await a.part.writer().getReminders(P);
  assert.deepEqual(rem.map((x) => x.uid).sort(), ['r-09', 'r1', 'r2']);
  assert.equal(rem.find((x) => x.uid === 'r1')?.text, 'note 1, edited on 0.9');
  assert.ok(await a.part.devices().getWorkUnit('KAR-3'));
  assert.equal(await a.part.devices().getWorkUnit('KAR-T'), null);
  assert.equal(await a.part.devices().getWorkUnit('KAR-2'), null, 'another Mac’s card never comes');
  // The trial's rows are kept in the removed file.
  const removed = readdirSync(join(a.dir, 'port')).filter((f) => f.startsWith('removed-'));
  assert.equal(removed.length, 1);
  const kept = JSON.parse(readFileSync(join(a.dir, 'port', removed[0]), 'utf8')) as Record<'removed' | 'replaced', Record<string, Doc[]>>;
  assert.deepEqual(kept.removed.reminders.map((x) => x.uid), ['trial-note']);
  assert.deepEqual(kept.removed.workUnits.map((x) => x.unitId), ['KAR-T']);
  // The row 0.9 changed: the part's version from before is kept too.
  assert.deepEqual(kept.replaced.reminders.map((x) => [x.uid, x.text]), [['r1', 'note 1']]);
  // meta/port: recopiedAt added; at, markedAt, markedFrom kept.
  const port = (await readPort(a.part))!;
  assert.equal(port.recopiedAt, M(120));
  assert.equal(port.at, portBefore.at);
  assert.equal(port.markedAt ?? null, portBefore.markedAt ?? null);
  assert.equal(flatBytes(db), flat, 'the old layout is byte for byte as it was');
  // The next start: the check passes and opens the hold; a release build then marks.
  assert.deepEqual(await check(a), { state: 'clear', opened: true });
  assert.equal(readCopyState(a.dir)?.state, 'done');
  const next = await firstCopy(copyOpts(a, RELEASE, M(121)));
  assert.equal(next.state, 'done');
  assert.ok(next.state === 'done' && next.marked, 'marked');
  assert.equal(db.docs.get('meta/settings')?.schemaVersion, 2);
  // A second recopy has nothing to remove: --yes without a terminal goes on and only writes recopiedAt again.
  const again = await runRecopy(deps(a, { now: () => new Date(M(130)) }), true);
  assert.equal(again.code, 0, again.err.join('\n'));
  assert.equal(again.out[0], 'Copied again: 0 added, 0 replaced, 0 removed.');
  assert.equal((await readPort(a.part))?.recopiedAt, M(130));
});

test('recopy on a Mac that is not the master: only its own rows; no person-level row is planned or written', async () => {
  const { db, b } = await trialThenBack();
  const d = deps(b, { isTTY: true, ask: async () => 'yes' });
  const r = await runRecopy(d, false);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.ok(d.said.includes('This Mac is not the master: only its own rows come.'));
  assert.ok(!d.said.some((l) => /reminders|briefing|dailyLogs/.test(l)), d.said.join('\n'));
  assert.ok(await b.part.devices().getWorkUnit('KAR-4'));
  assert.equal(await b.part.devices().getWorkUnit('KAR-TB'), null);
  assert.equal(await b.part.devices().getWorkUnit('KAR-3'), null, 'A’s card stays A’s');
  assert.deepEqual((await b.part.writer().getReminders(P)).map((x) => x.uid), []);
  assert.ok(existsSync(join(b.dir, 'port')));
  // A's part is untouched by B's recopy.
  assert.ok(await db.get(`${part(A)}/reminders/trial-note`));
});

// ── review round 17, findings 14, 16, 17, 18 and 20 (spec section 32) ─────────────

/** A Mac that copied on day 0, with a part row that is NEWER than the old layout's (nothing to remove, one row to replace). */
async function copiedWithNewerRow(): Promise<{ db: MemoryDocDb; a: Mac }> {
  const db = new MemoryDocDb(flatFixture());
  const a = mac(db, A);
  assert.equal((await firstCopy(copyOpts(a, BRANCH, M(0)))).state, 'copied');
  await a.part.writer().upsertWorkUnit(P, { unitId: 'KAR-1', deviceId: A, title: 'edited in the part', updatedAt: M(30) } as never);
  return { db, a };
}

test('14: the plan shows `newer here` per collection; a newer row replaced needs the typed yes, and --yes without a terminal stops there', async () => {
  const { db, a } = await copiedWithNewerRow();
  const before = allBytes(db);
  const d = deps(a);
  const r = await runRecopy(d, true);
  assert.equal(r.code, 1);
  assert.deepEqual(r.err, ["It would replace 1 row(s) that are newer in this Mac's part. Without a terminal this stops here. Run it in a terminal: ks-flow port-store recopy", 'Nothing was changed.']);
  assert.ok(d.said.includes('  workUnits: 0 to add, 1 to replace (1 newer here), 0 to remove'), d.said.join('\n'));
  assert.ok(d.said.some((l) => /newer in this Mac's part than in the old layout is replaced/.test(l)));
  assert.equal(allBytes(db), before);
  // Without --yes and without a terminal: still the person decides.
  assert.match((await runRecopy(deps(a), false)).err[0], /a person decides that/);
  // At a terminal, --yes does not answer it: the question is asked, and a wrong answer changes nothing.
  const asked: string[] = [];
  const no = await runRecopy(deps(a, { isTTY: true, ask: async (q) => (asked.push(q), 'no') }), true);
  assert.deepEqual(asked, ['Type yes to copy: ']);
  assert.deepEqual(no.err, ['You did not type yes. Nothing was changed.']);
  assert.equal(allBytes(db), before);
  // The typed yes: the old layout's row replaces it, and the part's version is kept in the removed file first.
  const yes = await runRecopy(deps(a, { isTTY: true, ask: async () => 'yes' }), true);
  assert.equal(yes.code, 0, yes.err.join('\n'));
  assert.equal((await a.part.devices().getWorkUnit('KAR-1'))?.title, 'one');
  const removed = readdirSync(join(a.dir, 'port')).filter((f) => f.startsWith('removed-'));
  assert.equal(removed.length, 1);
  const kept = JSON.parse(readFileSync(join(a.dir, 'port', removed[0]), 'utf8')) as Record<'replaced', Record<string, Doc[]>>;
  assert.deepEqual(kept.replaced.workUnits.map((x) => x.title), ['edited in the part']);
  // Nothing newer, nothing to remove: --yes without a terminal goes on (the earlier rule).
  const calm = await runRecopy(deps(a, { now: () => new Date(M(130)) }), true);
  assert.equal(calm.code, 0, calm.err.join('\n'));
});

test('14: --keep-part: no terminal, no go; a typed yes clears the hold without copying and says what stays only in the old layout', async () => {
  const { db, a } = await trialThenBack();
  assert.equal((await check(a)).state, 'held');
  const before = allBytes(db);
  const flatBefore = flatBytes(db);
  // No terminal: refused, whatever was passed.
  const nt = await runKeepPart(deps(a));
  assert.equal(nt.code, 1);
  assert.match(nt.err[0], /a person decides that\. Run it in a terminal: ks-flow port-store recopy --keep-part\. Nothing was changed\.$/);
  // ks-flow running: refused.
  assert.match((await runKeepPart(deps(a, { isTTY: true, daemonSign: async () => 'pid 42' }))).err[0], /^ks-flow is running \(pid 42\)\. Run ks-flow stop first/);
  // PocketBase: refused.
  assert.match((await runKeepPart(deps(a, { flat: undefined, isTTY: true }))).err[0], /^recopy is for a Firestore store/);
  // Something else than yes: nothing written.
  const asked: string[] = [];
  const no = await runKeepPart(deps(a, { isTTY: true, ask: async (q) => (asked.push(q), 'y') }));
  assert.deepEqual(no.err, ['You did not type yes. Nothing was changed.']);
  assert.deepEqual(asked, ["Type yes to keep this Mac's part: "]);
  assert.equal(allBytes(db), before);
  // The typed yes.
  const part0 = await a.part.writer().getReminders(P);
  const d = deps(a, { isTTY: true, ask: async () => 'yes' });
  const r = await runKeepPart(d);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.deepEqual(r.out, ["Kept: this Mac's part of the store stays as it is, and the hold is cleared.", "What ks-flow 0.9 wrote since 2026-11-20 stays only in the old layout; it is not in this Mac's part.", 'Start ks-flow now: ks-flow start']);
  assert.ok(d.said.some((l) => /stays only in the old layout/.test(l)));
  // recopiedAt now; at kept; the part's rows and the old layout are not touched; the next start passes the check and opens the gate.
  const port = (await readPort(a.part))!;
  assert.equal(port.recopiedAt, M(120));
  assert.equal(port.at, M(0));
  assert.deepEqual(await a.part.writer().getReminders(P), part0);
  assert.equal(flatBytes(db), flatBefore, 'the old layout is not touched');
  assert.equal(await a.part.devices().getWorkUnit('KAR-3'), null, 'nothing 0.9 wrote came in');
  assert.deepEqual(await check(a), { state: 'clear', opened: true });
  assert.equal(readCopyState(a.dir)?.state, 'done');
});

test('14: a part a store move filled, or never copied, is not kept either; the CLI refuses --keep-part together with --yes', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = mac(db, A);
  assert.match((await runKeepPart(deps(a, { isTTY: true, ask: async () => assert.fail('no question') }))).err[0], /never copied/);
  await firstCopy(copyOpts(a, BRANCH, M(0)));
  db.docs.set(`${part(A)}/${PORT_PATH}`, { ...db.docs.get(`${part(A)}/${PORT_PATH}`), from: 'switch' });
  assert.match((await runKeepPart(deps(a, { isTTY: true, ask: async () => assert.fail('no question') }))).err[0], /filled by a store move/);
  const cli = readFileSync(join(import.meta.dirname, '..', 'port-store.ts'), 'utf8');
  assert.match(cli, /\(keepPart && rest\.length > 1\)/);
  assert.match(cli, /keepPart \? runKeepPart\(recopyDeps\) : runRecopy\(recopyDeps, rest\.includes\('--yes'\)\)/);
  // The usage line says it, in the library and in bin/ks-flow.
  assert.match(readFileSync(join(import.meta.dirname, '..', '..', 'bin', 'ks-flow'), 'utf8'), /port-store recopy \[--yes\|--keep-part\]/);
});

test('16: entries 0.9 left in the outbox (no store, a flat path, whenever written) go to the old layout before the check reads the heartbeat; a store that does not take them holds the check as if 0.9 ran', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = mac(db, A);
  await firstCopy(copyOpts(a, BRANCH, M(0)));
  const outDir = join(a.dir, 'outbox');
  const store: DocStore & { online: boolean } = {
    online: true,
    async apply(ops: StoreOp[]) {
      if (!this.online) throw Object.assign(new Error('14 UNAVAILABLE'), { code: 14 });
      await db.write(ops);
    },
  };
  const ob = new Outbox(outDir, store, { log: () => {}, timeoutMs: 50, settleMs: 0, store: { provider: 'firestore', project: 'p', mode: 'cloud', root: part(A) } });
  const old09 = (n: number, path: string, at: string, data: Doc): void => {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, `${Date.parse(at)}-0000001-${String(n).padStart(6, '0')}.json`), JSON.stringify({ op: 'set', path, data, at, reason: 'network' } satisfies Partial<OutboxEntry>));
  };
  old09(1, 'reminders/r-offline', M(-20), { uid: 'r-offline', projectId: P, kind: 'note', text: 'queued by 0.9 offline', createdAt: M(-20) });
  const run = async (held = false, told: string[] = []) => recopyCheck({ flat: a.flat, part: a.part, self: A, dataDir: a.dir, held, problem: (x) => told.push(x), sendOld: () => ob.sendOld(part(A)) });
  // The store does not answer: the entry stays and the check holds, with the recopy sentence and the entry's time as the proof.
  store.online = false;
  const told: string[] = [];
  const held = await run(false, told);
  assert.equal(held.state, 'held');
  assert.ok(held.state === 'held' && held.sentence === recopySentence(M(0)) && held.lastSeenAt === M(-20));
  assert.deepEqual(told, [recopySentence(M(0))]);
  assert.equal(readCopyState(a.dir)?.state, 'copying');
  assert.deepEqual(readCopyState(a.dir)?.recopy, { copiedAt: M(0), lastSeenAt: M(-20) });
  assert.equal(ob.pending(), 1);
  assert.equal(db.docs.has('reminders/r-offline'), false);
  // Looking again (every minute) once the store answers: sent first, then the heartbeat decides (old: no hold), and the hold opens.
  store.online = true;
  assert.deepEqual(await run(true, told), { state: 'clear', opened: true });
  assert.equal(ob.pending(), 0);
  assert.equal((db.docs.get('reminders/r-offline') as { text: string }).text, 'queued by 0.9 offline');
  assert.equal(readCopyState(a.dir)?.state, 'done');
  // An entry 0.9 wrote AFTER the copy (no cutoff) is sent too, before the check; with no heartbeat in it the check stays clear.
  old09(2, 'reminders/r-late', M(50), { uid: 'r-late', projectId: P, kind: 'note', text: 'late, no heartbeat', createdAt: M(50) });
  assert.deepEqual(await run(), { state: 'clear', opened: false });
  assert.equal(ob.pending(), 0);
  assert.equal((db.docs.get('reminders/r-late') as { text: string }).text, 'late, no heartbeat');
  // A heartbeat written after the copy proves 0.9 ran: it is sent first, and the check then reads its `lastSeenAt` and holds.
  old09(3, `devices/${A}`, M(60), { deviceId: A, name: 'Mac A', label: 'A', lastSeenAt: M(60) });
  const told2: string[] = [];
  const ran = await run(false, told2);
  assert.equal(ob.pending(), 0);
  assert.equal((db.docs.get(`devices/${A}`) as { lastSeenAt: string }).lastSeenAt, M(60));
  assert.ok(ran.state === 'held' && ran.lastSeenAt === M(60) && ran.sentence === recopySentence(M(0)), JSON.stringify(ran));
  assert.deepEqual(told2, [recopySentence(M(0))]);
  // 0.10's own entries (a part path) are never sent to the old layout.
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `${Date.parse(M(70))}-0000001-000004.json`), JSON.stringify({ op: 'set', path: `${part(A)}/reminders/r-part`, data: { uid: 'r-part' }, at: M(70), reason: 'network' } satisfies Partial<OutboxEntry>));
  await run(true);
  assert.equal(ob.pending(), 1);
  assert.equal(db.docs.has('reminders/r-part'), false);
  // The daemon wires it, before the check reads the old layout, with no cutoff.
  const daemon = readFileSync(join(import.meta.dirname, '..', 'daemon.ts'), 'utf8');
  assert.match(daemon, /sendOld: async \(\) => \(await provider\.outbox\?\.\(\)\?\.sendOld\(provider\.prefix \?\? ''\)\)/);
});

test('17: the file’s master wins only when its masterAt is after the copy time; otherwise the old layout’s; when the old layout names none (or the same one), the file’s', () => {
  const t = (min: number): string => M(min);
  const copied = t(0);
  // Chosen after the copy: the file wins over a different master in the old layout.
  assert.deepEqual(pickMaster({ id: A, at: t(10) }, { id: B }, copied), { id: A, at: t(10), from: 'file' });
  // Chosen before the copy (the trial’s, echoed at the first copy), or at the very moment of it: the old layout wins.
  assert.deepEqual(pickMaster({ id: A, at: t(-10) }, { id: B }, copied), { id: B, at: null, from: 'flat' });
  assert.deepEqual(pickMaster({ id: A, at: t(0) }, { id: B }, copied), { id: B, at: null, from: 'flat' }, 'not after');
  // No readable time on the file (or on the copy): nothing proves it was chosen since, so the old layout wins.
  assert.deepEqual(pickMaster({ id: A, at: undefined }, { id: B }, copied), { id: B, at: null, from: 'flat' });
  assert.deepEqual(pickMaster({ id: A, at: 'not a time' }, { id: B }, copied), { id: B, at: null, from: 'flat' });
  assert.deepEqual(pickMaster({ id: A, at: t(10) }, { id: B }, undefined), { id: B, at: null, from: 'flat' });
  // The old layout names no master, or the same one: the file’s, whatever the times.
  assert.deepEqual(pickMaster({ id: A, at: t(-10) }, { id: null }, copied), { id: A, at: t(-10), from: 'file' });
  assert.deepEqual(pickMaster({ id: A, at: undefined }, { id: null }, copied), { id: A, at: null, from: 'file' });
  assert.deepEqual(pickMaster({ id: A, at: t(-10) }, { id: A }, copied), { id: A, at: t(-10), from: 'file' });
  // The file names none: the old layout’s.
  assert.deepEqual(pickMaster({ id: null, at: undefined }, { id: B }, copied), { id: B, at: null, from: 'flat' });
});

test('17: a recopy on B: the file’s master chosen after the copy stays; one chosen before it gives way to the old layout’s (B is the master then, the person rows come, the file follows without a masterAt); no master in the old layout keeps the file’s; recopiedAt does not move the copy time', async () => {
  // The copy was at M(0). The file chose A at M(10), after it: A stays the master, whatever the old layout says.
  const { db, b } = await trialThenBack();
  writeBoardSettings(b.dir, { masterDeviceId: A, masterAt: M(10) });
  db.docs.set('meta/settings', { ...db.docs.get('meta/settings'), masterDeviceId: B });
  const d = deps(b, { isTTY: true, ask: async () => 'yes' });
  assert.equal((await runRecopy(d, false)).code, 0);
  assert.ok(d.said.includes('This Mac is not the master: only its own rows come.'), d.said.join('\n'));
  assert.equal(readBoardSettings(b.dir).masterDeviceId, A);
  assert.equal(readBoardSettings(b.dir).masterAt, M(10));
  // The file chose A at M(-10), before the copy (the trial echoed it): the old layout’s B is the master.
  const { db: db2, b: b2 } = await trialThenBack();
  writeBoardSettings(b2.dir, { masterDeviceId: A, masterAt: M(-10) });
  db2.docs.set('meta/settings', { ...db2.docs.get('meta/settings'), masterDeviceId: B });
  const d2 = deps(b2, { isTTY: true, ask: async () => 'yes' });
  const r2 = await runRecopy(d2, false);
  assert.equal(r2.code, 0, r2.err.join('\n'));
  assert.ok(d2.said.includes('This Mac is the master: its notes, reminders and Briefing come too.'), d2.said.join('\n'));
  assert.deepEqual((await b2.part.writer().getReminders(P)).map((x) => x.uid).sort(), ['r-09', 'r1', 'r2']);
  assert.equal(readBoardSettings(b2.dir).masterDeviceId, B);
  assert.equal('masterAt' in readBoardSettings(b2.dir), false, 'the old layout’s choice has no time');
  // The old layout names no master: the file’s stays, even one chosen before the copy.
  const { db: db3, b: b3 } = await trialThenBack();
  writeBoardSettings(b3.dir, { masterDeviceId: A, masterAt: M(-10) });
  const { masterDeviceId: _gone, ...noMaster } = db3.docs.get('meta/settings') as Doc;
  db3.docs.set('meta/settings', noMaster);
  const d3 = deps(b3, { isTTY: true, ask: async () => 'yes' });
  assert.equal((await runRecopy(d3, false)).code, 0);
  assert.ok(d3.said.includes('This Mac is not the master: only its own rows come.'));
  assert.equal(readBoardSettings(b3.dir).masterDeviceId, A);
  assert.equal(readBoardSettings(b3.dir).masterAt, M(-10));
  // Recopied since (recopiedAt M(30)): the copy time stays the first copy's (`at`, M(0)), so a choice made at M(10) is still after it
  // and stays, as one at M(40) does (round 18 H: recopiedAt and --keep-part never move it).
  for (const chosen of [M(10), M(40)]) {
    const { db: db4, b: b4 } = await trialThenBack();
    db4.docs.set(`${part(B)}/${PORT_PATH}`, { ...db4.docs.get(`${part(B)}/${PORT_PATH}`), recopiedAt: M(30) });
    writeBoardSettings(b4.dir, { masterDeviceId: A, masterAt: chosen });
    db4.docs.set('meta/settings', { ...db4.docs.get('meta/settings'), masterDeviceId: B });
    const d4 = deps(b4, { isTTY: true, ask: async () => 'yes' });
    assert.equal((await runRecopy(d4, false)).code, 0, chosen);
    assert.equal(readBoardSettings(b4.dir).masterDeviceId, A, chosen);
    assert.equal(readBoardSettings(b4.dir).masterAt, chosen, chosen);
  }
  // A choice made at M(-10), before the first copy, still gives way to the old layout's, however late the recopy was.
  const { db: db5, b: b5 } = await trialThenBack();
  db5.docs.set(`${part(B)}/${PORT_PATH}`, { ...db5.docs.get(`${part(B)}/${PORT_PATH}`), recopiedAt: M(-30) });
  writeBoardSettings(b5.dir, { masterDeviceId: A, masterAt: M(-10) });
  db5.docs.set('meta/settings', { ...db5.docs.get('meta/settings'), masterDeviceId: B });
  assert.equal((await runRecopy(deps(b5, { isTTY: true, ask: async () => 'yes' }), false)).code, 0);
  assert.equal(readBoardSettings(b5.dir).masterDeviceId, B, 'a recopiedAt before it does not make the choice newer');
});

test('H: a master chosen in 0.10 after the first copy wins at the first recopy and at a second one (recopiedAt does not move the copy time); --keep-part does not move it either', async () => {
  const { db, b } = await trialThenBack();
  // The old layout names B (0.9, later); this Mac's settings chose A at M(10), after the copy at M(0).
  db.docs.set('meta/settings', { ...db.docs.get('meta/settings'), masterDeviceId: B });
  writeBoardSettings(b.dir, { masterDeviceId: A, masterAt: M(10) });
  // --keep-part first: recopiedAt = M(120).
  assert.equal((await runKeepPart(deps(b, { isTTY: true, ask: async () => 'yes' }))).code, 0);
  assert.equal((await readPort(b.part))?.recopiedAt, M(120));
  // The first recopy: A (chosen at M(10), after the first copy M(0)) stays, so B copies only its own rows.
  const d1 = deps(b, { isTTY: true, ask: async () => 'yes' });
  assert.equal((await runRecopy(d1, false)).code, 0);
  assert.ok(d1.said.includes('This Mac is not the master: only its own rows come.'), d1.said.join('\n'));
  assert.equal(readBoardSettings(b.dir).masterDeviceId, A);
  assert.equal(readBoardSettings(b.dir).masterAt, M(10));
  // 0.9 runs again later and the first recopy's time (M(120)) is now the copy time of the start check, but the master choice
  // still compares with M(0): at the second recopy A still wins (before the fix the later recopiedAt let the old layout's B win).
  const d2 = deps(b, { isTTY: true, ask: async () => 'yes', now: () => new Date(M(200)) });
  assert.equal((await runRecopy(d2, false)).code, 0);
  assert.equal((await readPort(b.part))?.recopiedAt, M(200));
  assert.ok(d2.said.includes('This Mac is not the master: only its own rows come.'), d2.said.join('\n'));
  assert.equal(readBoardSettings(b.dir).masterDeviceId, A);
  assert.equal(readBoardSettings(b.dir).masterAt, M(10));
  assert.equal((await readPort(b.part))?.at, M(0), 'the first copy time never moves');
});

/** A part whose direct write (`transact`) is the one under test: `write` is recorded, `transact` does what `how` says. */
function watched(m: Mac, how: 'ok' | 'throws' | 'null'): { provider: DbProvider; writes: string[]; transacts: string[] } {
  const inner = m.part.docDb!();
  const writes: string[] = [];
  const transacts: string[] = [];
  const db: DocDb = {
    get: (p) => inner.get(p),
    list: (...x) => inner.list(...x),
    create: (p, data) => inner.create(p, data),
    write: (ops) => (writes.push(...ops.map((o) => o.path)), inner.write(ops)),
    transact: async (p, fn) => {
      transacts.push(p);
      if (how === 'throws') throw new Error('14 UNAVAILABLE: No connection established');
      if (how === 'null') return null;
      return inner.transact!(p, fn);
    },
  };
  return { provider: { ...m.part, docDb: () => db }, writes, transacts };
}

test('18: recopiedAt is written directly (a transaction, never the outbox); a failure fails the command with "not written (…)" and the hold stays; the same for --keep-part', async () => {
  for (const how of ['throws', 'null'] as const) {
    const { db, a } = await trialThenBack();
    const w = watched(a, how);
    const r = await runRecopy(deps(a, { provider: w.provider, isTTY: true, ask: async () => 'yes' }), false);
    assert.equal(r.code, 1, how);
    assert.match(r.err[0], /^The copy did not finish: not written \(/, how);
    assert.match(r.err[0], /meta\/port\.recopiedAt was not written/);
    assert.deepEqual(w.transacts, [PORT_PATH]);
    assert.ok(!w.writes.includes(PORT_PATH), 'meta/port never goes through the outbox write');
    assert.equal((await readPort(a.part))?.recopiedAt, undefined, 'the hold stays');
    assert.equal((await check(a)).state, 'held');
    const k = watched(a, how);
    const kr = await runKeepPart(deps(a, { provider: k.provider, isTTY: true, ask: async () => 'yes' }));
    assert.equal(kr.code, 1, how);
    assert.match(kr.err[0], /^not written \(/);
    assert.match(kr.err[0], /The hold stays\. Run this again: ks-flow port-store recopy --keep-part$/);
    assert.equal((await readPort(a.part))?.recopiedAt, undefined);
    void db;
  }
  // And it lands when the store takes it.
  const { a } = await trialThenBack();
  const ok = watched(a, 'ok');
  const r = await runRecopy(deps(a, { provider: ok.provider, isTTY: true, ask: async () => 'yes' }), false);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.deepEqual(ok.transacts, [PORT_PATH]);
  assert.ok(!ok.writes.includes(PORT_PATH));
  assert.equal((await readPort(a.part))?.recopiedAt, M(120));
});

test('20: the gate is checked before anything is asked: a store move’s lock, or a first-start copy under way, refuses at once; the hold recopy itself clears does not', async () => {
  const { db, a } = await trialThenBack();
  const before = allBytes(db);
  const noQuestion = (): Promise<string> => assert.fail('nothing may be asked');
  // The move's lock.
  writeFileSync(lockPath(a.dir), JSON.stringify({ v: 1, pid: 4242, at: M(100), from: { kind: 'pocketbase', project: null }, to: { kind: 'firestore', project: 'p', mode: 'cloud' } }));
  const locked = await runRecopy(deps(a, { isTTY: true, ask: noQuestion }), false);
  assert.equal(locked.code, 1);
  assert.deepEqual(locked.err, [`${MOVING_SENTENCE}. Nothing was changed.`]);
  assert.deepEqual((await runKeepPart(deps(a, { isTTY: true, ask: noQuestion }))).err, [`${MOVING_SENTENCE}. Nothing was changed.`]);
  // Not even the plan was printed: nothing was read for it.
  const quiet = deps(a, { isTTY: true, ask: noQuestion });
  await runRecopy(quiet, true);
  assert.deepEqual(quiet.said, []);
  rmSync(lockPath(a.dir));
  // A first-start copy under way (store-copy.json says copying with no mark of a start check).
  writeCopyState(a.dir, 'copying', 'starting', new Date(M(100)));
  const copying = await runRecopy(deps(a, { isTTY: true, ask: noQuestion }), false);
  assert.deepEqual(copying.err, [`${COPY_BLOCK.replace(/\.$/, '')}. Nothing was changed.`]);
  assert.equal(recopyGate(a.dir), COPY_BLOCK);
  // The hold the daemon wrote for 0.9 after the copy is what recopy clears: not a reason.
  rmSync(join(a.dir, 'store-copy.json'));
  assert.equal((await check(a)).state, 'held');
  assert.equal(recopyGate(a.dir), null);
  assert.equal(allBytes(db), before, 'nothing was written by any of the refusals');
  const ok = await runRecopy(deps(a, { isTTY: true, ask: async () => 'yes' }), false);
  assert.equal(ok.code, 0, ok.err.join('\n'));
});

// ── review round 18, points G and the lows (spec section 33) ────────────────────────

/** A Mac's outbox over the memory store, with the gates the Firestore provider wires (here only `refuse`, when given). */
function outboxOf(m: Mac, db: MemoryDocDb, refuse?: (e: { path: string }) => string | null): { ob: Outbox; dir: string; store: DocStore & { online: boolean } } {
  const dir = join(m.dir, 'outbox');
  const store: DocStore & { online: boolean } = {
    online: true,
    async apply(ops: StoreOp[]) {
      if (!this.online) throw Object.assign(new Error('14 UNAVAILABLE'), { code: 14 });
      await db.write(ops);
    },
  };
  const ob = new Outbox(dir, store, { log: () => {}, timeoutMs: 50, settleMs: 0, store: { provider: 'firestore', project: 'p', mode: 'cloud', root: part(m.id) }, ...(refuse ? { refuse } : {}) });
  return { ob, dir, store };
}
let entrySeq = 0;
/** One queued entry, as a file (`store`: written by 0.10 for this part; absent: written by 0.9). */
function queue(dir: string, path: string, at: string, data: Doc, store?: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  const name = `${Date.parse(at)}-0000001-${String(++entrySeq).padStart(6, '0')}.json`;
  writeFileSync(join(dir, name), JSON.stringify({ op: 'set', path, data, at, reason: 'network', ...(store ? { store } : {}) } satisfies Partial<OutboxEntry>));
  return name;
}

test('G: the plan pass does not flush the outbox (nothing is sent, so "Nothing was changed" is true); only the real run sends what 0.9 queued', async () => {
  const { db, a } = await trialThenBack();
  const { ob, dir } = outboxOf(a, db);
  queue(dir, 'reminders/r-offline', M(50), { uid: 'r-offline', projectId: P, kind: 'note', text: 'queued by 0.9 offline', createdAt: M(50) });
  const before = allBytes(db);
  const files = ob.files();
  // The plan, then a wrong answer: the outbox and the store are as they were.
  const d = deps(a, { outbox: ob, isTTY: true, ask: async () => 'no' });
  const no = await runRecopy(d, false);
  assert.deepEqual(no.err, ['You did not type yes. Nothing was changed.']);
  assert.deepEqual(ob.files(), files, 'the plan did not flush');
  assert.equal(allBytes(db), before);
  assert.equal(db.docs.has('reminders/r-offline'), false);
  assert.ok(d.said.includes('1 write(s) wait in the outbox; a real run sends them first'), d.said.join('\n'));
  // Without a terminal the plan stops at the removals: still nothing flushed.
  const nt = await runRecopy(deps(a, { outbox: ob }), true);
  assert.equal(nt.code, 1);
  assert.deepEqual(ob.files(), files);
  assert.equal(allBytes(db), before);
  // The real run flushes first: the entry reaches the old layout, and the copy then reads it.
  const yes = await runRecopy(deps(a, { outbox: ob, isTTY: true, ask: async () => 'yes' }), false);
  assert.equal(yes.code, 0, yes.err.join('\n'));
  assert.equal(ob.pending(), 0);
  assert.equal((db.docs.get('reminders/r-offline') as { text: string }).text, 'queued by 0.9 offline');
  assert.ok((await a.part.writer().getReminders(P)).some((x) => x.uid === 'r-offline'));
  // The plan pass never asks the outbox to flush, in code too.
  const src = readFileSync(join(import.meta.dirname, 'first-copy.ts'), 'utf8');
  assert.match(src, /if \(!how\.write\) \{\n\s+log\([^\n]*a real run sends them first/);
});

test('G: with no other master named, a person-level entry this Mac may not write stays in the outbox (for the daemon’s hand-over), never in failed/; the copy then stops before it writes anything', async () => {
  const { db, b } = await trialThenBack();
  // The settings here name no master (this Mac is its own): there is nobody to hand the entry to.
  writeBoardSettings(b.dir, {});
  // B is not the master: its person-level write is refused at flush time.
  const { ob, dir } = outboxOf(b, db, refusePersonWrites(part(B), () => false));
  const stamp = { provider: 'firestore', project: 'p', mode: 'cloud', root: part(B) };
  const file = queue(dir, `${part(B)}/reminders/r-wait`, M(70), { uid: 'r-wait', projectId: P, kind: 'note', text: 'waiting for the master', createdAt: M(70) }, stamp);
  const before = allBytes(db);
  const r = await runRecopy(deps(b, { outbox: ob, isTTY: true, ask: async () => 'yes' }), false);
  assert.equal(r.code, 1);
  assert.match(r.err[0], /^The copy did not finish: 1 person-level write\(s\) wait in the outbox for the master device/);
  assert.match(r.err[0], /ks-flow port-store recopy --keep-part/);
  assert.deepEqual(ob.files(), [file], 'kept for the daemon');
  assert.equal(existsSync(join(dir, 'failed')), false, 'never moved to failed/');
  assert.equal(JSON.parse(readFileSync(join(dir, file), 'utf8')).path, `${part(B)}/reminders/r-wait`);
  assert.equal(allBytes(db), before, 'nothing was written to the store: its own writes would have queued behind the entry');
  assert.equal((await readPort(b.part))?.recopiedAt, undefined, 'the hold stays');
  // The outbox's own default is the contrast: without the CLI's answer the entry would have gone to failed/.
  const plain = outboxOf(b, db, refusePersonWrites(part(B), () => false));
  await plain.ob.flush();
  assert.equal(plain.ob.pending(), 0);
  assert.equal(readdirSync(join(dir, 'failed')).length, 1);
  // The CLI hands its outbox to the recopy (the answer is wired in runRecopy, where it is tested).
  assert.match(readFileSync(join(import.meta.dirname, '..', 'port-store.ts'), 'utf8'), /outbox: provider\.outbox\?\.\(\) \?\? null/);
  // Nothing was handed over: no waiting-note queue was written.
  assert.equal(existsSync(join(b.dir, 'peer-outbox')), false);
});

test('G: a person-level entry this Mac may not write is handed to the master device\'s waiting-note queue with its time, removed from the outbox, never in failed/; the copy goes on and writes its rows', async () => {
  const { db, b } = await trialThenBack();
  // The first copy took the master (A) from the flat layout into the settings here.
  assert.equal(readBoardSettings(b.dir).masterDeviceId, A);
  const { ob, dir } = outboxOf(b, db, refusePersonWrites(part(B), () => false));
  const stamp = { provider: 'firestore', project: 'p', mode: 'cloud', root: part(B) };
  const file = queue(dir, `${part(B)}/reminders/r-wait`, M(70), { uid: 'r-wait', projectId: P, kind: 'note', text: 'waiting for the master', createdAt: M(70) }, stamp);
  const del = queue(dir, `${part(B)}/reminders/r-gone`, M(71), {}, stamp);
  writeFileSync(join(dir, del), JSON.stringify({ op: 'delete', path: `${part(B)}/reminders/r-gone`, at: M(71), reason: 'network', store: stamp }));
  const d = deps(b, { outbox: ob, isTTY: true, ask: async () => 'yes' });
  // The plan pass hands nothing over: the entries are still where they were.
  assert.deepEqual(ob.files(), [file, del]);
  const r = await runRecopy(d, false);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.deepEqual(ob.files(), [], 'removed from the outbox');
  assert.equal(existsSync(join(dir, 'failed')), false, 'never moved to failed/');
  // The master's waiting-note folder holds both, each keeping the time it was made (in the file name and `createdAt`).
  const qdir = join(b.dir, 'peer-outbox', A);
  const calls = readdirSync(qdir).sort().map((f) => ({ f, c: JSON.parse(readFileSync(join(qdir, f), 'utf8')) }));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((x) => x.c.createdAt), [M(70), M(71)]);
  assert.deepEqual(calls.map((x) => Number(x.f.split('-')[0])), [Date.parse(M(70)), Date.parse(M(71))]);
  assert.equal(calls[0].c.op, 'person.write');
  assert.deepEqual(calls[0].c.args, { coll: 'reminders', op: 'set', id: 'r-wait', doc: stampAll({ uid: 'r-wait', projectId: P, kind: 'note', text: 'waiting for the master', createdAt: M(70) }, M(70)) });
  assert.deepEqual(calls[1].c.args, { coll: 'reminders', op: 'delete', id: 'r-gone', updatedAt: M(71) });
  assert.equal(calls[0].c.id, `store-outbox:${file}`);
  // The copy went on: this Mac's own rows are in its part, the recopy is marked, and the entries were not written to the part.
  assert.equal((await readPort(b.part))?.recopiedAt, M(120));
  assert.ok(db.docs.has(`${part(B)}/workUnits/KAR-4`), 'its own card is in the part');
  assert.equal(db.docs.has(`${part(B)}/reminders/r-wait`), false);
  assert.ok(r.out.includes("2 person-level write(s) made here wait for the master device (this Mac is not the master): ks-flow's daemon sends them when it starts."), r.out.join('\n'));
  assert.ok(d.said.some((l) => /now waits for the master device/.test(l)));
});

test('G: when the hand-over throws, the entry stays in the outbox and the copy stops before it writes anything, as before', async () => {
  const { db, b } = await trialThenBack();
  const { ob, dir } = outboxOf(b, db, refusePersonWrites(part(B), () => false));
  const stamp = { provider: 'firestore', project: 'p', mode: 'cloud', root: part(B) };
  const file = queue(dir, `${part(B)}/reminders/r-wait`, M(70), { uid: 'r-wait', projectId: P, kind: 'note', text: 'waiting for the master', createdAt: M(70) }, stamp);
  const before = allBytes(db);
  const d = deps(b, { outbox: ob, isTTY: true, ask: async () => 'yes', handOver: () => { throw new Error('the queue folder is not writable'); } });
  const r = await runRecopy(d, false);
  assert.equal(r.code, 1);
  assert.match(r.err[0], /^The copy did not finish: 1 person-level write\(s\) wait in the outbox for the master device/);
  assert.deepEqual(ob.files(), [file]);
  assert.equal(existsSync(join(dir, 'failed')), false);
  assert.equal(allBytes(db), before);
  assert.ok(d.said.some((l) => /could not hand .* to the master device \(the queue folder is not writable\)/.test(l)), d.said.join('\n'));
  // An unusable master id (the queue refuses it) is the same case: nothing lost.
  writeBoardSettings(b.dir, { masterDeviceId: '../x' });
  const bad = await runRecopy(deps(b, { outbox: ob, isTTY: true, ask: async () => 'yes' }), false);
  assert.equal(bad.code, 1);
  assert.deepEqual(ob.files(), [file]);
});

test('G: the daemon and the CLI hand an entry over with the same function (lib/peer/outbox-handover.ts)', () => {
  const src = (f: string): string => readFileSync(join(import.meta.dirname, '..', f), 'utf8');
  assert.match(src('daemon.ts'), /provider\.outbox\?\.\(\)\?\.onRefused\(outboxHandOver\(personQueue\)\)/);
  assert.match(src('daemon.ts'), /from '\.\/lib\/peer\/outbox-handover\.js'/);
  assert.match(src('lib/recopy.ts'), /d\.handOver \?\? outboxHandOver\(keeperForCli\(/);
  assert.match(src('lib/peer/outbox-handover.ts'), /keeper\.fromStoreOutbox\(\{ path: e\.path, op: e\.op, data: e\.data, at: e\.at, file \}\)/);
});


test('low: --keep-part also clears the hold that entries sendOld could not send cause, and says how many entries stay in the outbox; a newer entry holds again', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = mac(db, A);
  await firstCopy(copyOpts(a, BRANCH, M(0)));
  const { ob, dir, store } = outboxOf(a, db);
  queue(dir, 'reminders/r-stuck', M(20), { uid: 'r-stuck', projectId: P, kind: 'note', text: 'stuck', createdAt: M(20) });
  const look = (held = false, told: string[] = []) => recopyCheck({ flat: a.flat, part: a.part, self: A, dataDir: a.dir, held, problem: (x) => told.push(x), sendOld: () => ob.sendOld(part(A)) });
  store.online = false;
  assert.equal((await look()).state, 'held', 'the entry cannot be sent: held as if 0.9 ran');
  assert.equal(readCopyState(a.dir)?.state, 'copying');
  // --keep-part: the count is told before the question and after it.
  const d = deps(a, { outbox: ob, isTTY: true, ask: async () => 'yes' });
  const r = await runKeepPart(d);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.ok(d.said.some((l) => /^1 write\(s\) wait in this Mac's outbox and stay there/.test(l)), d.said.join('\n'));
  assert.ok(r.out.includes("1 write(s) stay in this Mac's outbox; ks-flow's daemon sends them when it starts."), r.out.join('\n'));
  assert.equal(ob.pending(), 1, 'the entry stays in the outbox');
  // The next look: the entry was written before the keep, so it no longer holds; the gate opens.
  assert.deepEqual(await look(true), { state: 'clear', opened: true });
  assert.equal(readCopyState(a.dir)?.state, 'done');
  assert.equal(ob.pending(), 1);
  // Online again, the daemon sends it to the old layout.
  store.online = true;
  assert.deepEqual(await look(), { state: 'clear', opened: false });
  assert.equal(ob.pending(), 0);
  assert.equal(db.docs.has('reminders/r-stuck'), true);
  // An entry 0.9 wrote after the keep (the oldest stuck one is after recopiedAt) holds again.
  store.online = false;
  queue(dir, 'reminders/r-after', M(130), { uid: 'r-after', projectId: P, kind: 'note', text: 'after', createdAt: M(130) });
  assert.equal((await look()).state, 'held');
  // No outbox entries: --keep-part says nothing about the outbox.
  const none = outboxOf(a, db);
  for (const f of ob.files()) rmSync(join(dir, f));
  const quiet = await runKeepPart(deps(a, { outbox: none.ob, isTTY: true, ask: async () => 'yes' }));
  assert.ok(!quiet.out.some((l) => /outbox/.test(l)));
});

test('low: the stale recopy hold is checked only on a part that has meta/port: with none the gate is not opened (the first copy runs next); a part a move filled still opens it', async () => {
  const db = new MemoryDocDb(flatFixture());
  const a = mac(db, A);
  const staleHold = (): void => writeCopyState(a.dir, 'copying', 'this Mac ran ks-flow 0.9 after its copy', new Date(M(100)), { sentence: recopySentence(M(0)), recopy: { copiedAt: M(0), lastSeenAt: M(60) } });
  // No meta/port (never copied, or a part that was emptied): nothing is opened, nothing is written to store-copy.json.
  staleHold();
  const hold = readFileSync(join(a.dir, 'store-copy.json'), 'utf8');
  assert.deepEqual(await check(a), { state: 'clear', opened: false });
  assert.equal(readCopyState(a.dir)?.state, 'copying', 'still held: the daemon’s first-copy gate stays');
  assert.equal(readFileSync(join(a.dir, 'store-copy.json'), 'utf8'), hold, 'not a byte written');
  // The same hold on a part the first copy filled, where 0.9 did not run after it: opened.
  await firstCopy(copyOpts(a, BRANCH, M(0)));
  staleHold();
  assert.deepEqual(await check(a), { state: 'clear', opened: true });
  assert.equal(readCopyState(a.dir)?.state, 'done');
  // A part a store move filled: opened too (the flat layout is not its home).
  db.docs.set(`${part(A)}/${PORT_PATH}`, { ...db.docs.get(`${part(A)}/${PORT_PATH}`), from: 'switch' });
  staleHold();
  assert.deepEqual(await check(a), { state: 'clear', opened: true });
  // The daemon needs no edit: it opens nothing itself after this check (storeReady only holds `copying` when the file is not `done`).
  const daemon = readFileSync(join(import.meta.dirname, '..', 'daemon.ts'), 'utf8');
  assert.match(daemon, /if \(readCopyState\(DATA_DIR\)\?\.state !== 'done'\) saveCopyState\('copying', 'starting'\);/);
});
