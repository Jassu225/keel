// Tests for lib/sharedsettings.ts: board-settings.json ↔ the linked devices'
// `settings` topics, against a temp data dir. (Two devices converging over
// real links: lib/peer/wiring.test.ts.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { readBoardSettings, reconcileLinks, settingsTopicDoc, syncLinkedSettings, writeBoardSettings } from './sharedsettings.js';

const T1 = '2026-11-16T10:00:00.000Z';
const T2 = '2026-11-16T11:00:00.000Z';
const T3 = '2026-11-16T12:00:00.000Z';

const made: string[] = [];
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function dir(file?: Record<string, unknown>): string {
  const d = mkdtempSync(join(tmpdir(), 'ksflow-settings-'));
  made.push(d);
  if (file) writeFileSync(join(d, 'board-settings.json'), JSON.stringify(file));
  return d;
}

test('settingsTopicDoc: the five blocks, the save stamp and the master choice; nothing local', () => {
  const doc = settingsTopicDoc({
    removeCommand: 'rm-wt',
    briefing: { enabled: true },
    notes: 'not an object',
    sharedUpdatedAt: T1,
    masterDeviceId: 'dev-a',
    masterAt: T2,
  });
  assert.deepEqual(doc, { briefing: { enabled: true }, sharedUpdatedAt: T1, masterDeviceId: 'dev-a', masterAt: T2 });
  assert.deepEqual(settingsTopicDoc({}), { sharedUpdatedAt: null, masterDeviceId: null, masterAt: null });
});

test('reconcileLinks: a newer save on a linked device replaces the blocks, keeps local ones', () => {
  const file = { removeCommand: 'rm-wt', briefing: { enabled: false }, notes: { on: true }, sharedUpdatedAt: T1, masterDeviceId: 'dev-a' };
  const r = reconcileLinks(file, [{ deviceId: 'dev-b', doc: { briefing: { enabled: true }, sharedUpdatedAt: T2, masterDeviceId: 'dev-a', masterAt: null } }], 'dev-a');
  assert.deepEqual(r.file, { removeCommand: 'rm-wt', briefing: { enabled: true }, sharedUpdatedAt: T2, masterDeviceId: 'dev-a' });
  assert.match(r.why.join(), /saved on dev-b/);
});

test('reconcileLinks: an older or equal save on a linked device changes nothing (it takes ours)', () => {
  const file = { briefing: { enabled: true }, sharedUpdatedAt: T2, masterDeviceId: 'dev-a' };
  assert.equal(reconcileLinks(file, [{ deviceId: 'dev-b', doc: { briefing: { enabled: false }, sharedUpdatedAt: T1, masterDeviceId: 'dev-a' } }], 'dev-a').file, null);
  assert.equal(reconcileLinks(file, [{ deviceId: 'dev-b', doc: { briefing: { enabled: false }, sharedUpdatedAt: T2, masterDeviceId: 'dev-a' } }], 'dev-a').file, null);
  assert.equal(reconcileLinks(file, [], 'dev-a').file, null, 'no link: the file is left as it is');
});

test('reconcileLinks: the newest masterAt wins; one without masterAt is older than any with one', () => {
  const file = { masterDeviceId: 'dev-a', masterAt: T1 };
  const newer = reconcileLinks(file, [{ deviceId: 'dev-b', doc: { masterDeviceId: 'dev-b', masterAt: T2 } }], 'dev-a');
  assert.deepEqual(newer.file, { masterDeviceId: 'dev-b', masterAt: T2 });
  assert.equal(reconcileLinks(file, [{ deviceId: 'dev-b', doc: { masterDeviceId: 'dev-b', masterAt: null } }], 'dev-a').file, null, 'unstamped loses');
  const unstampedFile = reconcileLinks({ masterDeviceId: 'dev-z' }, [{ deviceId: 'dev-b', doc: { masterDeviceId: 'dev-b', masterAt: T1 } }], 'dev-z');
  assert.deepEqual(unstampedFile.file, { masterDeviceId: 'dev-b', masterAt: T1 });
});

test('reconcileLinks: equally old choices converge on the id that sorts first, from either side', () => {
  const a = reconcileLinks({ masterDeviceId: 'dev-a' }, [{ deviceId: 'dev-b', doc: { masterDeviceId: 'dev-b' } }], 'dev-a');
  const b = reconcileLinks({ masterDeviceId: 'dev-b' }, [{ deviceId: 'dev-a', doc: { masterDeviceId: 'dev-a' } }], 'dev-b');
  assert.equal(a.file, null, 'dev-a keeps dev-a');
  assert.deepEqual(b.file, { masterDeviceId: 'dev-a' }, 'dev-b moves to dev-a');
  const stamped = reconcileLinks({ masterDeviceId: 'dev-b', masterAt: T3 }, [{ deviceId: 'dev-a', doc: { masterDeviceId: 'dev-a', masterAt: T3 } }], 'dev-b');
  assert.deepEqual(stamped.file, { masterDeviceId: 'dev-a', masterAt: T3 });
});

test('reconcileLinks: no master device known anywhere: this device, unstamped', () => {
  assert.deepEqual(reconcileLinks({ notes: { on: true } }, [], 'dev-a').file, { notes: { on: true }, masterDeviceId: 'dev-a' });
  assert.deepEqual(reconcileLinks({}, [{ deviceId: 'dev-b', doc: { masterDeviceId: null } }], 'dev-a').file, { masterDeviceId: 'dev-a' });
  // A linked device that names one is followed instead.
  assert.deepEqual(reconcileLinks({}, [{ deviceId: 'dev-b', doc: { masterDeviceId: 'dev-b' } }], 'dev-a').file, { masterDeviceId: 'dev-b' });
});

test('syncLinkedSettings: writes the file only when it changes; the topic doc follows the file', () => {
  const d = dir({ removeCommand: 'x', sharedUpdatedAt: T1, briefing: { enabled: false }, masterDeviceId: 'dev-a' });
  const logs: string[] = [];
  const peers = [{ deviceId: 'dev-b', doc: settingsTopicDoc({ sharedUpdatedAt: T2, briefing: { enabled: true }, masterDeviceId: 'dev-b', masterAt: T2 }) as unknown as Record<string, unknown> }];
  const first = syncLinkedSettings({ dataDir: d, self: 'dev-a', peers, log: (m) => logs.push(m) });
  assert.equal(first.wrote, true);
  const onDisk = JSON.parse(readFileSync(join(d, 'board-settings.json'), 'utf8'));
  assert.deepEqual(onDisk, { removeCommand: 'x', sharedUpdatedAt: T2, briefing: { enabled: true }, masterDeviceId: 'dev-b', masterAt: T2 });
  assert.deepEqual(settingsTopicDoc(onDisk), peers[0].doc);
  const second = syncLinkedSettings({ dataDir: d, self: 'dev-a', peers });
  assert.equal(second.wrote, false, 'in step: nothing written');
  assert.equal(logs.length, 1);
});

test('readBoardSettings / writeBoardSettings: missing or broken file reads as {}', () => {
  const d = dir();
  assert.deepEqual(readBoardSettings(d), {});
  writeFileSync(join(d, 'board-settings.json'), '{not json');
  assert.deepEqual(readBoardSettings(d), {});
  writeBoardSettings(d, { a: 1 });
  assert.deepEqual(readBoardSettings(d), { a: 1 });
});

// ── times from another Mac (lib/linked-time.ts; docs/ks-flow-links-spec.md section 26, Clocks) ──

/** Later as text, earlier as a time: 10:00 at +05:00 is 05:00 UTC. */
const TEXT_GREATER_BUT_EARLIER = '2026-11-30T10:00:00+05:00';
const SIX_UTC = '2026-11-30T06:00:00.000Z';
const FAR_AHEAD = '2099-11-30T12:06:00.000Z';

test('times are read as times: a value later as text but earlier as a time does not win (blocks, master, store)', () => {
  const file = { briefing: { enabled: false }, sharedUpdatedAt: SIX_UTC, masterDeviceId: 'dev-a', masterAt: SIX_UTC, store: { kind: 'pocketbase', at: SIX_UTC } };
  const peer = { deviceId: 'dev-b', doc: { briefing: { enabled: true }, sharedUpdatedAt: TEXT_GREATER_BUT_EARLIER, masterDeviceId: 'dev-b', masterAt: TEXT_GREATER_BUT_EARLIER, store: { kind: 'firestore', project: 'ks-flow-test', at: TEXT_GREATER_BUT_EARLIER } } };
  const r = reconcileLinks(file, [peer], 'dev-a');
  assert.equal(r.file, null, 'ours is newer, though its text sorts first');
  assert.deepEqual(r.refused, []);
  // The other way round, the peer's earlier-as-text value is the newer one and wins.
  const r2 = reconcileLinks({ ...file, sharedUpdatedAt: TEXT_GREATER_BUT_EARLIER, masterAt: TEXT_GREATER_BUT_EARLIER, store: { kind: 'pocketbase', at: TEXT_GREATER_BUT_EARLIER } }, [{ deviceId: 'dev-b', doc: { ...peer.doc, sharedUpdatedAt: SIX_UTC, masterAt: SIX_UTC, store: { kind: 'firestore', project: 'ks-flow-test', at: SIX_UTC } } }], 'dev-a');
  assert.deepEqual(r2.file?.briefing, { enabled: true });
  assert.equal(r2.file?.masterDeviceId, 'dev-b');
  assert.deepEqual(r2.file?.store, { kind: 'firestore', project: 'ks-flow-test', at: SIX_UTC });
});

test('a value from another Mac that is not a time is not taken, and that Mac is named; a time far in the future is a time (the clocks are judged by the hello, not here)', () => {
  const file = { briefing: { enabled: false }, sharedUpdatedAt: SIX_UTC, masterDeviceId: 'dev-a', masterAt: SIX_UTC, store: { kind: 'pocketbase', at: SIX_UTC } };
  for (const bad of ['yesterday', '2026-11-30', '2026-13-45T99:00:00Z', 42]) {
    const doc = { briefing: { enabled: true }, sharedUpdatedAt: bad, masterDeviceId: 'dev-b', masterAt: bad, store: { kind: 'firestore', project: 'ks-flow-test', at: bad } };
    const r = reconcileLinks(file, [{ deviceId: 'dev-b', doc }], 'dev-a');
    assert.equal(r.file, null, `${bad}: nothing taken`);
    // A store choice whose `at` is not even a string is no choice at all (parseChoice), so nothing is said about it.
    assert.deepEqual(r.refused.map((x) => x.field).sort(), typeof bad === 'string' ? ['masterAt', 'sharedUpdatedAt', 'store.at'] : ['masterAt', 'sharedUpdatedAt'], String(bad));
    assert.ok(r.refused.every((x) => x.deviceId === 'dev-b' && x.why === 'unreadable'), String(bad));
  }
  const ahead = reconcileLinks(file, [{ deviceId: 'dev-b', doc: { masterDeviceId: 'dev-b', masterAt: FAR_AHEAD } }], 'dev-a');
  assert.equal(ahead.file?.masterDeviceId, 'dev-b');
  // A bad value from one Mac does not stop a good one from another.
  const mixed = reconcileLinks(file, [{ deviceId: 'dev-b', doc: { masterDeviceId: 'dev-b', masterAt: 'soon' } }, { deviceId: 'dev-c', doc: { masterDeviceId: 'dev-c', masterAt: '2026-11-30T07:00:00Z' } }], 'dev-a');
  assert.equal(mixed.file?.masterDeviceId, 'dev-c');
  assert.deepEqual(mixed.refused.map((x) => x.deviceId), ['dev-b']);
});

test('a Mac whose clock is too far from this one: none of its time-stamped choices is taken (store, master, blocks); another Mac\'s still are', () => {
  const file = { briefing: { enabled: false }, sharedUpdatedAt: SIX_UTC, masterDeviceId: 'dev-a', masterAt: SIX_UTC, store: { kind: 'pocketbase', at: SIX_UTC } };
  const later = '2026-11-30T08:00:00.000Z';
  const b = { deviceId: 'dev-b', doc: { briefing: { enabled: true }, sharedUpdatedAt: later, masterDeviceId: 'dev-b', masterAt: later, store: { kind: 'firestore', project: 'ks-flow-test', at: later } } };
  assert.equal(reconcileLinks(file, [b], 'dev-a', new Set(['dev-b'])).file, null);
  const taken = reconcileLinks(file, [b], 'dev-a', new Set());
  assert.equal(taken.file?.masterDeviceId, 'dev-b');
  assert.deepEqual(taken.file?.store, b.doc.store);
  assert.deepEqual(taken.file?.briefing, { enabled: true });
  const c = { deviceId: 'dev-c', doc: { masterDeviceId: 'dev-c', masterAt: '2026-11-30T07:00:00.000Z' } };
  assert.equal(reconcileLinks(file, [b, c], 'dev-a', new Set(['dev-b'])).file?.masterDeviceId, 'dev-c');
});

test('this Mac’s own bad time counts as none (any good one beats it) and stays in the file as it is when nothing beats it', () => {
  const file = { briefing: { enabled: false }, sharedUpdatedAt: 'not a time', masterDeviceId: 'dev-a', masterAt: 'nope', store: { kind: 'pocketbase', at: 'nope' } };
  const r = reconcileLinks(file, [{ deviceId: 'dev-b', doc: { briefing: { enabled: true }, sharedUpdatedAt: SIX_UTC, masterDeviceId: 'dev-b', masterAt: SIX_UTC, store: { kind: 'firestore', project: 'ks-flow-test', at: SIX_UTC } } }], 'dev-a');
  assert.deepEqual(r.file?.briefing, { enabled: true });
  assert.equal(r.file?.masterDeviceId, 'dev-b');
  assert.deepEqual(r.file?.store, { kind: 'firestore', project: 'ks-flow-test', at: SIX_UTC });
  assert.deepEqual(r.refused, [], 'this Mac’s own value is not a linked Mac’s');
  assert.equal(reconcileLinks(file, [], 'dev-a').file, null, 'alone, the file is left as it is');
});
