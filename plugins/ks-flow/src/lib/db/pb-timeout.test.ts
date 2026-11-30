// lib/db/pb-timeout.test.ts — every PocketBase call has a timeout, and a delete counts only "already gone" (404) as done.
// A loopback server stands in for a PocketBase that hangs, refuses or answers; no real store is touched.
import { strict as assert } from 'node:assert';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import type { Config } from '../config.js';
import { POCKETBASE_TIMEOUT_MS, PocketbaseTimeout, createPocketbaseProvider } from './providers/pocketbase.js';
import { WriteGate } from './write-gate.js';

/** An open write gate: the provider's default reads this machine's version-status.json. */
const open = new WriteGate(() => null, () => {});

const servers: Server[] = [];
after(() => {
  for (const s of servers) {
    s.closeAllConnections?.();
    s.close();
  }
});

async function listen(handler: Parameters<typeof createServer>[1]): Promise<{ url: string; hits: () => number }> {
  let hits = 0;
  const srv = createServer((req, res) => {
    hits++;
    handler?.(req, res);
  });
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, hits: () => hits };
}

const cfgFor = (url: string, ms?: number): Config => ({ pocketbaseUrl: url, ...(ms ? { pocketbaseTimeoutMs: ms } : {}) }) as Config;

test('the default timeout is 30 s', () => {
  assert.equal(POCKETBASE_TIMEOUT_MS, 30_000);
});

test('a call to a server that never answers throws a PocketbaseTimeout after the timeout (a read, a write, a delete), and does not hang', async () => {
  const srv = await listen(() => {
    /* never answers */
  });
  const p = createPocketbaseProvider(cfgFor(srv.url, 150), open);
  for (const call of [
    () => p.writer().getReminders('P'),
    () => p.writer().upsertReminder('P', { uid: 'r1', projectId: 'P', kind: 'note', createdAt: '2026-11-30T10:00:00.000Z' } as never),
    () => p.writer().deleteReminder('P', 'r1'),
    () => p.briefing().getBriefingItem('P', 'i1'),
  ]) {
    const t0 = Date.now();
    await assert.rejects(call(), (e: unknown) => e instanceof PocketbaseTimeout && /did not answer .* within 150 ms/.test((e as Error).message));
    assert.ok(Date.now() - t0 < 3_000, 'it threw at about the timeout, not later');
  }
  assert.ok(srv.hits() >= 4, 'the server was asked');
});

test('a server that sends its headers and never the body is cut off too (the timeout covers the whole call)', async () => {
  const srv = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"page":1,');
  });
  const p = createPocketbaseProvider(cfgFor(srv.url, 150), open);
  await assert.rejects(p.writer().getReminders('P'), (e: unknown) => e instanceof PocketbaseTimeout);
});

test('a server that answers in time is unaffected, and its timer does not keep the process or fire later', async () => {
  const srv = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ page: 1, perPage: 500, totalItems: 0, totalPages: 1, items: [] }));
  });
  const p = createPocketbaseProvider(cfgFor(srv.url, 150), open);
  assert.deepEqual(await p.writer().getReminders('P'), []);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(await p.writer().getReminders('P'), [], 'still fine after the first call’s timeout would have fired');
});

test('a refusal from the server is still the SDK’s own error with its status (not turned into a timeout)', async () => {
  const srv = await listen((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 404, message: 'not found', data: {} }));
  });
  const p = createPocketbaseProvider(cfgFor(srv.url, 150), open);
  assert.equal(await p.briefing().getBriefingItem('P', 'nope'), null, 'a 404 is "no such row" as ever');
});

test('deleteReminder: a reminder that is already gone (404) is done; a server error or an unreachable store throws', async () => {
  const gone = await listen((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 404, message: 'not found', data: {} }));
  });
  await createPocketbaseProvider(cfgFor(gone.url, 150), open).writer().deleteReminder('P', 'r1');

  const broken = await listen((_req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 500, message: 'boom', data: {} }));
  });
  await assert.rejects(createPocketbaseProvider(cfgFor(broken.url, 150), open).writer().deleteReminder('P', 'r1'), (e: unknown) => (e as { status?: number }).status === 500);

  // Nothing listens: the connection is refused, which is not "gone".
  const dead = await listen(() => {});
  const deadUrl = dead.url;
  servers.pop()!.close();
  await assert.rejects(createPocketbaseProvider(cfgFor(deadUrl, 150), open).writer().deleteReminder('P', 'r1'));
});

test('deleteReminder: the record found is deleted; a 404 on that delete is done, any other failure throws', async () => {
  const calls: string[] = [];
  let deleteStatus = 204;
  const srv = await listen((req, res) => {
    calls.push(`${req.method} ${req.url?.split('?')[0]}`);
    if (req.method === 'DELETE') {
      res.writeHead(deleteStatus, { 'content-type': 'application/json' });
      res.end(deleteStatus === 204 ? '' : JSON.stringify({ code: deleteStatus, message: 'x', data: {} }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ page: 1, perPage: 1, totalItems: 1, totalPages: 1, items: [{ id: 'rec1', uid: 'r1' }] }));
  });
  const w = createPocketbaseProvider(cfgFor(srv.url, 500), open).writer();
  await w.deleteReminder('P', 'r1');
  assert.ok(calls.includes('DELETE /api/collections/reminders/records/rec1'), calls.join(', '));
  deleteStatus = 404;
  await w.deleteReminder('P', 'r1');
  deleteStatus = 500;
  await assert.rejects(w.deleteReminder('P', 'r1'), (e: unknown) => (e as { status?: number }).status === 500);
});
