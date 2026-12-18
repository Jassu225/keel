// The AUTO switch: the card's auto-mode from state.yaml (lib/auto.ts) and POST /api/auto
// (this device's card writes its state.yaml through the daemon's auto-cli; another device's posts the `auto` command).
// PocketBase mode on a throwaway data folder: no store is reachable.
import { strict as assert } from 'node:assert';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { POST } from '@/app/api/auto/route';
import { autoCommandFailure, autoControl, autoOf, cardStatePath, parseAutoRequest } from '@/lib/auto';
import { isProjectId } from '@/lib/projects';
import type { WorkUnitDoc } from '@/lib/types';

const KARMA = 'karma-ccc333';
const card = (state: Record<string, unknown> | null): Pick<WorkUnitDoc, 'state'> => ({ state });

test('autoOf: on from state.yaml’s top-level auto block, off when absent or not on', () => {
  assert.deepEqual(autoOf(card({ auto: { on: true, since: '2026-12-02T10:00:00Z', by: 'keel-start-ticket' } })), { on: true, since: '2026-12-02T10:00:00Z', by: 'keel-start-ticket' });
  assert.deepEqual(autoOf(card({ auto: { on: false, since: '2026-12-02T11:00:00Z', by: 'board' } })), { on: false, since: '2026-12-02T11:00:00Z', by: 'board' });
  for (const s of [null, {}, { auto: null }, { auto: 'yes' }, { auto: { on: 'true' } }, { auto: { since: 'x' } }]) {
    assert.equal(autoOf(card(s as never)).on, false, JSON.stringify(s));
  }
  assert.equal(autoOf(null).on, false);
  assert.equal(autoOf(undefined).on, false);
});

test('parseAutoRequest: project id, unit id and a boolean are required; the device is optional', () => {
  assert.deepEqual(parseAutoRequest({ projectId: KARMA, unit: 'KAR-1', on: true }, isProjectId), { projectId: KARMA, unit: 'KAR-1', on: true });
  assert.deepEqual(parseAutoRequest({ projectId: KARMA, unit: 'my-unit.2', on: false, deviceId: 'abc123' }, isProjectId), { projectId: KARMA, unit: 'my-unit.2', on: false, deviceId: 'abc123' });
  for (const b of [
    null,
    {},
    { projectId: '../x', unit: 'KAR-1', on: true },
    { projectId: KARMA, unit: 'KAR-1; rm -rf ~', on: true },
    { projectId: KARMA, unit: 'a b', on: true },
    { projectId: KARMA, unit: 'KAR-1' },
    { projectId: KARMA, unit: 'KAR-1', on: 'true' },
    { projectId: KARMA, unit: 'KAR-1', on: 1 },
    { projectId: KARMA, unit: 'KAR-1', on: true, deviceId: '' },
    { projectId: KARMA, unit: 'KAR-1', on: true, deviceId: 5 },
  ]) {
    assert.ok('error' in parseAutoRequest(b, isProjectId), JSON.stringify(b));
  }
});

const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-auto-')));
const post = (body: unknown): Promise<Response> => POST(new Request('http://127.0.0.1:4317/api/auto', { method: 'POST', body: JSON.stringify(body) }));
const err = async (r: Response): Promise<string> => ((await r.json()) as { error?: string }).error ?? '';

function setup(follow: boolean): { data: string; root: string } {
  const data = mkdtempSync(join(base, 'data-'));
  const root = mkdtempSync(join(base, 'root-'));
  process.env.KEEL_BOARD_DATA = data;
  process.env.DB_PROVIDER = 'pocketbase';
  process.env.KEEL_TRY = '';
  process.env.KEEL_DEVICE_ID = 'this-mac';
  if (follow) writeFileSync(join(data, 'tracked.json'), JSON.stringify({ [`${root}/.git`]: { id: KARMA, name: 'KarmaSuite', root, backup: true } }));
  return { data, root };
}

test('POST /api/auto: a bad body is a 400', async () => {
  setup(true);
  assert.equal((await post({ projectId: KARMA, unit: 'KAR-1', on: 'yes' })).status, 400);
  assert.equal((await post({ unit: 'KAR-1', on: true })).status, 400);
});

test('POST /api/auto: this device’s card for a project this Mac does not follow is a 404', async () => {
  setup(false);
  const r = await post({ projectId: KARMA, unit: 'KAR-1', on: true });
  assert.equal(r.status, 404);
  assert.match(await err(r), /does not follow/);
});

test('POST /api/auto: another device’s card needs a device on the board (404 here: no store)', async () => {
  setup(true);
  const r = await post({ projectId: KARMA, unit: 'KAR-1', on: true, deviceId: 'other-mac' });
  assert.equal(r.status, 404);
  assert.match(await err(r), /not on the board/);
});

/** A stand-in for the daemon's dist/auto-cli.js that records its argv (the real writer is tested in src/lib/auto-state.test.ts). */
function stubWriter(data: string, body: string): string {
  mkdirSync(join(data, 'daemon', 'dist'), { recursive: true });
  const script = join(data, 'daemon', 'dist', 'auto-cli.js');
  writeFileSync(script, body);
  return script;
}

test('cardStatePath: the card’s own path, only for this device’s card', () => {
  assert.deepEqual(cardStatePath({ stateYamlPath: '/w/workflow/x/tickets/kar-9/state.yaml', deviceId: 'this-mac' }, 'this-mac'), { path: '/w/workflow/x/tickets/kar-9/state.yaml' });
  assert.deepEqual(cardStatePath({ stateYamlPath: '/p', deviceId: null }, 'this-mac'), { path: '/p' }, 'a card from before devices is this one’s');
  assert.equal((cardStatePath(null, 'this-mac') as { status: number }).status, 404);
  assert.equal((cardStatePath({ stateYamlPath: '/p', deviceId: 'other-mac' }, 'this-mac') as { status: number }).status, 409);
  assert.equal((cardStatePath({ stateYamlPath: null, deviceId: 'this-mac' }, 'this-mac') as { status: number }).status, 409);
});

test('autoControl: a finished card shows a plain AUTO badge when on, never a switch', () => {
  assert.equal(autoControl(true, true), 'switch');
  assert.equal(autoControl(false, true), 'switch');
  assert.equal(autoControl(true, false), 'badge');
  assert.equal(autoControl(false, false), 'none');
});

/** A PocketBase that answers the work_units lookup: `cards` by key (the card uid), each `{ data }`. */
async function fakePocketBase(cards: Record<string, Record<string, unknown>>): Promise<{ server: Server; url: string; asked: string[] }> {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const filter = u.searchParams.get('filter') ?? '';
    asked.push(`${u.pathname} ${filter}`);
    const key = Object.keys(cards).find((k) => filter.includes(`"${k}"`) || filter.includes(`'${k}'`));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ page: 1, perPage: 1, totalItems: key ? 1 : 0, totalPages: key ? 1 : 0, items: key ? [{ id: 'r1', key, data: cards[key] }] : [] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, asked };
}

test('POST /api/auto: this device’s card runs auto-cli on the state.yaml the card’s store row names, with --by board; a path in the request is ignored', async () => {
  const { data } = setup(true);
  const path = '/w/workflow/x/tickets/kar-9/state.yaml';
  const pb = await fakePocketBase({ [`${KARMA}~KAR-9`]: { stateYamlPath: path, deviceId: 'this-mac' } });
  process.env.POCKETBASE_URL = pb.url;
  try {
    const log = join(data, 'calls.json');
    stubWriter(data, `require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n'); console.log('auto-mode ok');\n`);
    const on = await post({ projectId: KARMA, unit: 'KAR-9', on: true, deviceId: 'this-mac', stateYamlPath: '/etc/passwd' });
    const onBody = (await on.json()) as { remote?: boolean; error?: string };
    assert.equal(on.status, 200, onBody.error);
    assert.equal(onBody.remote, false);
    const off = await post({ projectId: KARMA, unit: 'KAR-9', on: false });
    assert.equal(off.status, 200);
    const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(calls, [
      ['--path', path, '--unit', 'KAR-9', '--by', 'board', 'on'],
      ['--path', path, '--unit', 'KAR-9', '--by', 'board', 'off'],
    ]);
  } finally {
    pb.server.close();
    delete process.env.POCKETBASE_URL;
  }
});

test('POST /api/auto: no card, or a card of another device, is refused before anything runs', async () => {
  const { data } = setup(true);
  const log = join(data, 'calls.json');
  stubWriter(data, `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'ran\\n');\n`);
  const pb = await fakePocketBase({ [`${KARMA}~KAR-7`]: { stateYamlPath: '/w/workflow/x/tickets/kar-7/state.yaml', deviceId: 'other-mac' } });
  process.env.POCKETBASE_URL = pb.url;
  try {
    const none = await post({ projectId: KARMA, unit: 'KAR-404', on: true });
    assert.equal(none.status, 404);
    assert.match(await err(none), /no such card/);
    const theirs = await post({ projectId: KARMA, unit: 'KAR-7', on: true });
    assert.equal(theirs.status, 409);
    assert.match(await err(theirs), /another device/);
    assert.throws(() => readFileSync(log), /ENOENT/, 'the writer never ran');
  } finally {
    pb.server.close();
    delete process.env.POCKETBASE_URL;
  }
});

test('POST /api/auto: a refusing writer is a 500 with its message', async () => {
  const { data } = setup(true);
  const pb = await fakePocketBase({ [`${KARMA}~KAR-404`]: { stateYamlPath: '/w/workflow/x/tickets/kar-9/state.yaml', deviceId: 'this-mac' } });
  process.env.POCKETBASE_URL = pb.url;
  try {
    stubWriter(data, "console.error('auto: its folder is not KAR-404\\'s'); process.exit(1);\n");
    const r = await post({ projectId: KARMA, unit: 'KAR-404', on: true });
    assert.equal(r.status, 500);
    assert.match(await err(r), /auto-mode not changed: auto: its folder is not KAR-404/);
  } finally {
    pb.server.close();
    delete process.env.POCKETBASE_URL;
  }
});

test('autoCommandFailure: the daemon’s reason once a posted auto command failed, was refused or expired; nothing while it runs or when done', () => {
  const cmd = (uid: string, status: 'queued' | 'running' | 'ok' | 'failed' | 'refused' | 'expired', message?: string) => ({ uid, status, message });
  const list = [
    cmd('a', 'queued'),
    cmd('b', 'running'),
    cmd('c', 'ok', 'auto-mode on for KAR-9'),
    cmd('d', 'failed', 'auto-mode not changed: no route to the master. Fix: turn keel-messaging on'),
    cmd('e', 'refused', 'unknown argument app'),
    cmd('f', 'expired', 'not run: asked 20 min ago'),
    cmd('g', 'failed'),
  ];
  for (const uid of ['a', 'b', 'c', 'missing']) assert.equal(autoCommandFailure(list, uid), null, uid);
  assert.equal(autoCommandFailure(list, null), null);
  assert.equal(autoCommandFailure(list, 'd'), 'auto-mode not changed: no route to the master. Fix: turn keel-messaging on');
  assert.equal(autoCommandFailure(list, 'e'), 'unknown argument app');
  assert.equal(autoCommandFailure(list, 'f'), 'not run: asked 20 min ago');
  assert.equal(autoCommandFailure(list, 'g'), 'the command failed');
});
