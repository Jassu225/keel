// `ks-flow card-owner` and `card-move` over the links: this device's own row
// from its store, the other devices' cards and records from mirror files, the
// old owner asked to release the card through its door (queued while it is away).
import { strict as assert } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { cardMoveOverFiles, cardOwnerOverFiles, linkedCardsFromFiles, startDecision } from './card-owner.js';
import { createMemoryProvider } from './db/providers/memory.js';
import type { DbProvider, DeviceDoc, WorkUnitDoc } from './db/types.js';
import { knownDevices } from './device-list.js';
import type { DaemonEvent } from './events-append.js';
import { listQueue } from './peer/away-queue.js';
import { PeerNet } from './peer/net.js';
import { buildOps, releaseCardIn } from './peer/ops.js';
import { cleanTmp, freePort, tmpDir, until } from './peer/peer-kit.test.js';
import { writeLinks, writePeer } from './cli-kit.test.js';

after(cleanTmp);
const nets: PeerNet[] = [];
after(async () => {
  for (const n of nets.splice(0)) await n.stop();
});

const SELF = { deviceId: 'dev-a', defaultName: 'Mac A' };
const card = (id: string, over: Partial<WorkUnitDoc> = {}): WorkUnitDoc =>
  ({ unitId: id, identifier: id, title: `${id} title`, type: 'ticket', deviceId: 'dev-b', worktreeDir: `/wt/${id}`, ...over }) as WorkUnitDoc;

async function seed(provider: DbProvider, docs: WorkUnitDoc[]): Promise<void> {
  for (const d of docs) await provider.writer().upsertWorkUnit('p', d);
}

/** B's daemon: a door whose `card.release` is the real op over B's own store. */
async function owner(opts: { dir?: string; port?: number; inUse?: Set<string>; cards?: WorkUnitDoc[] } = {}): Promise<{ net: PeerNet; dir: string; provider: DbProvider; released: string[] }> {
  const dir = opts.dir ?? tmpDir();
  const provider = createMemoryProvider();
  await seed(provider, opts.cards ?? [card('KAR-1')]);
  const released: string[] = [];
  const holder: { net?: PeerNet } = {};
  const net = new PeerNet({
    dataDir: dir,
    self: () => ({ deviceId: 'dev-b', name: 'Mac B', version: '1.0.0', schemaVersion: 2 }),
    ops: buildOps({
      self: () => ({ deviceId: 'dev-b', name: 'Mac B', version: '1.0.0' }),
      isMaster: () => false,
      addCommand: async () => true,
      commandPosted: () => {},
      masterRequest: async () => null,
      personWrite: async () => {},
      personGet: async () => null,
      setName: () => {},
      setLabel: () => {},
      devices: () => [],
      cardInUse: (id) => (opts.inUse?.has(id) ? 'a live session' : null),
      releaseCard: releaseCardIn({ self: 'dev-b', store: provider.devices(), topics: { delete: () => true }, owned: (id) => void released.push(id) }),
    }),
    address: () => `http://127.0.0.1:${holder.net?.port}`,
    doorPort: opts.port ?? 0,
    retryMs: [20],
    idleMs: 5_000,
    heartbeatMs: 40,
    callTimeoutMs: 10_000,
    writeEveryMs: 20,
    pollMs: 20,
    log: () => {},
  });
  holder.net = net;
  nets.push(net);
  await net.start();
  return { net, dir, provider, released };
}

/** This device (a): a PeerNet only to make the link, then folders and stores the CLI reads. */
async function linked(b: Awaited<ReturnType<typeof owner>>, o: { bWorktrees?: string[]; bCards?: Record<string, Record<string, unknown>> } = {}): Promise<{ dir: string; provider: DbProvider; events: DaemonEvent[] }> {
  const dir = tmpDir();
  const holder: { net?: PeerNet } = {};
  const a = new PeerNet({
    dataDir: dir,
    self: () => ({ deviceId: 'dev-a', name: 'Mac A', version: '1.0.0', schemaVersion: 2 }),
    ops: {},
    address: () => `http://127.0.0.1:${holder.net?.port}`,
    doorPort: 0,
    retryMs: [20],
    idleMs: 5_000,
    heartbeatMs: 40,
    callTimeoutMs: 10_000,
    writeEveryMs: 20,
    pollMs: 20,
    log: () => {},
  });
  holder.net = a;
  nets.push(a);
  await a.start();
  const { code } = b.net.offer();
  await a.accept(code);
  await until(() => a.peerState('dev-b')?.online && b.net.peerState('dev-a')?.online, 'both online');
  // b publishes its record and its cards; a's follower keeps them in the mirror files.
  b.net.topics.set('device', 'dev-b', { deviceId: 'dev-b', name: 'Mac B', worktreePaths: o.bWorktrees ?? [] });
  for (const [id, doc] of Object.entries(o.bCards ?? { 'KAR-1': card('KAR-1') })) b.net.topics.set('cards', id, doc);
  await until(() => Object.keys(linkedCardsFromFiles(dir)).length >= Object.keys(o.bCards ?? { x: 1 }).length, 'b’s cards in a’s files');
  await until(async () => (await knownDevices({ dataDir: dir, self: SELF })).some((d) => d.deviceId === 'dev-b' && d.name === 'Mac B'), 'b’s record in a’s files');
  return { dir, provider: createMemoryProvider(), events: [] };
}

const opts = async (a: { dir: string; provider: DbProvider; events: DaemonEvent[] }) => ({
  dataDir: a.dir,
  self: SELF,
  store: a.provider.devices(),
  devices: await knownDevices({ dataDir: a.dir, self: SELF }),
  event: (ev: DaemonEvent) => void a.events.push(ev),
});

test('card-owner from a mirror: a card in a linked device’s cards topic is that device’s; it still has the worktree', async () => {
  const b = await owner();
  const a = await linked(b, { bWorktrees: ['/wt/KAR-1'] });
  const { info } = await cardOwnerOverFiles('kar-1', await opts(a));
  assert.deepEqual(Object.keys(info).sort(), ['device', 'deviceId', 'exists', 'local', 'ownerForgotten', 'ownerHasLiveSession', 'ownerHasWorktree', 'ownerLastSeenAt', 'self', 'selfName', 'unitId']);
  assert.equal(info.unitId, 'KAR-1');
  assert.equal(info.deviceId, 'dev-b');
  assert.equal(info.device, 'Mac B');
  assert.equal(info.ownerHasWorktree, true);
  assert.equal(startDecision(info).action, 'refuse');
  assert.equal(startDecision(info).message, 'KAR-1 is on Mac B: remove it there first');
  const none = await cardOwnerOverFiles('KAR-404', await opts(a));
  assert.equal(none.info.exists, false);
  assert.equal(startDecision(none.info).message, 'KAR-404 has no card yet');
});

test('card-move: the owner has let go: it is asked to release (door call), a RefreshCard event follows, the separate store is not stamped', async () => {
  const b = await owner();
  const a = await linked(b, { bWorktrees: [] });
  const r = await cardMoveOverFiles('KAR-1', await opts(a));
  assert.equal(r.moved, true, r.message);
  assert.equal(r.message, 'moving KAR-1 from Mac B to Mac A');
  assert.equal(r.queued, false);
  assert.deepEqual(b.released, ['KAR-1'], 'b forgot its card and now knows a owns it');
  assert.equal(await b.provider.devices().getWorkUnit('KAR-1'), null, 'its row is gone');
  assert.deepEqual(a.events, [{ kind: 'RefreshCard', unitId: 'KAR-1' }]);
  assert.equal(await a.provider.devices().getWorkUnit('KAR-1'), null, 'own store: nothing to stamp when no row of it named another device');
});

test('card-move: still in use on the owner (a live worktree or session) is refused by the owner or by the decision; no event', async () => {
  const b = await owner({ inUse: new Set(['KAR-1']) });
  const a = await linked(b, { bWorktrees: [] });
  const r = await cardMoveOverFiles('KAR-1', await opts(a));
  assert.equal(r.moved, false);
  assert.match(r.message, /^KAR-1 is still in use on Mac B: remove it there first$/);
  assert.deepEqual(a.events, []);
  assert.equal((await b.provider.devices().getWorkUnit('KAR-1'))?.unitId, 'KAR-1');

  // Decided here from the mirror: its record lists the worktree.
  const b2 = await owner();
  const a2 = await linked(b2, { bWorktrees: ['/wt/KAR-1'] });
  const r2 = await cardMoveOverFiles('KAR-1', await opts(a2));
  assert.equal(r2.moved, false);
  assert.equal(r2.message, 'KAR-1 is on Mac B: remove it there first');
  assert.deepEqual(b2.released, []);
});

test('card-move: the owner is away: the release waits in the away queue (card.release), the card moves, the message says so', async () => {
  const port = await freePort();
  const b = await owner({ port });
  const a = await linked(b, { bWorktrees: [] });
  await b.net.stop();
  await until(() => !(readPeersOnline(a.dir)), 'a to see b go');
  const r = await cardMoveOverFiles('KAR-1', await opts(a));
  assert.equal(r.moved, true);
  assert.equal(r.queued, true);
  assert.equal(r.message, 'moving KAR-1 from Mac B to Mac A (Mac B is away: it forgets the card when it is back)');
  const waiting = listQueue(join(a.dir, 'peer-outbox'), 'dev-b');
  assert.deepEqual(waiting.map((w) => [w.op, w.args, w.expiresAt]), [['card.release', { unitId: 'KAR-1' }, null]]);
  assert.deepEqual(a.events, [{ kind: 'RefreshCard', unitId: 'KAR-1' }]);
});

function readPeersOnline(dir: string): boolean {
  const f = join(dir, 'peers', 'dev-b', 'state.json');
  if (!existsSync(f)) return false;
  return JSON.parse(readFileSync(f, 'utf8')).online === true;
}

test('card-move: a device that is not linked cannot release: the message says to link the two; a forgotten owner is not called at all', async () => {
  const dir = tmpDir();
  // The last copy of a device that is no longer linked (no links.json entry for it).
  writePeer(dir, 'dev-z', { name: 'Mac Z', device: { name: 'Mac Z', worktreePaths: [] }, topics: { cards: { 'KAR-3': card('KAR-3', { deviceId: 'dev-z' }) as unknown as Record<string, unknown> } } });
  const provider = createMemoryProvider();
  const events: DaemonEvent[] = [];
  const base = { dataDir: dir, self: SELF, store: provider.devices(), devices: await knownDevices({ dataDir: dir, self: SELF }), event: (ev: DaemonEvent) => void events.push(ev) };
  const r = await cardMoveOverFiles('KAR-3', base);
  assert.equal(r.moved, false, r.message);
  assert.match(r.message, /is not linked with this device: link the two \(ks-flow link\), or forget it there/);
  assert.deepEqual(events, []);
  assert.equal(await provider.devices().getWorkUnit('KAR-3'), null, 'nothing is written here');

  const dir2 = tmpDir();
  writePeer(dir2, 'dev-b', { name: 'Old Mac', forgotten: true, device: { name: 'Old Mac', worktreePaths: ['/wt/KAR-4'] }, topics: { cards: { 'KAR-4': card('KAR-4') as unknown as Record<string, unknown> } } });
  const events2: DaemonEvent[] = [];
  const r2 = await cardMoveOverFiles('KAR-4', { dataDir: dir2, self: SELF, store: createMemoryProvider().devices(), devices: await knownDevices({ dataDir: dir2, self: SELF }), event: (ev) => void events2.push(ev) });
  assert.equal(r2.moved, true, 'its worktree list no longer counts: it was let go');
  assert.deepEqual(events2, [{ kind: 'RefreshCard', unitId: 'KAR-4' }]);
  assert.equal(existsSync(join(dir2, 'peer-outbox')), false, 'nothing queued for a forgotten device');
});

test('card-owner / card-move on this device’s own card: nothing to move', async () => {
  const dir = tmpDir();
  const provider = createMemoryProvider();
  await seed(provider, [card('KAR-5', { deviceId: 'dev-a' })]);
  const o = { dataDir: dir, self: SELF, store: provider.devices(), devices: [] as DeviceDoc[], event: () => {} };
  const { info } = await cardOwnerOverFiles('KAR-5', o);
  assert.equal(info.local, true);
  const r = await cardMoveOverFiles('KAR-5', o);
  assert.equal(r.moved, false);
  assert.equal(r.message, 'KAR-5 is on this device');
});
