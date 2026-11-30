import { strict as assert } from 'node:assert';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { AwayQueue } from './away-queue.js';
import { readDoor, readLinks, readPeers, readQueueCounts } from './files.js';
import { OUTBOX_DIR, PEERS_DIR, writeJsonAtomic } from './layout.js';
import { type Link, Links, newToken } from './links.js';
import { PeerMirror } from './mirror.js';
import { cleanTmp, tmpDir } from './peer-kit.test.js';

after(cleanTmp);

test('readPeers: nothing on disk is nothing, not an error', () => {
  const dir = tmpDir();
  assert.deepEqual(readPeers(dir), { links: [], door: null, peers: [] });
  assert.deepEqual(readPeers(join(dir, 'nowhere')), { links: [], door: null, peers: [] });
  assert.deepEqual(readQueueCounts(dir), {});
});

test('readPeers: links without tokens, the door, each device’s state and topics, the queue', () => {
  const dir = tmpDir();
  const link: Link = { deviceId: 'dev-b', name: 'Mac B', address: 'https://b.ts.net:8460', tokenOut: newToken(), tokenIn: newToken(), linkedAt: '2026-11-29T10:00:00.000Z' };
  new Links(join(dir, 'links.json')).upsert(link);
  writeJsonAtomic(join(dir, 'door.json'), { v: 1, port: 4327, tailnetPort: 8460, address: 'https://a.ts.net:8460', published: true, error: null, updatedAt: '2026-11-29T10:00:00.000Z' });
  const m = new PeerMirror({ dir: join(dir, PEERS_DIR), writeEveryMs: 10_000 });
  m.ensure('dev-b', { name: 'Mac B', address: link.address });
  m.applySnapshot('dev-b', { topics: { cards: { u1: { a: 1 } }, device: { 'dev-b': { deviceId: 'dev-b', defaultName: 'b', platform: 'darwin' } } } });
  m.setState('dev-b', { online: true });
  m.flush();
  new AwayQueue({ dir: join(dir, OUTBOX_DIR) }).enqueue('dev-b', { op: 'person.write', args: { id: 'r1' } });

  const now = Date.now();
  const r = readPeers(dir, now);
  assert.deepEqual(r.links, [{ deviceId: 'dev-b', name: 'Mac B', address: 'https://b.ts.net:8460', linkedAt: '2026-11-29T10:00:00.000Z' }]);
  assert.equal(r.door?.port, 4327);
  assert.equal(r.door?.published, true);
  assert.equal(r.door?.address, 'https://a.ts.net:8460');
  assert.equal(r.peers.length, 1);
  const p = r.peers[0];
  assert.equal(p.deviceId, 'dev-b');
  assert.equal(p.state?.online, true);
  assert.deepEqual(p.topics.cards, { u1: { a: 1 } });
  assert.ok(p.topicTimes.cards);
  assert.equal(p.device?.platform, 'darwin');
  assert.equal(p.device?.lastSeenAt, new Date(now).toISOString());
  assert.equal(p.queue.length, 1);
  assert.equal(p.queue[0].op, 'person.write');
  assert.deepEqual(readQueueCounts(dir), { 'dev-b': 1 });
  const everything = JSON.stringify(r);
  assert.ok(!everything.includes(link.tokenOut) && !everything.includes(link.tokenIn), 'no token in what it returns');
  assert.deepEqual(readLinks(dir), r.links);
  assert.equal(readDoor(dir)?.tailnetPort, 8460);
});

test('readPeers: an online flag nobody refreshed for two minutes is not believed', () => {
  const dir = tmpDir();
  const m = new PeerMirror({ dir: join(dir, PEERS_DIR), writeEveryMs: 10_000 });
  m.ensure('dev-b', { name: 'B', address: 'x' });
  m.setState('dev-b', { online: true });
  m.flush();
  const seen = Date.parse(m.state('dev-b')?.seenAt as string);
  assert.equal(readPeers(dir, seen + 60_000).peers[0].device?.lastSeenAt, new Date(seen + 60_000).toISOString());
  assert.equal(readPeers(dir, seen + 10 * 60_000).peers[0].device?.lastSeenAt, new Date(seen).toISOString());
});

test('readPeers is tolerant of half-written, foreign and hostile files', () => {
  const dir = tmpDir();
  const peers = join(dir, PEERS_DIR);
  const a = join(peers, 'dev-a');
  mkdirSync(a, { recursive: true });
  writeFileSync(join(a, 'state.json'), '{"deviceId":"dev-a","name":"A"');
  writeFileSync(join(a, 'cards.json'), JSON.stringify({ v: 1, updatedAt: 'x', docs: { ok: { n: 1 }, bad: 'str' } }));
  writeFileSync(join(a, 'sessions.json'), '{"docs":');
  writeFileSync(join(a, 'state-x.json'), 'null');
  mkdirSync(join(peers, 'dev-empty'));
  mkdirSync(join(peers, '..x'));
  writeFileSync(join(peers, 'stray.json'), '{}');
  writeFileSync(join(dir, 'links.json'), '{ half');
  writeFileSync(join(dir, 'door.json'), '[]');
  const r = readPeers(dir);
  assert.deepEqual(r.links, []);
  assert.equal(r.door, null);
  assert.deepEqual(r.peers.map((p) => p.deviceId), ['dev-a']);
  assert.equal(r.peers[0].state, null);
  assert.equal(r.peers[0].device, null);
  assert.deepEqual(r.peers[0].topics, { cards: { ok: { n: 1 } } });
});

test('readPeers only reads: it creates and changes nothing', () => {
  const dir = tmpDir();
  readPeers(dir);
  assert.throws(() => readFileSync(join(dir, 'door.json')));
  assert.throws(() => readFileSync(join(dir, PEERS_DIR)));
});
