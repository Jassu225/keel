import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createMemoryProvider } from './db/providers/memory.js';
import type { DeviceCommandDoc, DeviceDoc, DeviceStore } from './db/types.js';
import { COMMANDS_CLEANUP_MS, commandDigest } from './device-commands.js';
import { deviceTitle, flag, listCommands, positional, runDeviceCommand, type RunOptions } from './device-run.js';
import { appendDaemonEvent, daemonEventOf, type DaemonEvent } from './events-append.js';
import { AwayQueue, COMMAND_TTL_MS, listQueue } from './peer/away-queue.js';
import { writeJsonAtomic } from './peer/layout.js';
import { PeerNet, type OpHandler } from './peer/net.js';
import { buildOps } from './peer/ops.js';
import { cleanTmp, freePort, tmpDir, until } from './peer/peer-kit.test.js';
import { PeerError } from './peer/protocol.js';
import { iso, writeLinks, writePeer } from './cli-kit.test.js';
import { knownDevices } from './device-list.js';

after(cleanTmp);
const nets: PeerNet[] = [];
after(async () => {
  for (const n of nets.splice(0)) await n.stop();
});

interface Dev {
  id: string;
  dir: string;
  net: PeerNet;
  store: DeviceStore;
  posted: DeviceCommandDoc[];
}

/** A daemon's PeerNet whose `command.post` is the real op over a memory store (unless `ops` replaces it). */
async function device(id: string, o: { dir?: string; port?: number; ops?: Record<string, OpHandler> } = {}): Promise<Dev> {
  const dir = o.dir ?? tmpDir();
  const store = createMemoryProvider().devices();
  const posted: DeviceCommandDoc[] = [];
  const holder: { net?: PeerNet } = {};
  const table = buildOps({
    self: () => ({ deviceId: id, name: `Mac ${id}`, version: '1.0.0' }),
    isMaster: () => false,
    addCommand: (doc) => store.addDeviceCommandOnce(doc),
    commandPosted: (doc) => void posted.push(doc),
    masterRequest: async () => null,
    personWrite: async () => {},
    personGet: async () => null,
    setName: () => {},
    setLabel: () => {},
    devices: () => [],
    cardInUse: () => null,
    releaseCard: async () => {},
  });
  const net = new PeerNet({
    dataDir: dir,
    self: () => ({ deviceId: id, name: `Mac ${id}`, version: '1.0.0', schemaVersion: 2 }),
    ops: o.ops ?? table,
    address: () => `http://127.0.0.1:${holder.net?.port}`,
    doorPort: o.port ?? 0,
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
  return { id, dir, net, store, posted };
}

async function link(a: Dev, b: Dev): Promise<void> {
  const { code } = a.net.offer();
  await b.net.accept(code);
  await until(() => a.net.peerState(b.id)?.online && b.net.peerState(a.id)?.online, 'both online');
}

/** Options as device-cli builds them, for a CLI that runs on `me`'s folder. */
async function cli(me: Dev, over: Partial<RunOptions> = {}): Promise<RunOptions & { events: DaemonEvent[] }> {
  const events: DaemonEvent[] = [];
  return {
    dataDir: me.dir,
    self: { deviceId: me.id },
    devices: await knownDevices({ dataDir: me.dir, self: { deviceId: me.id, defaultName: `Mac ${me.id}` } }),
    store: me.store,
    event: (ev) => void events.push(ev),
    events,
    callTimeoutMs: 10_000,
    ...over,
  };
}

test('device-run to a linked device: the call reaches its door, its store gets the command once, exit 0', async () => {
  const a = await device('dev-a');
  const b = await device('dev-b');
  await link(a, b);
  await until(() => existsSync(join(a.dir, 'peers', 'dev-b', 'state.json')), 'b mirror at a');
  const r = await runDeviceCommand(['dev-b', 'backup', 'KAR-1', '--from', 'ks-master', '--note', 'before the break'], await cli(a));
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(r.out[0], /^posted backup KAR-1 for Mac dev-b \([0-9a-f-]{36}\); ks-flow commands shows its outcome$/);
  const rows = await b.store.getDeviceCommands('dev-b');
  assert.equal(rows.length, 1);
  assert.deepEqual(
    { to: rows[0].to, from: rows[0].from, command: rows[0].command, args: rows[0].args, note: rows[0].note, status: rows[0].status },
    { to: 'dev-b', from: { deviceId: 'dev-a', by: 'ks-master' }, command: 'backup', args: { unit: 'KAR-1' }, note: 'before the break', status: 'queued' },
  );
  assert.equal(b.posted.length, 1, 'handed to the queue');
  assert.deepEqual(listQueue(join(a.dir, 'peer-outbox'), 'dev-b'), [], 'nothing waits');

  // --json: the document with posted: true (as before)
  const j = await runDeviceCommand(['dev-b', 'ping', '--json'], await cli(a));
  const doc = JSON.parse(j.out[0]);
  assert.equal(doc.posted, true);
  assert.deepEqual(Object.keys(doc).sort(), ['args', 'command', 'createdAt', 'from', 'note', 'posted', 'status', 'to', 'uid']);
});

test('device-run: the device is found by label, id prefix or name; "self" is this device', async () => {
  const dir = tmpDir();
  writeLinks(dir, ['dev-bbbbbbbb']);
  writePeer(dir, 'dev-bbbbbbbb', { name: 'Studio', device: { label: 'B', name: 'Studio', defaultName: 'Studio' } });
  const store = createMemoryProvider().devices();
  const devices = await knownDevices({ dataDir: dir, self: { deviceId: 'dev-me', defaultName: 'Mine' } });
  const base = { dataDir: dir, self: { deviceId: 'dev-me' }, devices, store, event: () => {}, callTimeoutMs: 100 };
  for (const key of ['B', 'dev-bbbbbbbb', 'dev-bbbbbb', 'studio', 'dev-b']) {
    const r = await runDeviceCommand([key, 'ping'], base);
    // No daemon is listening at the link's address here: away → queued (4), which proves the device was found.
    assert.equal(r.code, key === 'dev-b' ? 2 : 4, `${key}: ${r.err.join(' ')}${r.out.join(' ')}`);
  }
  const me = await runDeviceCommand(['self', 'ping'], base);
  assert.equal(me.code, 0);
  const nobody = await runDeviceCommand(['zzz', 'ping'], base);
  assert.equal(nobody.code, 2);
  assert.match(nobody.err[0], /^no device "zzz" \(devices: /);
});

test('device-run: a door that refuses (an op it does not know), and a device that is not linked, exit 2 with a sentence', async () => {
  const a = await device('dev-a');
  const b = await device('dev-b', { ops: { ping: () => null } });
  await link(a, b);
  await until(() => existsSync(join(a.dir, 'peers', 'dev-b', 'state.json')), 'b mirror at a');
  const r = await runDeviceCommand(['dev-b', 'ping'], await cli(a));
  assert.equal(r.code, 2);
  assert.match(r.err[0], /^Mac dev-b did not take the command: .*older ks-flow/);
  assert.equal(listQueue(join(a.dir, 'peer-outbox'), 'dev-b').length, 0, 'a refusal is not queued');

  // a device in the mirror files that links.json does not have (unlinked in between)
  const dir = tmpDir();
  writePeer(dir, 'dev-gone', { name: 'Gone' });
  const devices = await knownDevices({ dataDir: dir, self: { deviceId: 'dev-me', defaultName: 'Mine' } });
  const nl = await runDeviceCommand(['dev-gone', 'ping'], { dataDir: dir, self: { deviceId: 'dev-me' }, devices, store: createMemoryProvider().devices(), event: () => {} });
  assert.equal(nl.code, 2);
  assert.match(nl.err[0], /not linked with Gone/);
});

test('device-run: a device that is away: queued in the away queue’s own format (15 min), exit 4; delivered when it is back', async () => {
  const port = await freePort();
  const a = await device('dev-a');
  const b = await device('dev-b', { port });
  await link(a, b);
  await until(() => existsSync(join(a.dir, 'peers', 'dev-b', 'state.json')), 'b mirror at a');
  await b.net.stop();
  await until(() => !a.net.peerState('dev-b')?.online, 'a to see b go');

  const o = await cli(a);
  const r = await runDeviceCommand(['dev-b', 'backup', '--json'], o);
  assert.equal(r.code, 4);
  const j = JSON.parse(r.out[0]);
  assert.equal(j.posted, false);
  assert.equal(j.queued, true);

  const text = await runDeviceCommand(['dev-b', 'ping'], o);
  assert.equal(text.code, 4);
  assert.match(text.out[0], /^Mac dev-b is away: ping is queued \([0-9a-f-]{36}\)\. It goes out when the device is back, within 15 minutes; after that it is dropped\.$/);

  // What the daemon's own AwayQueue reads.
  const waiting = new AwayQueue({ dir: join(a.dir, 'peer-outbox') }).list('dev-b');
  assert.equal(waiting.length, 2);
  assert.equal(waiting[0].op, 'command.post');
  const doc = waiting[0].args.doc as DeviceCommandDoc;
  assert.equal(doc.uid, j.uid);
  assert.equal(doc.command, 'backup');
  assert.equal(Date.parse(waiting[0].expiresAt as string) - Date.parse(doc.createdAt), COMMAND_TTL_MS, 'expiresAt = createdAt + 15 min');
  assert.deepEqual(readdirSync(join(a.dir, 'peer-outbox', 'dev-b')).filter((f) => !/^\d+-\d+-\d+\.json$/.test(f)), [], 'names as away-queue.ts writes them');

  // b comes back: a's daemon (its PeerNet) flushes and the commands arrive.
  const b2 = await device('dev-b', { dir: b.dir, port });
  await until(async () => (await b2.store.getDeviceCommands('dev-b')).length === 2, 'both commands at b');
  await until(() => listQueue(join(a.dir, 'peer-outbox'), 'dev-b').length === 0, 'the queue to empty');
});

test('device-run to this device: a row in its own store and a Commands event; no door call', async () => {
  const dir = tmpDir();
  const store = createMemoryProvider().devices();
  const events: DaemonEvent[] = [];
  const devices = await knownDevices({ dataDir: dir, self: { deviceId: 'dev-me', defaultName: 'Mine' } });
  const r = await runDeviceCommand(['self', 'new-session', '/work/ks'], {
    dataDir: dir,
    self: { deviceId: 'dev-me' },
    devices,
    store,
    event: (ev) => void events.push(ev),
    env: { KS_COMMAND_FROM: 'B:KAR-9' },
  });
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(r.out[0], /^posted new-session \/work\/ks for Mine \(/);
  const rows = await store.getDeviceCommands('dev-me');
  assert.equal(rows.length, 1);
  assert.deepEqual({ to: rows[0].to, from: rows[0].from, args: rows[0].args, status: rows[0].status }, { to: 'dev-me', from: { deviceId: 'dev-me', by: 'B:KAR-9' }, args: { dir: '/work/ks' }, status: 'queued' });
  assert.deepEqual(events, [{ kind: 'Commands', uid: rows[0].uid, digest: commandDigest(rows[0]) }], 'the event names the command and its digest, so the daemon may run it');
  assert.equal(existsSync(join(dir, 'peer-outbox')), false);
});

test('the Commands event is one line in events.jsonl that the daemon reads back as that kind', () => {
  const dir = tmpDir();
  const digest = commandDigest({ command: 'ping', args: {} });
  appendDaemonEvent(dir, { kind: 'Commands', uid: 'u-1', digest }, new Date('2026-11-29T10:00:00Z'));
  appendDaemonEvent(dir, { kind: 'RefreshCard', unitId: 'KAR-7' }, new Date('2026-11-29T10:00:01Z'));
  const lines = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines, [
    { kind: 'Commands', uid: 'u-1', digest, ts: '2026-11-29T10:00:00.000Z' },
    { kind: 'RefreshCard', unitId: 'KAR-7', ts: '2026-11-29T10:00:01.000Z' },
  ]);
  assert.deepEqual(lines.map(daemonEventOf), [{ kind: 'Commands', uid: 'u-1', digest }, { kind: 'RefreshCard', unitId: 'KAR-7' }]);
  for (const bad of [null, 'x', {}, { kind: 'Stop', sessionId: 's' }, { kind: 'RefreshCard' }, { kind: 'RefreshCard', unitId: '' }, { kind: 'Commands' }, { kind: 'Commands', uid: '' }, { kind: 'Commands', uid: 7 }, { kind: 'Commands', uid: 'u-1' }, { kind: 'Commands', uid: 'u-1', digest: '' }, { kind: 'Commands', uid: 'u-1', digest: 'abc' }]) assert.equal(daemonEventOf(bad), null, 'an event without a uid or a digest announces nothing (a uid without a digest is the previous build of this branch: never released)');
});

test('the daemon reads its own commands on an hourly job, never on the 15 s clock', () => {
  assert.equal(COMMANDS_CLEANUP_MS, 3_600_000);
  assert.equal(COMMANDS_CLEANUP_MS % 15_000, 0, 'a multiple of the clock, as every job interval must be');
});

test('device-run --wait: a linked device’s outcome comes from its mirrored commands topic', async () => {
  const target = await device('dev-b');
  const dirA = tmpDir();
  const a2 = await device('dev-a2', { dir: dirA });
  await link(a2, target);
  await until(() => existsSync(join(dirA, 'peers', 'dev-b', 'state.json')), 'b mirror');
  let polls = 0;
  const o = await cli(a2, {
    sleep: async () => {
      polls++;
      // The daemon's follower rewrites the mirror file as the command runs.
      const uid = (await target.store.getDeviceCommands('dev-b'))[0].uid;
      const status = polls === 1 ? 'running' : 'ok';
      writeJsonAtomic(join(dirA, 'peers', 'dev-b', 'commands.json'), { v: 1, updatedAt: iso(Date.now()), docs: { [uid]: { uid, status, message: status === 'ok' ? 'pong 1.0.0' : null } } });
    },
    pollMs: 1,
  });
  const r = await runDeviceCommand(['dev-b', 'ping', '--wait', '30'], o);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal(r.out[0], 'Mac dev-b: ping ok: pong 1.0.0');
  assert.equal(polls, 2);
});

test('device-run --wait: failed and refused exit 1; running out of time exits 3; --json carries finished', async () => {
  const dir = tmpDir();
  writeLinks(dir, ['dev-b']);
  const b = await device('dev-b');
  const a = await device('dev-a', { dir });
  await link(a, b);
  await until(() => existsSync(join(dir, 'peers', 'dev-b', 'state.json')), 'b mirror');
  const finish = (status: string) => async () => {
    const uid = (await b.store.getDeviceCommands('dev-b')).at(-1)!.uid;
    writeJsonAtomic(join(dir, 'peers', 'dev-b', 'commands.json'), { v: 1, updatedAt: iso(Date.now()), docs: { [uid]: { uid, status, message: `it ${status}` } } });
  };
  const failed = await runDeviceCommand(['dev-b', 'backup', '--wait'], await cli(a, { sleep: finish('failed'), pollMs: 1 }));
  assert.equal(failed.code, 1);
  assert.equal(failed.out[0], 'Mac dev-b: backup failed: it failed');
  const refused = await runDeviceCommand(['dev-b', 'ping', '--wait', '5', '--json'], await cli(a, { sleep: finish('refused'), pollMs: 1 }));
  assert.equal(refused.code, 1);
  const j = JSON.parse(refused.out[0]);
  assert.equal(j.finished, true);
  assert.equal(j.status, 'refused');

  // Nothing ever changes: the clock runs out (a fake clock, so the test does not wait).
  let t = 1_000_000;
  const stuck = await runDeviceCommand(['dev-b', 'ping', '--wait', '10'], await cli(a, { now: () => t, sleep: async () => void (t += 4_000), pollMs: 1 }));
  assert.equal(stuck.code, 3);
  assert.match(stuck.out[0], /^Mac dev-b: ping still queued after 10s \([0-9a-f-]{36}\); ks-flow commands shows it when it ends$/);
});

test('device-run self --wait reads the one command document every two seconds, never a query', async () => {
  const dir = tmpDir();
  const inner = createMemoryProvider().devices();
  const calls = { list: 0, one: 0 };
  const store = {
    addDeviceCommandOnce: inner.addDeviceCommandOnce.bind(inner),
    getDeviceCommands: async (self: string) => (calls.list++, inner.getDeviceCommands(self)),
    getDeviceCommand: async (self: string, uid: string) => (calls.one++, inner.getDeviceCommand(self, uid)),
  };
  const devices = await knownDevices({ dataDir: dir, self: { deviceId: 'dev-me', defaultName: 'Mine' } });
  const waits: number[] = [];
  let uid = '';
  const r = await runDeviceCommand(['self', 'ping', '--wait'], {
    dataDir: dir,
    self: { deviceId: 'dev-me' },
    devices,
    store,
    event: () => {},
    sleep: async (ms) => {
      waits.push(ms);
      uid = uid || (await inner.getDeviceCommands('dev-me'))[0].uid;
      if (waits.length === 3) await inner.updateDeviceCommand(uid, { status: 'ok', message: 'pong' });
    },
  });
  assert.equal(r.code, 0);
  assert.deepEqual(waits, [2_000, 2_000, 2_000], 'one look every two seconds');
  assert.equal(calls.one, 4, 'one document read per look (and one more once it ended)');
  assert.equal(calls.list, 0, 'no query');
});

test('device-run --wait on this device follows its own store', async () => {
  const dir = tmpDir();
  const store = createMemoryProvider().devices();
  const devices = await knownDevices({ dataDir: dir, self: { deviceId: 'dev-me', defaultName: 'Mine' } });
  let n = 0;
  const r = await runDeviceCommand(['self', 'ping', '--wait'], {
    dataDir: dir,
    self: { deviceId: 'dev-me' },
    devices,
    store,
    event: () => {},
    pollMs: 1,
    sleep: async () => {
      if (++n === 2) await store.updateDeviceCommand((await store.getDeviceCommands('dev-me'))[0].uid, { status: 'ok', message: 'pong' });
    },
  });
  assert.equal(r.code, 0);
  assert.equal(r.out[0], 'Mine: ping ok: pong');
  assert.equal(n, 2);
});

test('device-run: usage, an unknown command, and missing arguments exit 2', async () => {
  const dir = tmpDir();
  const base = { dataDir: dir, self: { deviceId: 'dev-me' }, devices: [{ deviceId: 'dev-me', defaultName: 'Mine' } as DeviceDoc], store: createMemoryProvider().devices(), event: () => {} };
  const none = await runDeviceCommand([], base);
  assert.equal(none.code, 2);
  assert.match(none.err[0], /^usage: ks-flow device-run <device> <command>/);
  assert.match(none.err[0], /ping +Check that the device answers/);
  assert.match((await runDeviceCommand(['self', 'format-disk'], base)).err[0], /^unknown command "format-disk" \(one of: ping, start-ticket/);
  assert.match((await runDeviceCommand(['self', 'start-ticket'], base)).err[0], /^start-ticket needs a ticket \(KAR-123\)/);
  assert.match((await runDeviceCommand(['self', 'new-session'], base)).err[0], /^new-session needs an absolute folder/);
});

test('commands: this device’s rows and every linked device’s commands topic, newest first, --limit, --json', async () => {
  const dir = tmpDir();
  const store = createMemoryProvider().devices();
  const cmd = (uid: string, to: string, at: number, over: Partial<DeviceCommandDoc> = {}): DeviceCommandDoc => ({ uid, to, from: { deviceId: 'dev-me', by: 'cli' }, command: 'ping', args: {}, createdAt: iso(at), status: 'ok', ...over });
  await store.addDeviceCommandOnce(cmd('own-1', 'dev-me', 1_000));
  await store.addDeviceCommandOnce(cmd('own-2', 'dev-me', 5_000, { command: 'backup', args: { unit: 'KAR-3' }, status: 'failed', message: 'zstd missing' }));
  writePeer(dir, 'dev-b', { name: 'B', device: { label: 'B' }, topics: { commands: { 'b-1': cmd('b-1', 'dev-b', 3_000, { command: 'start-ticket', args: { ticket: 'KAR-9' } }) as unknown as Record<string, unknown> } } });
  writeLinks(dir, ['dev-b']);
  const devices = await knownDevices({ dataDir: dir, self: { deviceId: 'dev-me', defaultName: 'Mine' } });
  const o = { dataDir: dir, self: { deviceId: 'dev-me' }, devices, store };

  const r = await listCommands([], o);
  assert.equal(r.code, 0);
  const lines = r.out[0].split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^1970-01-01 00:00 {2}cli → Mine: backup KAR-3 {2}\[failed\] zstd missing$/);
  assert.match(lines[1], /^1970-01-01 00:00 {2}cli → B: start-ticket KAR-9 {2}\[ok\]$/);
  assert.match(lines[2], /cli → Mine: ping {2}\[ok\]$/);

  const limited = JSON.parse((await listCommands(['--limit', '2', '--json'], o)).out[0]);
  assert.deepEqual(Object.keys(limited), ['self', 'commands']);
  assert.equal(limited.self, 'dev-me');
  assert.deepEqual(limited.commands.map((c: DeviceCommandDoc) => c.uid), ['own-2', 'b-1']);

  const empty = await listCommands([], { ...o, store: createMemoryProvider().devices(), dataDir: tmpDir() });
  assert.deepEqual(empty.out, ['no commands yet']);

  const broken = await listCommands([], { ...o, store: { getDeviceCommands: async () => { throw new Error('offline'); } } as unknown as DeviceStore });
  assert.equal(broken.code, 2);
  assert.match(broken.err[0], /can't read the store \(offline\)/);
});

test('small helpers: flag, positional, deviceTitle', () => {
  assert.equal(flag(['a', '--from', 'x'], '--from'), 'x');
  assert.equal(flag(['--wait', '--json'], '--wait'), undefined);
  assert.deepEqual(positional(['B', 'ping', '--wait', '30', '--json'], ['--wait']), ['B', 'ping']);
  assert.equal(deviceTitle({ deviceId: 'd', label: 'A', name: 'Studio', defaultName: 'x' }), 'A · Studio');
  assert.equal(deviceTitle({ deviceId: 'd', label: null, name: null, defaultName: 'x' }), 'x');
  void PeerError;
});
