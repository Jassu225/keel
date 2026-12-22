// Tests for versioning (lib/versioning.ts, lib/build-info.ts, lib/update.ts):
// semver order, the upward-only raise (never from a dev build) against the
// in-memory DocDb, the write gate while behind on the data format, the
// daemon's decisions, and the clone update's preconditions with a fake git.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryDocDb } from './db/docdb.js';
import { docDeviceStore } from './db/devicestore.js';
import { Outbox, type DocStore, type StoreOp } from './db/outbox.js';
import type { SettingsDoc } from './db/types.js';
import { cloneState, DEV_MODE_FILE, DEV_MODE_REASON, detectBuild, devReason, installMode, readDevMode, type Git } from './build-info.js';
import { marketplaceOf, newestCachedRoot, planUpdate, runUpdate, type Step } from './update.js';
import {
  initialSchemaVersion,
  PROJECT_ROW_COLLECTIONS,
  behindMessage,
  compareSemver,
  NEEDS_PROJECT_MOVE_MESSAGE,
  SETTINGS_UNREAD_MESSAGE,
  readOnlyReason,
  currentRelease,
  decideRelease,
  decideVersion,
  mayAutoUpdate,
  newInRelease,
  updateTarget,
  readReleaseCheck,
  RELEASE_BUSY_RETRY_MS,
  RELEASE_CHECK_MS,
  releaseCheckFrom,
  UPDATE_BUSY_RETRY_MS,
  writeReleaseCheck,
  type ReleaseCheck,
  raisePatch,
  readVersionStatus,
  SCHEMA_VERSION,
  standing,
  startupStatus,
  storeWriteBlock,
  storeWriteWaits,
  SETTINGS_UNREAD_BANNER,
  UPDATE_RETRY_MS,
  writeVersionStatus,
  type CodeVersion,
  type UpdateState,
  type VersionStatus,
} from './versioning.js';

const tmp = (): string => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-version-'));
const AT = '2026-11-16T12:00:00.000Z';
const release = (version: string, schemaVersion = 1): CodeVersion => ({ version, schemaVersion, dev: false, devReason: null });

function status(over: Partial<VersionStatus> = {}): VersionStatus {
  return {
    deviceId: 'dev-a',
    deviceName: 'Mac A',
    version: '1.4.2',
    schemaVersion: 1,
    dev: false,
    devReason: null,
    mode: 'marketplace',
    storeVersion: null,
    storeSchemaVersion: 0,
    versionBehind: false,
    schemaBehind: false,
    needsProjectMove: false,
    readOnly: false,
    readOnlyWhy: null,
    update: null,
    release: null,
    notified: null,
    updatedAt: AT,
    ...over,
  };
}

// ── semver ──────────────────────────────────────────────────────────────────

test('compareSemver: numeric parts, not strings', () => {
  assert.equal(compareSemver('1.10.0', '1.9.0'), 1);
  assert.equal(compareSemver('1.4.2', '1.5.0'), -1);
  assert.equal(compareSemver('2.0.0', '2.0.0'), 0);
  assert.equal(compareSemver('v1.2.3', '1.2.3'), 0);
});

test('compareSemver: a pre-release sorts before its release; build metadata is ignored', () => {
  assert.equal(compareSemver('1.5.0-rc.1', '1.5.0'), -1);
  assert.equal(compareSemver('1.5.0-rc.2', '1.5.0-rc.10'), -1);
  assert.equal(compareSemver('1.5.0-alpha', '1.5.0-1'), 1);
  assert.equal(compareSemver('1.5.0+abc', '1.5.0'), 0);
});

test('compareSemver: anything that is not semver sorts first', () => {
  assert.equal(compareSemver('unknown', '0.0.1'), -1);
  assert.equal(compareSemver('0.0.1', null), 1);
  assert.equal(compareSemver(undefined, 'x'), 0);
});

// ── raise ───────────────────────────────────────────────────────────────────

test('raisePatch: only upward, stamped with who and when', () => {
  assert.deepEqual(raisePatch({ version: '1.4.2', schemaVersion: 1 }, release('1.5.0'), 'dev-a', AT), {
    version: '1.5.0',
    versionBy: 'dev-a',
    versionAt: AT,
  });
  assert.equal(raisePatch({ version: '1.5.0', schemaVersion: 1 }, release('1.4.2'), 'dev-a', AT), null);
  assert.equal(raisePatch({ version: '1.5.0', schemaVersion: 1 }, release('1.5.0'), 'dev-a', AT), null);
  assert.deepEqual(raisePatch({ version: '1.5.0', schemaVersion: 2 }, release('1.5.0', 3), 'dev-a', AT), {
    schemaVersion: 3,
    versionBy: 'dev-a',
    versionAt: AT,
  });
  // An older schema never lowers the store's.
  assert.equal(raisePatch({ version: '1.5.0', schemaVersion: 3 }, release('1.5.0', 2), 'dev-a', AT), null);
});

test('raisePatch: never raises the data format from before the project move (1 → 2); a version raise may still happen', () => {
  assert.equal(raisePatch({ version: '1.5.0', schemaVersion: 1 }, release('1.5.0', 2), 'dev-a', AT), null);
  assert.deepEqual(raisePatch({ version: '1.4.0', schemaVersion: 1 }, release('1.5.0', 2), 'dev-a', AT), {
    version: '1.5.0',
    versionBy: 'dev-a',
    versionAt: AT,
  });
  // A store with no schemaVersion at all is below 2 too.
  assert.deepEqual(raisePatch({ version: '1.4.0' }, release('1.5.0', SCHEMA_VERSION), 'dev-a', AT), {
    version: '1.5.0',
    versionBy: 'dev-a',
    versionAt: AT,
  });
  // Code past 2 does not skip the move either.
  assert.equal(raisePatch({ version: '1.5.0', schemaVersion: 1 }, release('1.5.0', 3), 'dev-a', AT), null);
  // From 2 upward it raises as before.
  assert.deepEqual(raisePatch({ version: '1.5.0', schemaVersion: 2 }, release('1.5.0', 3), 'dev-a', AT), { schemaVersion: 3, versionBy: 'dev-a', versionAt: AT });
});

test('SCHEMA_VERSION is 5', () => {
  assert.equal(SCHEMA_VERSION, 5);
});

test('raisePatch: a dev build never raises; nor does anything before meta/settings exists', () => {
  assert.equal(raisePatch({ version: '1.0.0' }, { ...release('9.9.9', 9), dev: true, devReason: 'uncommitted changes' }, 'dev-a', AT), null);
  assert.equal(raisePatch(null, release('9.9.9'), 'dev-a', AT), null);
});

test('raiseVersion (in-memory store): raises meta/settings in place, upward only, never creates it', async () => {
  const db = new MemoryDocDb({ 'meta/settings': { masterDeviceId: 'dev-a', version: '1.4.2', schemaVersion: 1 } });
  const store = docDeviceStore(db);
  const code = release('1.5.0', SCHEMA_VERSION);
  const out = await store.raiseVersion!((cur) => raisePatch(cur, code, 'dev-b', AT));
  assert.equal(out?.version, '1.5.0');
  const s = (await store.getSettings()) as SettingsDoc;
  assert.equal(s.version, '1.5.0');
  assert.equal(s.versionBy, 'dev-b');
  assert.equal(s.masterDeviceId, 'dev-a', 'other fields are kept');
  // An older device can't take it back down.
  assert.equal(await store.raiseVersion!((cur) => raisePatch(cur, release('1.4.9'), 'dev-c', AT)), null);
  assert.equal(((await store.getSettings()) as SettingsDoc).version, '1.5.0');
  // No meta/settings (before the backfill): nothing is created.
  const empty = docDeviceStore(new MemoryDocDb());
  assert.equal(await empty.raiseVersion!((cur) => raisePatch(cur, code, 'dev-b', AT)), null);
  assert.equal(await empty.getSettings(), null);
});

// ── standing and the status file ────────────────────────────────────────────

test('standing: behind on version, on the data format, or neither', () => {
  assert.deepEqual(standing({ version: '1.5.0', schemaVersion: 1 }, release('1.4.2')), {
    storeVersion: '1.5.0',
    storeSchemaVersion: 1,
    versionBehind: true,
    schemaBehind: false,
    needsProjectMove: false,
  });
  assert.equal(standing({ version: '1.5.0', schemaVersion: 2 }, release('1.5.0')).schemaBehind, true);
  assert.equal(standing({ version: '1.4.0', schemaVersion: 1 }, release('1.5.0')).versionBehind, false);
  assert.equal(standing(null, release('1.5.0')).versionBehind, false);
});

test('behind on the data format → the read-only flag, and the gate drops every write (none queued)', async () => {
  const dir = tmp();
  assert.equal(storeWriteBlock(dir), null, 'no status file: writes allowed');
  const d = decideVersion({
    prev: status(),
    settings: { version: '1.5.0', schemaVersion: 2 },
    code: release('1.4.2', 1),
    mode: 'marketplace',
    update: null,
    now: Date.parse(AT),
    alive: () => false,
  });
  assert.equal(d.status.readOnly, true);
  assert.equal(d.status.schemaBehind, true);
  writeVersionStatus(dir, d.status);
  assert.match(storeWriteBlock(dir) ?? '', /behind on the data format \(schema 1 < 2\)/);

  const applied: StoreOp[][] = [];
  const store: DocStore = {
    async apply(ops) {
      applied.push(ops);
    },
  };
  const ob = new Outbox(join(dir, 'outbox'), store, { log: () => {}, blocked: () => storeWriteBlock(dir) });
  await ob.write([{ op: 'set', path: 'workUnits/KAR-1', data: { a: 1 } }]);
  assert.equal(applied.length, 0, 'nothing reaches the store');
  assert.equal(ob.pending(), 0, 'nothing is queued for later either');
  assert.equal(ob.dropped, 1);

  // Caught up: the next status lifts the gate and writes go through again.
  writeVersionStatus(dir, { ...d.status, schemaBehind: false, readOnly: false });
  assert.equal(storeWriteBlock(dir), null);
  await ob.write([{ op: 'set', path: 'workUnits/KAR-1', data: { a: 2 } }]);
  assert.equal(applied.length, 1);
});

test('the gate holds what was queued before (no flush while behind)', async () => {
  const dir = tmp();
  let blocked: string | null = null;
  const applied: StoreOp[][] = [];
  const offline = { on: true };
  const store: DocStore = {
    async apply(ops) {
      if (offline.on) throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
      applied.push(ops);
    },
  };
  const ob = new Outbox(join(dir, 'outbox'), store, { log: () => {}, settleMs: 0, blocked: () => blocked });
  await ob.write([{ op: 'set', path: 'reminders/r1', data: { a: 1 } }]);
  assert.equal(ob.pending(), 1);
  offline.on = false;
  blocked = 'behind';
  const r = await ob.flush();
  assert.equal(r.applied, 0);
  assert.equal(ob.pending(), 1, 'kept for the updated daemon');
  blocked = null;
  assert.equal((await ob.flush()).applied, 1);
});

test('startupStatus: read-only carries over only while the code is the same', () => {
  const prev = status({ storeVersion: '1.5.0', storeSchemaVersion: 2, schemaBehind: true, readOnly: true, versionBehind: true });
  const base = { deviceId: 'dev-a', deviceName: 'Mac A', version: '1.4.2', schemaVersion: 1, dev: false, devReason: null, mode: 'marketplace' as const, update: null };
  assert.equal(startupStatus(prev, base, AT).readOnly, true, 'same code: still behind');
  const updated = startupStatus(prev, { ...base, version: '1.5.0', schemaVersion: 2 }, AT);
  assert.equal(updated.readOnly, true, 'updated code starts read-only until its first settings read (round 25 M3)');
  assert.equal(updated.readOnlyWhy, 'settings-unread');
  assert.equal(updated.schemaBehind, false);
  assert.equal(startupStatus(null, base, AT).readOnlyWhy, 'settings-unread', 'no file: new code too');
  const writable = status({ storeVersion: '1.4.2', storeSchemaVersion: 1 });
  assert.equal(startupStatus(writable, base, AT).readOnly, false, 'the same code that had read the store keeps writing (offline restarts)');
});

test('write/read the status file', () => {
  const dir = tmp();
  writeVersionStatus(dir, status({ version: '2.0.0' }));
  assert.equal(readVersionStatus(dir)?.version, '2.0.0');
});

// ── the daemon's decision ───────────────────────────────────────────────────

test('decideVersion: behind on version → banner state, one notice, auto-update once an hour', () => {
  const now = Date.parse(AT);
  const d = decideVersion({ prev: status(), settings: { version: '1.5.0', schemaVersion: 1 }, code: release('1.4.2'), mode: 'marketplace', update: null, now, alive: () => false });
  assert.equal(d.status.versionBehind, true);
  assert.equal(d.status.readOnly, false, 'behind only on version: keeps working');
  assert.equal(d.launchUpdate, true);
  assert.equal(d.notice, 'keel-board on Mac A is behind (1.4.2 → 1.5.0): updating');

  // The update runs: no second launch, no second notice.
  const running: UpdateState = { state: 'running', startedAt: AT, pid: 4242 };
  const d2 = decideVersion({ prev: d.status, settings: { version: '1.5.0', schemaVersion: 1 }, code: release('1.4.2'), mode: 'marketplace', update: running, now: now + 60_000, alive: () => true });
  assert.equal(d2.launchUpdate, false);
  assert.equal(d2.notice, null);

  // It failed: a notice with the reason; the retry waits an hour.
  const failed: UpdateState = { state: 'failed', startedAt: AT, reason: 'marketplace failed (exit 1)', target: 'store 1.5.0' };
  const d3 = decideVersion({ prev: d2.status, settings: { version: '1.5.0', schemaVersion: 1 }, code: release('1.4.2'), mode: 'marketplace', update: failed, now: now + 120_000, alive: () => false });
  assert.equal(d3.launchUpdate, false);
  assert.equal(d3.notice, 'keel-board on Mac A is behind (1.4.2 → 1.5.0): run `keel-board update` (marketplace failed (exit 1))');

  // An hour on: it tries again, quietly (same target).
  const d4 = decideVersion({ prev: d3.status, settings: { version: '1.5.0', schemaVersion: 1 }, code: release('1.4.2'), mode: 'marketplace', update: failed, now: now + UPDATE_RETRY_MS, alive: () => false });
  assert.equal(d4.launchUpdate, true);
  assert.equal(d4.notice, null);
});

test('decideVersion: behind because a person went back → no update, one notice that says so; a store past the release left updates', () => {
  const now = Date.parse(AT);
  const ask = (storeVersion: string, prev = status()) => decideVersion({ prev, settings: { version: storeVersion, schemaVersion: 1 }, code: release('1.4.2'), mode: 'keel', update: null, held: '1.5.0', now, alive: () => false });
  const d = ask('1.5.0');
  assert.equal(d.launchUpdate, false);
  assert.match(d.notice ?? '', /is behind \(1\.4\.2 → 1\.5\.0\): held by `keel setup copies use` until a release newer than 1\.5\.0/);
  assert.equal(ask('1.5.0', d.status).notice, null);
  const past = ask('1.6.0', d.status);
  assert.equal(past.launchUpdate, true);
  assert.equal(past.status.heldFrom, null);
});

test('decideVersion: a dev build never auto-updates; it says why', () => {
  const dev = { ...release('1.4.2'), dev: true, devReason: 'on branch feat/x, not main' };
  const d = decideVersion({ prev: status(), settings: { version: '1.5.0', schemaVersion: 1 }, code: dev, mode: 'clone', update: null, now: Date.parse(AT), alive: () => false });
  assert.equal(d.launchUpdate, false);
  assert.match(d.notice ?? '', /run `keel-board update` \(dev build: on branch feat\/x, not main\)/);
});

test('decideVersion: up to date → no notice, and the last notice is cleared', () => {
  const d = decideVersion({ prev: status({ notified: 'old' }), settings: { version: '1.4.2', schemaVersion: 1 }, code: release('1.4.2'), mode: 'marketplace', update: null, now: Date.parse(AT), alive: () => false });
  assert.equal(d.notice, null);
  assert.equal(d.launchUpdate, false);
  assert.equal(d.status.notified, null);
});

test('mayAutoUpdate: not while one runs, not within the hour', () => {
  const now = Date.parse(AT);
  assert.equal(mayAutoUpdate(null, now, () => false), true);
  assert.equal(mayAutoUpdate({ state: 'running', startedAt: '2026-11-15T00:00:00Z', pid: 1 }, now, () => true), false);
  assert.equal(mayAutoUpdate({ state: 'ok', startedAt: new Date(now - 10 * 60_000).toISOString() }, now, () => false), false);
  assert.equal(mayAutoUpdate({ state: 'failed', startedAt: new Date(now - UPDATE_RETRY_MS).toISOString() }, now, () => false), true);
});

test('behindMessage: the data format says the board is read-only', () => {
  const m = behindMessage(status({ storeVersion: '2.0.0', storeSchemaVersion: 2, versionBehind: true, schemaBehind: true }), true);
  assert.equal(m, 'keel-board on Mac A is behind (1.4.2 → 2.0.0); its board is read-only: updating');
});

// ── the release check (keel-setup update --check) ─────────────────────────────

const ago = (ms: number): string => new Date(Date.parse(AT) - ms).toISOString();
const check = (over: Partial<ReleaseCheck> = {}): ReleaseCheck => ({
  checkedAt: AT,
  state: 'available',
  plugins: [
    { plugin: 'keel', installed: '1.0.6', latest: '1.1.0' },
    { plugin: 'keel-board', installed: '0.2.2', latest: '0.3.0' },
    { plugin: 'keel-master', installed: '0.1.0', latest: '0.1.0' },
  ],
  reason: null,
  ...over,
});

test('decideRelease: first time, then at most hourly', () => {
  const now = Date.parse(AT);
  assert.equal(decideRelease(null, now, release('0.2.2'), null), true, 'never checked');
  assert.equal(decideRelease(check({ checkedAt: ago(10 * 60_000) }), now, release('0.2.2'), null), false);
  assert.equal(decideRelease(check({ checkedAt: ago(RELEASE_CHECK_MS - 1) }), now, release('0.2.2'), null), false);
  assert.equal(decideRelease(check({ checkedAt: ago(RELEASE_CHECK_MS) }), now, release('0.2.2'), null), true);
  assert.equal(decideRelease(check({ checkedAt: null, state: 'busy' }), now, release('0.2.2'), null), true, 'no answer yet');
});

test('decideRelease: a dev build never checks', () => {
  const dev = { ...release('0.2.2'), dev: true, devReason: 'on branch feat/x, not main' };
  assert.equal(decideRelease(null, Date.parse(AT), dev, null), false);
  assert.equal(decideRelease(check({ checkedAt: ago(5 * RELEASE_CHECK_MS) }), Date.parse(AT), dev, null), false);
});

test('decideRelease: not while an update runs; at once after one succeeded; 10 min after busy', () => {
  const now = Date.parse(AT);
  const old = check({ checkedAt: ago(2 * RELEASE_CHECK_MS) });
  const running: UpdateState = { state: 'running', startedAt: ago(60_000), pid: 4242 };
  assert.equal(decideRelease(old, now, release('0.2.2'), running, () => true), false, 'its pid lives');
  assert.equal(decideRelease(old, now, release('0.2.2'), running, () => false), true, 'a dead pid is no update');
  // Checked 5 min ago, an update ended 1 min ago: the answer is out of date.
  const recent = check({ checkedAt: ago(5 * 60_000) });
  const ok: UpdateState = { state: 'ok', startedAt: ago(4 * 60_000), endedAt: ago(60_000) };
  assert.equal(decideRelease(recent, now, release('0.3.0'), ok), true);
  assert.equal(decideRelease(recent, now, release('0.2.2'), { ...ok, state: 'failed' }), false, 'a failed one changes nothing');
  const rec = check({ checkedAt: ago(10 * 60_000), plugins: [{ plugin: 'keel', installed: '1.2.0', latest: '1.2.0' }] });
  assert.equal(decideRelease(rec, now, release('0.2.2'), null, () => true, { keel: '1.2.1' }), true, 'installed elsewhere since the check');
  assert.equal(decideRelease(rec, now, release('0.2.2'), null, () => true, { keel: '1.2.0' }), false, 'same version: hourly');
  assert.equal(decideRelease(rec, now, release('0.2.2'), null, () => true, { keel: null }), false, 'not found: hourly');
  assert.equal(decideRelease(rec, now, release('0.2.2'), null, () => true, {}, true), true, 'announced: at once');
  assert.equal(decideRelease(rec, now, { ...release('0.2.2'), dev: true, devReason: 'x' }, null, () => true, {}, true), false, 'never from a dev build');
  // keel-setup was busy 5 min ago: wait; 10 min on: try.
  assert.equal(decideRelease(check({ checkedAt: ago(2 * RELEASE_CHECK_MS), busyAt: ago(5 * 60_000) }), now, release('0.2.2'), null), false);
  assert.equal(decideRelease(check({ checkedAt: ago(2 * RELEASE_CHECK_MS), busyAt: ago(RELEASE_BUSY_RETRY_MS) }), now, release('0.2.2'), null), true);
});

test('releaseCheckFrom: keel-setup --check JSON → the record; busy keeps the last answer', () => {
  const json = {
    state: 'available',
    mode: 'marketplace',
    plugins: [
      { plugin: 'keel', from: '1.0.6', to: '1.1.0', projects: [] },
      { plugin: 'keel-board', from: '0.2.2', to: '0.3.0', projects: [] },
    ],
    reason: null,
  };
  assert.deepEqual(releaseCheckFrom({ code: 0, json, out: '' }, null, AT), {
    checkedAt: AT,
    state: 'available',
    plugins: [
      { plugin: 'keel', installed: '1.0.6', latest: '1.1.0' },
      { plugin: 'keel-board', installed: '0.2.2', latest: '0.3.0' },
    ],
    reason: null,
  });
  const prev = check({ checkedAt: ago(RELEASE_CHECK_MS) });
  const busy = releaseCheckFrom({ code: 3, json: { state: 'busy', reason: 'another update is running (pid 1)' }, out: '' }, prev, AT);
  assert.deepEqual(busy, { ...prev, busyAt: AT });
  assert.equal(releaseCheckFrom({ code: 3, json: null, out: '' }, null, AT).checkedAt, null, 'busy before any answer: still none');
  assert.equal(releaseCheckFrom({ code: 2, json: null, out: 'usage' }, null, AT).state, 'refused', 'an older keel');
  const bad = releaseCheckFrom({ code: 1, json: null, out: 'zsh: command not found\n' }, null, AT);
  assert.equal(bad.state, 'failed');
  assert.match(bad.reason ?? '', /exit 1\): zsh: command not found/);
  const refused = releaseCheckFrom({ code: 1, json: { state: 'refused', reason: 'claude is not on PATH' }, out: '' }, null, AT);
  assert.deepEqual([refused.state, refused.reason], ['refused', 'claude is not on PATH']);

  const dir = tmp();
  writeReleaseCheck(dir, busy);
  assert.deepEqual(readReleaseCheck(dir), busy);
});

test('release check: a plugin that builds on Keel counts as new in the release; one held back by `requires` does not', () => {
  const json = {
    state: 'available',
    plugins: [
      { plugin: 'keel', from: '2.12.1', to: '2.12.1', projects: [] },
      { plugin: 'ks-karmasuite', from: '0.11.1', to: '0.11.2', dependent: true, projects: [] },
      { plugin: 'other-dep', from: '1.0.0', to: '1.0.0', dependent: true, held: 'it requires keel-board >=9.0.0', offered: '1.1.0', projects: [] },
    ],
    reason: null,
  };
  const c = releaseCheckFrom({ code: 0, json, out: '' }, null, AT);
  assert.deepEqual(newInRelease(c).map((p) => `${p.plugin} ${p.latest}`), ['ks-karmasuite 0.11.2']);
});

test('currentRelease: none for a dev build, before any answer, or once an update succeeded after it', () => {
  assert.equal(currentRelease(check(), null, { dev: true }), null);
  assert.equal(currentRelease(check({ checkedAt: null, state: 'busy' }), null, { dev: false }), null);
  assert.equal(currentRelease(check(), { state: 'ok', startedAt: AT, endedAt: new Date(Date.parse(AT) + 60_000).toISOString() }, { dev: false }), null);
  const r = currentRelease(check({ busyAt: AT }), { state: 'failed', startedAt: AT, endedAt: AT }, { dev: false });
  assert.deepEqual(Object.keys(r ?? {}).sort(), ['checkedAt', 'plugins', 'reason', 'state'], "keel-setup doctor's shape, no busyAt");
});

test('behindMessage: a new release names what is newer; the store being ahead comes first', () => {
  const rel = currentRelease(check(), null, { dev: false });
  assert.equal(behindMessage(status({ release: rel }), true), 'a new Keel release on Mac A (keel 1.1.0, keel-board 0.3.0): updating');
  assert.equal(
    behindMessage(status({ release: rel, update: { state: 'failed', startedAt: AT, reason: 'keel-setup update failed: boom' } }), false),
    'a new Keel release on Mac A (keel 1.1.0, keel-board 0.3.0): run `keel setup update` (keel-setup update failed: boom)',
  );
  assert.equal(behindMessage(status({ release: { ...rel!, state: 'current' } }), false), null);
  assert.equal(
    behindMessage(status({ release: rel, storeVersion: '1.5.0', versionBehind: true }), true),
    'keel-board on Mac A is behind (1.4.2 → 1.5.0): updating',
  );
});

test('behindMessage / mayAutoUpdate: "busy" (another update holds the lock) is being updated, never "update by hand"', () => {
  const now = Date.parse(AT);
  const busy: UpdateState = { state: 'busy', startedAt: ago(60_000), endedAt: ago(60_000), reason: 'another update is running' };
  const m = behindMessage(status({ storeVersion: '1.5.0', versionBehind: true, update: busy }), false);
  assert.equal(m, 'keel-board on Mac A is behind (1.4.2 → 1.5.0): updating');
  assert.equal(behindMessage(status({ update: busy }), false), null, 'up to date: nothing to say');
  assert.equal(mayAutoUpdate(busy, now, () => false), false);
  assert.equal(mayAutoUpdate({ ...busy, endedAt: ago(UPDATE_BUSY_RETRY_MS) }, now, () => false), true, 'retried 10 min on, not an hour');

  // The daemon: the notice it sent when launching is not followed by "update by hand".
  const settings = { version: '1.5.0', schemaVersion: 1 };
  const d1 = decideVersion({ prev: status(), settings, code: release('1.4.2'), mode: 'marketplace', update: null, now, alive: () => false });
  assert.equal(d1.notice, 'keel-board on Mac A is behind (1.4.2 → 1.5.0): updating');
  const d2 = decideVersion({ prev: d1.status, settings, code: release('1.4.2'), mode: 'marketplace', update: busy, now, alive: () => false });
  assert.equal(d2.notice, null);
  assert.equal(d2.launchUpdate, false);
  const d3 = decideVersion({ prev: d2.status, settings, code: release('1.4.2'), mode: 'marketplace', update: busy, now: now + UPDATE_BUSY_RETRY_MS, alive: () => false });
  assert.equal(d3.launchUpdate, true);
  assert.equal(d3.notice, null);
});

test('decideVersion: a new release → one notice per target, the update started, quiet retries', () => {
  const now = Date.parse(AT);
  const code = release('0.2.2');
  const base = { settings: { version: '0.2.2', schemaVersion: 1 }, code, mode: 'marketplace' as const };
  const d1 = decideVersion({ ...base, prev: status({ version: '0.2.2' }), update: null, release: check(), now, alive: () => false });
  assert.equal(d1.launchUpdate, true);
  assert.equal(d1.notice, 'a new Keel release on Mac A (keel 1.1.0, keel-board 0.3.0): updating');
  assert.equal(d1.status.release?.state, 'available');

  // It runs: no second launch, no second notice.
  const running: UpdateState = { state: 'running', startedAt: AT, pid: 4242 };
  const d2 = decideVersion({ ...base, prev: d1.status, update: running, release: check(), now: now + 60_000, alive: () => true });
  assert.deepEqual([d2.launchUpdate, d2.notice], [false, null]);

  // It failed: one notice with the reason; an hour on it retries quietly.
  const failed: UpdateState = { state: 'failed', startedAt: AT, endedAt: AT, reason: 'keel-setup update failed: boom', target: 'release keel 1.1.0, keel-board 0.3.0' };
  const d3 = decideVersion({ ...base, prev: d2.status, update: failed, release: check(), now: now + 120_000, alive: () => false });
  assert.equal(d3.launchUpdate, false);
  assert.equal(d3.notice, 'a new Keel release on Mac A (keel 1.1.0, keel-board 0.3.0): run `keel setup update` (keel-setup update failed: boom)');
  const d4 = decideVersion({ ...base, prev: d3.status, update: failed, release: check(), now: now + UPDATE_RETRY_MS, alive: () => false });
  assert.deepEqual([d4.launchUpdate, d4.notice], [true, null], 'same target: no second notice');

  // A newer release is a new target: a new notice.
  const newer = check({ plugins: [{ plugin: 'keel', installed: '1.0.6', latest: '1.2.0' }] });
  const d5 = decideVersion({ ...base, prev: d4.status, update: running, release: newer, now: now + UPDATE_RETRY_MS + 60_000, alive: () => true });
  assert.equal(d5.notice, 'a new Keel release on Mac A (keel 1.2.0): updating');

  // It succeeded after the check: the answer is out of date (no release shown, no launch) until the re-check.
  const ok: UpdateState = { state: 'ok', startedAt: AT, endedAt: new Date(now + 2 * UPDATE_RETRY_MS).toISOString() };
  const d6 = decideVersion({ ...base, prev: d5.status, update: ok, release: newer, now: now + 2 * UPDATE_RETRY_MS + 60_000, alive: () => false });
  assert.deepEqual([d6.launchUpdate, d6.notice, d6.status.release, d6.status.notified], [false, null, null, null]);
});

test('decideVersion: a dev build ignores a release check (none shown, no update)', () => {
  const dev = { ...release('0.2.2'), dev: true, devReason: 'uncommitted changes' };
  const d = decideVersion({ prev: status({ version: '0.2.2' }), settings: null, code: dev, mode: 'clone', update: null, release: check(), now: Date.parse(AT), alive: () => false });
  assert.deepEqual([d.launchUpdate, d.notice, d.status.release], [false, null, null]);
});

test('decideVersion: an install that is neither clone nor marketplace says "update by hand"', () => {
  const d = decideVersion({ prev: status({ version: '0.2.2' }), settings: null, code: release('0.2.2'), mode: 'unknown', update: null, release: check(), now: Date.parse(AT), alive: () => false });
  assert.equal(d.launchUpdate, false);
  assert.equal(d.notice, 'a new Keel release on Mac A (keel 1.1.0, keel-board 0.3.0): run `keel setup update` (update by hand)');
});

// ── build info and the clone update, with a fake git ────────────────────────

/** A git that answers like a clone at `top` on `branch`, dirty or not. */
function fakeGit(o: { top?: string | null; branch?: string | null; dirty?: boolean }): Git & { calls: string[][] } {
  const calls: string[][] = [];
  const g = ((args: string[]) => {
    calls.push(args);
    const cmd = args.join(' ');
    if (cmd === 'rev-parse --show-toplevel') {
      if (!o.top) throw new Error('not a git repository');
      return o.top;
    }
    if (cmd.startsWith('symbolic-ref')) {
      if (!o.branch) throw new Error('detached');
      return o.branch;
    }
    if (cmd.startsWith('status --porcelain')) return o.dirty ? ' M plugins/keel-board/src/daemon.ts' : '';
    throw new Error(`unexpected git ${cmd}`);
  }) as Git & { calls: string[][] };
  g.calls = calls;
  return g;
}

test('clone update: allowed on main with a clean tree → git pull --ff-only in the top folder', () => {
  const root = tmp();
  const plan = planUpdate({ pluginRoot: root, projectPath: null, git: fakeGit({ top: '/repo', branch: 'main' }), home: '/nohome' });
  assert.deepEqual(plan, { ok: true, mode: 'clone', repo: '/repo', steps: [{ label: 'git pull', cmd: 'git', args: ['pull', '--ff-only'], cwd: '/repo' }] });
});

test('clone update: refused off main, on a detached HEAD, or with uncommitted changes', () => {
  const root = tmp();
  const off = planUpdate({ pluginRoot: root, projectPath: null, git: fakeGit({ top: '/repo', branch: 'feat/x' }), home: '/nohome' });
  assert.deepEqual(off, { ok: false, reason: 'the clone is on branch feat/x, not main' });
  const detached = planUpdate({ pluginRoot: root, projectPath: null, git: fakeGit({ top: '/repo', branch: null }), home: '/nohome' });
  assert.equal(detached.ok, false);
  const dirty = planUpdate({ pluginRoot: root, projectPath: null, git: fakeGit({ top: '/repo', branch: 'main', dirty: true }), home: '/nohome' });
  assert.deepEqual(dirty, { ok: false, reason: 'the clone has uncommitted changes' });
  const none = planUpdate({ pluginRoot: root, projectPath: null, git: fakeGit({ top: null }), home: '/nohome' });
  assert.equal(none.ok, false);
});

test('marketplace update: the claude plugin commands, in the KarmaSuite checkout, local scope', () => {
  const home = tmp();
  const root = join(home, '.claude', 'plugins', 'cache', 'keel', 'keel-board', '1.4.2');
  mkdirSync(root, { recursive: true });
  const proj = tmp();
  assert.equal(marketplaceOf(root, home), 'keel');
  const git = fakeGit({ top: '/should-not-be-asked' });
  const plan = planUpdate({ pluginRoot: root, projectPath: proj, git, home });
  assert.equal(plan.ok, true);
  if (!plan.ok || plan.mode !== 'marketplace') throw new Error('expected a marketplace plan');
  assert.deepEqual(
    plan.steps.map((s) => [s.cmd, ...s.args].join(' ')),
    [
      'claude plugin marketplace update keel',
      'claude plugin update keel-board@keel --scope local',
      'claude plugin update keel@keel --scope local',
    ],
  );
  assert.ok(plan.steps.every((s) => s.cwd === proj && s.login));
  assert.equal(git.calls.length, 0, 'an installed copy is not a clone');
  assert.equal(planUpdate({ pluginRoot: root, projectPath: null, git, home }).ok, false, 'needs the project path');
});

test('newestCachedRoot: the highest plugin.json version', () => {
  const home = tmp();
  for (const v of ['1.4.2', '1.10.0', '1.9.9']) {
    const d = join(home, '.claude', 'plugins', 'cache', 'keel', 'keel-board', v, '.claude-plugin');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'plugin.json'), JSON.stringify({ name: 'keel-board', version: v }));
  }
  assert.match(newestCachedRoot('keel', 'keel-board', home) ?? '', /1\.10\.0$/);
});

test('detectBuild: plugin.json version from build.json; a dirty clone is a dev build', () => {
  const daemonDir = tmp();
  const root = tmp();
  writeFileSync(join(daemonDir, 'build.json'), JSON.stringify({ version: '1.5.0', pluginRoot: root }));
  const b = detectBuild({ daemonDir, findRoot: () => null, fallbackVersion: '0.1.0', git: fakeGit({ top: '/repo', branch: 'main', dirty: true }), home: '/nohome' });
  assert.deepEqual(b, { version: '1.5.0', pluginRoot: root, mode: 'clone', dev: true, devReason: 'uncommitted changes' });
  const clean = detectBuild({ daemonDir, findRoot: () => null, fallbackVersion: '0.1.0', git: fakeGit({ top: '/repo', branch: 'main' }), home: '/nohome' });
  assert.equal(clean.dev, false);
  // No build.json: the found root's plugin.json.
  const noFile = tmp();
  mkdirSync(join(root, '.claude-plugin'), { recursive: true });
  writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '1.6.0' }));
  const found = detectBuild({ daemonDir: noFile, findRoot: () => root, fallbackVersion: '0.1.0', git: fakeGit({ top: null }), home: '/nohome' });
  assert.deepEqual(found, { version: '1.6.0', pluginRoot: root, mode: 'unknown', dev: false, devReason: null });
});

test("detectBuild: Keel's own copy is mode keel, decided without any git call; dev only in dev mode", () => {
  const home = realpathSync(tmp());
  const root = join(home, '.keel', 'plugins', 'keel-board', 'code', '0.40.0');
  mkdirSync(root, { recursive: true });
  const daemonDir = join(tmp(), 'daemon');
  mkdirSync(daemonDir, { recursive: true });
  writeFileSync(join(daemonDir, 'build.json'), JSON.stringify({ version: '0.40.0', pluginRoot: root }));
  const git: Git = () => {
    throw new Error('git must not be called for a Keel copy');
  };
  assert.deepEqual(detectBuild({ daemonDir, findRoot: () => null, fallbackVersion: '0.1.0', git, home }), { version: '0.40.0', pluginRoot: root, mode: 'keel', dev: false, devReason: null });
  assert.equal(installMode(root, null, home), 'keel');
  // A $HOME that is itself a work tree does not make the copy a clone: git never asked.
  const dataDir = tmp();
  const clone = tmp();
  mkdirSync(join(clone, 'bin'));
  writeFileSync(join(clone, 'bin', 'keel-board'), '#!/bin/bash\n');
  writeFileSync(join(dataDir, DEV_MODE_FILE), JSON.stringify({ root: clone }));
  const dev = detectBuild({ daemonDir, dataDir, findRoot: () => null, fallbackVersion: '0.1.0', git, home });
  assert.deepEqual([dev.mode, dev.dev, dev.devReason], ['keel', true, DEV_MODE_REASON]);
});

test('detectBuild: dev mode (keel-board-dev) makes even a clean main clone a dev build', () => {
  const dataDir = tmp();
  const daemonDir = join(dataDir, 'daemon');
  mkdirSync(daemonDir);
  const root = tmp();
  writeFileSync(join(daemonDir, 'build.json'), JSON.stringify({ version: '1.5.0', pluginRoot: root }));
  const git = fakeGit({ top: '/repo', branch: 'main' });
  assert.equal(detectBuild({ daemonDir, findRoot: () => null, fallbackVersion: '0.1.0', git, home: '/nohome' }).dev, false);
  writeFileSync(join(dataDir, DEV_MODE_FILE), JSON.stringify({ root, since: '2026-12-10T00:00:00Z' }));
  // A marker whose clone has no bin/keel-board (moved, deleted) is no dev mode.
  assert.equal(readDevMode(dataDir), null);
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin', 'keel-board'), '#!/bin/bash\n');
  assert.deepEqual(readDevMode(dataDir), { root, since: '2026-12-10T00:00:00Z' });
  const b = detectBuild({ daemonDir, findRoot: () => null, fallbackVersion: '0.1.0', git, home: '/nohome' });
  assert.deepEqual(b, { version: '1.5.0', pluginRoot: root, mode: 'clone', dev: true, devReason: DEV_MODE_REASON });
  // An explicit data folder wins over the folder above daemonDir; a marker without a root is no dev mode.
  const other = tmp();
  writeFileSync(join(other, DEV_MODE_FILE), JSON.stringify({ since: 'x' }));
  assert.equal(readDevMode(other), null);
  assert.equal(detectBuild({ daemonDir, dataDir: other, findRoot: () => null, fallbackVersion: '0.1.0', git, home: '/nohome' }).dev, false);
});

test('cloneState / devReason / installMode', () => {
  const c = cloneState('/x', fakeGit({ top: '/repo', branch: 'main' }));
  assert.deepEqual(c, { top: '/repo', branch: 'main', dirty: false });
  assert.equal(devReason(c!), null);
  assert.equal(installMode('/home/u/.claude/plugins/cache/keel/keel-board/1.0.0', null, '/home/u'), 'marketplace');
  assert.equal(installMode('/repo/plugins/keel-board', c, '/home/u'), 'clone');
  assert.equal(installMode(null, null, '/home/u'), 'unknown');
});

test('runUpdate: refused writes the reason and runs nothing', () => {
  const states: UpdateState[] = [];
  const ran: Step[] = [];
  const out = runUpdate({
    plan: { ok: false, reason: 'the clone has uncommitted changes' },
    fromVersion: '1.4.2',
    by: 'auto',
    run: (s) => (ran.push(s), { code: 0, out: '' }),
    newRoot: () => null,
    bootstrap: () => ({ code: 0, out: '' }),
    restartDaemon: () => ({ code: 0, out: '' }),
    restartBoard: () => null,
    writeState: (s) => states.push(s),
    log: () => {},
  });
  assert.equal(out.state, 'refused');
  assert.equal(out.reason, 'the clone has uncommitted changes');
  assert.equal(ran.length, 0);
  assert.equal(states.at(-1)?.state, 'refused');
});

test('runUpdate: new code → rebuild → restart daemon → board; a failing step stops it with the reason', () => {
  const root = tmp();
  mkdirSync(join(root, '.claude-plugin'), { recursive: true });
  writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '1.5.0' }));
  const order: string[] = [];
  const plan = { ok: true as const, mode: 'clone' as const, repo: '/repo', steps: [{ label: 'git pull', cmd: 'git', args: ['pull', '--ff-only'], cwd: '/repo' }] };
  const base = {
    plan,
    fromVersion: '1.4.2',
    by: 'manual' as const,
    newRoot: () => root,
    writeState: () => {},
    log: () => {},
  };
  const ok = runUpdate({
    ...base,
    run: (s) => (order.push(s.label), { code: 0, out: '' }),
    bootstrap: () => (order.push('bootstrap'), { code: 0, out: '' }),
    restartDaemon: () => (order.push('daemon'), { code: 0, out: '' }),
    restartBoard: () => (order.push('board'), { code: 0, out: '' }),
  });
  assert.deepEqual(order, ['git pull', 'bootstrap', 'daemon', 'board']);
  assert.equal(ok.state, 'ok');
  assert.equal(ok.to, '1.5.0');

  const failed = runUpdate({
    ...base,
    run: () => ({ code: 1, out: 'fatal: Not possible to fast-forward, aborting.\n' }),
    bootstrap: () => assert.fail('no rebuild after a failed pull'),
    restartDaemon: () => assert.fail('no restart'),
    restartBoard: () => assert.fail('no restart'),
  });
  assert.equal(failed.state, 'failed');
  assert.match(failed.reason ?? '', /git pull failed \(exit 1\): fatal: Not possible to fast-forward/);
});

// ── the board's twin (web/lib/versioning.ts) ────────────────────────────────

test('web compareSemver gives the same order as the daemon', async () => {
  const web = await import('../../web/lib/versioning.ts');
  const pairs: Array<[unknown, unknown]> = [
    ['1.10.0', '1.9.0'],
    ['1.5.0-rc.1', '1.5.0'],
    ['1.5.0-rc.2', '1.5.0-rc.10'],
    ['1.5.0-alpha', '1.5.0-1'],
    ['unknown', '0.0.1'],
    ['2.0.0', '2.0.0'],
  ];
  for (const [a, b] of pairs) assert.equal(web.compareSemver(a, b), compareSemver(a, b), `${a} vs ${b}`);
});

test('web versionNotices: every device behind, by name; this board red while read-only', async () => {
  const { versionNotices } = await import('../../web/lib/versioning.ts');
  const dev = (id: string, over: Record<string, unknown>) => ({
    deviceId: id,
    defaultName: `Mac ${id}`,
    platform: 'darwin',
    daemonVersion: '1.5.0',
    lastSeenAt: AT,
    projectPath: '/p',
    commonDir: '/p/.git',
    worktreePaths: [],
    inboxUrl: null,
    inboxRunning: false,
    linearCheckedAt: null,
    schemaVersion: 1,
    ...over,
  });
  const settings = { masterDeviceId: 'a', version: '1.5.0', schemaVersion: 1 };
  assert.deepEqual(versionNotices({ devices: [dev('a', {}), dev('b', {})], settings, self: 'a', local: null }), []);
  const behind = versionNotices({
    devices: [
      dev('a', {}),
      dev('b', { daemonVersion: '1.4.2', name: 'Studio' }),
      dev('c', { daemonVersion: '1.4.0', devBuild: true, devReason: 'uncommitted changes' }),
      dev('d', { daemonVersion: '1.0.0', forgotten: true }),
    ],
    settings,
    self: 'a',
    local: null,
  });
  assert.deepEqual(
    behind.map((n) => n.text),
    [
      'keel-board on Studio is behind (1.4.2 → 1.5.0): it updates itself, or run keel-board update there.',
      'keel-board on Mac c is behind (1.4.0 → 1.5.0): dev build: uncommitted changes — run keel-board update there.',
    ],
  );
  const ro = versionNotices({
    devices: [dev('a', { daemonVersion: '1.4.2' })],
    settings: { ...settings, schemaVersion: 2 },
    self: 'a',
    local: status({ deviceId: 'a', storeVersion: '1.5.0', storeSchemaVersion: 2, versionBehind: true, schemaBehind: true, readOnly: true }),
  });
  assert.equal(ro.length, 1, 'this device is told once, from its own status');
  assert.equal(ro[0].tone, 'red');
  assert.match(ro[0].text, /^This board is read-only/);
});

test('web versionNotices: a new release found by the daemon, for this device', async () => {
  const { versionNotices } = await import('../../web/lib/versioning.ts');
  const rel = currentRelease(check(), null, { dev: false });
  const settings = { masterDeviceId: 'a', version: '0.2.2', schemaVersion: 1 };
  const n = versionNotices({ devices: [], settings, self: 'a', local: status({ deviceId: 'a', version: '0.2.2', storeVersion: '0.2.2', release: rel }) });
  // No update running yet: says how to do it now, not "updating".
  assert.deepEqual(n.map((x) => [x.key, x.tone, x.text]), [['self-release', 'amber', 'A new Keel release for this device (keel 1.1.0, keel-board 0.3.0): an update starts by itself shortly, or run keel setup update.']]);
  // While one runs: "updating".
  const running = versionNotices({ devices: [], settings, self: 'a', local: status({ deviceId: 'a', version: '0.2.2', storeVersion: '0.2.2', release: rel, update: { state: 'running', startedAt: AT, pid: 1 } }) });
  assert.equal(running[0]?.text, 'A new Keel release for this device (keel 1.1.0, keel-board 0.3.0): updating.');
  const failed = versionNotices({
    devices: [],
    settings,
    self: 'a',
    local: status({ deviceId: 'a', version: '0.2.2', release: rel, update: { state: 'failed', startedAt: AT, reason: 'boom' } }),
  });
  assert.equal(failed[0].text, 'A new Keel release for this device (keel 1.1.0, keel-board 0.3.0): run keel setup update (boom).');
  const current = versionNotices({ devices: [], settings, self: 'a', local: status({ deviceId: 'a', version: '0.2.2', release: { ...rel!, state: 'current' } }) });
  assert.deepEqual(current, []);
});

test('the hourly limit holds a retry of the same target, never a newer one', () => {
  const now = Date.parse('2026-11-16T18:22:08Z');
  const ago = (ms: number): string => new Date(now - ms).toISOString();
  // A manual update (no target) 8 min ago: the store's newer version goes ahead.
  assert.equal(mayAutoUpdate({ state: 'ok', startedAt: ago(8 * 60_000), from: '0.3.0', to: '0.3.1', by: 'manual' }, now, () => false, 'store 0.3.2'), true);
  // An auto update aimed at 0.3.1 8 min ago, the store now at 0.3.2: goes ahead.
  assert.equal(mayAutoUpdate({ state: 'ok', startedAt: ago(8 * 60_000), target: 'store 0.3.1' }, now, () => false, 'store 0.3.2'), true);
  // The same target again (the update didn't reach it): waits the hour.
  assert.equal(mayAutoUpdate({ state: 'ok', startedAt: ago(8 * 60_000), target: 'store 0.3.2' }, now, () => false, 'store 0.3.2'), false);
  assert.equal(mayAutoUpdate({ state: 'failed', startedAt: ago(8 * 60_000), target: 'store 0.3.2' }, now, () => false, 'store 0.3.2'), false);
  assert.equal(mayAutoUpdate({ state: 'failed', startedAt: ago(UPDATE_RETRY_MS), target: 'store 0.3.2' }, now, () => false, 'store 0.3.2'), true);
  // Still never while one runs.
  assert.equal(mayAutoUpdate({ state: 'running', startedAt: ago(60_000), pid: 1, target: 'store 0.3.1' }, now, () => true, 'store 0.3.2'), false);
});

test('updateTarget names the store version when behind, else the new release', () => {
  assert.equal(updateTarget({ versionBehind: true, schemaBehind: false, storeVersion: '0.3.2' }), 'store 0.3.2');
  assert.equal(updateTarget({ versionBehind: false, schemaBehind: false, storeVersion: '0.3.2' }), null);
  const release = { checkedAt: '2026-11-16T18:00:00Z', state: 'available' as const, reason: null, plugins: [{ plugin: 'keel', installed: '1.1.0', latest: '1.2.0' }, { plugin: 'keel-board', installed: '0.3.2', latest: '0.3.2' }] };
  assert.equal(updateTarget({ versionBehind: false, schemaBehind: false, storeVersion: '0.3.2', release }), 'release keel 1.2.0');
});

// ── the one-time project move (schema 1 → 2) ────────────────────────────────

test('standing: needsProjectMove = a meta/settings below schema 2 under code at or past 2', () => {
  assert.equal(standing({ version: '1.5.0', schemaVersion: 1 }, release('1.5.0', 2)).needsProjectMove, true);
  assert.equal(standing({ version: '1.5.0' }, release('1.5.0', 2)).needsProjectMove, true, 'no schemaVersion in the store: below 2');
  assert.equal(standing({}, release('1.5.0', 2)).needsProjectMove, true, 'an empty meta/settings still exists');
  assert.equal(standing({ version: '1.5.0', schemaVersion: 2 }, release('1.5.0', 2)).needsProjectMove, false, 'moved');
  assert.equal(standing({ version: '1.5.0', schemaVersion: 1 }, release('1.5.0', 1)).needsProjectMove, false, 'old code: not its business');
  assert.equal(standing(null, release('1.5.0', 2)).needsProjectMove, false, 'no meta/settings: a new board');
  assert.equal(standing(undefined as never, release('1.5.0', 2)).needsProjectMove, false);
  const s = standing({ version: '1.5.0', schemaVersion: 1 }, release('1.5.0', 2));
  assert.equal(s.schemaBehind, false, 'not "behind": the code is newer');
});

test('standing: needsProjectMove while a move is running, at any data format; not once it is done', () => {
  const running = { by: 'mac-a', state: 'running' };
  assert.equal(standing({ version: '1.5.0', schemaVersion: 2, projectMove: running }, release('1.5.0', 2)).needsProjectMove, true, 'raised first, rows not moved yet');
  assert.equal(standing({ version: '1.5.0', schemaVersion: 1, projectMove: running }, release('1.5.0', 2)).needsProjectMove, true);
  assert.equal(standing({ version: '1.5.0', schemaVersion: 2, projectMove: { state: 'done' } }, release('1.5.0', 2)).needsProjectMove, false);
  assert.equal(standing({ version: '1.5.0', schemaVersion: 2, projectMove: null }, release('1.5.0', 2)).needsProjectMove, false);
  const old = standing({ version: '1.5.0', schemaVersion: 2, projectMove: running }, release('1.5.0', 1));
  assert.equal(old.needsProjectMove, false, 'old code: behind on the data format instead');
  assert.equal(old.schemaBehind, true);
});

test('decideVersion: a running move (store already at 2) keeps the daemon read-only; done turns writes back on', () => {
  const now = Date.parse(AT);
  const settings: SettingsDoc = {
    masterDeviceId: 'a',
    version: '1.5.0',
    schemaVersion: 2,
    projectMove: { by: 'mac-a', startedAt: AT, state: 'running', projectId: 'karmasuite-k3f9x2' },
  };
  const d = decideVersion({ prev: status({ version: '1.5.0', schemaVersion: 2 }), settings, code: release('1.5.0', 2), mode: 'marketplace', update: null, now, alive: () => false });
  assert.equal(d.status.readOnly, true);
  assert.equal(d.status.readOnlyWhy, 'needs-project-move');
  assert.equal(d.launchUpdate, false);
  const done = { ...settings, projectMove: { ...settings.projectMove!, state: 'done' as const, doneAt: AT } };
  const d2 = decideVersion({ prev: d.status, settings: done, code: release('1.5.0', 2), mode: 'marketplace', update: null, now: now + 15_000, alive: () => false });
  assert.equal(d2.status.readOnly, false);
  assert.equal(d2.status.needsProjectMove, false);
});

test('decideVersion: needs the project move → read-only, one notice, no update launched, reason needs-project-move', () => {
  const now = Date.parse(AT);
  const d = decideVersion({
    prev: status({ version: '1.5.0', schemaVersion: 2 }),
    settings: { version: '1.5.0', schemaVersion: 1 },
    code: release('1.5.0', 2),
    mode: 'marketplace',
    update: null,
    now,
    alive: () => false,
  });
  assert.equal(d.status.needsProjectMove, true);
  assert.equal(d.status.schemaBehind, false);
  assert.equal(d.status.readOnly, true);
  assert.equal(d.status.readOnlyWhy, 'needs-project-move');
  assert.equal(d.launchUpdate, false, 'an update does not help: only the move does');
  assert.equal(d.notice, NEEDS_PROJECT_MOVE_MESSAGE);
  assert.equal(NEEDS_PROJECT_MOVE_MESSAGE, 'Your data needs the one-time project move: run `keel-board migrate-projects` in a terminal on one Mac.');

  // Same state on the next tick: no second notice.
  const d2 = decideVersion({ prev: d.status, settings: { version: '1.5.0', schemaVersion: 1 }, code: release('1.5.0', 2), mode: 'marketplace', update: null, now: now + 15_000, alive: () => false });
  assert.equal(d2.notice, null);
  assert.equal(d2.status.readOnly, true);

  // A heartbeat that could not read meta/settings keeps what is known.
  const d3 = decideVersion({ prev: d.status, settings: null, code: release('1.5.0', 2), mode: 'marketplace', update: null, now: now + 30_000, alive: () => false });
  assert.equal(d3.status.readOnly, true);
  assert.equal(d3.status.needsProjectMove, true);

  // The move ran (the store is at 2): writable again, notice cleared.
  const d4 = decideVersion({ prev: d.status, settings: { version: '1.5.0', schemaVersion: 2 }, code: release('1.5.0', 2), mode: 'marketplace', update: null, now: now + 60_000, alive: () => false });
  assert.equal(d4.status.readOnly, false);
  assert.equal(d4.status.readOnlyWhy, null);
  assert.equal(d4.status.needsProjectMove, false);
  assert.equal(d4.status.notified, null);
});

test('decideVersion: no meta/settings (a new board) is writable; a dev build waits for the move too', () => {
  const fresh = decideVersion({ prev: status(), settings: null, code: release('1.5.0', 2), mode: 'marketplace', update: null, now: Date.parse(AT), alive: () => false });
  assert.equal(fresh.status.readOnly, false);
  assert.equal(fresh.status.needsProjectMove, false);
  const dev = decideVersion({
    prev: status(),
    settings: { version: '1.5.0', schemaVersion: 1 },
    code: { ...release('1.5.0', 2), dev: true, devReason: 'uncommitted changes' },
    mode: 'clone',
    update: null,
    now: Date.parse(AT),
    alive: () => false,
  });
  assert.equal(dev.status.readOnly, true);
  assert.equal(dev.launchUpdate, false);
});

test('needs the project move → the write gate drops every write, with its own message', async () => {
  const dir = tmp();
  const d = decideVersion({
    prev: status({ version: '1.5.0', schemaVersion: 2 }),
    settings: { version: '1.5.0', schemaVersion: 1 },
    code: release('1.5.0', 2),
    mode: 'marketplace',
    update: null,
    now: Date.parse(AT),
    alive: () => false,
  });
  writeVersionStatus(dir, d.status);
  assert.equal(storeWriteBlock(dir), NEEDS_PROJECT_MOVE_MESSAGE);
  assert.equal(readOnlyReason(d.status), NEEDS_PROJECT_MOVE_MESSAGE);
  assert.equal(readOnlyReason(status()), null);

  const applied: StoreOp[][] = [];
  const store: DocStore = {
    async apply(ops) {
      applied.push(ops);
    },
  };
  const ob = new Outbox(join(dir, 'outbox'), store, { log: () => {}, blocked: () => storeWriteBlock(dir) });
  await ob.write([{ op: 'set', path: 'workUnits/KAR-1', data: { a: 1 } }]);
  assert.equal(applied.length, 0);
  assert.equal(ob.pending(), 0, 'dropped, not queued');
  assert.equal(ob.dropped, 1);

  // After the move the next status lifts the gate.
  writeVersionStatus(dir, { ...d.status, needsProjectMove: false, readOnly: false, readOnlyWhy: null });
  assert.equal(storeWriteBlock(dir), null);
});

test('startupStatus: waiting for the move carries over only while the code is the same', () => {
  const prev = status({ version: '1.5.0', schemaVersion: 2, storeVersion: '1.5.0', storeSchemaVersion: 1, needsProjectMove: true, readOnly: true, readOnlyWhy: 'needs-project-move' });
  const base = { deviceId: 'dev-a', deviceName: 'Mac A', version: '1.5.0', schemaVersion: 2, dev: false, devReason: null, mode: 'marketplace' as const, update: null };
  const same = startupStatus(prev, base, AT);
  assert.equal(same.readOnly, true);
  assert.equal(same.needsProjectMove, true);
  assert.equal(same.readOnlyWhy, 'needs-project-move');
  const newer = startupStatus(prev, { ...base, version: '1.6.0' }, AT);
  assert.equal(newer.readOnly, true, 'new code waits for its first read');
  assert.equal(newer.readOnlyWhy, 'settings-unread');
  assert.equal(newer.needsProjectMove, false);
  // A status that never read the store (schema 0) is not "needs the move".
  assert.equal(startupStatus(status({ version: '1.5.0', schemaVersion: 2 }), base, AT).readOnly, false);
  // An older daemon's status file has no needsProjectMove at all.
  const old = { ...prev } as Partial<VersionStatus>;
  delete old.needsProjectMove;
  assert.equal(startupStatus(old as VersionStatus, base, AT).readOnly, false);
});

test('behindMessage: needs the project move says so, naming no update', () => {
  const m = behindMessage(status({ version: '1.5.0', schemaVersion: 2, storeVersion: '1.5.0', storeSchemaVersion: 1, needsProjectMove: true }), false);
  assert.equal(m, NEEDS_PROJECT_MOVE_MESSAGE);
  assert.equal(behindMessage(status({ needsProjectMove: false }), false), null);
});

test('web versionNotices: waiting for the project move is one red notice with the move message', async () => {
  const web = await import('../../web/lib/versioning.ts');
  assert.equal(web.NEEDS_PROJECT_MOVE_MESSAGE, NEEDS_PROJECT_MOVE_MESSAGE, 'twins agree');
  const settings = { masterDeviceId: 'a', version: '1.5.0', schemaVersion: 1 };
  const local = status({
    deviceId: 'a',
    version: '1.5.0',
    schemaVersion: 2,
    storeVersion: '1.5.0',
    storeSchemaVersion: 1,
    needsProjectMove: true,
    readOnly: true,
    readOnlyWhy: 'needs-project-move',
  });
  const n = web.versionNotices({ devices: [], settings, self: 'a', local });
  assert.deepEqual(n.map((x) => [x.key, x.tone, x.text]), [['self-project-move', 'red', NEEDS_PROJECT_MOVE_MESSAGE]]);
  // The write refusal reads it too (web/lib/readonly.ts needs Next, so only the daemon side is called here).
  assert.equal(web.versionNotices({ devices: [], settings, self: 'a', local: { ...local, needsProjectMove: false, readOnly: false } }).length, 0);
});

test('initialSchemaVersion: 2 when no card, session or backup row is in the store, else 1 (spec section 3)', () => {
  assert.deepEqual([...PROJECT_ROW_COLLECTIONS], ['workUnits', 'sessions', 'backupUnits', 'backupRuns']);
  assert.equal(initialSchemaVersion({}), 2);
  assert.equal(initialSchemaVersion({ workUnits: 0, sessions: 0, backupUnits: 0, backupRuns: 0 }), 2);
  assert.equal(initialSchemaVersion({ masterEvents: 5, reminders: 3 }), 2, 'rows about the person do not count');
  for (const c of PROJECT_ROW_COLLECTIONS) assert.equal(initialSchemaVersion({ [c]: 1 }), 1, c);
});

// ── review round 25 M3: new code is read-only until its first meta/settings read ──

test('settings-unread: the write gate and the 409 say "starting"; decideVersion keeps it until a read, a read (found or missing) clears it', () => {
  const dir = tmp();
  const base = { deviceId: 'dev-a', deviceName: 'Mac A', version: '1.6.0', schemaVersion: 2, dev: false, devReason: null, mode: 'marketplace' as const, update: null, release: null };
  const start = startupStatus(null, base, AT);
  writeVersionStatus(dir, start);
  assert.equal(storeWriteBlock(dir), SETTINGS_UNREAD_MESSAGE);
  assert.equal(readOnlyReason(start), "keel-board is starting: waiting for the store's settings");
  const now = Date.parse(AT);
  const code = release('1.6.0', 2);
  const tick = (prev: VersionStatus, settings: Parameters<typeof decideVersion>[0]['settings'], settingsRead?: boolean) =>
    decideVersion({ prev, settings, code, mode: 'marketplace', update: null, now, alive: () => false, settingsRead }).status;
  // A heartbeat before the read: still read-only, no notice.
  const waiting = decideVersion({ prev: start, settings: null, code, mode: 'marketplace', update: null, now, alive: () => false, settingsRead: false });
  assert.equal(waiting.status.readOnlyWhy, 'settings-unread');
  assert.equal(waiting.notice, null);
  // The read found no meta/settings (a new board): writable, so it can be created.
  const none = tick(start, null, true);
  assert.equal(none.readOnly, false);
  assert.equal(none.readOnlyWhy, null);
  // The read found it: on the data format with projects → writable; still waiting for the move → that reason instead.
  assert.equal(tick(start, { version: '1.6.0', schemaVersion: 2 }, false).readOnly, false, 'a non-null read counts as read');
  const move = tick(start, { version: '1.6.0', schemaVersion: 1 });
  assert.equal(move.readOnlyWhy, 'needs-project-move');
  assert.equal(readOnlyReason(move), NEEDS_PROJECT_MOVE_MESSAGE);
  // Older callers that pass no settingsRead: counts as read (nothing kept read-only by it).
  assert.equal(tick(start, null).readOnly, false);
  // A restart of the same code before its first read: still unread.
  assert.equal(startupStatus(start, base, AT).readOnlyWhy, 'settings-unread');
});

// ── review round 26 M6: settings-unread queues (outbox), the other reasons drop ──

test('M6: under settings-unread an outbox QUEUES (reason held) and flushes after the read; behind or waiting for the move it still DROPS', async () => {
  const dir = tmp();
  const base = { deviceId: 'dev-a', deviceName: 'Mac A', version: '1.6.0', schemaVersion: 3, dev: false, devReason: null, mode: 'marketplace' as const, update: null, release: null };
  writeVersionStatus(dir, startupStatus(null, base, AT));
  assert.equal(storeWriteWaits(dir), true);
  const applied: StoreOp[][] = [];
  const store: DocStore = {
    async apply(ops) {
      applied.push(ops);
    },
  };
  let storeSchema: number | null = null;
  const ob = new Outbox(join(dir, 'outbox'), store, {
    log: () => {},
    settleMs: 0,
    blocked: () => storeWriteBlock(dir),
    waits: () => storeWriteWaits(dir),
    storeSchema: () => storeSchema,
  });
  await ob.write([{ op: 'set', path: 'reminders/r1', data: { a: 1 } }]);
  assert.equal(applied.length, 0, 'not written before the read');
  assert.equal(ob.dropped, 0, 'not dropped');
  assert.deepEqual(ob.entries().map((e) => [e.entry.reason, e.entry.schemaVersion]), [['held', SCHEMA_VERSION]]);
  assert.equal((await ob.flush()).applied, 0, 'the flush waits for the read');
  // The read: same data format, writable.
  writeVersionStatus(dir, { ...startupStatus(null, base, AT), readOnly: false, readOnlyWhy: null, storeSchemaVersion: SCHEMA_VERSION });
  storeSchema = SCHEMA_VERSION;
  assert.equal(storeWriteWaits(dir), false);
  assert.equal((await ob.flush()).applied, 1);
  assert.equal(ob.pending(), 0);

  // The read showed the store ahead: what was held is parked, never written.
  await ob.write([{ op: 'set', path: 'reminders/r2', data: { a: 2 } }]); // written (writable)
  writeVersionStatus(dir, startupStatus(null, base, AT));
  await ob.write([{ op: 'set', path: 'reminders/r3', data: { a: 3 } }]);
  writeVersionStatus(dir, { ...startupStatus(null, base, AT), readOnly: false, readOnlyWhy: null, storeSchemaVersion: SCHEMA_VERSION + 1 });
  storeSchema = SCHEMA_VERSION + 1;
  const r = await ob.flush();
  assert.deepEqual([r.applied, r.failed], [0, 1]);

  // Behind on the data format, or waiting for the move: dropped as before.
  for (const st of [
    { readOnly: true, readOnlyWhy: 'schema-behind' as const, schemaBehind: true, storeSchemaVersion: SCHEMA_VERSION + 1 },
    { readOnly: true, readOnlyWhy: 'needs-project-move' as const, needsProjectMove: true, storeSchemaVersion: 1 },
  ]) {
    writeVersionStatus(dir, { ...startupStatus(null, base, AT), ...st });
    assert.equal(storeWriteWaits(dir), false);
    const before = ob.dropped;
    await ob.write([{ op: 'set', path: 'reminders/r4', data: { a: 4 } }]);
    assert.equal(ob.dropped, before + 1);
    assert.equal(ob.pending(), 0);
  }
});

test('M6: storeWriteWaits is false with no status file, or a writable one; the banner text says changes wait', () => {
  const dir = tmp();
  assert.equal(storeWriteWaits(dir), false);
  writeVersionStatus(dir, status({ readOnly: false }));
  assert.equal(storeWriteWaits(dir), false);
  assert.doesNotMatch(SETTINGS_UNREAD_BANNER, /few seconds/);
  assert.match(SETTINGS_UNREAD_BANNER, /your changes wait/);
});

test("M6: the board's banner says the same (web/lib/versioning.ts)", async () => {
  const web = await import('../../web/lib/versioning.ts');
  const n = web.versionNotices({ devices: [], settings: null, self: 'A', local: { ...status({ readOnly: true }), readOnlyWhy: 'settings-unread' } as never });
  assert.equal(n[0].text, SETTINGS_UNREAD_BANNER);
});
