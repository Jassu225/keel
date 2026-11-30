// Two devices in one process, each with its own in-memory store, its own data
// folder and a PeerNet whose op table is the daemon's (lib/peer/ops.ts), wired
// the way daemon.ts wires it: commands through the real DeviceCommandQueue,
// master requests through the MasterRequestGate, person-level writes into the
// master's store and topics, shared settings through the files, card owners
// from the mirrors, the version decision from the linked devices, and the
// device record published as one document. No Tailscale: the doors are
// http://127.0.0.1:<port>.
import { strict as assert } from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { cardOwnerFrom, moveCardVia, ownerLookup, startDecision } from '../card-owner.js';
import { createMemoryProvider } from '../db/providers/memory.js';
import type { DbProvider, DeviceCommandDoc, DeviceDoc, MasterRequestDoc, ReminderDoc, WorkUnitDoc } from '../db/types.js';
import { commandDigest, DeviceCommandQueue, NOT_HANDED, refusal, runCommand, type Step } from '../device-commands.js';
import { MasterRequestGate } from '../master-device.js';
import { CardOwners } from '../ownership.js';
import { linkedSettingsDocs, readBoardSettings, settingsTopicDoc, syncLinkedSettings, SETTINGS_DOC_ID } from '../sharedsettings.js';
import { decideVersion, linkedVersion, startupStatus } from '../versioning.js';
import { PeerNet } from './net.js';
import { buildOps, personAccess, READ_ONLY_OPS, releaseCardIn } from './ops.js';
import { cleanTmp, tmpDir, until } from './peer-kit.test.js';
import { type Doc, PeerError } from './protocol.js';
import { commandStoreWithTopic, DeviceRecord, TOPICS, topicWriter } from './publish.js';

after(cleanTmp);
const nets: PeerNet[] = [];
after(async () => {
  for (const n of nets.splice(0)) await n.stop();
});

const PROJECT = 'proj';

interface Dev {
  id: string;
  dir: string;
  net: PeerNet;
  provider: DbProvider;
  record: DeviceRecord;
  master: { id: string };
  ran: Step[];
  requests: MasterRequestDoc[];
  owners: CardOwners;
  inUse: Map<string, string>;
  queue: DeviceCommandQueue;
}

function device(id: string, master: { id: string }): Dev {
  const dir = tmpDir();
  const provider = createMemoryProvider();
  const holder: { net?: PeerNet } = {};
  const topics = () => holder.net!.topics;
  const ran: Step[] = [];
  const requests: MasterRequestDoc[] = [];
  const inUse = new Map<string, string>();
  const devices = provider.devices();
  const cmdStore = (): ReturnType<typeof commandStoreWithTopic> => commandStoreWithTopic(devices, topics());
  const ctx = { projectPath: dir, worktrees: () => [] };
  let queue: DeviceCommandQueue;
  const gate = new MasterRequestGate(async (req) => {
    requests.push(req);
  });
  const owners = new CardOwners(id, async () => ({ exists: false, deviceId: null }));
  const net = new PeerNet({
    dataDir: dir,
    self: () => ({ deviceId: id, name: `Mac ${id}`, version: '2.0.0', schemaVersion: 2 }),
    ops: buildOps({
      self: () => ({ deviceId: id, name: `Mac ${id}`, version: '2.0.0' }),
      isMaster: () => master.id === id,
      addCommand: (doc) => cmdStore().addDeviceCommandOnce(doc),
      commandPosted: (doc) => {
        queue.announce(doc.uid, commandDigest(doc));
        void queue.take(Object.values(topics().docs(TOPICS.commands)) as unknown as DeviceCommandDoc[]);
      },
      masterRequest: (req) => gate.take(req),
      ...personAccess({ projectId: PROJECT, writer: provider.writer(), briefing: provider.briefing(), topics: { set: (t, i, d) => topics().set(t, i, d), delete: (t, i) => topics().delete(t, i) } }),
      setName: (name) => record.patch({ name }).then(() => {}),
      setLabel: (label) => record.patch({ label }).then(() => {}),
      devices: () => holder.net!.devices(),
      cardInUse: (unitId) => inUse.get(unitId) ?? null,
      releaseCard: releaseCardIn({ self: id, store: devices, topics: { delete: (t, i) => topics().delete(t, i) }, owned: (u, by) => owners.set(u, by) }),
    }),
    readOnlyOps: READ_ONLY_OPS,
    address: () => `http://127.0.0.1:${holder.net?.port}`,
    doorPort: 0,
    retryMs: [20],
    idleMs: 5_000,
    heartbeatMs: 40,
    callTimeoutMs: 10_000,
    writeEveryMs: 20,
    pollMs: 0,
    log: () => {},
  });
  holder.net = net;
  nets.push(net);
  queue = new DeviceCommandQueue(
    cmdStore(),
    (doc) =>
      runCommand(doc, ctx, async (step) => {
        ran.push(step);
        return { code: 0, output: 'backed up' };
      }, { version: '2.0.0', device: `Mac ${id}` }),
    (doc) => refusal(doc, ctx),
    () => {},
  );
  const record = new DeviceRecord({ self: id, topics: net.topics, write: (p) => devices.mergeDevice(id, p) });
  record.seed({ deviceId: id, defaultName: `Mac ${id}`, daemonVersion: '2.0.0', schemaVersion: 2 });
  return { id, dir, net, provider, record, master, ran, requests, owners, inUse, queue };
}

async function pair(masterId = 'dev-b'): Promise<{ a: Dev; b: Dev }> {
  const master = { id: masterId };
  const a = device('dev-a', master);
  const b = device('dev-b', master);
  await a.net.start();
  await b.net.start();
  const { code } = a.net.offer();
  await b.net.accept(code);
  await until(() => a.net.peerState('dev-b')?.online && b.net.peerState('dev-a')?.online, 'both online');
  return { a, b };
}

async function errorCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as PeerError).code;
  }
  return 'no error';
}

const command = (uid: string, over: Partial<DeviceCommandDoc> = {}): DeviceCommandDoc => ({
  uid,
  to: 'dev-b',
  from: { deviceId: 'dev-a', by: 'cli' },
  command: 'backup',
  args: { unit: 'KAR-1' },
  createdAt: new Date().toISOString(),
  status: 'queued',
  ...over,
});

test('command.post: runs on the target once, even delivered twice; the outcome shows in the asker’s mirror', async () => {
  const { a, b } = await pair();
  const doc = command('c1');
  const first = (await a.net.call('dev-b', 'command.post', { doc })) as { added: boolean };
  const again = (await a.net.call('dev-b', 'command.post', { doc })) as { added: boolean };
  assert.equal(first.added, true);
  assert.equal(again.added, false, 'the second delivery adds nothing');
  const seen = await until(() => {
    const c = a.net.docs('dev-b', TOPICS.commands).c1;
    return c && c.status === 'ok' ? c : null;
  }, 'the outcome in dev-a’s mirror');
  assert.equal(seen.message, 'backed up');
  assert.equal(b.ran.length, 1, 'run once');
  assert.deepEqual(b.ran[0], { kind: 'backup', name: 'transcript-backup', args: ['--unit', 'KAR-1'] });
  const stored = await b.provider.devices().getDeviceCommands('dev-b');
  assert.equal(stored.length, 1);
  assert.equal(stored[0].status, 'ok', 'the store has the outcome too');
  assert.deepEqual(await a.provider.devices().getDeviceCommands('dev-b'), [], 'nothing of it in the asker’s store');
});

test('command.post: a row planted in the store is not run (nobody handed it over); one that came through the door is, once', async () => {
  const { a, b } = await pair();
  // Planted straight into B's store, as any local process could do on a PocketBase with public rules: a minute old, never announced.
  const planted = command('planted', { createdAt: new Date(Date.now() - 60_000).toISOString() });
  await b.provider.devices().addDeviceCommandOnce(planted);
  await b.queue.take(await b.provider.devices().getDeviceCommands('dev-b'));
  const row = (await b.provider.devices().getDeviceCommands('dev-b')).find((c) => c.uid === 'planted');
  assert.equal(row?.status, 'refused');
  assert.equal(row?.message, NOT_HANDED);
  assert.equal(b.ran.length, 0, 'not run');
  // Through the door: announced, so it runs, once, whatever else sits in the store.
  await a.net.call('dev-b', 'command.post', { doc: command('handed') });
  await until(() => (b.provider.devices().getDeviceCommands('dev-b') as Promise<DeviceCommandDoc[]>).then((l) => l.find((c) => c.uid === 'handed')?.status === 'ok'), 'the handed command to finish');
  await b.queue.take(await b.provider.devices().getDeviceCommands('dev-b'));
  assert.equal(b.ran.length, 1);
});

test('command.post: a time more than a minute ahead of the target’s clock is refused at the door; a small skew is not', async () => {
  const { a, b } = await pair();
  const ahead = new Date(Date.now() + 5 * 60_000).toISOString();
  assert.equal(await errorCode(a.net.call('dev-b', 'command.post', { doc: command('future', { createdAt: ahead }) })), 'bad_request');
  assert.deepEqual((await b.provider.devices().getDeviceCommands('dev-b')).map((c) => c.uid), []);
  await a.net.call('dev-b', 'command.post', { doc: command('skewed', { createdAt: new Date(Date.now() + 20_000).toISOString() }) });
  await until(async () => (await b.provider.devices().getDeviceCommands('dev-b')).find((c) => c.uid === 'skewed')?.status === 'ok', 'the slightly early command to run');
});

test('command.post: the sender is the calling device, whatever the document says (from.by stays)', async () => {
  const { a, b } = await pair();
  await a.net.call('dev-b', 'command.post', { doc: command('c9', { from: { deviceId: 'dev-liar', by: 'cli' } }) });
  const stored = (await b.provider.devices().getDeviceCommands('dev-b')).find((c) => c.uid === 'c9');
  assert.deepEqual(stored?.from, { deviceId: 'dev-a', by: 'cli' });
  const topicDoc = await until(() => b.net.topics.get(TOPICS.commands, 'c9'), 'the topic doc');
  assert.equal((topicDoc.from as { deviceId: string }).deviceId, 'dev-a');
});

test('command.post: a command for another device, or of an unknown kind, is refused', async () => {
  const { a } = await pair();
  assert.equal(await errorCode(a.net.call('dev-b', 'command.post', { doc: command('c2', { to: 'dev-a' }) })), 'bad_request');
  assert.equal(await errorCode(a.net.call('dev-b', 'command.post', { doc: { ...command('c3'), command: 'rm -rf' } })), 'bad_request');
  assert.equal(await errorCode(a.net.call('dev-b', 'command.post', {})), 'bad_request');
});

test('master.request: reaches the master device’s handler once; refused with not_master elsewhere', async () => {
  const { a, b } = await pair('dev-b');
  const req = { uid: 'm1', trigger: 'button', from: 'dev-a', createdAt: new Date().toISOString() };
  await a.net.call('dev-b', 'master.request', req);
  await a.net.call('dev-b', 'master.request', req);
  await until(() => b.requests.length === 1, 'the request handled');
  assert.equal(b.requests[0].from, 'dev-a', 'from is the calling device');
  assert.equal(await errorCode(b.net.call('dev-a', 'master.request', { ...req, uid: 'm2' })), 'not_master');
  assert.equal(a.requests.length, 0);
});

test('person.write: lands in the master’s store and topic (seen in the other’s mirror); refused elsewhere', async () => {
  const { a, b } = await pair('dev-b');
  const r: ReminderDoc = { uid: 'r1', projectId: PROJECT, kind: 'note', text: 'call Ana', createdAt: new Date().toISOString() };
  await a.net.call('dev-b', 'person.write', { coll: 'reminders', op: 'set', id: 'r1', doc: r as unknown as Doc });
  assert.deepEqual((await b.provider.writer().getReminders(PROJECT)).map((x) => x.uid), ['r1']);
  await until(() => a.net.docs('dev-b', TOPICS.reminders).r1, 'the reminder in dev-a’s mirror');
  assert.deepEqual(await a.provider.writer().getReminders(PROJECT), [], 'nothing in the non-master’s store');
  const got = (await a.net.call('dev-b', 'person.get', { coll: 'reminders', id: 'r1' })) as { doc: Doc | null };
  assert.equal(got.doc?.text, 'call Ana');
  await a.net.call('dev-b', 'person.write', { coll: 'reminders', op: 'delete', id: 'r1' });
  await until(() => !a.net.docs('dev-b', TOPICS.reminders).r1, 'the delete in the mirror');
  assert.equal(await errorCode(b.net.call('dev-a', 'person.write', { coll: 'reminders', op: 'set', id: 'r2', doc: { ...r, uid: 'r2' } as unknown as Doc })), 'not_master');
  assert.equal(await errorCode(a.net.call('dev-b', 'person.write', { coll: 'workUnits', op: 'set', id: 'x', doc: {} })), 'bad_request');
  assert.equal(await errorCode(a.net.call('dev-b', 'person.write', { coll: 'briefingItems', op: 'delete', id: 'i1' })), 'bad_request');
});

test('shared settings converge on the newer save, and the master device on the newer masterAt', async () => {
  const { a, b } = await pair();
  writeFileSync(join(a.dir, 'board-settings.json'), JSON.stringify({ removeCommand: 'a-only', briefing: { enabled: false }, sharedUpdatedAt: '2026-11-20T10:00:00.000Z', masterDeviceId: 'dev-a' }));
  writeFileSync(join(b.dir, 'board-settings.json'), JSON.stringify({ briefing: { enabled: true }, sharedUpdatedAt: '2026-11-21T10:00:00.000Z', masterDeviceId: 'dev-b', masterAt: '2026-11-21T09:00:00.000Z' }));
  // What the daemon does: publish its file as its `settings` topic; reconcile on every change of a linked one.
  const wire = (d: Dev): void => {
    const publish = (): void => void d.net.topics.set(TOPICS.settings, SETTINGS_DOC_ID, settingsTopicDoc(readBoardSettings(d.dir)) as unknown as Doc);
    d.net.on('change', (_id, topic) => {
      if (topic !== TOPICS.settings) return;
      const r = syncLinkedSettings({ dataDir: d.dir, self: d.id, peers: linkedSettingsDocs(d.net.all(TOPICS.settings)) });
      if (r.wrote) publish();
    });
    publish();
  };
  wire(a);
  wire(b);
  await until(() => readBoardSettings(a.dir).sharedUpdatedAt === '2026-11-21T10:00:00.000Z', 'dev-a takes dev-b’s newer save');
  const fa = readBoardSettings(a.dir);
  assert.deepEqual(fa.briefing, { enabled: true });
  assert.equal(fa.removeCommand, 'a-only', 'a local block stays');
  assert.equal(fa.masterDeviceId, 'dev-b', 'the stamped choice wins over the unstamped one');
  assert.equal(readBoardSettings(b.dir).masterDeviceId, 'dev-b');
  // The person picks dev-a on dev-a's board later: both follow.
  const later = { ...readBoardSettings(a.dir), masterDeviceId: 'dev-a', masterAt: '2026-11-22T08:00:00.000Z' };
  writeFileSync(join(a.dir, 'board-settings.json'), JSON.stringify(later));
  a.net.topics.set(TOPICS.settings, SETTINGS_DOC_ID, settingsTopicDoc(later) as unknown as Doc);
  await until(() => readBoardSettings(b.dir).masterDeviceId === 'dev-a', 'dev-b follows the newer masterAt');
  assert.equal(JSON.parse(readFileSync(join(b.dir, 'board-settings.json'), 'utf8')).masterAt, '2026-11-22T08:00:00.000Z');
});

test('card.release: the owner forgets the card; refused while it is still in use', async () => {
  const { a, b } = await pair();
  const card = { unitId: 'KAR-1', deviceId: 'dev-b', worktreeDir: '/wt/KAR-1', title: 't' } as unknown as WorkUnitDoc;
  await topicWriter(b.provider.writer(), b.net.topics).upsertWorkUnit(PROJECT, card);
  await until(() => a.net.docs('dev-b', TOPICS.cards)['KAR-1'], 'the card in dev-a’s mirror');
  b.inUse.set('KAR-1', 'its worktree is live');
  assert.equal(await errorCode(a.net.call('dev-b', 'card.release', { unitId: 'KAR-1' })), 'in_use');
  assert.ok(await b.provider.devices().getWorkUnit('KAR-1'), 'kept');
  b.inUse.delete('KAR-1');
  assert.deepEqual(await a.net.call('dev-b', 'card.release', { unitId: 'KAR-1' }), { released: true });
  assert.equal(await b.provider.devices().getWorkUnit('KAR-1'), null, 'the row is gone');
  assert.equal(b.owners.known('KAR-1'), 'dev-a', 'the caller owns it now, in memory');
  await until(() => !a.net.docs('dev-b', TOPICS.cards)['KAR-1'], 'gone from the mirror');
  assert.deepEqual(await a.net.call('dev-b', 'card.release', { unitId: 'KAR-1' }), { released: true }, 'safe to repeat');
});

test('card.release: a row another device now holds (a shared store) is not deleted', async () => {
  const { a, b } = await pair();
  await b.provider.writer().upsertWorkUnit(PROJECT, { unitId: 'KAR-9', deviceId: 'dev-a' } as unknown as WorkUnitDoc);
  await a.net.call('dev-b', 'card.release', { unitId: 'KAR-9' });
  assert.equal((await b.provider.devices().getWorkUnit('KAR-9'))?.deviceId, 'dev-a');
});

test('card owner and the start decision from a mirror; card-move releases it on the old owner', async () => {
  const { a, b } = await pair();
  const card = { unitId: 'KAR-2', deviceId: 'dev-b', worktreeDir: '/wt/KAR-2', title: 't' } as unknown as WorkUnitDoc;
  await topicWriter(b.provider.writer(), b.net.topics).upsertWorkUnit(PROJECT, card);
  await b.record.patch({ worktreePaths: ['/wt/KAR-2'] });
  await until(() => a.net.docs('dev-b', TOPICS.cards)['KAR-2'] && (a.net.devices().find((d) => d.deviceId === 'dev-b')?.worktreePaths ?? []).length === 1, 'dev-b’s card and worktrees mirrored');
  const self = { deviceId: 'dev-a', defaultName: 'Mac dev-a' };
  const info = () => cardOwnerFrom({ unitId: 'kar-2', self, own: null, linked: a.net.all(TOPICS.cards), devices: a.net.devices() });
  assert.equal(info().deviceId, 'dev-b');
  assert.equal(info().unitId, 'KAR-2', 'found upper-cased');
  assert.equal(startDecision(info()).action, 'refuse', 'its worktree is live there');
  // The daemon's own lookup: no own row, the mirror names dev-b.
  assert.deepEqual(ownerLookup('KAR-2', null, a.net.all(TOPICS.cards), 'dev-a'), { exists: true, deviceId: 'dev-b' });
  assert.deepEqual(ownerLookup('KAR-2', { deviceId: 'dev-c' }, [], 'dev-a'), { exists: true, deviceId: 'dev-a' }, 'a row in this device’s own store is its own');
  assert.deepEqual(ownerLookup('KAR-3', null, a.net.all(TOPICS.cards), 'dev-a'), { exists: false, deviceId: null });

  await b.record.patch({ worktreePaths: [] });
  await until(() => (a.net.devices().find((d) => d.deviceId === 'dev-b')?.worktreePaths ?? ['x']).length === 0, 'worktree gone on dev-b');
  assert.equal(startDecision(info()).action, 'move');
  const refreshed: string[] = [];
  const moved = await moveCardVia({
    info: info(),
    release: (owner, unitId) => a.net.call(owner, 'card.release', { unitId }, { queue: true }),
    refresh: (u) => refreshed.push(u),
  });
  assert.equal(moved.moved, true);
  assert.deepEqual(refreshed, ['KAR-2']);
  assert.equal(await b.provider.devices().getWorkUnit('KAR-2'), null);
  // In use again on dev-b (its snapshot is stale): the release refuses, nothing moves.
  await topicWriter(b.provider.writer(), b.net.topics).upsertWorkUnit(PROJECT, { ...card, unitId: 'KAR-4', worktreeDir: null } as WorkUnitDoc);
  await until(() => a.net.docs('dev-b', TOPICS.cards)['KAR-4'], 'KAR-4 mirrored');
  b.inUse.set('KAR-4', 'a live session');
  const refused = await moveCardVia({
    info: cardOwnerFrom({ unitId: 'KAR-4', self, own: null, linked: a.net.all(TOPICS.cards), devices: a.net.devices() }),
    release: (owner, unitId) => a.net.call(owner, 'card.release', { unitId }, { queue: true }),
    refresh: (u) => refreshed.push(u),
  });
  assert.equal(refused.moved, false);
  assert.match(refused.message, /still in use/);
  assert.deepEqual(refreshed, ['KAR-2'], 'nothing refreshed for a refused move');
  assert.ok(await b.provider.devices().getWorkUnit('KAR-4'), 'the old owner keeps its row');
});

test('the version decision comes from the linked devices; another device never makes this one read-only', async () => {
  const { a, b } = await pair();
  await b.record.patch({ daemonVersion: '2.1.0', schemaVersion: 3 });
  await until(() => a.net.devices().find((d) => d.deviceId === 'dev-b')?.daemonVersion === '2.1.0', 'dev-b’s version mirrored');
  const v = linkedVersion(a.net.devices(), 'dev-a');
  assert.deepEqual({ version: v.version, schemaVersion: v.schemaVersion }, { version: '2.1.0', schemaVersion: 3 });
  const code = { version: '2.0.0', schemaVersion: 2, dev: false, devReason: null };
  const prev = startupStatus(null, { deviceId: 'dev-a', deviceName: 'A', ...code, mode: 'marketplace', update: null, release: null }, new Date().toISOString());
  const d = decideVersion({ prev, settings: v, code, mode: 'marketplace', update: null, now: Date.now(), alive: () => false });
  assert.equal(d.status.versionBehind, true);
  assert.equal(d.status.schemaBehind, true);
  assert.equal(d.status.readOnly, false);
  assert.equal(d.launchUpdate, true);
  // A dev build on the other Mac counts for nothing.
  await b.record.patch({ devBuild: true });
  await until(() => a.net.devices().find((d) => d.deviceId === 'dev-b')?.devBuild === true, 'dev build mirrored');
  assert.equal(linkedVersion(a.net.devices(), 'dev-a').version, null);
});

test('the device record is one document: every patch publishes it whole; the store gets the changed fields', async () => {
  const { a, b } = await pair();
  await a.record.patch({ worktreePaths: ['/wt/1'], inboxUrl: 'http://127.0.0.1:1' });
  await a.record.patch({ sessions: [] }, { extra: { lastSeenAt: '2026-11-29T10:00:00.000Z' } });
  await a.record.patch({ master: null });
  await until(() => b.net.docs('dev-a', TOPICS.device)['dev-a']?.master === null, 'the last patch mirrored');
  const mirrored = b.net.docs('dev-a', TOPICS.device)['dev-a'];
  assert.deepEqual(mirrored, a.record.get());
  assert.deepEqual(Object.keys(b.net.docs('dev-a', TOPICS.device)), ['dev-a'], 'one document');
  assert.equal('lastSeenAt' in mirrored, false, 'lastSeenAt is not in the topic');
  assert.deepEqual(mirrored.worktreePaths, ['/wt/1']);
  assert.equal(mirrored.defaultName, 'Mac dev-a');
  const row = (await a.provider.devices().getDevice('dev-a')) as DeviceDoc;
  assert.equal(row.lastSeenAt, '2026-11-29T10:00:00.000Z');
  assert.deepEqual(row.worktreePaths, ['/wt/1']);
  assert.equal(row.master, null);
  // As other devices see it: lastSeenAt filled while it is online.
  const seen = b.net.devices().find((d) => d.deviceId === 'dev-a')!;
  assert.ok(Date.now() - Date.parse(seen.lastSeenAt) < 5_000);
});

test('device.rename and device.label: set on the device itself; a label another device holds is taken', async () => {
  const { a, b } = await pair();
  await b.record.patch({ label: 'B' });
  await until(() => a.net.devices().find((d) => d.deviceId === 'dev-b')?.label === 'B', 'dev-b’s label mirrored');
  assert.deepEqual(await b.net.call('dev-a', 'device.rename', { name: '  Studio  ' }), { name: 'Studio' });
  assert.equal(a.record.get().name, 'Studio');
  assert.equal(((await a.provider.devices().getDevice('dev-a')) as DeviceDoc).name, 'Studio');
  assert.equal(await errorCode(b.net.call('dev-a', 'device.label', { label: 'b' })), 'taken');
  assert.deepEqual(await b.net.call('dev-a', 'device.label', { label: 'c' }), { label: 'C' });
  assert.equal(a.record.get().label, 'C');
  assert.equal(await errorCode(b.net.call('dev-a', 'device.label', { label: '1x' })), 'bad_request');
  assert.equal(await errorCode(b.net.call('dev-a', 'device.rename', { name: 5 })), 'bad_request');
});
