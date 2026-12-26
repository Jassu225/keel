// Tests for lib/master-handoffs.ts: the pure planner, the doc id, and the file helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryDocDb } from './db/docdb.js';
import { docDeviceStore } from './db/devicestore.js';
import { liveSources } from './live-sources.js';
import {
  HANDOFF_MAX_BYTES,
  HANDOFFS_KEPT,
  handoffDocId,
  inFlightOf,
  planHandoffSync,
  settleInFlight,
  type InFlightEntry,
  readHandoffDoc,
  scanHandoffDir,
  writeHandoffFile,
  type LocalHandoff,
  type StoredHandoff,
} from './master-handoffs.js';

const NOW = Date.parse('2026-12-02T12:00:00.000Z');
const MIN = 60_000;
const P = 'karma-a1';
const local = (name: string, agoMs: number, size = 1000): LocalHandoff => ({ name, mtimeMs: NOW - agoMs, size });
const stored = (name: string, agoMs: number, projectId = P): StoredHandoff => ({ projectId, name, createdAt: new Date(NOW - agoMs).toISOString(), size: 1000 });
const plan = (l: LocalHandoff[], s: StoredHandoff[], isMasterHere = false) => planHandoffSync({ local: l, stored: s, projectId: P, isMasterHere, now: NOW });
const names = (xs: Array<{ name: string }>) => xs.map((x) => x.name).sort();

test('planHandoffSync: uploads local files the store lacks, leaves the ones it has', () => {
  const p = plan([local('a.md', 10 * MIN), local('b.md', 20 * MIN)], [stored('b.md', 20 * MIN)]);
  assert.deepEqual(names(p.upload), ['a.md']);
  assert.deepEqual(p.download, []);
  assert.deepEqual(p.prune, []);
});

test('planHandoffSync: a stored copy is never refreshed, even when the file changed', () => {
  const p = plan([local('a.md', 1 * MIN, 5000)], [stored('a.md', 30 * MIN)]);
  assert.deepEqual(p.upload, []);
});

test('planHandoffSync: skips a file over 512 KB (reported) and one modified in the last 30 s', () => {
  const p = plan([local('big.md', 10 * MIN, HANDOFF_MAX_BYTES + 1), local('fresh.md', 5_000), local('ok.md', 10 * MIN, HANDOFF_MAX_BYTES)], []);
  assert.deepEqual(names(p.upload), ['ok.md']);
  assert.deepEqual(p.skipped.sort((a, b) => a.name.localeCompare(b.name)), [
    { name: 'big.md', reason: 'too-large' },
    { name: 'fresh.md', reason: 'still-written' },
  ]);
  // Thirty seconds later the fresh file goes up.
  const later = planHandoffSync({ local: [local('fresh.md', 5_000)], stored: [], projectId: P, isMasterHere: false, now: NOW + 31_000 });
  assert.deepEqual(names(later.upload), ['fresh.md']);
});

test('planHandoffSync: an oversized file holds no place among the newest ten', () => {
  const l = [local('big.md', 1 * MIN, HANDOFF_MAX_BYTES + 1)];
  const s = Array.from({ length: HANDOFFS_KEPT }, (_, i) => stored(`s${i}.md`, (i + 10) * MIN));
  assert.deepEqual(plan(l, s).prune, [], 'the ten stored docs stay');
});

test('planHandoffSync: keeps the newest ten of local and stored together', () => {
  // 6 stored (ages 1..6 h), 6 local-only (ages 7..12 h and 30 min..): newest ten overall.
  const s = Array.from({ length: 6 }, (_, i) => stored(`s${i}.md`, (i + 1) * 60 * MIN));
  const l = [local('n1.md', 30 * MIN), local('n2.md', 40 * MIN), local('n3.md', 50 * MIN), local('o1.md', 20 * 60 * MIN), local('o2.md', 21 * 60 * MIN)];
  const p = plan(l, s);
  // 11 candidates: the oldest (o2) falls out, o1 is the tenth... 6 + 5 = 11 candidates, keep 10: o2 out.
  assert.deepEqual(names(p.upload), ['n1.md', 'n2.md', 'n3.md', 'o1.md']);
  assert.deepEqual(p.prune, [], 'o2 is not stored: nothing to delete');
  const s2 = [...s, stored('o2.md', 21 * 60 * MIN)]; // 12 candidates
  const p2 = plan(l, s2);
  assert.deepEqual(names(p2.prune), ['o2.md']);
});

test('planHandoffSync: prunes stored docs outside the newest ten', () => {
  const s = Array.from({ length: 13 }, (_, i) => stored(`s${String(i).padStart(2, '0')}.md`, (i + 1) * MIN));
  const p = plan([], s);
  assert.deepEqual(names(p.prune), ['s10.md', 's11.md', 's12.md']);
});

test('planHandoffSync: a Mac with more than ten local files uploads once and is then idle', () => {
  const l = Array.from({ length: 25 }, (_, i) => local(`f${String(i).padStart(2, '0')}.md`, (i + 1) * 10 * MIN));
  let s: StoredHandoff[] = [stored('old1.md', 500 * MIN), stored('old2.md', 600 * MIN)];
  const first = plan(l, s);
  assert.equal(first.upload.length, HANDOFFS_KEPT, 'only the newest ten go up');
  assert.deepEqual(names(first.upload), l.slice(0, 10).map((f) => f.name).sort());
  assert.deepEqual(names(first.prune), ['old1.md', 'old2.md']);
  // Apply the plan, then plan again: nothing to do.
  s = [...s.filter((d) => !first.prune.includes(d)), ...first.upload.map((f) => stored(f.name, NOW - f.mtimeMs))];
  const second = plan(l, s);
  assert.deepEqual(second.upload, []);
  assert.deepEqual(second.prune, []);
  assert.deepEqual(second.download, []);
  // ...and on the master device the files outside the ten are not written either (they are local already), nothing to download.
  assert.deepEqual(plan(l, s, true).download, []);
});

test('planHandoffSync: the master device downloads what it lacks; other devices do not', () => {
  const s = [stored('a.md', 10 * MIN), stored('b.md', 20 * MIN)];
  assert.deepEqual(names(plan([local('a.md', 10 * MIN)], s, true).download), ['b.md']);
  assert.deepEqual(plan([local('a.md', 10 * MIN)], s, false).download, []);
});

test('planHandoffSync: never downloads a doc it is about to delete', () => {
  const s = Array.from({ length: 11 }, (_, i) => stored(`s${String(i).padStart(2, '0')}.md`, (i + 1) * MIN));
  const p = plan([], s, true);
  assert.deepEqual(names(p.prune), ['s10.md']);
  assert.ok(!p.download.some((d) => d.name === 's10.md'));
  assert.equal(p.download.length, 10);
});

test('planHandoffSync: another project’s stored docs are ignored', () => {
  const p = plan([local('a.md', 10 * MIN)], [stored('a.md', 10 * MIN, 'other-b2'), stored('z.md', 1 * MIN, 'other-b2')]);
  assert.deepEqual(names(p.upload), ['a.md']);
  assert.deepEqual(p.prune, []);
});

test('planHandoffSync: a download then the next pass is idle (master device, mixed state)', () => {
  const l = [local('mine.md', 5 * MIN)];
  let s = [stored('a.md', 30 * MIN), stored('b.md', 40 * MIN)];
  const first = plan(l, s, true);
  assert.deepEqual(names(first.upload), ['mine.md']);
  assert.deepEqual(names(first.download), ['a.md', 'b.md']);
  s = [...s, ...first.upload.map((f) => stored(f.name, NOW - f.mtimeMs))];
  const l2 = [...l, ...first.download.map((d) => local(d.name, NOW - Date.parse(d.createdAt)))];
  const second = plan(l2, s, true);
  assert.deepEqual([second.upload, second.download, second.prune], [[], [], []]);
});

test('handoffDocId: <projectId>__<name>, safe for a Firestore id, never shared by two names', () => {
  assert.equal(handoffDocId('karma-a1', '2026-12-02_13-14-15_plan.md'), 'karma-a1__2026-12-02_13-14-15_plan.md');
  const id = handoffDocId('karma-a1', 'a/b c.md');
  assert.ok(!id.includes('/') && !id.includes(' '));
  assert.notEqual(handoffDocId('p', 'a b.md'), handoffDocId('p', 'a~20b.md'), 'the escape is escaped');
  assert.notEqual(handoffDocId('p', 'a/b.md'), handoffDocId('p', 'a_b.md'));
});

test('files: scan, read into a doc, write back with the mtime, never over an existing file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'handoffs-'));
  const handoffs = join(dir, 'handoffs');
  assert.deepEqual(scanHandoffDir(handoffs), [], 'no folder: none');
  const doc = { name: '2026-12-02_x.md', content: '# x\nhello', createdAt: '2026-11-30T08:00:00.000Z' };
  assert.equal(writeHandoffFile(handoffs, doc), true, 'creates the folder');
  assert.equal(statSync(join(handoffs, doc.name)).mtimeMs, Date.parse(doc.createdAt));
  assert.equal(writeHandoffFile(handoffs, { ...doc, content: 'other' }), false, 'never overwrites');
  assert.equal(readFileSync(join(handoffs, doc.name), 'utf8'), '# x\nhello');
  writeFileSync(join(handoffs, 'notes.txt'), 'not a handoff');
  const files = scanHandoffDir(handoffs);
  assert.deepEqual(files.map((f) => f.name), [doc.name]);
  const read = readHandoffDoc(handoffs, files[0], P, 'dev-a')!;
  assert.deepEqual(read, {
    uid: `${P}__${doc.name}`,
    projectId: P,
    name: doc.name,
    content: '# x\nhello',
    deviceId: 'dev-a',
    createdAt: doc.createdAt,
    size: 9,
  });
  assert.equal(writeHandoffFile(handoffs, { name: '../evil.md', content: 'x', createdAt: doc.createdAt }), false);
  assert.ok(!existsSync(join(dir, 'evil.md')));
});

test('store: put and delete through the device store; the listener sees the docs with their uid', () => {
  const db = new MemoryDocDb();
  const store = docDeviceStore(db);
  const doc = { uid: `${P}__a.md`, projectId: P, name: 'a.md', content: 'x', deviceId: 'dev-a', createdAt: '2026-12-02T10:00:00.000Z', size: 1 };
  return store.putMasterHandoff!(doc).then(async () => {
    assert.deepEqual(db.docs.get(`masterHandoffs/${doc.uid}`), doc);
    const src = liveSources(db, store, 'dev-a')!;
    let got: Array<{ uid: string }> = [];
    const stop = src.masterHandoffs.attach((v) => (got = v), () => {});
    stop();
    assert.deepEqual(got.map((d) => d.uid), [doc.uid]);
    await store.deleteMasterHandoff!(doc.uid);
    assert.equal(db.docs.has(`masterHandoffs/${doc.uid}`), false);
  });
});

test('planHandoffSync: a write still in flight (offline, queued) is not planned again', () => {
  const l = [local('a.md', 10 * MIN), local('b.md', 20 * MIN)];
  const s = [stored('old.md', 900 * MIN), ...Array.from({ length: HANDOFFS_KEPT }, (_, i) => stored(`s${i}.md`, (i + 30) * MIN))];
  // a.md and b.md rank above the stored ones: uploaded, and the two oldest docs pruned.
  const first = plan(l, s);
  assert.deepEqual(names(first.upload), ['a.md', 'b.md']);
  assert.deepEqual(names(first.prune), ['old.md', 's8.md', 's9.md'].sort());
  // The snapshot did not change (the writes only queued): with them in flight the next pass is empty.
  const inFlight = {
    put: first.upload.map((f) => stored(f.name, NOW - f.mtimeMs)),
    deleted: first.prune.map((d) => d.name),
  };
  const second = planHandoffSync({ local: l, stored: s, projectId: P, isMasterHere: true, now: NOW, inFlight });
  assert.deepEqual([second.upload, second.prune], [[], []]);
  assert.ok(!second.download.some((d) => inFlight.deleted.includes(d.name)), 'a doc being deleted is not downloaded');
  // Without the record the same plan repeats: the bug this prevents.
  assert.deepEqual(names(plan(l, s).upload), ['a.md', 'b.md']);
});

test('settleInFlight / inFlightOf: an entry goes when the snapshot shows its change, or after the TTL', () => {
  const e = (kind: 'put' | 'delete', name: string, at: number, projectId = P): InFlightEntry => ({ ...stored(name, MIN, projectId), uid: `${projectId}__${name}`, kind, at });
  const m = new Map<string, InFlightEntry>([
    [`${P}__up.md`, e('put', 'up.md', NOW)],
    [`${P}__del.md`, e('delete', 'del.md', NOW)],
    [`${P}__lost.md`, e('put', 'lost.md', NOW - 11 * MIN)],
    [`other-b2__x.md`, e('put', 'x.md', NOW, 'other-b2')],
  ]);
  // Snapshot: up.md not there yet, del.md still there: both stay in flight.
  settleInFlight(m, [`${P}__del.md`], NOW);
  assert.deepEqual([...m.keys()].sort(), [`${P}__del.md`, `${P}__up.md`, 'other-b2__x.md'].sort(), 'the lost one expired');
  assert.deepEqual(inFlightOf(m.values(), P), { put: [m.get(`${P}__up.md`)!], deleted: ['del.md'] });
  // The snapshot shows both changes: nothing left for this project.
  settleInFlight(m, [`${P}__up.md`], NOW);
  assert.deepEqual([...m.keys()], ['other-b2__x.md']);
});
