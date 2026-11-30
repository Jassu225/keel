// The routes' branch "master (or the device) elsewhere", against a fake door:
// a call delivered, one refused, and one for a device that is away (queued
// when it may wait, refused when it may not). lib/peerCalls.ts is what the
// reminder, note, pause and Briefing routes call through lib/serverdb.ts;
// lib/devicesdb.ts is /api/devices; lib/masterFiles.ts writeRemoteRequest is
// /api/briefing/request.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { applyDevicesChanges, DevicesError, type DevicesDeps } from '@/lib/devicesdb';
import { callPeer, droppedFor, peerErrorAnswer, personGet, personWrite, writeFailure } from '@/lib/peerCalls';
import { PeerError, isAway, listQueue, outboxDir } from '@/lib/peers';
import type { DeviceDoc } from '@/lib/types';
import { contentOf, deadAddress, fakeDoor, tempDataDir, writeJson, writeLinks, writePeer } from './helpers';

const NOW = Date.parse('2026-11-29T12:00:00.000Z');

test('person.write delivered: the door gets the token, this device’s id, no Origin, and the whole doc', async () => {
  const t = tempDataDir();
  const door = await fakeDoor(() => ({ body: { ok: true, result: null } }));
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address, tokenOut: 'tok-b' }]);
    const r = await personWrite(t.dir, 'A', 'B', { coll: 'reminders', op: 'set', id: 'r1', doc: { uid: 'r1', text: 'hi' } });
    assert.deepEqual(r, { queued: false, result: null });
    assert.equal(door.calls.length, 1);
    const c = door.calls[0];
    assert.equal(c.op, 'person.write');
    assert.deepEqual(c.args, { coll: 'reminders', op: 'set', id: 'r1', doc: { uid: 'r1', text: 'hi' } });
    assert.equal(c.authorization, 'Bearer tok-b');
    assert.equal(c.device, 'A');
    assert.equal(c.origin, undefined);
    assert.deepEqual(listQueue(outboxDir(t.dir), 'B'), []);
  } finally {
    await door.close();
    t.done();
  }
});

test('person.write refused (not_master): queued, never an error; the call waits for that device', async () => {
  const t = tempDataDir();
  const door = await fakeDoor(() => ({ status: 409, body: { ok: false, error: { code: 'not_master', message: 'not the master' } } }));
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address }]);
    assert.deepEqual(await personWrite(t.dir, 'A', 'B', { coll: 'reminders', op: 'delete', id: 'r1' }), { queued: true });
    assert.deepEqual(listQueue(outboxDir(t.dir), 'B').map((q) => [q.op, q.args.id]), [['person.write', 'r1']]);
    const f = writeFailure(new PeerError('not_master', 'x', 409), 'write failed');
    assert.equal(f.status, 409);
    assert.match(f.error, /not the master device/);
    assert.equal(peerErrorAnswer(new PeerError('unknown_op', 'x', 404), 'Mini').error, 'Mini runs an older ks-flow. Update it there (ks-flow update).');
  } finally {
    await door.close();
    t.done();
  }
});

test('person.write while the master is away: queued in the daemon’s format, and the next write queues behind it', async () => {
  const t = tempDataDir();
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: await deadAddress() }]);
    const r = await personWrite(t.dir, 'A', 'B', { coll: 'briefingItems', op: 'set', id: 'i1', doc: { uid: 'i1', status: 'archived' } }, { timeoutMs: 2_000 });
    assert.deepEqual(r, { queued: true });
    const q = listQueue(outboxDir(t.dir), 'B');
    assert.equal(q.length, 1);
    assert.equal(q[0].op, 'person.write');
    assert.deepEqual(q[0].args, { coll: 'briefingItems', op: 'set', id: 'i1', doc: { uid: 'i1', status: 'archived' } });
    assert.equal(q[0].expiresAt, null);

    // The master is back, but a call still waits: the new one goes behind it, not past it.
    const door = await fakeDoor(() => ({ body: { ok: true, result: null } }));
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address }]);
    try {
      const r2 = await personWrite(t.dir, 'A', 'B', { coll: 'reminders', op: 'delete', id: 'r9' });
      assert.deepEqual(r2, { queued: true });
      assert.equal(door.calls.length, 0);
      assert.deepEqual(listQueue(outboxDir(t.dir), 'B').map((e) => e.args.id), ['i1', 'r9']);
    } finally {
      await door.close();
    }
  } finally {
    t.done();
  }
});

test('person.write while the master takes the notes over (503 busy): queued and answered queued: true, not an error; nothing is lost', async () => {
  const t = tempDataDir();
  const door = await fakeDoor(() => ({ status: 503, body: { ok: false, error: { code: 'busy', message: 'this Mac is taking over the notes and Briefing; the change waits and is sent again' } } }));
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address }]);
    const r = await personWrite(t.dir, 'A', 'B', { coll: 'reminders', op: 'set', id: 'r1', doc: { uid: 'r1', kind: 'note', createdAt: 'x', text: 'edited on A' } });
    assert.deepEqual(r, { queued: true });
    assert.equal(door.calls.length, 1, 'the door was asked once');
    const q = listQueue(outboxDir(t.dir), 'B');
    assert.equal(q.length, 1);
    assert.equal(q[0].op, 'person.write');
    assert.equal(q[0].args.id, 'r1');
    assert.equal(q[0].expiresAt, null);
    // The next write queues behind it, without a call: order is kept.
    const r2 = await personWrite(t.dir, 'A', 'B', { coll: 'reminders', op: 'delete', id: 'r2' });
    assert.deepEqual(r2, { queued: true });
    assert.equal(door.calls.length, 1);
    assert.deepEqual(listQueue(outboxDir(t.dir), 'B').map((e) => e.args.id), ['r1', 'r2']);
    // Only a 503 busy counts as away: the same code with another status is a refusal, and a call that may not wait is refused.
    assert.equal(isAway(new PeerError('busy', 'x', 503)), true);
    assert.equal(isAway(new PeerError('busy', 'x', 409)), false);
    assert.equal(peerErrorAnswer(new PeerError('busy', 'x', 503), 'Mini').status, 409);
    assert.match(peerErrorAnswer(new PeerError('busy', 'x', 503), 'Mini').error, /taking over the notes and Briefing/);
  } finally {
    await door.close();
    t.done();
  }
});

test('person.get against a door that answers busy reads the last copy and queues nothing (a read is never queued)', async () => {
  const t = tempDataDir();
  const door = await fakeDoor(() => ({ status: 503, body: { ok: false, error: { code: 'busy', message: 'busy' } } }));
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address }]);
    // personGet calls without queue: busy counts as away, so it answers from the master's last copy.
    assert.equal(await personGet(t.dir, 'A', 'B', 'reminders', 'r1'), null);
    assert.deepEqual(listQueue(outboxDir(t.dir), 'B'), []);
  } finally {
    await door.close();
    t.done();
  }
});

test('person.get: the master’s answer; while it is away, its last copy with the waiting writes', async () => {
  const t = tempDataDir();
  const door = await fakeDoor((c) => ({ body: { ok: true, result: { doc: c.args.id === 'i1' ? { uid: 'i1', status: 'open', from: 'door' } : null } } }));
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address }]);
    assert.deepEqual(await personGet(t.dir, 'A', 'B', 'briefingItems', 'i1'), { uid: 'i1', status: 'open', from: 'door' });
    assert.equal(await personGet(t.dir, 'A', 'B', 'briefingItems', 'nope'), null);
  } finally {
    await door.close();
  }
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: await deadAddress() }]);
    writePeer(t.dir, 'B', { topics: { briefingItems: { i1: { uid: 'i1', status: 'open', from: 'mirror' } } } });
    assert.deepEqual(await personGet(t.dir, 'A', 'B', 'briefingItems', 'i1', { timeoutMs: 2_000 }), { uid: 'i1', status: 'open', from: 'mirror' });
    await personWrite(t.dir, 'A', 'B', { coll: 'briefingItems', op: 'set', id: 'i1', doc: { uid: 'i1', status: 'open', dueAt: 'later' } }, { timeoutMs: 2_000 });
    // A waiting write is newer than anything the master could answer: laid over the copy field by field (the copy has no times: every field of the set wins).
    // A set is a whole row (section 36, L3): the copy's field the set does not hold is removed at the set's time.
    assert.deepEqual(contentOf(await personGet(t.dir, 'A', 'B', 'briefingItems', 'i1'), true), { uid: 'i1', status: 'open', dueAt: 'later' });
  } finally {
    t.done();
  }
});

test('person.get unwraps the master’s { doc } answer: the document, or null when it has none', async () => {
  const t = tempDataDir();
  const door = await fakeDoor((c) => ({ body: { ok: true, result: { doc: c.args.id === 'i1' ? { uid: 'i1', status: 'open' } : null } } }));
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address }]);
    assert.deepEqual(await personGet(t.dir, 'A', 'B', 'briefingItems', 'i1'), { uid: 'i1', status: 'open' });
    assert.equal(await personGet(t.dir, 'A', 'B', 'briefingItems', 'none'), null);
  } finally {
    await door.close();
    t.done();
  }
});

test('every call carries x-ks-schema from the daemon’s version-status.json, and none before the daemon has said', async () => {
  const t = tempDataDir();
  const door = await fakeDoor(() => ({ body: { ok: true, result: null } }));
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address }]);
    await callPeer(t.dir, 'A', 'B', 'ping', {});
    writeJson(join(t.dir, 'version-status.json'), { schemaVersion: 2, version: '0.10.0' });
    await callPeer(t.dir, 'A', 'B', 'ping', {});
    assert.deepEqual(door.calls.map((c) => c.schema), [undefined, '2']);
  } finally {
    await door.close();
    t.done();
  }
});

test('a door that redirects is a failure (code failed), not "away": nothing is queued and the redirect is not followed', async () => {
  const t = tempDataDir();
  let followed = 0;
  const target = await fakeDoor(() => {
    followed++;
    return { body: { ok: true, result: null } };
  });
  const redirecting = await new Promise<{ address: string; close: () => Promise<void> }>((resolve) => {
    const server = createServer((_req, res) => res.writeHead(307, { location: `${target.address}/door/v1/call` }).end());
    server.listen(0, '127.0.0.1', () =>
      resolve({
        address: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      }),
    );
  });
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: redirecting.address }]);
    await assert.rejects(
      personWrite(t.dir, 'A', 'B', { coll: 'reminders', op: 'delete', id: 'r1' }),
      (e: unknown) => e instanceof PeerError && e.code === 'failed' && /redirect/.test(e.message),
    );
    assert.deepEqual(listQueue(outboxDir(t.dir), 'B'), [], 'a redirect is no reason to wait');
    assert.equal(followed, 0);
  } finally {
    await redirecting.close();
    await target.close();
    t.done();
  }
});

test('a call to a device that is not linked is refused with how to link', async () => {
  const t = tempDataDir();
  try {
    await assert.rejects(callPeer(t.dir, 'A', 'B', 'ping', {}), (e: unknown) => e instanceof PeerError && e.code === 'not_linked' && /ks-flow link --offer/.test(e.message));
  } finally {
    t.done();
  }
});

test('a person-level call to a master that is not linked ends with the sentence that says what to do; any other call keeps its own', async () => {
  const t = tempDataDir();
  const hint = 'Choose this Mac as the master in Settings → Devices, or link the two Macs (ks-flow link --offer).';
  try {
    for (const run of [
      () => personWrite(t.dir, 'A', 'gone', { coll: 'reminders', op: 'delete', id: 'r1' }),
      () => personGet(t.dir, 'A', 'gone', 'briefingItems', 'i1'),
    ]) {
      await assert.rejects(run(), (e: unknown) => e instanceof PeerError && e.code === 'not_linked' && e.message.endsWith(hint) && /the master device/.test(e.message));
    }
    const f = writeFailure(await personWrite(t.dir, 'A', 'gone', { coll: 'reminders', op: 'delete', id: 'r1' }).catch((e) => e), 'write failed');
    assert.equal(f.status, 409);
    assert.ok(f.error.endsWith(hint));
    await assert.rejects(callPeer(t.dir, 'A', 'gone', 'ping', {}), (e: unknown) => e instanceof PeerError && /ks-flow link --offer on one Mac/.test(e.message) && !e.message.includes('master'));
  } finally {
    t.done();
  }
});

test('master.request: delivered, or queued with a 15-minute expiry while the master device is away', async () => {
  const t = tempDataDir();
  const prev = process.env.KS_FLOW_DATA;
  const prevId = process.env.KS_DEVICE_ID;
  process.env.KS_FLOW_DATA = t.dir;
  process.env.KS_DEVICE_ID = 'A';
  try {
    const { writeRemoteRequest } = await import('@/lib/masterFiles');
    const target = { local: false as const, masterDeviceId: 'B', self: 'A', device: null };
    const door = await fakeDoor(() => ({ body: { ok: true, result: null } }));
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address }]);
    try {
      const r = await writeRemoteRequest(target, 'button', NOW);
      assert.equal(r.queued, false);
      assert.equal(door.calls[0].op, 'master.request');
      assert.deepEqual(Object.keys(door.calls[0].args).sort(), ['createdAt', 'from', 'trigger', 'uid']);
      assert.equal(door.calls[0].args.trigger, 'button');
      assert.equal(door.calls[0].args.from, 'A');
    } finally {
      await door.close();
    }
    writeLinks(t.dir, [{ deviceId: 'B', address: await deadAddress() }]);
    const r = await writeRemoteRequest(target, 'restart', NOW);
    assert.equal(r.queued, true);
    const q = listQueue(outboxDir(t.dir), 'B');
    assert.equal(q[0].op, 'master.request');
    assert.equal(q[0].expiresAt, new Date(NOW + 15 * 60_000).toISOString());
  } finally {
    if (prev === undefined) delete process.env.KS_FLOW_DATA;
    else process.env.KS_FLOW_DATA = prev;
    if (prevId === undefined) delete process.env.KS_DEVICE_ID;
    else process.env.KS_DEVICE_ID = prevId;
    t.done();
  }
});

// ── /api/devices ──────────────────────────────────────────────────────────────

function deps(dir: string, own: DeviceDoc | null, merged: Array<Record<string, unknown>>, extra: Partial<DevicesDeps> = {}): DevicesDeps {
  return {
    dataDir: dir,
    self: 'A',
    ownDevice: async () => own,
    mergeOwn: async (p) => void merged.push(p),
    now: () => NOW,
    ...extra,
  };
}

const selfDoc = { deviceId: 'A', defaultName: 'Air', label: 'A', worktreePaths: [] } as unknown as DeviceDoc;

test('devices: this device’s name goes to its own record; another’s is a device.rename call; the master is board-settings.json', async () => {
  const t = tempDataDir();
  const door = await fakeDoor(() => ({ body: { ok: true, result: null } }));
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address }]);
    writePeer(t.dir, 'B', { online: true, seenAt: new Date(NOW - 1000).toISOString(), topics: { device: { B: { deviceId: 'B', defaultName: 'Mini', label: 'B' } } } });
    const merged: Array<Record<string, unknown>> = [];
    await applyDevicesChanges(
      [
        { action: 'rename', deviceId: 'A', name: '  Laptop ' },
        { action: 'rename', deviceId: 'B', name: 'Desk' },
        { action: 'label', deviceId: 'B', label: 'c' },
        { action: 'master', deviceId: 'B' },
      ],
      deps(t.dir, selfDoc, merged),
    );
    assert.deepEqual(merged, [{ name: 'Laptop' }]);
    assert.deepEqual(door.calls.map((c) => [c.op, c.args]), [
      ['device.rename', { name: 'Desk' }],
      ['device.label', { label: 'C' }],
    ]);
    const s = JSON.parse(readFileSync(join(t.dir, 'board-settings.json'), 'utf8'));
    assert.deepEqual(s, { masterDeviceId: 'B', masterAt: new Date(NOW).toISOString() });
  } finally {
    await door.close();
    t.done();
  }
});

test('devices: renaming a device that is away is refused (409), and so is a label another device holds', async () => {
  const t = tempDataDir();
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: await deadAddress() }]);
    writePeer(t.dir, 'B', { seenAt: new Date(NOW - 3_600_000).toISOString(), topics: { device: { B: { deviceId: 'B', defaultName: 'Mini', label: 'B' } } } });
    await assert.rejects(
      applyDevicesChanges([{ action: 'rename', deviceId: 'B', name: 'x' }], deps(t.dir, selfDoc, [])),
      (e: unknown) => e instanceof DevicesError && e.status === 409 && /away/.test(e.message),
    );
    await assert.rejects(
      applyDevicesChanges([{ action: 'label', deviceId: 'A', label: 'B' }], deps(t.dir, selfDoc, [])),
      (e: unknown) => e instanceof DevicesError && e.status === 409 && /taken/.test(e.message),
    );
    // Not linked: no call is tried.
    writePeer(t.dir, 'C', { forgotten: true });
    await assert.rejects(
      applyDevicesChanges([{ action: 'rename', deviceId: 'C', name: 'x' }], deps(t.dir, selfDoc, [])),
      (e: unknown) => e instanceof DevicesError && e.status === 409 && /not linked/.test(e.message),
    );
  } finally {
    t.done();
  }
});

test('devices: forget writes an unlink request with forget, and waits for the daemon’s answer', async () => {
  const t = tempDataDir();
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: 'http://b' }]);
    writePeer(t.dir, 'B', { topics: { device: { B: { deviceId: 'B', defaultName: 'Mini' } } } });
    writeJson(join(t.dir, 'board-settings.json'), { masterDeviceId: 'A' });
    // A stand-in for the daemon: answers the request it finds (the board deletes the answer once it has read it).
    let seen: Record<string, unknown> = {};
    const daemon = setInterval(() => {
      const f = join(t.dir, 'link-request.json');
      if (!existsSync(f)) return;
      const req = JSON.parse(readFileSync(f, 'utf8'));
      seen = req;
      writeFileSync(join(t.dir, 'link-result.json'), JSON.stringify({ id: req.id, ok: true, link: { deviceId: req.deviceId, name: '' } }));
    }, 20);
    try {
      await applyDevicesChanges([{ action: 'forget', deviceId: 'B', forgotten: true }], deps(t.dir, selfDoc, []));
    } finally {
      clearInterval(daemon);
    }
    assert.equal(seen.kind, 'unlink');
    assert.equal(seen.deviceId, 'B');
    assert.equal(seen.forget, true);
    assert.equal(seen.v, 1);
    assert.equal(existsSync(join(t.dir, 'link-result.json')), false, 'the answer was deleted once read');
    // No daemon: a clear 504.
    await assert.rejects(
      applyDevicesChanges([{ action: 'forget', deviceId: 'B', forgotten: true }], deps(t.dir, selfDoc, [], { unlinkWaitMs: 100 })),
      (e: unknown) => e instanceof DevicesError && e.status === 504,
    );
    // Never the master, never this device, and no taking back from here.
    writeJson(join(t.dir, 'board-settings.json'), { masterDeviceId: 'B' });
    await assert.rejects(applyDevicesChanges([{ action: 'forget', deviceId: 'B', forgotten: true }], deps(t.dir, selfDoc, [])), /master device/);
    await assert.rejects(applyDevicesChanges([{ action: 'forget', deviceId: 'A', forgotten: true }], deps(t.dir, selfDoc, [])), /cannot forget itself/);
    await assert.rejects(applyDevicesChanges([{ action: 'forget', deviceId: 'B', forgotten: false }], deps(t.dir, selfDoc, [])), /link it again/);
  } finally {
    t.done();
  }
});

test('F: a person.write the master drops for `future` (this Mac’s clock is fast) is queued, not lost; one it drops for older or missing is not (the answer carries the reason)', async () => {
  const t = tempDataDir();
  let reason = 'future';
  const door = await fakeDoor(() => ({ body: { ok: true, result: { ok: true, applied: false, reason } } }));
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address }]);
    assert.deepEqual(await personWrite(t.dir, 'A', 'B', { coll: 'reminders', op: 'patch', id: 'r1', doc: { done: true, updatedAt: '2030-01-01T00:00:00.000Z' } }), { queued: true });
    assert.deepEqual(listQueue(outboxDir(t.dir), 'B').map((q) => [q.op, q.args.op, q.args.id]), [['person.write', 'patch', 'r1']]);
    for (const e of listQueue(outboxDir(t.dir), 'B')) rmSync(join(outboxDir(t.dir), 'B', e.file));
    reason = 'older';
    assert.deepEqual(await personWrite(t.dir, 'A', 'B', { coll: 'reminders', op: 'patch', id: 'r1', doc: { done: true, updatedAt: '2020-01-01T00:00:00.000Z' } }), { queued: false, result: { ok: true, applied: false, reason: 'older' } });
    assert.deepEqual(listQueue(outboxDir(t.dir), 'B'), []);
    assert.equal(droppedFor({ ok: true, applied: false, reason: 'missing' }), 'missing');
    assert.equal(droppedFor({ ok: true, applied: true }), null);
    assert.equal(droppedFor({ ok: true }), null, 'an older master says nothing');
    assert.equal(droppedFor(null), null);
  } finally {
    await door.close();
    t.done();
  }
});
