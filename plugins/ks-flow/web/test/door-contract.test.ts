// The board's callers against the daemon's REAL op table behind a REAL door:
// `buildOps` (src/lib/peer/ops.ts) in a PeerNet, loaded by path at run time
// (the board's type check never follows it into src/), and the board's own
// lib/peerCalls.ts, lib/masterFiles.ts and lib/devicesdb.ts calling it over
// HTTP on 127.0.0.1. The other tests answer with a fake door: a fake answers
// what its author believes the daemon answers (person.get once answered a bare
// document there and { doc } here, and the board's archive and due-time
// changes did nothing on a Mac that is not the master). This one cannot drift.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDevicesChanges } from '@/lib/devicesdb';
import { writeRemoteRequest } from '@/lib/masterFiles';
import { callPeer, peerErrorAnswer, personGet, personWrite } from '@/lib/peerCalls';
import { PeerError, listQueue, outboxDir } from '@/lib/peers';
import type { DeviceDoc } from '@/lib/types';
import { stampChanged } from '@/lib/personRows';
import { contentOf, daemonPeerModule, tempDataDir, writeJson, writeLinks, writePeer } from './helpers';

const NOW = Date.parse('2026-11-29T12:00:00.000Z');

/** The master device: a PeerNet with the real op table over in-memory stand-ins for its store. */
async function master(dir: string, o: { isMaster?: boolean } = {}) {
  const { PeerNet } = await daemonPeerModule('net');
  const { buildOps, READ_ONLY_OPS } = await daemonPeerModule('ops');
  const docs = new Map<string, Record<string, unknown>>();
  const seen = { requests: [] as Record<string, unknown>[], names: [] as (string | null)[], labels: [] as (string | null)[], commands: [] as Record<string, unknown>[], released: [] as string[] };
  const holder: { net?: { port: number; stop(): Promise<void>; start(): Promise<void> } } = {};
  const net = new PeerNet({
    dataDir: dir,
    self: () => ({ deviceId: 'M', name: 'Master Mac', version: '1.0.0', schemaVersion: 2 }),
    ops: buildOps({
      self: () => ({ deviceId: 'M', name: 'Master Mac', version: '1.0.0' }),
      isMaster: () => o.isMaster ?? true,
      addCommand: async (doc: Record<string, unknown>) => (seen.commands.push(doc), true),
      commandPosted: () => {},
      masterRequest: async (req: Record<string, unknown>) => (seen.requests.push(req), { handled: true }),
      // As personAccess: a delete's doc is the tombstone, written like any row; a reader never sees a tombstone.
      personWrite: async (coll: string, _op: string, id: string, doc: Record<string, unknown> | null) => {
        docs.set(`${coll}/${id}`, { ...(doc as Record<string, unknown>), uid: id });
      },
      personGet: async (coll: string, id: string) => {
        const d = docs.get(`${coll}/${id}`);
        return d && !d.deletedAt ? d : null;
      },
      personRaw: async (coll: string, id: string) => docs.get(`${coll}/${id}`) ?? null,
      setName: (n: string | null) => void seen.names.push(n),
      setLabel: (l: string | null) => void seen.labels.push(l),
      devices: () => [],
      cardInUse: () => null,
      releaseCard: async (id: string) => void seen.released.push(id),
    }),
    readOnlyOps: READ_ONLY_OPS,
    address: () => `http://127.0.0.1:${holder.net?.port}`,
    doorPort: 0,
    pollMs: 0,
    log: () => {},
  });
  holder.net = net;
  await net.start();
  // The board is linked here: the token the board presents is the one this device gave it.
  writeLinks(dir, [{ deviceId: 'A', address: 'http://127.0.0.1:1' }]);
  return { net, docs, seen, address: `http://127.0.0.1:${net.port}` };
}

test('the board’s callers against the daemon’s real op table behind a real door', async () => {
  const m = tempDataDir();
  const b = tempDataDir();
  const prevData = process.env.KS_FLOW_DATA;
  const prevId = process.env.KS_DEVICE_ID;
  process.env.KS_FLOW_DATA = b.dir;
  process.env.KS_DEVICE_ID = 'A';
  const door = await master(m.dir);
  try {
    // The board's side: the master's address and the token it gave this board (writeLinks' `in-A`), this device's data format.
    writeLinks(b.dir, [{ deviceId: 'M', name: 'Master Mac', address: door.address, tokenOut: 'in-A' }]);
    writeJson(`${b.dir}/version-status.json`, { schemaVersion: 2, version: '1.0.0' });

    // ping: { version, name }.
    const ping = await callPeer(b.dir, 'A', 'M', 'ping', {});
    assert.deepEqual(ping, { queued: false, result: { version: '1.0.0', name: 'Master Mac' } });

    // person.write then person.get: the document comes back unwrapped, null when there is none.
    // The writer's `updatedAt` is kept as the writer set it; one without (an older Mac) is stamped by the master when it applies the write.
    const reminder = { uid: 'r1', kind: 'custom', createdAt: '2026-11-29T09:00:00.000Z', updatedAt: '2026-11-29T09:30:00.000Z', text: 'call back' };
    assert.deepEqual(await personWrite(b.dir, 'A', 'M', { coll: 'reminders', op: 'set', id: 'r1', doc: reminder }), { queued: false, result: { ok: true, applied: true } });
    // The master keeps each field's time (`fieldAt`, here the writer's updatedAt for every field).
    assert.deepEqual(contentOf(await personGet(b.dir, 'A', 'M', 'reminders', 'r1')), reminder);
    const { updatedAt: _none, ...older } = reminder;
    await personWrite(b.dir, 'A', 'M', { coll: 'reminders', op: 'set', id: 'r1', doc: older });
    const stamped = (await personGet(b.dir, 'A', 'M', 'reminders', 'r1')) as { updatedAt?: string; text: string };
    assert.equal(stamped.text, 'call back');
    assert.ok(Date.now() - Date.parse(String(stamped.updatedAt)) < 60_000, 'stamped by the master at apply time');
    assert.equal(await personGet(b.dir, 'A', 'M', 'reminders', 'nope'), null);
    const item = { uid: 'i1', status: 'open', key: 'slack:C1:1', dueAt: '2026-11-30T09:00:00.000Z', updatedAt: '2026-11-29T09:00:00.000Z' };
    await personWrite(b.dir, 'A', 'M', { coll: 'briefingItems', op: 'set', id: 'i1', doc: item });
    assert.deepEqual(contentOf(await personGet(b.dir, 'A', 'M', 'briefingItems', 'i1')), item);
    // A moved due time: the field it changed gets the change's time.
    const got = (await personGet(b.dir, 'A', 'M', 'briefingItems', 'i1')) as Record<string, unknown>;
    const moved = stampChanged(got, { ...got, dueAt: '2026-12-01T09:00:00.000Z' }, '2026-11-29T10:00:00.000Z');
    await personWrite(b.dir, 'A', 'M', { coll: 'briefingItems', op: 'set', id: 'i1', doc: moved });
    assert.equal(((await personGet(b.dir, 'A', 'M', 'briefingItems', 'i1')) as { dueAt: string }).dueAt, '2026-12-01T09:00:00.000Z');
    // A change of that field older than the master's copy is dropped (the answer is still ok).
    assert.deepEqual(await personWrite(b.dir, 'A', 'M', { coll: 'briefingItems', op: 'set', id: 'i1', doc: stampChanged(got, { ...got, dueAt: '2026-11-01T09:00:00.000Z' }, '2026-11-29T09:30:00.000Z') }), { queued: false, result: { ok: true, applied: false, reason: 'older' } });
    assert.equal(((await personGet(b.dir, 'A', 'M', 'briefingItems', 'i1')) as { dueAt: string }).dueAt, '2026-12-01T09:00:00.000Z');
    // A patch (a note edit, an archive, a pushed due time): only the changed fields travel and the master keeps the rest of the row; one older than its copy is dropped with the reason.
    const note = { uid: 'n1', kind: 'note', createdAt: '2026-11-29T09:00:00.000Z', updatedAt: '2026-11-29T09:30:00.000Z', text: 'a note', dueAt: '2026-12-02T09:00:00.000Z' };
    await personWrite(b.dir, 'A', 'M', { coll: 'reminders', op: 'set', id: 'n1', doc: note });
    assert.deepEqual(await personWrite(b.dir, 'A', 'M', { coll: 'reminders', op: 'patch', id: 'n1', doc: { done: true, updatedAt: '2026-11-29T10:00:00.000Z' } }), { queued: false, result: { ok: true, applied: true } });
    assert.deepEqual(await personWrite(b.dir, 'A', 'M', { coll: 'reminders', op: 'patch', id: 'n1', doc: { dueAt: null, updatedAt: '2026-11-29T10:30:00.000Z' } }), { queued: false, result: { ok: true, applied: true } });
    const patched = (await personGet(b.dir, 'A', 'M', 'reminders', 'n1')) as Record<string, unknown>;
    assert.deepEqual(contentOf(patched), { uid: 'n1', kind: 'note', createdAt: '2026-11-29T09:00:00.000Z', updatedAt: '2026-11-29T10:30:00.000Z', text: 'a note', done: true });
    assert.deepEqual(await personWrite(b.dir, 'A', 'M', { coll: 'reminders', op: 'patch', id: 'n1', doc: { text: 'stale', updatedAt: '2026-11-29T08:00:00.000Z' } }), { queued: false, result: { ok: true, applied: false, reason: 'older' } });
    // A patch of a row the master does not hold is stored there, hidden, and says so (section 37, item 5).
    assert.deepEqual(await personWrite(b.dir, 'A', 'M', { coll: 'reminders', op: 'patch', id: 'ghost', doc: { text: 'x', updatedAt: '2026-11-29T11:00:00.000Z' } }), { queued: false, result: { ok: true, applied: true, hidden: true } });
    assert.equal(await personGet(b.dir, 'A', 'M', 'reminders', 'ghost'), null);
    // An archive patch carries only the archive's fields: the item's other fields stay as the master has them.
    await personWrite(b.dir, 'A', 'M', { coll: 'briefingItems', op: 'patch', id: 'i1', doc: { status: 'archived', archivedAt: '2026-11-29T11:00:00.000Z', resolution: 'done', archiveNote: null, updatedAt: '2026-11-29T11:00:00.000Z' } });
    const archivedItem = (await personGet(b.dir, 'A', 'M', 'briefingItems', 'i1')) as Record<string, unknown>;
    assert.deepEqual([archivedItem.status, archivedItem.dueAt, archivedItem.key], ['archived', '2026-12-01T09:00:00.000Z', 'slack:C1:1']);
    // A delete carries its time; the master keeps a tombstone with it, and person.get answers null.
    const deletedAt = new Date().toISOString();
    await personWrite(b.dir, 'A', 'M', { coll: 'reminders', op: 'delete', id: 'r1', updatedAt: deletedAt });
    assert.equal(await personGet(b.dir, 'A', 'M', 'reminders', 'r1'), null);
    const tomb = door.docs.get('reminders/r1') as Record<string, unknown>;
    assert.deepEqual([tomb.kind, tomb.createdAt, tomb.updatedAt, tomb.deletedAt, tomb.text], ['custom', '2026-11-29T09:00:00.000Z', deletedAt, deletedAt, undefined]);

    // A refusal of the real op reaches the board as a PeerError with its code, in plain words.
    await assert.rejects(
      personWrite(b.dir, 'A', 'M', { coll: 'briefingItems', op: 'delete', id: 'i1' }),
      (e: unknown) => e instanceof PeerError && e.code === 'bad_request' && peerErrorAnswer(e, 'Master Mac').status === 400,
    );
    assert.deepEqual(listQueue(outboxDir(b.dir), 'M'), []);

    // master.request: the master's handler gets it, with the caller as `from`.
    const sent = await writeRemoteRequest({ local: false, masterDeviceId: 'M', self: 'A', device: null }, 'button', NOW);
    assert.equal(sent.queued, false);
    assert.equal(door.seen.requests.length, 1);
    assert.equal(door.seen.requests[0].uid, sent.doc.uid);
    assert.equal(door.seen.requests[0].from, 'A');
    assert.equal(door.seen.requests[0].trigger, 'button');

    // device.rename and device.label, through Settings → Devices' own caller.
    writePeer(b.dir, 'M', { name: 'Master Mac', online: true, seenAt: new Date(NOW - 1000).toISOString(), topics: { device: { M: { deviceId: 'M', defaultName: 'Master Mac', label: 'M' } } } });
    const own = { deviceId: 'A', defaultName: 'Air', label: 'A', worktreePaths: [] } as unknown as DeviceDoc;
    await applyDevicesChanges(
      [
        { action: 'rename', deviceId: 'M', name: '  Desk ' },
        { action: 'label', deviceId: 'M', label: 'd' },
      ],
      { dataDir: b.dir, self: 'A', ownDevice: async () => own, mergeOwn: async () => {}, now: () => NOW },
    );
    assert.deepEqual(door.seen.names, ['Desk']);
    assert.deepEqual(door.seen.labels, ['D']);

    // The ops a board does not call but a CLI does answer in their documented shapes too.
    const released = await callPeer(b.dir, 'A', 'M', 'card.release', { unitId: 'KAR-1' });
    assert.deepEqual(released.result, { released: true });
    assert.deepEqual(door.seen.released, ['KAR-1']);
    const posted = await callPeer(b.dir, 'A', 'M', 'command.post', {
      doc: { uid: 'c1', to: 'M', from: { deviceId: 'A', by: 'board' }, command: 'ping', args: {}, createdAt: new Date(NOW).toISOString(), status: 'queued' },
    });
    assert.deepEqual(posted.result, { uid: 'c1', added: true });
    assert.equal((door.seen.commands[0].from as { deviceId: string }).deviceId, 'A');
  } finally {
    await door.net.stop();
    if (prevData === undefined) delete process.env.KS_FLOW_DATA;
    else process.env.KS_FLOW_DATA = prevData;
    if (prevId === undefined) delete process.env.KS_DEVICE_ID;
    else process.env.KS_DEVICE_ID = prevId;
    m.done();
    b.done();
  }
});

test('a board with no data format known yet is refused a change by the real door, and a read is not', async () => {
  const m = tempDataDir();
  const b = tempDataDir();
  const door = await master(m.dir);
  try {
    writeLinks(b.dir, [{ deviceId: 'M', address: door.address, tokenOut: 'in-A' }]);
    // No version-status.json: no x-ks-schema header, and the door has seen neither hello nor device record of this caller.
    await assert.rejects(
      personWrite(b.dir, 'A', 'M', { coll: 'reminders', op: 'delete', id: 'r1' }),
      (e: unknown) => e instanceof PeerError && e.code === 'needs_update' && /not known here yet/.test(e.message),
    );
    assert.deepEqual((await callPeer(b.dir, 'A', 'M', 'ping', {})).result, { version: '1.0.0', name: 'Master Mac' });
    assert.equal(await personGet(b.dir, 'A', 'M', 'reminders', 'r1'), null);
  } finally {
    await door.net.stop();
    m.done();
    b.done();
  }
});

test('a note for a device that says it is not the master is queued, never an error (queued: true)', async () => {
  const m = tempDataDir();
  const b = tempDataDir();
  const door = await master(m.dir, { isMaster: false });
  try {
    writeLinks(b.dir, [{ deviceId: 'M', address: door.address, tokenOut: 'in-A' }]);
    writeJson(`${b.dir}/version-status.json`, { schemaVersion: 2, version: '1.0.0' });
    const reminder = { uid: 'r1', kind: 'note', createdAt: '2026-11-29T09:00:00.000Z', text: 'kept' };
    // The door answers not_master: the board's call waits in the queue for that device and says so.
    assert.deepEqual(await personWrite(b.dir, 'A', 'M', { coll: 'reminders', op: 'set', id: 'r1', doc: reminder }), { queued: true });
    assert.deepEqual(await personWrite(b.dir, 'A', 'M', { coll: 'reminders', op: 'delete', id: 'r2' }), { queued: true });
    assert.deepEqual(listQueue(outboxDir(b.dir), 'M').map((q) => [q.op, q.args.id]), [['person.write', 'r1'], ['person.write', 'r2']]);
    assert.equal(door.docs.size, 0);
    // Other ops keep their refusal: a call that does not wait (a master request) to a device that is not the master is an error.
    await assert.rejects(
      callPeer(b.dir, 'A', 'M', 'master.request', { uid: 'm1', trigger: 'button', createdAt: new Date(NOW).toISOString() }),
      (e: unknown) => e instanceof PeerError && e.code === 'not_master',
    );
  } finally {
    await door.net.stop();
    m.done();
    b.done();
  }
});
