// Every board route that writes the store answers 409 with the copy sentence
// while store-copy.json says `copying` (src/lib/copy-gate.ts; lib/readonly.ts),
// and none is held when it says `done`. The routes are called directly with a
// throwaway data folder; the gate answers before any store, queue or door is
// reached. The list below is every route handler of app/api that writes the
// store; the others only read, run a local command or write a local file
// (see the report of the slice).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { COPY_BLOCK } from '@/lib/readonly';
import { tempDataDir, writeJson } from './helpers';

const t = tempDataDir();
const saved: Record<string, string | undefined> = {};
// POCKETBASE_URL points at a port nothing listens on: no real store can be reached from here.
const ENV = { KS_FLOW_DATA: t.dir, KS_DEVICE_ID: 'A', DB_PROVIDER: 'pocketbase', POCKETBASE_URL: 'http://127.0.0.1:1', KS_SECURITY_BIN: '/usr/bin/false', KS_CONFIG_DIR: join(t.dir, 'ks-config') };

before(() => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.done();
});

const req = (method: string, body: unknown): Request =>
  new Request('http://127.0.0.1/api/x', { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

type Handler = (r: Request) => Promise<Response>;

/** Each store-writing handler with a body the route would accept as far as its first check. */
const WRITES: { name: string; load: () => Promise<Handler>; method: string; body: unknown }[] = [
  { name: 'POST /api/briefing/archive', load: async () => (await import('@/app/api/briefing/archive/route')).POST, method: 'POST', body: { uids: ['x'] } },
  { name: 'POST /api/briefing/due', load: async () => (await import('@/app/api/briefing/due/route')).POST, method: 'POST', body: { uid: 'x', dueAt: '2026-12-01T09:00:00.000Z' } },
  { name: 'POST /api/briefing/request', load: async () => (await import('@/app/api/briefing/request/route')).POST, method: 'POST', body: { trigger: 'button' } },
  { name: 'POST /api/devices', load: async () => (await import('@/app/api/devices/route')).POST, method: 'POST', body: { changes: [] } },
  { name: 'POST /api/notes', load: async () => (await import('@/app/api/notes/route')).POST, method: 'POST', body: { text: 'x' } },
  { name: 'PATCH /api/notes', load: async () => (await import('@/app/api/notes/route')).PATCH, method: 'PATCH', body: { uid: 'x' } },
  { name: 'DELETE /api/notes', load: async () => (await import('@/app/api/notes/route')).DELETE, method: 'DELETE', body: { uid: 'x' } },
  { name: 'POST /api/notes/slack/resolve', load: async () => (await import('@/app/api/notes/slack/resolve/route')).POST, method: 'POST', body: { uid: 'x' } },
  { name: 'POST /api/pause', load: async () => (await import('@/app/api/pause/route')).POST, method: 'POST', body: { sessionId: 's', paused: true } },
  { name: 'POST /api/reminders', load: async () => (await import('@/app/api/reminders/route')).POST, method: 'POST', body: { text: 'x' } },
  { name: 'DELETE /api/reminders', load: async () => (await import('@/app/api/reminders/route')).DELETE, method: 'DELETE', body: { uid: 'x' } },
  { name: 'POST /api/run-command', load: async () => (await import('@/app/api/run-command/route')).POST, method: 'POST', body: { command: 'x' } },
  { name: 'POST /api/settings (a shared block)', load: async () => (await import('@/app/api/settings/route')).POST, method: 'POST', body: { briefing: { enabled: true } } },
  { name: 'POST /api/settings (the store choice)', load: async () => (await import('@/app/api/settings/route')).POST, method: 'POST', body: { store: { kind: 'pocketbase' } } },
  { name: 'POST /api/transcript-backup', load: async () => (await import('@/app/api/transcript-backup/route')).POST, method: 'POST', body: {} },
  { name: 'POST /api/transcript-restore', load: async () => (await import('@/app/api/transcript-restore/route')).POST, method: 'POST', body: {} },
];

test('every store-writing route answers 409 with the copy sentence while the daemon copies', async () => {
  writeJson(join(t.dir, 'store-copy.json'), { v: 1, state: 'copying', reason: null, updatedAt: new Date().toISOString() });
  for (const w of WRITES) {
    const res = await (await w.load())(req(w.method, w.body));
    assert.equal(res.status, 409, w.name);
    assert.deepEqual(await res.json(), { error: COPY_BLOCK, readOnly: true, copying: true }, w.name);
  }
});

test('and none is held once the copy is done (they go on to their own checks)', async () => {
  writeJson(join(t.dir, 'store-copy.json'), { v: 1, state: 'done', reason: null, updatedAt: new Date().toISOString() });
  for (const w of WRITES.filter((x) => !x.name.includes('run-command') && !x.name.includes('transcript'))) {
    const res = await (await w.load())(req(w.method, w.body));
    const body = (await res.json().catch(() => ({}))) as { copying?: boolean };
    assert.notEqual(body.copying, true, w.name);
  }
});
