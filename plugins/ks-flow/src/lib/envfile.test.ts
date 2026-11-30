// One place names the store: the data folder's .env (docs/ks-flow-links-spec.md
// section 23, finding A2). For the names that pick the store a line in .env
// wins over the environment, in lib/envfile.ts (what lib/config.ts loads), in
// the board's twin (web/test/store.test.ts) and in bootstrap.sh
// (bootstrap-store-env.test.ts). Every other key keeps the old rule: the real
// environment wins. The environment here is a copy, put back after each test.
import { strict as assert } from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { configFromEnv } from './config.js';
import { applyEnvValues, loadEnvFile, parseEnvLines, parseEnvText, providerProblem, STORE_ENV_NAMES } from './envfile.js';
import { cleanTmp, tmpDir } from './peer/peer-kit.test.js';
import { envPlace, parseEnv } from './store-env.js';

after(cleanTmp);

const KEEP = [...STORE_ENV_NAMES, 'GCS_BUCKET', 'FIRESTORE_CREDENTIALS', 'KS_TEST_OTHER'];
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(KEEP.map((k) => [k, process.env[k]]));
  for (const k of KEEP) delete process.env[k];
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const envFile = (text: string): string => {
  const p = join(tmpDir(), '.env');
  writeFileSync(p, text);
  return p;
};

test('a store line in .env wins over the environment, the plugin option included; other keys keep the environment', () => {
  // A long-lived session still carries the old store, and the plugin's own db_provider setting says PocketBase.
  process.env.DB_PROVIDER = 'pocketbase';
  process.env.CLAUDE_PLUGIN_OPTION_db_provider = 'pocketbase';
  process.env.CLAUDE_PLUGIN_OPTION_gcp_project_id = 'old-project';
  process.env.GCS_BUCKET = 'from-the-environment';
  loadEnvFile(envFile('DB_PROVIDER=firestore\nFIRESTORE_MODE=cloud\nFIREBASE_PROJECT_ID=ks-flow-test\nGCS_BUCKET=from-env-file\nKS_TEST_OTHER=x\n'));
  assert.equal(process.env.DB_PROVIDER, 'firestore');
  assert.equal(process.env.CLAUDE_PLUGIN_OPTION_db_provider, undefined, 'the pair takes .env: the option the file does not name is dropped');
  assert.equal(process.env.CLAUDE_PLUGIN_OPTION_gcp_project_id, undefined);
  assert.equal(process.env.FIREBASE_PROJECT_ID, 'ks-flow-test');
  assert.equal(process.env.GCS_BUCKET, 'from-the-environment', 'any other key: the real environment wins, as before');
  assert.equal(process.env.KS_TEST_OTHER, 'x');
  const cfg = configFromEnv();
  assert.equal(cfg.dbProvider, 'firestore');
  assert.equal(cfg.gcpProjectId, 'ks-flow-test');
  assert.equal(cfg.firestoreMode, 'cloud');
});

test('the plugin-option form in .env wins over its plain form in .env, as config reads them; the first line of a key counts', () => {
  loadEnvFile(envFile('CLAUDE_PLUGIN_OPTION_db_provider=pocketbase\nDB_PROVIDER=firestore\nDB_PROVIDER=nonsense\n'));
  assert.equal(configFromEnv().dbProvider, 'pocketbase');
  assert.equal(process.env.DB_PROVIDER, 'firestore');
});

test('without a store line in .env everything is as before: the environment and the plugin settings decide', () => {
  process.env.CLAUDE_PLUGIN_OPTION_db_provider = 'firestore';
  process.env.CLAUDE_PLUGIN_OPTION_gcp_project_id = 'env-project';
  process.env.CLAUDE_PLUGIN_OPTION_firestore_mode = 'cloud';
  loadEnvFile(envFile('GCS_BUCKET=b\n# DB_PROVIDER=pocketbase (a comment names nothing)\n'));
  assert.equal(process.env.CLAUDE_PLUGIN_OPTION_db_provider, 'firestore');
  assert.equal(configFromEnv().dbProvider, 'firestore');
  assert.equal(configFromEnv().gcpProjectId, 'env-project');
  assert.equal(process.env.GCS_BUCKET, 'b', 'a key the environment lacks is filled from .env');
});

test('FIRESTORE_ROOT is a pair of its own: a root line does not drop the provider set elsewhere', () => {
  process.env.CLAUDE_PLUGIN_OPTION_db_provider = 'firestore';
  process.env.CLAUDE_PLUGIN_OPTION_gcp_project_id = 'env-project';
  process.env.CLAUDE_PLUGIN_OPTION_firestore_mode = 'cloud';
  process.env.FIRESTORE_ROOT = 'fromEnv';
  loadEnvFile(envFile('CLAUDE_PLUGIN_OPTION_firestore_root=myRoot\n'));
  const cfg = configFromEnv();
  assert.equal(cfg.dbProvider, 'firestore');
  assert.equal(cfg.firestoreRoot, 'myRoot');
  assert.equal(process.env.FIRESTORE_ROOT, undefined);
});

test('parseEnvText and applyEnvValues: quotes off, comments and lines without = skipped, an empty value is a value (an empty provider line is not: it is no line)', () => {
  const f = parseEnvText('# c\nA="x y"\nB=\'z\'\nnot a line\nFIRESTORE_ROOT=\nDB_PROVIDER=\n');
  assert.deepEqual([...f.entries()], [['A', 'x y'], ['B', 'z'], ['FIRESTORE_ROOT', '']]);
  const env: NodeJS.ProcessEnv = { FIRESTORE_ROOT: 'x', CLAUDE_PLUGIN_OPTION_firestore_root: 'x', DB_PROVIDER: 'firestore', A: 'kept' };
  applyEnvValues(env, f);
  assert.deepEqual(env, { FIRESTORE_ROOT: '', DB_PROVIDER: 'firestore', A: 'kept', B: 'z' });
});

test('an empty provider line is no line: the pair does not win over the environment', () => {
  const env: NodeJS.ProcessEnv = { CLAUDE_PLUGIN_OPTION_db_provider: 'firestore', DB_PROVIDER: 'firestore' };
  applyEnvValues(env, parseEnvText('DB_PROVIDER=\n'));
  assert.deepEqual(env, { CLAUDE_PLUGIN_OPTION_db_provider: 'firestore', DB_PROVIDER: 'firestore' });
  // The same through loadEnvFile, which does not throw on it.
  process.env.CLAUDE_PLUGIN_OPTION_db_provider = 'firestore';
  process.env.DB_PROVIDER = 'firestore';
  assert.doesNotThrow(() => loadEnvFile(envFile('DB_PROVIDER=\n')));
  assert.equal(process.env.CLAUDE_PLUGIN_OPTION_db_provider, 'firestore');
  assert.equal(process.env.DB_PROVIDER, 'firestore');
});

test('an empty plain provider line beside a filled option line: the option line makes the pair win, the plain name is dropped', () => {
  const env: NodeJS.ProcessEnv = { CLAUDE_PLUGIN_OPTION_db_provider: 'firestore', DB_PROVIDER: 'firestore' };
  applyEnvValues(env, parseEnvText('DB_PROVIDER=\nCLAUDE_PLUGIN_OPTION_db_provider=pocketbase\n'));
  assert.deepEqual(env, { CLAUDE_PLUGIN_OPTION_db_provider: 'pocketbase' });
  process.env.DB_PROVIDER = 'firestore';
  loadEnvFile(envFile('DB_PROVIDER=\nCLAUDE_PLUGIN_OPTION_db_provider=pocketbase\n'));
  assert.equal(process.env.CLAUDE_PLUGIN_OPTION_db_provider, 'pocketbase');
  assert.equal(process.env.DB_PROVIDER, undefined);
});

test('an empty first provider line is the key\'s line; every other store name keeps its empty value as a line that wins', () => {
  assert.equal(parseEnvLines('DB_PROVIDER=\nDB_PROVIDER=firestore\n').has('DB_PROVIDER'), false);
  process.env.FIRESTORE_ROOT = 'fromEnv';
  loadEnvFile(envFile('FIRESTORE_ROOT=\n'));
  assert.equal(process.env.FIRESTORE_ROOT, '', 'an empty FIRESTORE_ROOT= is a line: its pair wins');
});

test('envPlace: an empty provider line is as no provider line', () => {
  const place = envPlace(parseEnv('DB_PROVIDER=\nFIRESTORE_MODE=cloud\nFIREBASE_PROJECT_ID=p\n'));
  assert.deepEqual(place, { kind: 'firestore', project: 'p', mode: 'cloud' });
  assert.deepEqual(envPlace(parseEnv('DB_PROVIDER=\nFIRESTORE_MODE=cloud\nFIREBASE_PROJECT_ID=p\n')), envPlace(parseEnv('FIRESTORE_MODE=cloud\nFIREBASE_PROJECT_ID=p\n')));
  assert.deepEqual(envPlace(parseEnv('DB_PROVIDER=\n')), { kind: 'pocketbase', project: null });
});

// ── one rule in every reader: the shared table (lib/env-cases.json) ──────────

interface EnvCase {
  name: string;
  text: string;
  want: Record<string, string | null>;
  refused: { key: string; line: number } | null;
}
const TABLE = (JSON.parse(readFileSync(join(import.meta.dirname, 'env-cases.json'), 'utf8')) as { cases: EnvCase[] }).cases;

test('the shared table of .env cases: parseEnvLines and providerProblem read each one as the table says', () => {
  assert.ok(TABLE.length >= 10);
  for (const c of TABLE) {
    const lines = parseEnvLines(c.text);
    for (const [k, v] of Object.entries(c.want)) assert.equal(lines.get(k)?.value ?? null, v, `${c.name}: ${k}`);
    const bad = providerProblem(lines, '/data/.env');
    if (!c.refused) assert.equal(bad, null, c.name);
    else {
      assert.ok(bad?.startsWith(`Line ${c.refused.line} of /data/.env (${c.refused.key}=`), `${c.name}: ${bad}`);
      assert.match(bad!, /names no store ks-flow knows: write DB_PROVIDER=pocketbase or DB_PROVIDER=firestore there, then run ks-flow restart\.$/);
      // loadEnvFile refuses with that sentence, and changes nothing.
      process.env.KS_TEST_OTHER = 'kept';
      assert.throws(() => loadEnvFile(envFile(c.text)), /names no store ks-flow knows/);
      assert.equal(process.env.KS_TEST_OTHER, 'kept');
    }
  }
});

test('the Firestore key file is a pinned name: a line in .env wins over the environment, the option form included', () => {
  process.env.CLAUDE_PLUGIN_OPTION_firestore_credentials = '/from/the/environment.json';
  process.env.FIRESTORE_CREDENTIALS = '/also/from/the/environment.json';
  loadEnvFile(envFile('FIRESTORE_CREDENTIALS="/from/the/file.json" # the key\n'));
  assert.equal(process.env.CLAUDE_PLUGIN_OPTION_firestore_credentials, undefined);
  assert.equal(configFromEnv().firestoreCredentials, '/from/the/file.json');
  // Without a line, the environment decides as before.
  process.env.CLAUDE_PLUGIN_OPTION_firestore_credentials = '/from/the/environment.json';
  loadEnvFile(envFile('GCS_BUCKET=b\n'));
  assert.equal(configFromEnv().firestoreCredentials, '/from/the/environment.json');
  assert.ok(STORE_ENV_NAMES.includes('FIRESTORE_CREDENTIALS') && STORE_ENV_NAMES.includes('CLAUDE_PLUGIN_OPTION_firestore_credentials'));
});

test('upper case and a trailing comment reach the config as a store: DB_PROVIDER=Firestore # moved', () => {
  loadEnvFile(envFile('DB_PROVIDER=Firestore # moved\nFIRESTORE_MODE=cloud\nFIREBASE_PROJECT_ID=p-123456\n'));
  assert.equal(configFromEnv().dbProvider, 'firestore');
});

test('every CR of a line is deleted, not only the ends: a CR inside a value or a key; line numbers and the raw value are those of the line', () => {
  const lines = parseEnvLines('# c\r\nFIREBASE_PROJECT_ID=p-\rone\r\n\r\nDB_PRO\rVIDER = fire\rstore # x\r\nFIRESTORE_ROOT="r\root"\r\n');
  assert.deepEqual(
    [...lines].map(([k, v]) => [k, v.value, v.line, v.raw]),
    [
      ['FIREBASE_PROJECT_ID', 'p-one', 2, 'p-one'],
      ['DB_PROVIDER', 'firestore', 4, 'fire\rstore # x'.replace(/\r/g, '')],
      ['FIRESTORE_ROOT', 'root', 5, '"root"'],
    ],
  );
  // A line that starts with a byte-order mark reads as its key.
  assert.equal(parseEnvLines('﻿DB_PROVIDER=firestore\n').get('DB_PROVIDER')?.value, 'firestore');
});

test('POCKETBASE_URL and POCKETBASE_PORT: the daemon starts PocketBase on the option port alone (a raw POCKETBASE_PORT is not read), and an empty URL is no URL (the board reads both the same, web/lib/pbEndpoint.ts)', () => {
  const names = ['CLAUDE_PLUGIN_OPTION_pocketbase_port', 'POCKETBASE_PORT', 'POCKETBASE_URL'];
  const keep = Object.fromEntries(names.map((k) => [k, process.env[k]]));
  const cases: Array<[Record<string, string>, number, string]> = [
    [{}, 8090, 'http://127.0.0.1:8090'],
    [{ CLAUDE_PLUGIN_OPTION_pocketbase_port: '9100' }, 9100, 'http://127.0.0.1:9100'],
    [{ CLAUDE_PLUGIN_OPTION_pocketbase_port: '' }, 8090, 'http://127.0.0.1:8090'],
    [{ CLAUDE_PLUGIN_OPTION_pocketbase_port: 'abc' }, 8090, 'http://127.0.0.1:8090'],
    [{ POCKETBASE_PORT: '9200' }, 8090, 'http://127.0.0.1:8090'],
    [{ POCKETBASE_URL: 'http://127.0.0.1:9300', CLAUDE_PLUGIN_OPTION_pocketbase_port: '9100' }, 9100, 'http://127.0.0.1:9300'],
    [{ POCKETBASE_URL: '', CLAUDE_PLUGIN_OPTION_pocketbase_port: '9100' }, 9100, 'http://127.0.0.1:9100'],
  ];
  try {
    for (const [env, port, url] of cases) {
      for (const k of names) delete process.env[k];
      Object.assign(process.env, env);
      const cfg = configFromEnv();
      assert.equal(cfg.pocketbasePort, port, JSON.stringify(env));
      assert.equal(cfg.pocketbaseUrl, url, JSON.stringify(env));
    }
    // An empty URL line in .env arrives as an empty value (every other store name keeps one): still no URL.
    for (const k of names) delete process.env[k];
    loadEnvFile(envFile('POCKETBASE_URL=\n'));
    assert.equal(configFromEnv().pocketbaseUrl, 'http://127.0.0.1:8090');
  } finally {
    for (const k of names) {
      if (keep[k] === undefined) delete process.env[k];
      else process.env[k] = keep[k];
    }
  }
});
