// The store chosen for every linked Mac (src/lib/store-switch.ts): the board
// writes the choice with a new `at` (only a project id for Firestore, never a
// key), shows one line per Mac (a Mac never moves by itself: the line names
// the command to run on it), reads the store from .env first, and its parser and
// words are the daemon's (its own code, loaded by path as the other
// cross-checks do).
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { loadBoardConfig } from '@/lib/boardConfig';
import { parseStoreChoice, storeLines, storePlaceText } from '@/lib/peerMerge';
import { peersFeedKeys } from '@/lib/peersFeed';
import { MOVE_LOCK_FILE, MOVING_SENTENCE, STORE_COPY_FILE, STORE_SWITCH_FILE, readOnlyReason, readOnlyResponse } from '@/lib/readonly';
import { parseEnvLines, providerProblem } from '@/lib/envfile';
import { outboxEntries, writeOrQueue } from '@/lib/outbox';
import { outboxStore } from '@/lib/serverdb';
import { rmSync } from 'node:fs';
import { serverConfig } from '@/lib/serverdb';
import { tempDataDir, writeJson } from './helpers';

const t = tempDataDir();
const saved: Record<string, string | undefined> = {};
const ENV = { KS_FLOW_DATA: t.dir, KS_DEVICE_ID: 'A', DB_PROVIDER: 'pocketbase', KS_SECURITY_BIN: '/usr/bin/false', KS_CONFIG_DIR: join(t.dir, 'ks-config') };
const TOUCHED = ['CLAUDE_PLUGIN_OPTION_db_provider', 'CLAUDE_PLUGIN_OPTION_gcp_project_id', 'CLAUDE_PLUGIN_OPTION_firestore_mode', 'FIRESTORE_MODE', 'FIREBASE_PROJECT_ID', 'GCS_BUCKET'];

before(() => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  for (const k of TOUCHED) saved[k] = process.env[k];
  writeJson(join(t.dir, 'board-settings.json'), { masterDeviceId: 'A', sharedUpdatedAt: '2026-11-29T00:00:00.000Z', notes: { enabled: true } });
});

after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.done();
});

const post = (body: unknown): Request =>
  new Request('http://127.0.0.1/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const file = (): Record<string, unknown> => JSON.parse(readFileSync(join(t.dir, 'board-settings.json'), 'utf8')) as Record<string, unknown>;

test('POST /api/settings { store }: a project id only, written with a new `at`; the shared blocks keep their stamp', async () => {
  const { POST, GET } = await import('@/app/api/settings/route');
  assert.equal((await POST(post({ store: { kind: 'mysql' } }))).status, 400);
  assert.equal((await POST(post({ store: { kind: 'firestore' } }))).status, 400);
  assert.equal((await POST(post({ store: { kind: 'firestore', project: 'Not_An_Id' } }))).status, 400);
  const res = await POST(post({ store: { kind: 'firestore', project: 'ks-flow-test', credentials: '/secret/key.json' } }));
  assert.equal(res.status, 200);
  const f = file();
  const store = f.store as { kind: string; project: string; at: string };
  assert.equal(store.kind, 'firestore');
  assert.equal(store.project, 'ks-flow-test');
  assert.ok(Date.parse(store.at) > 0);
  assert.equal(JSON.stringify(f).includes('secret'), false, 'never a key or its path');
  assert.equal(f.sharedUpdatedAt, '2026-11-29T00:00:00.000Z');
  assert.deepEqual(f.notes, { enabled: true });
  const got = (await (await GET()).json()) as { store: unknown };
  assert.deepEqual(got.store, store);
  // A later save of the other settings keeps the choice.
  await POST(post({ removeCommand: 'rm -rf x' }));
  assert.deepEqual(file().store, store);
});

test('the feed’s settings key carries the choice, this Mac’s last move and the left note, without a bundle folder or a store identity', () => {
  writeJson(join(t.dir, STORE_SWITCH_FILE), {
    v: 1,
    from: { kind: 'pocketbase', project: null },
    fromStore: { provider: 'pocketbase', url: 'http://127.0.0.1:8090', dataDir: '/x/pb_data' },
    to: { kind: 'firestore', project: 'ks-flow-test', mode: 'cloud' },
    toStore: { provider: 'firestore', project: 'ks-flow-test', root: 'ksFlowDevices/A' },
    bundle: '/x/port/switch-1',
    state: 'failed',
    at: '2026-11-30T09:00:00.000Z',
    error: 'the store does not answer',
  });
  const doc = peersFeedKeys(t.dir, 'A').find((k) => k.key === 'settings')?.docs[0] as Record<string, unknown>;
  assert.equal((doc.store as { kind: string }).kind, 'firestore');
  assert.deepEqual(doc.storeHere, { state: 'failed', from: { kind: 'pocketbase' }, to: { kind: 'firestore', project: 'ks-flow-test' }, at: '2026-11-30T09:00:00.000Z', doneAt: null, error: 'the store does not answer' });
  assert.equal(doc.storeLeft, null);
  assert.equal(JSON.stringify(doc).includes('/x/'), false);
  assert.equal(JSON.stringify(doc).includes('ksFlowDevices'), false);
});

test('one Mac’s lines under the Store control: on the choice, or the command to run on it; this Mac’s last move and the left note', () => {
  const FS = { kind: 'firestore' as const, project: 'ks-flow-test', at: '2026-11-30T09:00:00.000Z' };
  const PB = { kind: 'pocketbase' as const, at: '2026-11-30T09:00:00.000Z' };
  assert.deepEqual(storeLines({ state: { kind: 'pocketbase', state: 'on' }, choice: PB }), [{ text: 'on PocketBase', warn: false }]);
  assert.deepEqual(storeLines({ state: { kind: 'firestore', project: 'ks-flow-test', state: 'on' }, choice: null }), [{ text: 'on Firestore (project ks-flow-test)', warn: false }]);
  assert.deepEqual(storeLines({ state: { kind: 'pocketbase', state: 'other' }, choice: FS }), [
    { text: 'on PocketBase; the choice is Firestore (project ks-flow-test). Run on that Mac: ks-flow store-switch --go', warn: true },
  ]);
  // An older daemon's state words are not trusted: the kind and project decide.
  assert.equal(storeLines({ state: { kind: 'pocketbase', state: 'switching' }, choice: FS })[0].text, 'on PocketBase; the choice is Firestore (project ks-flow-test). Run on that Mac: ks-flow store-switch --go');
  assert.equal(storeLines({ state: { kind: 'firestore', project: 'other-project', state: 'on' }, choice: FS })[0].warn, true, 'another project is another store');
  assert.deepEqual(storeLines({ state: null, choice: FS }), [{ text: 'not known yet', warn: false }]);
  // This Mac: its last move, and the left note.
  const here = { from: { kind: 'pocketbase' as const }, to: { kind: 'firestore' as const, project: 'ks-flow-test' }, at: '2026-11-30T09:00:00.000Z', doneAt: '2026-11-30T09:02:00.000Z', error: null };
  assert.deepEqual(storeLines({ state: { kind: 'firestore', project: 'ks-flow-test', state: 'on' }, choice: FS, here: { ...here, state: 'done' } }), [
    { text: 'on Firestore (project ks-flow-test)', warn: false },
    { text: 'last move: to Firestore (project ks-flow-test), moved on 2026-11-30', warn: false },
  ]);
  assert.deepEqual(storeLines({ state: { kind: 'pocketbase', state: 'other' }, choice: FS, here: { ...here, state: 'failed', doneAt: null, error: 'the store does not answer' } })[1], {
    text: 'last move to Firestore (project ks-flow-test) failed and was undone: the store does not answer',
    warn: true,
  });
  assert.equal(storeLines({ state: null, choice: FS, here: { ...here, state: 'moving', doneAt: null } })[1].text, 'a move to Firestore (project ks-flow-test) stopped half way. Run on this Mac, in a terminal: ks-flow store-switch --back');
  const sentence = 'This Mac started on a store it left on 2026-11-23. Nothing is written. Put the store lines back in /x/.env (they are: DB_PROVIDER=firestore), or run: ks-flow store-switch --go --carry-this-store';
  assert.deepEqual(storeLines({ state: { kind: 'pocketbase', state: 'other' }, choice: FS, left: { at: '2026-11-23T09:00:00.000Z', to: 'Firestore (project ks-flow-test)', sentence } }), [
    // Held on a store it left: where it started, never "run --go" (refused there); the sentence says the ways out.
    { text: 'on PocketBase, a store this Mac left on 2026-11-23', warn: true },
    { text: sentence, warn: true },
  ]);
  // The store device.json names (the held daemon wrote it before it held) wins over an old record.
  assert.equal(
    storeLines({ state: { kind: 'firestore', project: 'ks-flow-test', state: 'on' }, choice: FS, left: { at: '2026-11-23T09:00:00.000Z', to: 'Firestore (project ks-flow-test)', sentence, on: { kind: 'pocketbase' } } })[0].text,
    'on PocketBase, a store this Mac left on 2026-11-23',
  );
  const recopy = 'This Mac ran ks-flow 0.9 after its data was copied on 2026-11-20. What 0.9 wrote since is not in this Mac\'s part of the store. Run: ks-flow port-store recopy';
  assert.deepEqual(storeLines({ state: { kind: 'firestore', project: 'ks-flow-test', state: 'on' }, choice: FS, recopy: { copiedAt: '2026-11-20T09:00:00.000Z', lastSeenAt: '2026-11-28T09:00:00.000Z', sentence: recopy } }), [
    { text: 'on Firestore (project ks-flow-test)', warn: false },
    { text: recopy, warn: true },
  ]);
  // Nothing on the page speaks of a Mac moving by itself.
  const page = readFileSync(join(process.cwd(), 'app', 'settings', 'page.tsx'), 'utf8');
  for (const gone of ['switching', "state === 'needs'", 'could not switch', 'restarts ks-flow', 'follows the choice', 'storeLine(']) assert.ok(!page.includes(gone), gone);
  assert.match(page, /Every Mac will be asked to move to \$\{target\}\. Each Mac moves when you run one command on it: ks-flow store-switch --go/);
});

test('a daemon held on a store this Mac left: the feed carries its sentence, and every board write answers with it', () => {
  const sentence = 'This Mac started on a store it left on 2026-11-23. Nothing is written. Put the store lines back in /x/.env (they are: DB_PROVIDER=firestore), or run: ks-flow store-switch --go --carry-this-store';
  writeJson(join(t.dir, STORE_COPY_FILE), { v: 1, state: 'copying', reason: 'this Mac left this store', sentence, left: { at: '2026-11-23T09:00:00.000Z', to: 'Firestore (project ks-flow-test)' }, updatedAt: '2026-11-30T09:00:00.000Z' });
  const doc = peersFeedKeys(t.dir, 'A').find((k) => k.key === 'settings')?.docs[0] as Record<string, unknown>;
  assert.deepEqual(doc.storeLeft, { at: '2026-11-23T09:00:00.000Z', to: 'Firestore (project ks-flow-test)', sentence });
  assert.equal(readOnlyReason(t.dir), sentence);
  // The held daemon wrote device.json first: the store it started on, with held: 'left'.
  writeJson(join(t.dir, 'device.json'), { deviceId: 'A', defaultName: 'A', label: null, name: null, deviceCount: 1, store: { kind: 'pocketbase', project: null, held: 'left' } });
  const doc2 = peersFeedKeys(t.dir, 'A').find((k) => k.key === 'settings')?.docs[0] as Record<string, unknown>;
  assert.deepEqual(doc2.storeLeft, { at: '2026-11-23T09:00:00.000Z', to: 'Firestore (project ks-flow-test)', sentence, on: { kind: 'pocketbase', project: null } });
  assert.equal(doc2.storeRecopy, null);
  writeJson(join(t.dir, STORE_COPY_FILE), { v: 1, state: 'done', reason: null, updatedAt: '2026-11-30T09:01:00.000Z' });
  assert.equal(readOnlyReason(t.dir), null);
});

test('a daemon held because this Mac ran 0.9 after its copy: the feed carries the sentence, and every board write answers with it', () => {
  const sentence = "This Mac ran ks-flow 0.9 after its data was copied on 2026-11-20. What 0.9 wrote since is not in this Mac's part of the store. Run: ks-flow port-store recopy";
  writeJson(join(t.dir, STORE_COPY_FILE), { v: 1, state: 'copying', reason: 'this Mac ran ks-flow 0.9 after its copy', sentence, recopy: { copiedAt: '2026-11-20T09:00:00.000Z', lastSeenAt: '2026-11-20T10:00:00.000Z' }, updatedAt: '2026-11-30T09:00:00.000Z' });
  const doc = peersFeedKeys(t.dir, 'A').find((k) => k.key === 'settings')?.docs[0] as Record<string, unknown>;
  assert.deepEqual(doc.storeRecopy, { copiedAt: '2026-11-20T09:00:00.000Z', lastSeenAt: '2026-11-20T10:00:00.000Z', sentence });
  assert.equal(doc.storeLeft, null);
  assert.equal(readOnlyReason(t.dir), sentence);
  writeJson(join(t.dir, STORE_COPY_FILE), { v: 1, state: 'done', reason: null, updatedAt: '2026-11-30T09:01:00.000Z' });
  assert.equal(readOnlyReason(t.dir), null);
  assert.equal((peersFeedKeys(t.dir, 'A').find((k) => k.key === 'settings')?.docs[0] as Record<string, unknown>).storeRecopy, null);
});

test('the board reads the store from .env first: a store line there wins over the environment it was started from; other keys do not', () => {
  // Started from a session that still carries the old store and the plugin's own db_provider.
  process.env.DB_PROVIDER = 'pocketbase';
  process.env.CLAUDE_PLUGIN_OPTION_db_provider = 'pocketbase';
  process.env.GCS_BUCKET = 'from-the-environment';
  writeFileSync(join(t.dir, '.env'), 'DB_PROVIDER=firestore\nFIRESTORE_MODE=cloud\nFIREBASE_PROJECT_ID=ks-flow-test\nGCS_BUCKET=from-env-file\n');
  const c = serverConfig();
  assert.equal(c.dbProvider, 'firestore');
  assert.equal(c.gcpProjectId, 'ks-flow-test');
  assert.equal(loadBoardConfig().dbProvider, 'firestore');
  assert.equal(process.env.GCS_BUCKET, 'from-the-environment');
  // Without a store line, the environment decides, as before.
  writeFileSync(join(t.dir, '.env'), 'GCS_BUCKET=b\n');
  process.env.DB_PROVIDER = 'pocketbase';
  delete process.env.CLAUDE_PLUGIN_OPTION_db_provider;
  assert.equal(serverConfig().dbProvider, 'pocketbase');
  writeFileSync(join(t.dir, '.env'), '');
});

test('the board’s choice parser, words and file name are the daemon’s', async () => {
  const src = (await import(pathToFileURL(join(process.cwd(), '..', 'src', 'lib', 'store-choice.ts')).href)) as {
    parseChoice: (v: unknown) => unknown;
    placeText: (p: { kind: string; project?: string | null }) => string;
    SWITCH_FILE: string;
  };
  assert.equal(STORE_SWITCH_FILE, src.SWITCH_FILE);
  for (const v of [
    { kind: 'pocketbase', at: 'x' },
    { kind: 'firestore', project: 'ks-flow-test', at: 'x' },
    { kind: 'firestore', project: 'BAD', at: 'x' },
    { kind: 'firestore', at: 'x' },
    { kind: 'pocketbase' },
    null,
    { kind: 'pocketbase', at: 'x', key: 'k' },
  ]) {
    assert.deepEqual(parseStoreChoice(v), src.parseChoice(v));
  }
  for (const p of [{ kind: 'pocketbase' }, { kind: 'firestore', project: 'ks-flow-test' }] as const) assert.equal(storePlaceText(p), src.placeText(p));
});

test('a store move\'s lock: every board write answers 409 with its sentence, Settings → Store says it and offers nothing else, and the feed follows the file', async () => {
  writeJson(join(t.dir, MOVE_LOCK_FILE), { v: 1, pid: 4242, at: '2026-11-30T09:00:00.000Z', from: { kind: 'pocketbase', project: null }, to: { kind: 'firestore', project: 'ks-flow-test' } });
  try {
    assert.equal(readOnlyReason(t.dir), MOVING_SENTENCE);
    const res = await readOnlyResponse();
    assert.equal(res?.status, 409);
    assert.deepEqual(await res?.json(), { error: MOVING_SENTENCE, readOnly: true, moving: true });
    const doc = peersFeedKeys(t.dir, 'A').find((k) => k.key === 'settings')?.docs[0] as Record<string, unknown>;
    assert.deepEqual(doc.storeMoving, { at: '2026-11-30T09:00:00.000Z', from: { kind: 'pocketbase' }, to: { kind: 'firestore', project: 'ks-flow-test' }, sentence: MOVING_SENTENCE });
    const FS = { kind: 'firestore' as const, project: 'ks-flow-test', at: '2026-11-30T09:00:00.000Z' };
    assert.deepEqual(storeLines({ state: { kind: 'pocketbase', state: 'other' }, choice: FS, moving: doc.storeMoving as never }), [
      { text: 'a store move from PocketBase to Firestore (project ks-flow-test) (started 2026-11-30)', warn: true },
      { text: MOVING_SENTENCE, warn: true },
    ]);
    assert.match(MOVING_SENTENCE, /^A store move is running, or stopped half way, on this Mac\. If no move is running, run: ks-flow store-switch --back$/);
    const src = readFileSync(join(process.cwd(), '..', 'src', 'lib', 'move-lock.ts'), 'utf8');
    assert.ok(src.includes(`export const MOVING_SENTENCE = '${MOVING_SENTENCE}';`), 'the same sentence as the daemon');
  } finally {
    rmSync(join(t.dir, MOVE_LOCK_FILE), { force: true });
  }
  assert.equal(readOnlyReason(t.dir), null);
  const page = readFileSync(join(process.cwd(), 'app', 'settings', 'page.tsx'), 'utf8');
  assert.ok(!page.includes('--yes'), 'the page never offers --yes');
  assert.match(page, /moving: here \? settings\.storeMoving : null/);
});

test('the board reads .env by the one rule: every case of the shared table (src/lib/env-cases.json)', () => {
  const table = (JSON.parse(readFileSync(join(process.cwd(), '..', 'src', 'lib', 'env-cases.json'), 'utf8')) as { cases: Array<{ name: string; text: string; want: Record<string, string | null>; refused: { key: string; line: number } | null }> }).cases;
  for (const c of table) {
    const lines = parseEnvLines(c.text);
    for (const [k, v] of Object.entries(c.want)) assert.equal(lines.get(k)?.value ?? null, v, `${c.name}: ${k}`);
    const bad = providerProblem(lines, '/data/.env');
    if (c.refused) assert.ok(bad?.startsWith(`Line ${c.refused.line} of /data/.env (${c.refused.key}=`), `${c.name}: ${bad}`);
    else assert.equal(bad, null, c.name);
  }
  // The key file is pinned here too.
  process.env.CLAUDE_PLUGIN_OPTION_firestore_credentials = '/from/env.json';
  writeFileSync(join(t.dir, '.env'), 'FIRESTORE_CREDENTIALS=/from/file.json # the key\n');
  assert.equal(serverConfig().credentials, '/from/file.json');
  writeFileSync(join(t.dir, '.env'), 'DB_PROVIDER=Mongo\n');
  assert.throws(() => serverConfig(), /Line 1 of .*\.env \(DB_PROVIDER=Mongo\) names no store ks-flow knows/);
  writeFileSync(join(t.dir, '.env'), '');
  delete process.env.CLAUDE_PLUGIN_OPTION_firestore_credentials;
  delete process.env.FIRESTORE_CREDENTIALS;
});

test('an empty provider line is no line for the board too: nothing refused, the pair does not win; an empty plain line beside a filled option line lets the option win', async () => {
  const { loadEnvFile } = await import('@/lib/envfile');
  const keep = { a: process.env.CLAUDE_PLUGIN_OPTION_db_provider, b: process.env.DB_PROVIDER };
  try {
    process.env.CLAUDE_PLUGIN_OPTION_db_provider = 'firestore';
    process.env.DB_PROVIDER = 'firestore';
    writeFileSync(join(t.dir, '.env'), 'DB_PROVIDER=\n');
    assert.doesNotThrow(() => loadEnvFile(join(t.dir, '.env')));
    assert.equal(process.env.CLAUDE_PLUGIN_OPTION_db_provider, 'firestore');
    assert.equal(process.env.DB_PROVIDER, 'firestore');
    writeFileSync(join(t.dir, '.env'), 'DB_PROVIDER=\nCLAUDE_PLUGIN_OPTION_db_provider=pocketbase\n');
    loadEnvFile(join(t.dir, '.env'));
    assert.equal(process.env.CLAUDE_PLUGIN_OPTION_db_provider, 'pocketbase');
    assert.equal(process.env.DB_PROVIDER, undefined);
    assert.equal(parseEnvLines('DB_PROVIDER=\nDB_PROVIDER=firestore\n').has('DB_PROVIDER'), false);
    assert.equal(parseEnvLines('FIRESTORE_ROOT=\n').get('FIRESTORE_ROOT')?.value, '');
  } finally {
    writeFileSync(join(t.dir, '.env'), '');
    for (const [k, v] of [['CLAUDE_PLUGIN_OPTION_db_provider', keep.a], ['DB_PROVIDER', keep.b]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('a board write that waits in the outbox names the store it was written for', async () => {
  const store = outboxStore({ firestoreMode: 'cloud', gcpProjectId: 'ks-flow-test', firestoreRoot: 'ksFlowDevices', dataDir: t.dir });
  assert.deepEqual(store, { provider: 'firestore', project: 'ks-flow-test', mode: 'cloud', root: 'ksFlowDevices/A' });
  await writeOrQueue(t.dir, [{ op: 'set', path: 'ksFlowDevices/A/reminders/x', data: { uid: 'x' } }], async () => Promise.reject(Object.assign(new Error('offline'), { code: 'UNAVAILABLE' })), store);
  assert.deepEqual(outboxEntries(t.dir)[0].store, store);
  rmSync(join(t.dir, 'outbox'), { recursive: true, force: true });
});

// ── PocketBase's address: the board reads POCKETBASE_URL / POCKETBASE_PORT as the daemon does (spec section 32, item 25) ──

test('the board reaches the server the daemon starts: the port is the plugin option alone (no raw POCKETBASE_PORT), an empty POCKETBASE_URL line is no URL, in loadBoardConfig and serverConfig', () => {
  const names = ['CLAUDE_PLUGIN_OPTION_pocketbase_port', 'POCKETBASE_PORT', 'POCKETBASE_URL'];
  const keep = Object.fromEntries(names.map((k) => [k, process.env[k]]));
  const cases: Array<[string, Record<string, string>, string]> = [
    ['nothing set', {}, 'http://127.0.0.1:8090'],
    ['the option names the port', { CLAUDE_PLUGIN_OPTION_pocketbase_port: '9100' }, 'http://127.0.0.1:9100'],
    ['an empty option is the default port', { CLAUDE_PLUGIN_OPTION_pocketbase_port: '' }, 'http://127.0.0.1:8090'],
    ['an option that is no number is the default port, as the daemon takes it', { CLAUDE_PLUGIN_OPTION_pocketbase_port: 'abc' }, 'http://127.0.0.1:8090'],
    ['a raw POCKETBASE_PORT is not read: the daemon starts PocketBase on 8090', { POCKETBASE_PORT: '9200' }, 'http://127.0.0.1:8090'],
    ['the option wins over a raw port', { CLAUDE_PLUGIN_OPTION_pocketbase_port: '9100', POCKETBASE_PORT: '9200' }, 'http://127.0.0.1:9100'],
    ['a URL is used as it is', { POCKETBASE_URL: 'http://127.0.0.1:9300', CLAUDE_PLUGIN_OPTION_pocketbase_port: '9100' }, 'http://127.0.0.1:9300'],
    ['an empty URL is no URL', { POCKETBASE_URL: '', CLAUDE_PLUGIN_OPTION_pocketbase_port: '9100' }, 'http://127.0.0.1:9100'],
  ];
  try {
    for (const [name, env, want] of cases) {
      for (const k of names) delete process.env[k];
      Object.assign(process.env, env);
      writeFileSync(join(t.dir, '.env'), '');
      assert.equal(loadBoardConfig().pocketbaseUrl, want, `${name} (board config)`);
      assert.equal(serverConfig().pocketbaseUrl, want, `${name} (server config)`);
    }
    // The same through .env: an empty URL line, and a port line the daemon does not read.
    for (const k of names) delete process.env[k];
    writeFileSync(join(t.dir, '.env'), 'POCKETBASE_URL=\nPOCKETBASE_PORT=9200\n');
    assert.equal(loadBoardConfig().pocketbaseUrl, 'http://127.0.0.1:8090');
    for (const k of names) delete process.env[k];
    writeFileSync(join(t.dir, '.env'), 'POCKETBASE_URL=http://127.0.0.1:9400\n');
    assert.equal(serverConfig().pocketbaseUrl, 'http://127.0.0.1:9400');
  } finally {
    writeFileSync(join(t.dir, '.env'), '');
    for (const k of names) {
      if (keep[k] === undefined) delete process.env[k];
      else process.env[k] = keep[k];
    }
  }
});

test('the board deletes every CR of a line, not only the ends: line numbers and the raw value are those of the line; a byte-order mark reads as part of the spaces before the key', () => {
  const lines = parseEnvLines('# c\r\nFIREBASE_PROJECT_ID=p-\rone\r\n\r\nDB_PRO\rVIDER = fire\rstore # x\r\nFIRESTORE_ROOT="r\root"\r\n');
  assert.deepEqual(
    [...lines].map(([k, v]) => [k, v.value, v.line, v.raw]),
    [
      ['FIREBASE_PROJECT_ID', 'p-one', 2, 'p-one'],
      ['DB_PROVIDER', 'firestore', 4, 'firestore # x'],
      ['FIRESTORE_ROOT', 'root', 5, '"root"'],
    ],
  );
  assert.equal(parseEnvLines('﻿DB_PROVIDER=firestore\n').get('DB_PROVIDER')?.value, 'firestore');
});
