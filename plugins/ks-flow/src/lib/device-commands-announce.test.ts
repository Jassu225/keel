// A command runs only when it was handed over (lib/device-commands.ts): through
// the door (`command.post`, tested in lib/peer/wiring.test.ts) or by a local
// `Commands` event that names its uid and the digest of the command and its
// arguments. A queued row nobody announced is refused, never run, and so is one
// that no longer matches its digest (edited in the store after it was handed over). Run on the memory provider and, when this Mac has a PocketBase
// binary, on a real throwaway PocketBase (nothing is downloaded).
import { strict as assert } from 'node:assert';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { findPocketbaseBin, startPocketbase } from './db/pb-kit.test.js';
import { createMemoryProvider } from './db/providers/memory.js';
import type { DbProvider, DeviceCommandDoc, DeviceStore } from './db/types.js';
import { ANNOUNCE_GRACE_MS, CHANGED_AFTER, commandDigest, DeviceCommandQueue, EXPIRE_MS, FUTURE_MS, NOT_HANDED, refusal } from './device-commands.js';
import { runDeviceCommand } from './device-run.js';
import { knownDevices } from './device-list.js';
import { appendDaemonEvent, daemonEventOf } from './events-append.js';
import { parseComplete } from './jsonl.js';
import { buildOps, checkCommandDoc } from './peer/ops.js';

const NOW = Date.parse('2026-11-30T12:00:00Z');
const made: string[] = [];
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ksf-ann-'));
  made.push(d);
  return d;
};

function cmd(uid: string, over: Partial<DeviceCommandDoc> = {}): DeviceCommandDoc {
  return { uid, to: 'dev-b', from: { deviceId: 'dev-a', by: 'ks-master' }, command: 'ping', args: {}, createdAt: new Date(NOW - 60_000).toISOString(), status: 'queued', ...over };
}

/** Hand the queue what a door or an event would: the uid with the digest of this document. */
function hand(q: DeviceCommandQueue, doc: DeviceCommandDoc): void {
  q.announce(doc.uid, commandDigest(doc));
}

function harness(store: DeviceStore, now: () => number = () => NOW): { q: DeviceCommandQueue; ran: string[]; get: (uid: string) => Promise<DeviceCommandDoc | undefined> } {
  const ran: string[] = [];
  const ctx = { projectPath: null, worktrees: () => [] };
  const q = new DeviceCommandQueue(
    store,
    async (d) => {
      ran.push(d.uid);
      return { status: 'ok', message: 'pong', output: '', exitCode: 0 };
    },
    (d) => refusal(d, ctx),
    () => {},
    now,
  );
  return { q, ran, get: async (uid) => (await store.getDeviceCommands('dev-b')).find((c) => c.uid === uid) };
}

function scenarios(name: string, make: () => DeviceStore): void {
  test(`${name}: a queued row nobody announced is refused, not run`, async () => {
    const store = make();
    const { q, ran, get } = harness(store);
    await store.addDeviceCommandOnce(cmd('planted'));
    await q.take(await store.getDeviceCommands('dev-b'));
    const row = await get('planted');
    assert.equal(row?.status, 'refused');
    assert.equal(row?.message, NOT_HANDED);
    assert.deepEqual(ran, []);
    // A later announcement does not revive it: it was answered.
    hand(q, cmd('planted'));
    await q.take(await store.getDeviceCommands('dev-b'));
    assert.deepEqual(ran, []);
  });

  test(`${name}: announced (door or event), it runs once, however often it is handed over`, async () => {
    const store = make();
    const { q, ran, get } = harness(store);
    await store.addDeviceCommandOnce(cmd('handed'));
    hand(q, cmd('handed'));
    hand(q, cmd('handed'));
    await q.take(await store.getDeviceCommands('dev-b'));
    await q.take(await store.getDeviceCommands('dev-b'));
    assert.deepEqual(ran, ['handed']);
    assert.equal((await get('handed'))?.status, 'ok');
  });

  test(`${name}: a row made a moment ago is left alone (its event may be on the way), then runs when announced, or is refused when it is not`, async () => {
    const store = make();
    let t = NOW;
    const { q, ran, get } = harness(store, () => t);
    await store.addDeviceCommandOnce(cmd('fresh', { createdAt: new Date(NOW - 1_000).toISOString() }));
    await store.addDeviceCommandOnce(cmd('never', { createdAt: new Date(NOW - 1_000).toISOString() }));
    await q.take(await store.getDeviceCommands('dev-b'));
    assert.equal((await get('fresh'))?.status, 'queued', 'not answered yet');
    hand(q, cmd('fresh'));
    await q.take(await store.getDeviceCommands('dev-b'));
    assert.deepEqual(ran, ['fresh']);
    t = NOW + ANNOUNCE_GRACE_MS + 1;
    await q.take(await store.getDeviceCommands('dev-b'));
    assert.equal((await get('never'))?.status, 'refused');
    assert.deepEqual(ran, ['fresh']);
  });

  test(`${name}: a createdAt more than a minute ahead of the clock is expired, even when announced; a small skew is not`, async () => {
    const store = make();
    const { q, ran, get } = harness(store);
    await store.addDeviceCommandOnce(cmd('future', { createdAt: new Date(NOW + FUTURE_MS + 1_000).toISOString() }));
    await store.addDeviceCommandOnce(cmd('skew', { createdAt: new Date(NOW + 20_000).toISOString() }));
    hand(q, cmd('future'));
    hand(q, cmd('skew'));
    await q.take(await store.getDeviceCommands('dev-b'));
    assert.equal((await get('future'))?.status, 'expired');
    assert.match((await get('future'))?.message ?? '', /clock/);
    assert.deepEqual(ran, ['skew']);
  });

  test(`${name}: announced and unchanged, a command with arguments runs once`, async () => {
    const store = make();
    const { q, ran, get } = harness(store);
    const doc = cmd('args-ok', { command: 'backup', args: { unit: 'KAR-1' } });
    await store.addDeviceCommandOnce(doc);
    hand(q, doc);
    await q.take(await store.getDeviceCommands('dev-b'));
    await q.take(await store.getDeviceCommands('dev-b'));
    assert.deepEqual(ran, ['args-ok']);
    assert.equal((await get('args-ok'))?.status, 'ok');
  });

  test(`${name}: args changed in the store after the announcement: refused, not run`, async () => {
    const store = make();
    const { q, ran, get } = harness(store);
    const doc = cmd('args-changed', { command: 'backup', args: { unit: 'KAR-1' } });
    await store.addDeviceCommandOnce(doc);
    hand(q, doc);
    await store.updateDeviceCommand('args-changed', { args: { unit: 'KAR-2' } });
    await q.take(await store.getDeviceCommands('dev-b'));
    await q.take(await store.getDeviceCommands('dev-b'));
    const row = await get('args-changed');
    assert.equal(row?.status, 'refused');
    assert.equal(row?.message, CHANGED_AFTER);
    assert.deepEqual(ran, []);
  });

  test(`${name}: command changed in the store after the announcement: refused, not run`, async () => {
    const store = make();
    const { q, ran, get } = harness(store);
    const doc = cmd('cmd-changed', { command: 'ping', args: {} });
    await store.addDeviceCommandOnce(doc);
    hand(q, doc);
    await store.updateDeviceCommand('cmd-changed', { command: 'backup' });
    await q.take(await store.getDeviceCommands('dev-b'));
    const row = await get('cmd-changed');
    assert.equal(row?.status, 'refused');
    assert.equal(row?.message, CHANGED_AFTER);
    assert.deepEqual(ran, []);
  });

  test(`${name}: a second announcement of the same uid with other contents does not replace the first`, async () => {
    const store = make();
    const { q, ran, get } = harness(store);
    const doc = cmd('twice', { command: 'backup', args: { unit: 'KAR-1' } });
    await store.addDeviceCommandOnce(doc);
    hand(q, doc);
    hand(q, { ...doc, args: { unit: 'KAR-9' } });
    await q.take(await store.getDeviceCommands('dev-b'));
    assert.deepEqual(ran, ['twice']);
    assert.equal((await get('twice'))?.status, 'ok');
  });

  test(`${name}: rows in other states are handled as before (interrupted, old, finished kept 30 days)`, async () => {
    const store = make();
    const { q, ran, get } = harness(store);
    await store.addDeviceCommandOnce(cmd('stuck', { status: 'running' }));
    await store.addDeviceCommandOnce(cmd('old', { createdAt: new Date(NOW - EXPIRE_MS - 1).toISOString() }));
    await q.take(await store.getDeviceCommands('dev-b'));
    assert.equal((await get('stuck'))?.status, 'failed');
    assert.match((await get('stuck'))?.message ?? '', /interrupted/);
    assert.equal((await get('old'))?.status, 'expired');
    assert.deepEqual(ran, []);
  });
}

describe('memory provider', () => {
  scenarios('memory', () => createMemoryProvider().devices());
});

const pbBin = findPocketbaseBin();
describe('pocketbase provider', { skip: pbBin ? false : 'no PocketBase binary on this Mac (set KS_TEST_POCKETBASE_BIN); nothing is downloaded' }, () => {
  let server: { provider: DbProvider; stop: () => void } | null = null;
  before(async () => {
    server = await startPocketbase(pbBin!);
  });
  after(() => server?.stop());
  // One shared server: each scenario uses its own uids, and the queue reads this device's rows only.
  scenarios('pocketbase', () => server!.provider.devices());
});

test('the door refuses a command made more than a minute ahead of its clock', () => {
  const doc = cmd('d1', { createdAt: new Date(NOW + FUTURE_MS + 1_000).toISOString() });
  assert.throws(() => checkCommandDoc(doc, 'dev-b', NOW), (e: Error & { code?: string }) => e.code === 'bad_request' && /clock/.test(e.message));
  assert.equal(checkCommandDoc(cmd('d2', { createdAt: new Date(NOW + FUTURE_MS - 1_000).toISOString() }), 'dev-b', NOW).uid, 'd2');
});

test('device-run on this Mac while the daemon is down: the event waits in events.jsonl and is read at start, which announces the command, once', async () => {
  const dir = tmp();
  const store = createMemoryProvider().devices();
  const devices = await knownDevices({ dataDir: dir, self: { deviceId: 'dev-b', defaultName: 'B' } });
  // The daemon last read events.jsonl up to this offset (its checkpoint); then it went down.
  appendDaemonEvent(dir, { kind: 'RefreshCard', unitId: 'KAR-1' });
  const checkpoint = statSync(join(dir, 'events.jsonl')).size;
  const r = await runDeviceCommand(['self', 'ping'], { dataDir: dir, self: { deviceId: 'dev-b' }, devices, store, event: (ev) => appendDaemonEvent(dir, ev) });
  assert.equal(r.code, 0, r.err.join('\n'));
  const posted = (await store.getDeviceCommands('dev-b'))[0];
  // A stranger's row, with an event that names no uid and a malformed line, written meanwhile.
  await store.addDeviceCommandOnce(cmd('planted', { createdAt: new Date(Date.now() - 60_000).toISOString() }));
  // Another event names the stranger's row by its uid but carries no digest (the previous build of this branch wrote those): it announces nothing.
  appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({ kind: 'Commands', ts: 'x' })}\n${JSON.stringify({ kind: 'Commands', uid: 'planted', ts: 'x' })}\n{"kind":"Comm`);
  // The daemon starts: it reads forward from its checkpoint (daemon.ts ingestEvents), announces what the events name, then reads the store.
  const text = readFileSync(join(dir, 'events.jsonl'), 'utf8');
  const { lines } = parseComplete(Buffer.from(text).subarray(checkpoint).toString('utf8'));
  const ran: string[] = [];
  const q = new DeviceCommandQueue(
    store,
    async (d) => (ran.push(d.uid), { status: 'ok', message: 'pong', output: '', exitCode: 0 }),
    (d) => refusal(d, { projectPath: null, worktrees: () => [] }),
    () => {},
  );
  for (const line of lines) {
    const told = daemonEventOf(line);
    if (told?.kind === 'Commands') q.announce(told.uid, told.digest);
  }
  await q.take(await store.getDeviceCommands('dev-b'));
  await q.take(await store.getDeviceCommands('dev-b'));
  assert.deepEqual(ran, [posted.uid], 'the command device-run wrote runs once; the planted row does not');
  const rows = await store.getDeviceCommands('dev-b');
  assert.equal(rows.find((c) => c.uid === 'planted')?.status, 'refused');
  assert.equal(rows.find((c) => c.uid === posted.uid)?.status, 'ok');
});

test('commandDigest: the same command and arguments give the same digest whatever the key order; anything else changes it', () => {
  const a = commandDigest({ command: 'backup', args: { unit: 'KAR-1', dir: '/x' } });
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(commandDigest({ command: 'backup', args: { dir: '/x', unit: 'KAR-1' } }), a);
  assert.equal(commandDigest({ command: 'ping', args: undefined }), commandDigest({ command: 'ping', args: {} }), 'no args and {} are one command');
  assert.equal(commandDigest({ command: 'backup', args: { unit: 'KAR-1', dir: undefined } as never }), commandDigest({ command: 'backup', args: { unit: 'KAR-1' } }));
  assert.notEqual(commandDigest({ command: 'backup', args: { unit: 'KAR-2', dir: '/x' } }), a);
  assert.notEqual(commandDigest({ command: 'ping', args: { unit: 'KAR-1', dir: '/x' } }), a);
  assert.notEqual(commandDigest({ command: 'backup', args: { unit: 'KAR-1' } }), commandDigest({ command: 'backup', args: { unit: null } }));
});

test('the door path: command.post announces the digest of the document it wrote, so an edit after it is refused', async () => {
  const store = createMemoryProvider().devices();
  const ran: string[] = [];
  const q = new DeviceCommandQueue(
    store,
    async (d) => (ran.push(d.uid), { status: 'ok', message: 'pong', output: '', exitCode: 0 }),
    (d) => refusal(d, { projectPath: null, worktrees: () => [] }),
    () => {},
  );
  const ops = buildOps({
    self: () => ({ deviceId: 'dev-b', name: 'B', version: '1.0.0' }),
    isMaster: () => false,
    addCommand: (doc) => store.addDeviceCommandOnce(doc),
    commandPosted: (doc) => q.announce(doc.uid, commandDigest(doc)),
    masterRequest: async () => {},
    personWrite: async () => {},
    personGet: async () => null,
    personExport: async () => [],
    setName: () => {},
    setLabel: () => {},
    devices: () => [],
    cardInUse: () => null,
    releaseCard: async () => {},
  });
  const from = { deviceId: 'dev-a' } as never;
  await ops['command.post'](from, { doc: cmd('door-ok', { command: 'backup', args: { unit: 'KAR-1' }, createdAt: new Date().toISOString() }) as never });
  await ops['command.post'](from, { doc: cmd('door-edited', { command: 'backup', args: { unit: 'KAR-1' }, createdAt: new Date().toISOString() }) as never });
  await store.updateDeviceCommand('door-edited', { args: { unit: 'KAR-2' } });
  await q.take(await store.getDeviceCommands('dev-b'));
  const rows = await store.getDeviceCommands('dev-b');
  assert.equal(rows.find((c) => c.uid === 'door-ok')?.status, 'ok');
  assert.equal(rows.find((c) => c.uid === 'door-edited')?.message, CHANGED_AFTER);
  assert.deepEqual(ran, ['door-ok']);
});

test('the event path: an event with a uid and no digest announces nothing; one with the digest runs the command unless its row was edited meanwhile', async () => {
  const dir = tmp();
  const store = createMemoryProvider().devices();
  const devices = await knownDevices({ dataDir: dir, self: { deviceId: 'dev-b', defaultName: 'B' } });
  const mk = (): { q: DeviceCommandQueue; ran: string[] } => {
    const ran: string[] = [];
    const q = new DeviceCommandQueue(
      store,
      async (d) => (ran.push(d.uid), { status: 'ok', message: 'ok', output: '', exitCode: 0 }),
      (d) => refusal(d, { projectPath: null, worktrees: () => [] }),
      () => {},
    );
    return { q, ran };
  };
  const readEvents = (q: DeviceCommandQueue, from: number): void => {
    const text = readFileSync(join(dir, 'events.jsonl'), 'utf8');
    for (const line of parseComplete(Buffer.from(text).subarray(from).toString('utf8')).lines) {
      const told = daemonEventOf(line);
      if (told?.kind === 'Commands') q.announce(told.uid, told.digest);
    }
  };
  const known = new Set<string>();
  const run = async (): Promise<DeviceCommandDoc> => {
    const r = await runDeviceCommand(['self', 'backup', 'KAR-1'], { dataDir: dir, self: { deviceId: 'dev-b' }, devices, store, event: (ev) => appendDaemonEvent(dir, ev) });
    assert.equal(r.code, 0, r.err.join('\n'));
    // The row this call made: the one not seen before (two rows made in one millisecond have no fixed order).
    const fresh = (await store.getDeviceCommands('dev-b')).filter((c) => !known.has(c.uid));
    assert.equal(fresh.length, 1);
    known.add(fresh[0].uid);
    return fresh[0];
  };
  const size = (): number => {
    try {
      return statSync(join(dir, 'events.jsonl')).size;
    } catch {
      return 0;
    }
  };
  // Unchanged: runs, once.
  let from = size();
  const good = await run();
  const one = mk();
  readEvents(one.q, from);
  await one.q.take(await store.getDeviceCommands('dev-b'));
  await one.q.take(await store.getDeviceCommands('dev-b'));
  assert.deepEqual(one.ran, [good.uid]);
  // Edited after the event: refused.
  from = size();
  const edited = await run();
  await store.updateDeviceCommand(edited.uid, { args: { unit: 'KAR-2' } });
  const two = mk();
  readEvents(two.q, from);
  await two.q.take(await store.getDeviceCommands('dev-b'));
  assert.deepEqual(two.ran, []);
  assert.equal((await store.getDeviceCommands('dev-b')).find((c) => c.uid === edited.uid)?.message, CHANGED_AFTER);
  // The event without a digest: nothing announced (the row is old enough to be refused as not handed over).
  const bare = cmd('bare', { command: 'backup', args: { unit: 'KAR-1' }, createdAt: new Date(Date.now() - 60_000).toISOString() });
  await store.addDeviceCommandOnce(bare);
  appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({ kind: 'Commands', uid: 'bare', ts: 'x' })}\n`);
  const three = mk();
  readEvents(three.q, 0);
  await three.q.take(await store.getDeviceCommands('dev-b'));
  assert.deepEqual(three.ran, [], 'the earlier rows are finished; the bare one is not announced');
  assert.equal((await store.getDeviceCommands('dev-b')).find((c) => c.uid === 'bare')?.message, NOT_HANDED);
});
