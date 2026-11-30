import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { PeerMirror, type PeerStateFile, deviceDocFrom } from './mirror.js';
import { cleanTmp, sleep, tmpDir, until } from './peer-kit.test.js';

after(cleanTmp);

const read = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));
const mirror = (dir: string, o: { writeEveryMs?: number; now?: () => number } = {}): PeerMirror => new PeerMirror({ dir, writeEveryMs: o.writeEveryMs ?? 10_000, now: o.now });

test('ensure, snapshot, flush: the files of the spec', () => {
  const dir = tmpDir();
  const m = mirror(dir);
  m.ensure('dev-b', { name: 'Mac B', address: 'https://b.ts.net:8460' });
  assert.deepEqual(m.applySnapshot('dev-b', { topics: { cards: { u1: { a: 1 } }, sessions: {} } }).sort(), ['cards']);
  m.setState('dev-b', { online: true });
  m.flush();
  const state = read(join(dir, 'dev-b', 'state.json')) as PeerStateFile;
  assert.equal(state.v, 1);
  assert.equal(state.deviceId, 'dev-b');
  assert.equal(state.name, 'Mac B');
  assert.equal(state.address, 'https://b.ts.net:8460');
  assert.equal(state.online, true);
  assert.equal(state.unlinked, false);
  assert.equal(state.error, null);
  assert.equal(state.hello, null);
  assert.equal(typeof state.seenAt, 'string');
  const cards = read(join(dir, 'dev-b', 'cards.json')) as { v: number; updatedAt: string; docs: unknown };
  assert.equal(cards.v, 1);
  assert.ok(Date.parse(cards.updatedAt) > 0);
  assert.deepEqual(cards.docs, { u1: { a: 1 } });
  assert.deepEqual(m.docs('dev-b', 'cards'), { u1: { a: 1 } });
  assert.deepEqual(m.docs('dev-b', 'nothing'), {});
});

test('snapshot then patches: the copy follows, and only real changes are reported', () => {
  const m = mirror(tmpDir());
  m.ensure('dev-b', { name: 'B', address: 'x' });
  assert.deepEqual(m.applySnapshot('dev-b', { topics: { cards: { a: { n: 1 }, b: { n: 1 } }, sessions: { s: { ok: 1 } } } }).sort(), ['cards', 'sessions']);
  assert.deepEqual(m.applySnapshot('dev-b', { topics: { cards: { a: { n: 1 }, b: { n: 1 } }, sessions: { s: { ok: 1 } } } }), [], 'the same snapshot again changes nothing');
  assert.equal(m.applyPatch('dev-b', { topic: 'cards', set: { a: { n: 2 } } }), true);
  assert.equal(m.applyPatch('dev-b', { topic: 'cards', set: { a: { n: 2 } } }), false);
  assert.equal(m.applyPatch('dev-b', { topic: 'cards', del: ['b', 'nope'] }), true);
  assert.equal(m.applyPatch('dev-b', { topic: 'cards', del: ['b'] }), false);
  assert.deepEqual(m.docs('dev-b', 'cards'), { a: { n: 2 } });
  // A topic missing from a later snapshot is emptied, and reported.
  assert.deepEqual(m.applySnapshot('dev-b', { topics: { cards: { a: { n: 2 } } } }), ['sessions']);
  assert.deepEqual(m.docs('dev-b', 'sessions'), {});
  // Ids that happen to be names on Object.prototype are plain ids.
  assert.equal(m.applyPatch('dev-b', { topic: 'cards', set: { constructor: { n: 1 } } }), true);
  assert.equal(m.applyPatch('dev-b', { topic: 'cards', del: ['toString'] }), false);
  // A device that is not kept is ignored.
  assert.deepEqual(m.applySnapshot('dev-z', { topics: { cards: { a: {} } } }), []);
  assert.equal(m.applyPatch('dev-z', { topic: 'cards', set: { a: {} } }), false);
  assert.equal(m.setState('dev-z', { online: true }), false);
});

test('a file is written at most once per interval, and flush writes at once', async () => {
  // The clock is held still, so how long a timer takes on a busy machine changes nothing.
  const dir = tmpDir();
  const m = mirror(dir, { writeEveryMs: 150, now: () => 1_000_000 });
  m.ensure('dev-b', { name: 'B', address: 'x' });
  const file = join(dir, 'dev-b', 'cards.json');
  const docs = (): unknown => (read(file) as { docs: unknown }).docs;
  m.applyPatch('dev-b', { topic: 'cards', set: { a: { n: 1 } } });
  await until(() => existsSync(file), 'the first change to be written without waiting out an interval');
  assert.deepEqual(docs(), { a: { n: 1 } });
  m.applyPatch('dev-b', { topic: 'cards', set: { a: { n: 2 } } });
  m.applyPatch('dev-b', { topic: 'cards', set: { a: { n: 3 } } });
  assert.deepEqual(docs(), { a: { n: 1 } }, 'held back inside the interval');
  await until(() => (docs() as { a: { n: number } }).a.n === 3, 'one write with the last state');
  m.applyPatch('dev-b', { topic: 'cards', set: { a: { n: 4 } } });
  assert.deepEqual(docs(), { a: { n: 3 } }, 'held back again');
  m.flush();
  assert.deepEqual(docs(), { a: { n: 4 } }, 'flush does not wait');
  await sleep(200);
  assert.deepEqual(docs(), { a: { n: 4 } });
});

test('load: a device that is away still shows its last copy, and is not online until told', () => {
  const dir = tmpDir();
  const one = mirror(dir);
  one.ensure('dev-b', { name: 'Mac B', address: 'https://b.ts.net:8460' });
  one.applySnapshot('dev-b', { topics: { cards: { u1: { a: 1 } }, device: { 'dev-b': { deviceId: 'dev-b', defaultName: 'b', platform: 'darwin' } } } });
  one.setState('dev-b', { online: true, hello: { protocol: 1, deviceId: 'dev-b', name: 'Mac B', version: '1.2.3', schemaVersion: 2 } });
  one.flush();
  const two = mirror(dir);
  two.load();
  assert.deepEqual(two.ids(), ['dev-b']);
  assert.equal(two.state('dev-b')?.online, false);
  assert.equal(two.state('dev-b')?.hello?.version, '1.2.3');
  assert.deepEqual(two.docs('dev-b', 'cards'), { u1: { a: 1 } });
  assert.deepEqual(two.snapshot('dev-b').topics.cards, { u1: { a: 1 } });
  const dev = two.devices()[0];
  assert.equal(dev.deviceId, 'dev-b');
  assert.equal(dev.platform, 'darwin');
  assert.equal(dev.lastSeenAt, two.state('dev-b')?.seenAt, 'away: last seen is when it was last heard from');
});

test('load skips what is unreadable, half written or does not belong', () => {
  const dir = tmpDir();
  const ok = join(dir, 'dev-ok');
  mkdirSync(ok);
  writeFileSync(join(ok, 'state.json'), JSON.stringify({ v: 1, deviceId: 'dev-ok', name: 'OK', address: 'x', online: true, error: null, unlinked: false, seenAt: null, hello: null }));
  writeFileSync(join(ok, 'cards.json'), JSON.stringify({ v: 1, updatedAt: 'x', docs: { a: { n: 1 }, bad: 'str' } }));
  writeFileSync(join(ok, 'sessions.json'), '{"v":1,"docs":{"a":');
  writeFileSync(join(ok, 'state-extra.json'), '{}');
  writeFileSync(join(ok, 'notes.txt'), 'x');
  const half = join(dir, 'dev-half');
  mkdirSync(half);
  writeFileSync(join(half, 'state.json'), '{"deviceId":');
  const wrong = join(dir, 'dev-wrong');
  mkdirSync(wrong);
  writeFileSync(join(wrong, 'state.json'), JSON.stringify({ deviceId: 'someone-else' }));
  mkdirSync(join(dir, '..evil'));
  writeFileSync(join(dir, 'stray.json'), '{}');
  const m = mirror(dir);
  m.load();
  assert.deepEqual(m.ids(), ['dev-ok']);
  assert.equal(m.state('dev-ok')?.online, false, 'a loaded device is never online');
  assert.deepEqual(m.topicNames('dev-ok'), ['cards'], 'half-written and not-a-topic files are skipped');
  assert.deepEqual(m.docs('dev-ok', 'cards'), { a: { n: 1 } });
  assert.doesNotThrow(() => mirror(join(dir, 'nowhere')).load());
});

test('hostile topic names and ids from another device are never kept or written', () => {
  const dir = tmpDir();
  const m = mirror(dir);
  m.ensure('dev-b', { name: 'B', address: 'x' });
  m.applySnapshot('dev-b', JSON.parse('{"topics":{"../../escape":{"a":{}},"state":{"a":{"x":1}},"cards":{"__proto__":{"x":1},"ok":{"n":1}}}}'));
  m.applyPatch('dev-b', { topic: '../x', set: { a: {} } });
  m.flush();
  assert.deepEqual(readdirSync(join(dir, 'dev-b')).sort(), ['cards.json', 'state.json']);
  assert.equal(existsSync(join(dir, '..', 'escape.json')), false);
  assert.deepEqual(m.docs('dev-b', 'cards'), { ok: { n: 1 } });
  assert.equal((read(join(dir, 'dev-b', 'state.json')) as PeerStateFile).deviceId, 'dev-b', 'state.json is still the state');
});

test('forget keeps the files and marks the device; remove deletes them; ensure undoes a forget', () => {
  const dir = tmpDir();
  const m = mirror(dir);
  m.ensure('dev-b', { name: 'B', address: 'x' });
  m.ensure('dev-c', { name: 'C', address: 'y' });
  m.applySnapshot('dev-b', { topics: { cards: { a: { n: 1 } } } });
  m.applySnapshot('dev-c', { topics: { cards: { a: { n: 1 } } } });
  m.setState('dev-b', { online: true });
  m.flush();
  m.forget('dev-b');
  assert.equal((read(join(dir, 'dev-b', 'state.json')) as PeerStateFile).forgotten, true);
  assert.equal((read(join(dir, 'dev-b', 'state.json')) as PeerStateFile).online, false);
  assert.deepEqual(m.docs('dev-b', 'cards'), { a: { n: 1 } }, 'the last copy stays');
  const devs = m.devices();
  assert.equal(devs.find((d) => d.deviceId === 'dev-b')?.forgotten, true);
  assert.equal(devs.find((d) => d.deviceId === 'dev-c')?.forgotten, undefined);
  const reloaded = mirror(dir);
  reloaded.load();
  assert.equal(reloaded.state('dev-b')?.forgotten, true);
  m.remove('dev-c');
  assert.equal(existsSync(join(dir, 'dev-c')), false);
  assert.deepEqual(m.ids(), ['dev-b']);
  m.flush();
  assert.equal(existsSync(join(dir, 'dev-c')), false, 'nothing is written again for a removed device');
  m.ensure('dev-b', { name: 'B', address: 'x' });
  m.flush();
  assert.equal(m.state('dev-b')?.forgotten, undefined);
  assert.equal((read(join(dir, 'dev-b', 'state.json')) as PeerStateFile).forgotten, undefined);
});

test('devices(): DeviceDoc for each device, lastSeenAt is now while online and seenAt otherwise', () => {
  let t = Date.parse('2026-11-29T12:00:00.000Z');
  const m = mirror(tmpDir(), { now: () => t });
  m.ensure('dev-b', { name: 'Mac B', address: 'x' });
  const never = m.devices()[0];
  assert.equal(never.deviceId, 'dev-b');
  assert.equal(never.defaultName, 'Mac B');
  assert.equal(never.lastSeenAt, new Date(0).toISOString());
  assert.deepEqual(never.worktreePaths, []);
  m.applySnapshot('dev-b', { topics: { device: { 'dev-b': { deviceId: 'dev-b', defaultName: 'b-host', name: 'Mine', platform: 'darwin', daemonVersion: '1.0.0', worktreePaths: ['/w'], lastSeenAt: 'ignored' } } } });
  m.setState('dev-b', { online: true });
  t += 60_000;
  const online = m.devices()[0];
  assert.equal(online.name, 'Mine');
  assert.equal(online.defaultName, 'b-host');
  assert.deepEqual(online.worktreePaths, ['/w']);
  assert.equal(online.lastSeenAt, new Date(t).toISOString(), 'online: now');
  m.setState('dev-b', { online: false });
  t += 600_000;
  assert.equal(m.devices()[0].lastSeenAt, m.state('dev-b')?.seenAt, 'away: when last heard from');
  assert.ok(Date.parse(m.devices()[0].lastSeenAt) < t - 500_000, 'so "stale after 5 minutes" shows it as away');
});

test('deviceDocFrom does not believe an online flag that nobody has refreshed', () => {
  const state: PeerStateFile = { v: 1, deviceId: 'dev-b', name: 'B', address: 'x', online: true, error: null, unlinked: false, seenAt: '2026-11-29T12:00:00.000Z', hello: null };
  const now = Date.parse('2026-11-29T12:10:00.000Z');
  assert.equal(deviceDocFrom(state, null, now, 120_000).lastSeenAt, state.seenAt);
  assert.equal(deviceDocFrom(state, null, now).lastSeenAt, new Date(now).toISOString());
});
