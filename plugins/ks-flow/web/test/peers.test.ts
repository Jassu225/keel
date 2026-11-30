// The board's twins of the daemon's link files (lib/peers.ts): missing and
// half-written files, tokens never in what a reader returns, and the away
// queue's format checked against the daemon's own code both ways.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  COMMAND_TTL_MS,
  ONLINE_MAX_AGE_MS,
  deviceDocFrom,
  enqueueCall,
  listQueue,
  masterDeviceIdOf,
  outboxDir,
  readDoor,
  readLinkSecret,
  readLinks,
  readPeers,
  stateOnline,
  writeMasterDevice,
  type PeerStateFile,
} from '@/lib/peers';
import { daemonPeerModule, tempDataDir, writeJson, writeLinks, writePeer, writeRaw } from './helpers';

test('an empty data folder reads as nothing, not an error', () => {
  const t = tempDataDir();
  try {
    const p = readPeers(t.dir);
    assert.deepEqual(p.peers, []);
    assert.deepEqual(p.links, []);
    assert.equal(p.door, null);
    assert.deepEqual(listQueue(outboxDir(t.dir), 'B'), []);
    assert.equal(masterDeviceIdOf(t.dir, 'A'), 'A');
  } finally {
    t.done();
  }
});

test('half-written files are skipped: a bad state keeps the topics, a bad topic is left out', () => {
  const t = tempDataDir();
  try {
    writePeer(t.dir, 'B', { topics: { cards: { u1: { unitId: 'u1' } } } });
    writeRaw(join(t.dir, 'peers', 'B', 'state.json'), '{"v":1,"deviceId":"B","na');
    writeRaw(join(t.dir, 'peers', 'B', 'sessions.json'), '{"v":1,"docs":{');
    writePeer(t.dir, 'C', { online: true, seenAt: new Date().toISOString() });
    writeRaw(join(t.dir, 'peers', 'C', 'cards.json'), '');
    writeRaw(join(t.dir, 'peers', 'not a device!', 'state.json'), '{}');
    writeRaw(join(t.dir, 'door.json'), '{"port":');
    writeRaw(join(t.dir, 'links.json'), '[');
    const p = readPeers(t.dir);
    assert.deepEqual(p.peers.map((x) => x.deviceId), ['B', 'C']);
    const b = p.peers[0];
    assert.equal(b.state, null);
    assert.equal(b.device, null);
    assert.deepEqual(Object.keys(b.topics), ['cards']);
    assert.deepEqual(Object.keys(p.peers[1].topics), []);
    assert.equal(p.door, null);
    assert.deepEqual(p.links, []);
  } finally {
    t.done();
  }
});

test('links: readers never return a token; only readLinkSecret does', () => {
  const t = tempDataDir();
  try {
    writeLinks(t.dir, [{ deviceId: 'B', name: 'Mini', address: 'https://b.ts.net:8460', tokenOut: 'secret-b' }]);
    const links = readLinks(t.dir);
    assert.deepEqual(links, [{ deviceId: 'B', name: 'Mini', address: 'https://b.ts.net:8460', linkedAt: '2026-11-29T00:00:00.000Z' }]);
    assert.ok(!JSON.stringify(readPeers(t.dir)).includes('secret-b'));
    assert.equal(readLinkSecret(t.dir, 'B')?.tokenOut, 'secret-b');
    assert.equal(readLinkSecret(t.dir, 'C'), null);
  } finally {
    t.done();
  }
});

test('door.json is read with its reason', () => {
  const t = tempDataDir();
  try {
    writeJson(join(t.dir, 'door.json'), { v: 1, port: 4327, tailnetPort: 8460, address: null, published: false, error: 'Tailscale is not running', updatedAt: 'x' });
    assert.deepEqual(readDoor(t.dir), { v: 1, port: 4327, tailnetPort: 8460, address: null, published: false, error: 'Tailscale is not running', updatedAt: 'x' });
  } finally {
    t.done();
  }
});

test('a device: away keeps lastSeenAt = seenAt; an online flag not refreshed for 2 min is not believed; forgotten is carried', () => {
  const now = Date.parse('2026-11-29T12:00:00.000Z');
  const base: PeerStateFile = { v: 1, deviceId: 'B', name: 'Mini', address: '', online: false, error: null, unlinked: false, seenAt: '2026-11-29T11:00:00.000Z', hello: null };
  const away = deviceDocFrom(base, { name: 'My mini', worktreePaths: ['/w'] }, now);
  assert.equal(away.lastSeenAt, '2026-11-29T11:00:00.000Z');
  assert.equal(away.name, 'My mini');
  assert.deepEqual(away.worktreePaths, ['/w']);
  assert.equal(away.forgotten, undefined);
  assert.equal(stateOnline({ ...base, online: true, seenAt: new Date(now - ONLINE_MAX_AGE_MS - 1).toISOString() }, now), false);
  assert.equal(stateOnline({ ...base, online: true, seenAt: new Date(now - 10_000).toISOString() }, now), true);
  assert.equal(deviceDocFrom({ ...base, forgotten: true }, null, now).forgotten, true);
});

test('the away queue: the board writes what the daemon reads, in order, with the default expiry', async () => {
  const t = tempDataDir();
  try {
    const now = Date.parse('2026-11-29T12:00:00.000Z');
    const a = enqueueCall(t.dir, 'B', { op: 'person.write', args: { coll: 'reminders', op: 'set', id: 'r1', doc: { uid: 'r1' } } }, now);
    const b = enqueueCall(t.dir, 'B', { op: 'command.post', args: { doc: { uid: 'c1' } } }, now);
    assert.match(a.file, /^\d+-\d+-\d+\.json$/);
    assert.equal(a.expiresAt, null);
    assert.equal(b.expiresAt, new Date(now + COMMAND_TTL_MS).toISOString());
    const onDisk = JSON.parse(readFileSync(join(t.dir, 'peer-outbox', 'B', a.file), 'utf8'));
    assert.deepEqual(Object.keys(onDisk).sort(), ['args', 'createdAt', 'expiresAt', 'id', 'op', 'v']);
    // No temp file left behind.
    assert.deepEqual(readdirSync(join(t.dir, 'peer-outbox', 'B')).filter((f) => f.endsWith('.tmp')), []);

    const daemon = await daemonPeerModule('away-queue');
    const seen = daemon.listQueue(join(t.dir, 'peer-outbox'), 'B') as Array<{ op: string; args: unknown; expiresAt: string | null }>;
    assert.deepEqual(seen.map((e) => e.op), ['person.write', 'command.post']);
    assert.deepEqual(seen[0].args, a.args);
    // And the daemon's flush delivers the board's calls in that order.
    const q = new daemon.AwayQueue({ dir: join(t.dir, 'peer-outbox'), now: () => now });
    const sent: string[] = [];
    const r = await q.flush('B', async (c: { op: string }) => void sent.push(c.op));
    assert.equal(r.delivered, 2);
    assert.deepEqual(sent, ['person.write', 'command.post']);
  } finally {
    t.done();
  }
});

test('the away queue: the board reads what the daemon writes; a half-written file is skipped', async () => {
  const t = tempDataDir();
  try {
    const daemon = await daemonPeerModule('away-queue');
    const q = new daemon.AwayQueue({ dir: join(t.dir, 'peer-outbox') });
    q.enqueue('B', { op: 'person.write', args: { coll: 'reminders', op: 'delete', id: 'r1' } });
    q.enqueue('B', { op: 'master.request', args: { uid: 'm1' } });
    writeRaw(join(t.dir, 'peer-outbox', 'B', '99999999999999-1-1.json'), '{"v":1,"id":');
    const mine = listQueue(outboxDir(t.dir), 'B');
    assert.deepEqual(mine.map((e) => e.op), ['person.write', 'master.request']);
    assert.equal(mine[0].args.id, 'r1');
  } finally {
    t.done();
  }
});

test('the mirror: the board reads what the daemon mirror writes', async () => {
  const t = tempDataDir();
  try {
    const { PeerMirror } = await daemonPeerModule('mirror');
    const now = Date.parse('2026-11-29T12:00:00.000Z');
    const m = new PeerMirror({ dir: join(t.dir, 'peers'), now: () => now, writeEveryMs: 0 });
    m.ensure('B', { name: 'Mini', address: 'https://b' });
    m.setState('B', { online: true, error: null, unlinked: false });
    m.applySnapshot('B', { topics: { device: { B: { deviceId: 'B', name: 'Mini', daemonVersion: '0.9.3', schemaVersion: 2 } }, cards: { u1: { unitId: 'u1' } } } });
    m.flush();
    const p = readPeers(t.dir, now);
    assert.equal(p.peers.length, 1);
    assert.equal(p.peers[0].state?.online, true);
    assert.equal(p.peers[0].device?.daemonVersion, '0.9.3');
    assert.deepEqual(Object.keys(p.peers[0].topics.cards), ['u1']);
    m.forget('B');
    assert.equal(readPeers(t.dir, now).peers[0].device?.forgotten, true);
  } finally {
    t.done();
  }
});

test('writeMasterDevice keeps the rest of board-settings.json and stamps masterAt', () => {
  const t = tempDataDir();
  try {
    writeJson(join(t.dir, 'board-settings.json'), { removeCommand: 'x', notes: { enabled: true }, masterDeviceId: 'A' });
    writeMasterDevice(t.dir, 'B', Date.parse('2026-11-29T12:00:00.000Z'));
    const s = JSON.parse(readFileSync(join(t.dir, 'board-settings.json'), 'utf8'));
    assert.deepEqual(s, { removeCommand: 'x', notes: { enabled: true }, masterDeviceId: 'B', masterAt: '2026-11-29T12:00:00.000Z' });
    assert.equal(masterDeviceIdOf(t.dir, 'A'), 'B');
  } finally {
    t.done();
  }
});

test('reserved names are compared without regard to case, as the daemon does', async () => {
  const { validDeviceId, validTopicName } = await import('@/lib/peers');
  const daemon = await daemonPeerModule('protocol');
  for (const id of ['failed', 'Failed', 'FAILED', 'failed2', 'a-b']) assert.equal(validDeviceId(id), daemon.validDeviceId(id), id);
  for (const t of ['state', 'State', 'STATE', 'states', 'cards']) assert.equal(validTopicName(t), daemon.validTopicName(t), t);
  assert.equal(validDeviceId('Failed'), false);
  assert.equal(validTopicName('State'), false);
});
