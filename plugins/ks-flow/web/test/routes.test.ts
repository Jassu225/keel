// The routes themselves, with the master device elsewhere: a reminder, a
// Briefing due change and a master request reach the master's (fake) door,
// or wait in the away queue and answer `queued: true`. No store is touched:
// on a device that is not the master these routes never read or write it.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { listQueue, outboxDir } from '@/lib/peers';
import { deadAddress, fakeDoor, tempDataDir, writeJson, writeLinks, writePeer } from './helpers';

const t = tempDataDir();
const saved: Record<string, string | undefined> = {};
const ENV = {
  KS_FLOW_DATA: t.dir,
  KS_DEVICE_ID: 'A',
  DB_PROVIDER: 'pocketbase',
  // No Keychain and no ~/.config/ks in a test.
  KS_SECURITY_BIN: '/usr/bin/false',
  KS_CONFIG_DIR: join(t.dir, 'ks-config'),
};

before(() => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  writeJson(join(t.dir, 'board-settings.json'), { masterDeviceId: 'B', masterAt: '2026-11-29T00:00:00.000Z' });
});

after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.done();
});

const post = (body: unknown): Request =>
  new Request('http://127.0.0.1/api/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('POST /api/reminders: delivered to the master’s door; queued while it is away', async () => {
  const { POST } = await import('@/app/api/reminders/route');
  const door = await fakeDoor(() => ({ body: { ok: true, result: null } }));
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address }]);
    const res = await POST(post({ unitId: 'u1', relative: '30m', note: 'look' }));
    const body = (await res.json()) as { ok: boolean; queued?: boolean; reminder: { uid: string } };
    assert.equal(res.status, 200);
    assert.equal(body.queued, undefined);
    assert.equal(door.calls[0].op, 'person.write');
    assert.equal(door.calls[0].args.coll, 'reminders');
    assert.equal(door.calls[0].args.id, body.reminder.uid);
  } finally {
    await door.close();
  }
  writeLinks(t.dir, [{ deviceId: 'B', address: await deadAddress() }]);
  const res = await POST(post({ unitId: 'u1', relative: '1h' }));
  const body = (await res.json()) as { ok: boolean; queued?: boolean };
  assert.equal(res.status, 200);
  assert.equal(body.queued, true);
  assert.equal(listQueue(outboxDir(t.dir), 'B').length, 1);
});

test('POST /api/briefing/due: the item from the master’s last copy while it is away, the write queued', async () => {
  const { POST } = await import('@/app/api/briefing/due/route');
  writeLinks(t.dir, [{ deviceId: 'B', address: await deadAddress() }]);
  writePeer(t.dir, 'B', { topics: { briefingItems: { i1: { uid: 'i1', status: 'open', dueAt: '2026-11-29T10:00:00.000Z', dueHistory: [] } } } });
  const res = await POST(post({ uid: 'i1', dueAt: '2026-11-30T10:00:00.000Z' }));
  const body = (await res.json()) as { ok: boolean; queued?: boolean; item: { dueAt: string; dueSetByYou: boolean } };
  assert.equal(res.status, 200);
  assert.equal(body.queued, true);
  assert.equal(body.item.dueAt, '2026-11-30T10:00:00.000Z');
  const q = listQueue(outboxDir(t.dir), 'B').filter((e) => e.args.coll === 'briefingItems');
  assert.equal(q.length, 1);
  assert.equal((q[0].args.doc as { dueSetByYou: boolean }).dueSetByYou, true);
  // A push-due sends only the due fields it changed, each with its time (fieldAt), as a patch: the run's fields are never sent.
  assert.equal(q[0].args.op, 'patch');
  const doc = q[0].args.doc as { fieldAt: Record<string, string>; updatedAt: string; dueHistory: unknown[] };
  // No pushedCount: it is derived from dueHistory (section 36, L2).
  assert.deepEqual(Object.keys(doc).sort(), ['dueAt', 'dueHistory', 'dueSetByYou', 'fieldAt', 'updatedAt']);
  assert.deepEqual(Object.keys(doc.fieldAt).sort(), ['dueAt', 'dueHistory', 'dueSetByYou']);
  assert.ok(Object.values(doc.fieldAt).every((t) => t === doc.updatedAt));
  assert.equal(doc.dueHistory.length, 1, 'only the new history entry: the master keeps the union');
});

test('C and E: POST /api/briefing/archive sends only the archive fields as a patch; a note edit that clears its due time sends dueAt: null and lastFiredAt: null, nothing else', async () => {
  const [{ POST: archive }, { PATCH: editNote }] = await Promise.all([import('@/app/api/briefing/archive/route'), import('@/app/api/notes/route')]);
  for (const e of listQueue(outboxDir(t.dir), 'B')) rmSync(join(outboxDir(t.dir), 'B', e.file));
  writeLinks(t.dir, [{ deviceId: 'B', address: await deadAddress() }]);
  writePeer(t.dir, 'B', {
    topics: {
      briefingItems: { i1: { uid: 'i1', key: 'slack:C1:1', status: 'open', title: 'master text', dueAt: '2026-11-29T10:00:00.000Z', dueHistory: [], evidence: [{ at: 'x', text: 'run evidence' }], updatedAt: '2026-11-29T09:30:00.000Z', fieldAt: { title: '2026-11-29T09:30:00.000Z', evidence: '2026-11-29T09:30:00.000Z', status: '2026-11-29T09:00:00.000Z', key: '2026-11-29T09:00:00.000Z', dueAt: '2026-11-29T09:00:00.000Z', dueHistory: '2026-11-29T09:00:00.000Z', setAt: '2026-11-29T09:00:00.000Z' } } },
      reminders: { n7: { uid: 'n7', projectId: 'p', kind: 'note', text: 'with a due time', dueAt: '2026-12-01T10:00:00.000Z', createdAt: '2026-11-29T09:00:00.000Z', updatedAt: '2026-11-29T09:00:00.000Z' } },
    },
  });
  const res = await archive(post({ uid: 'i1', resolution: 'done' }));
  assert.equal(res.status, 200);
  const edit = await editNote(new Request('http://127.0.0.1/api/notes', { method: 'PATCH', body: JSON.stringify({ uid: 'n7', clearDue: true }) }));
  assert.equal(edit.status, 200);
  const calls = listQueue(outboxDir(t.dir), 'B');
  const arch = calls.find((c) => c.args.coll === 'briefingItems')!;
  assert.equal(arch.args.op, 'patch');
  // No archiveNote: a null note is the same value as the absent one the copy has (section 36, L1), so it is not a change.
  assert.deepEqual(Object.keys(arch.args.doc as object).sort(), ['archivedAt', 'fieldAt', 'resolution', 'status', 'updatedAt']);
  const note = calls.find((c) => c.args.coll === 'reminders')!;
  assert.equal(note.args.op, 'patch');
  const doc = note.args.doc as Record<string, unknown>;
  assert.deepEqual(Object.keys(doc).sort(), ['dueAt', 'fieldAt', 'lastFiredAt', 'updatedAt']);
  assert.deepEqual(doc.fieldAt, { dueAt: doc.updatedAt, lastFiredAt: doc.updatedAt });
  assert.equal(doc.dueAt, null);
  assert.equal(doc.lastFiredAt, null);
  for (const e of calls) rmSync(join(outboxDir(t.dir), 'B', e.file));
});

test('DELETE /api/reminders refused with not_master: 200 and queued: true, never an error', async () => {
  const { DELETE } = await import('@/app/api/reminders/route');
  const door = await fakeDoor(() => ({ status: 409, body: { ok: false, error: { code: 'not_master', message: 'no' } } }));
  // Start from an empty queue (a waiting call would make this one wait behind it).
  for (const e of listQueue(outboxDir(t.dir), 'B')) rmSync(join(outboxDir(t.dir), 'B', e.file));
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address }]);
    const res = await DELETE(new Request('http://127.0.0.1/api/reminders', { method: 'DELETE', body: JSON.stringify({ uid: 'r1' }) }));
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { queued?: boolean }).queued, true);
    assert.deepEqual(listQueue(outboxDir(t.dir), 'B').map((q) => [q.op, q.args.id]), [['person.write', 'r1']]);
  } finally {
    await door.close();
    for (const e of listQueue(outboxDir(t.dir), 'B')) rmSync(join(outboxDir(t.dir), 'B', e.file));
  }
});

test('every route that changes a reminder sets updatedAt to now (create, note create, note edit, pause); a delete sends no doc but its own time (the master writes the tombstone); a note edit keeps the rest of the doc', async () => {
  const [{ POST: addReminder }, { POST: addNote, PATCH: editNote }, { POST: pause }] = await Promise.all([
    import('@/app/api/reminders/route'),
    import('@/app/api/notes/route'),
    import('@/app/api/pause/route'),
  ]);
  for (const e of listQueue(outboxDir(t.dir), 'B')) rmSync(join(outboxDir(t.dir), 'B', e.file));
  const door = await fakeDoor(() => ({ body: { ok: true, result: null } }));
  const old = '2026-01-01T00:00:00.000Z';
  writePeer(t.dir, 'B', { topics: { reminders: { n1: { uid: 'n1', projectId: 'p', kind: 'note', text: 'old text', createdAt: old, updatedAt: old, lastFiredAt: '2026-01-02T00:00:00.000Z' }, n2: { uid: 'n2', projectId: 'p', kind: 'note', text: 'no time', createdAt: old } } } });
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address }]);
    const before = Date.now();
    const call = async (r: Promise<Response>): Promise<void> => void assert.equal((await r).status, 200);
    await call(addReminder(post({ unitId: 'u1', relative: '30m' })));
    await call(addNote(post({ text: 'a note' })));
    await call(editNote(new Request('http://127.0.0.1/api/notes', { method: 'PATCH', body: JSON.stringify({ uid: 'n1', done: true }) })));
    await call(editNote(new Request('http://127.0.0.1/api/notes', { method: 'PATCH', body: JSON.stringify({ uid: 'n2', text: 'edited' }) })));
    await call(pause(post({ sessionId: 's1', paused: true })));
    await call(pause(post({ sessionId: 's1', paused: false })));
    const after = Date.now();
    const writes = door.calls.filter((c) => c.op === 'person.write');
    assert.equal(writes.length, 6);
    const [rem, note, doneNote, editedNote, paused, unpaused] = writes.map((w) => w.args as { op: string; doc?: Record<string, unknown> });
    for (const w of [rem, note, doneNote, editedNote, paused]) {
      assert.equal(w.op, w === doneNote || w === editedNote ? 'patch' : 'set');
      const at = Date.parse(String(w.doc?.updatedAt));
      assert.ok(at >= before && at <= after, `updatedAt is now: ${String(w.doc?.updatedAt)}`);
    }
    assert.equal(rem.doc?.updatedAt, rem.doc?.createdAt, 'a new row: created and changed at the same time');
    assert.ok(Object.values(rem.doc?.fieldAt as Record<string, string>).every((t) => t === rem.doc?.updatedAt), 'a create: every field at the create time');
    // A note's edit sends only what it changed (and updatedAt): the master keeps the rest of its row.
    assert.deepEqual(Object.keys(doneNote.doc ?? {}).sort(), ['done', 'fieldAt', 'updatedAt']);
    assert.deepEqual(doneNote.doc?.fieldAt, { done: doneNote.doc?.updatedAt });
    assert.equal(doneNote.doc?.done, true);
    assert.deepEqual(Object.keys(editedNote.doc ?? {}).sort(), ['fieldAt', 'text', 'updatedAt']);
    assert.equal(editedNote.doc?.text, 'edited');
    assert.equal(unpaused.op, 'delete');
    assert.equal(unpaused.doc, undefined, 'a delete carries no doc');
    const deleted = Date.parse(String((unpaused as { updatedAt?: string }).updatedAt));
    assert.ok(deleted >= before && deleted <= after, 'a delete carries the time it was made');
  } finally {
    await door.close();
    for (const e of listQueue(outboxDir(t.dir), 'B')) rmSync(join(outboxDir(t.dir), 'B', e.file));
  }
});

test('POST /api/briefing/request: a master.request call; 409 for "Brief me" while the master device is offline', async () => {
  const { POST } = await import('@/app/api/briefing/request/route');
  const door = await fakeDoor(() => ({ body: { ok: true, result: null } }));
  const fresh = new Date().toISOString();
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address }]);
    writePeer(t.dir, 'B', { online: true, seenAt: fresh, topics: { device: { B: { deviceId: 'B', name: 'Mini', master: { state: 'live', alive: true, heartbeatAt: fresh } } } } });
    const res = await POST(post({ trigger: 'button' }));
    const body = (await res.json()) as { ok: boolean; remote: boolean; queued: boolean };
    assert.equal(res.status, 200);
    assert.equal(body.remote, true);
    assert.equal(body.queued, false);
    assert.equal(door.calls[0].op, 'master.request');
    assert.equal(door.calls[0].args.trigger, 'button');
  } finally {
    await door.close();
  }
  writePeer(t.dir, 'B', { online: false, seenAt: '2026-11-01T00:00:00.000Z', topics: { device: { B: { deviceId: 'B', name: 'Mini', master: { state: 'live', alive: true } } } } });
  const res = await POST(post({ trigger: 'button' }));
  assert.equal(res.status, 409);
  assert.match(((await res.json()) as { error: string }).error, /offline/);
});

test('a deleted note (a tombstone in the master’s copy) is not listed, not editable, and not found by the Briefing routes', async () => {
  const [{ GET, PATCH }, { POST: due }] = await Promise.all([import('@/app/api/notes/route'), import('@/app/api/briefing/due/route')]);
  for (const e of listQueue(outboxDir(t.dir), 'B')) rmSync(join(outboxDir(t.dir), 'B', e.file));
  writeLinks(t.dir, [{ deviceId: 'B', address: await deadAddress() }]);
  const at = '2026-11-29T10:00:00.000Z';
  writePeer(t.dir, 'B', {
    topics: {
      reminders: { n1: { uid: 'n1', projectId: 'p', kind: 'note', text: 'kept', createdAt: at }, n2: { uid: 'n2', projectId: 'p', kind: 'note', createdAt: at, updatedAt: at, deletedAt: at } },
      briefingItems: { i9: { uid: 'i9', status: 'open', dueAt: at, dueHistory: [], updatedAt: at, deletedAt: at } },
    },
  });
  const listed = (await (await GET(new Request('http://127.0.0.1/api/notes'))).json()) as { notes: { uid: string }[] };
  assert.deepEqual(listed.notes.map((n) => n.uid), ['n1']);
  const edit = await PATCH(new Request('http://127.0.0.1/api/notes', { method: 'PATCH', body: JSON.stringify({ uid: 'n2', text: 'back?' }) }));
  assert.equal(edit.status, 404);
  const moved = await due(post({ uid: 'i9', dueAt: '2026-11-30T10:00:00.000Z' }));
  assert.equal(moved.status, 404);
  assert.deepEqual(listQueue(outboxDir(t.dir), 'B'), [], 'nothing was sent for a deleted row');
});

test('35, E, 37: a direct route answers with the master’s drop reason: 409 { error, reason } for older; 404 for an edit the master stored on a row it does not show (hidden: deleted, or not created there); an edit that changes nothing sends nothing', async () => {
  const [{ PATCH: editNote }, { DELETE: delReminder }, { POST: due }] = await Promise.all([import('@/app/api/notes/route'), import('@/app/api/reminders/route'), import('@/app/api/briefing/due/route')]);
  for (const e of listQueue(outboxDir(t.dir), 'B')) rmSync(join(outboxDir(t.dir), 'B', e.file));
  let answer: Record<string, unknown> = { ok: true, applied: false, reason: 'older' };
  const at = '2026-11-29T10:00:00.000Z';
  const item = { uid: 'i1', key: 'k', status: 'open', dueAt: at, dueHistory: [], updatedAt: at };
  const door = await fakeDoor((c) => ({ body: { ok: true, result: c.op === 'person.get' ? { doc: item } : answer } }));
  writePeer(t.dir, 'B', {
    topics: {
      reminders: { n1: { uid: 'n1', projectId: 'p', kind: 'note', text: 'kept', done: false, createdAt: at, updatedAt: at } },
      briefingItems: { i1: { uid: 'i1', key: 'k', status: 'open', dueAt: at, dueHistory: [], updatedAt: at } },
    },
  });
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: door.address }]);
    const older = await editNote(new Request('http://127.0.0.1/api/notes', { method: 'PATCH', body: JSON.stringify({ uid: 'n1', text: 'stale' }) }));
    assert.equal(older.status, 409);
    const body = (await older.json()) as { error: string; reason: string };
    assert.equal(body.reason, 'older');
    assert.match(body.error, /changed later/);
    const moved = await due(post({ uid: 'i1', dueAt: '2026-11-30T10:00:00.000Z' }));
    assert.equal(moved.status, 409);
    // The master stored the edit on a row it does not show (deleted there meanwhile): not found, for an edit; a due push too.
    answer = { ok: true, applied: true, hidden: true };
    const gone = await editNote(new Request('http://127.0.0.1/api/notes', { method: 'PATCH', body: JSON.stringify({ uid: 'n1', text: 'edited' }) }));
    assert.equal(gone.status, 404);
    assert.match(((await gone.json()) as { error: string }).error, /note not found/);
    assert.equal((await due(post({ uid: 'i1', dueAt: '2026-11-30T11:00:00.000Z' }))).status, 404);
    // A master drops nothing for a missing or deleted row any more (section 37, item 5): an older master's word is not a drop.
    answer = { ok: true, applied: false, reason: 'deleted' };
    const del = await delReminder(new Request('http://127.0.0.1/api/reminders', { method: 'DELETE', body: JSON.stringify({ uid: 'n1' }) }));
    assert.equal(del.status, 200);
    // Nothing changed: no call at all.
    const calls = door.calls.length;
    const same = await editNote(new Request('http://127.0.0.1/api/notes', { method: 'PATCH', body: JSON.stringify({ uid: 'n1', text: 'kept', done: false }) }));
    assert.equal(same.status, 200);
    assert.equal(door.calls.length, calls);
  } finally {
    await door.close();
  }
});
