// Tests for lib/child-env.ts — what a child of the daemon or the board does not inherit.
// Fake token values only; a real child process shows what it sees.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnv, loadedNames, noteLoaded } from './child-env.js';
import { loadDataEnv } from './envfile.js';
import { stepEnv } from './device-commands.js';
import { jobEnv } from './plugin-jobs.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..'); // the plugin folder

// A fake `security` (the Keychain) that answers for SLACK_TOKEN only, and a config folder.
const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-child-env-'));
const security = join(dir, 'security');
writeFileSync(security, `#!/bin/bash\ncase "$*" in *SLACK_TOKEN*) printf 'fake-slack-token' ;; *) exit 44 ;; esac\n`);
chmodSync(security, 0o755);
mkdirSync(join(dir, 'config'));
writeFileSync(join(dir, 'config', 'keel.env'), 'KEEL_MEMORY_DIR=/fake/memory\n');
const envFile = join(dir, '.env');
writeFileSync(envFile, ['POCKETBASE_ADMIN_PASSWORD=fake-pb', 'FIRESTORE_CREDENTIALS=/fake/key.json', 'ALREADY_THERE=from-file', ''].join('\n'));

test('what the loaders put into process.env is dropped from a child; what was already there stays', () => {
  process.env.KEEL_SECURITY_BIN = security;
  process.env.KEEL_CONFIG_DIR = join(dir, 'config');
  process.env.ALREADY_THERE = 'real-env';
  process.env.LINEAR_API_KEY = 'real-env-linear'; // the store would have supplied one too: the real environment wins
  loadDataEnv(envFile);

  // The loaders did their job for this process.
  assert.equal(process.env.POCKETBASE_ADMIN_PASSWORD, 'fake-pb');
  assert.equal(process.env.SLACK_TOKEN, 'fake-slack-token');
  assert.equal(process.env.ALREADY_THERE, 'real-env');

  const names = loadedNames();
  for (const n of ['POCKETBASE_ADMIN_PASSWORD', 'FIRESTORE_CREDENTIALS', 'SLACK_TOKEN', 'KEEL_MEMORY_DIR']) assert.ok(names.includes(n), `${n} recorded`);
  assert.ok(!names.includes('ALREADY_THERE') && !names.includes('LINEAR_API_KEY'), 'a name the real environment had is not recorded');

  const child = childEnv();
  for (const n of ['POCKETBASE_ADMIN_PASSWORD', 'FIRESTORE_CREDENTIALS', 'SLACK_TOKEN', 'KEEL_MEMORY_DIR']) assert.equal(child[n], undefined, `${n} reaches no child`);
  assert.equal(child.ALREADY_THERE, 'real-env');
  assert.equal(child.LINEAR_API_KEY, 'real-env-linear');
  assert.ok(child.PATH);
  assert.equal(process.env.SLACK_TOKEN, 'fake-slack-token', "the daemon's own environment is unchanged");
});

test('a real child process sees none of them', () => {
  const r = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify(Object.keys(process.env)))'], { env: childEnv(), encoding: 'utf8' });
  const seen = JSON.parse(r.stdout) as string[];
  for (const n of ['SLACK_TOKEN', 'POCKETBASE_ADMIN_PASSWORD', 'FIRESTORE_CREDENTIALS']) assert.ok(!seen.includes(n), `${n} reached the child`);
  assert.ok(seen.includes('PATH') && seen.includes('ALREADY_THERE'));
});

test('childEnv works on any base, and a plugin job gets the same filter on top of its own', () => {
  noteLoaded('SOME_LOADED_NAME');
  assert.deepEqual(childEnv({ A: '1', SOME_LOADED_NAME: 'x' }), { A: '1' });
  const job = jobEnv({ PATH: '/bin', SOME_LOADED_NAME: 'x', SLACK_TOKEN: 't', ALREADY_THERE: 'y', DB_PROVIDER: 'firestore' }, '/plugin');
  assert.equal(job.SOME_LOADED_NAME, undefined);
  assert.equal(job.SLACK_TOKEN, undefined);
  assert.equal(job.DB_PROVIDER, undefined);
  assert.equal(job.ALREADY_THERE, 'y');
  assert.equal(job.KEEL_PLUGIN_ROOT, '/plugin');
});

test("a device command's step gets the filtered environment, try mode's variables and its own two on top", () => {
  noteLoaded('STEP_TOKEN');
  process.env.STEP_TOKEN = 'fake';
  const env = stepEnv({ env: { KEEL_TRY: '1' } }, '/node/bin');
  assert.equal(env.STEP_TOKEN, undefined);
  assert.equal(env.KEEL_TRY, '1');
  assert.equal(env.KEEL_BOARD_NODE_DIR, '/node/bin');
  assert.equal(env.KEEL_COMMAND, '1');
  assert.ok(env.PATH);
  assert.equal(stepEnv({}, '/n', { A: '1', STEP_TOKEN: 'x' }).A, '1');
});

test("the board server's copy is the same file", () => {
  assert.equal(readFileSync(join(ROOT, 'web', 'lib', 'child-env.ts'), 'utf8'), readFileSync(join(HERE, 'child-env.ts'), 'utf8'));
});

// Every place keel-board starts a command that can open a session or run an agent passes childEnv.
// (A command that is only a system tool — git, ps, lsof, tar, zstd, open, osascript, which, brew — keeps the plain environment.)
// A site counts only where the filtered environment is handed to a child: `env: childEnv(`, `env: { ...childEnv(`,
// `const env = { ...childEnv(`, `env: stepEnv(` or the plugin-job filter `Object.entries(childEnv(`; an import,
// a comment or a bare mention does not.
const SITE = /\benv\b[^=;{}]{0,40}?[:=]\s*(?:\{[^{}]*?\.\.\.)?(?:childEnv|stepEnv)\(|Object\.entries\(childEnv\(/g;
const withoutComments = (text: string): string =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*)/.test(l))
    .join('\n');

test('the spawn-site matcher takes real sites and ignores comments and mentions', () => {
  const count = (t: string) => (withoutComments(t).match(SITE) ?? []).length;
  assert.equal(count("spawn(x, [], { env: childEnv() })"), 1);
  assert.equal(count("const env = { ...childEnv(), PATH: p };"), 1);
  assert.equal(count("const env: NodeJS.ProcessEnv = { ...plistOptions(), ...childEnv(), A: '1' };"), 1);
  assert.equal(count("{\n  env: {\n    ...childEnv(),\n    A: 1,\n  },\n}"), 1);
  assert.equal(count("run({ env: stepEnv(step, dir) })"), 1);
  assert.equal(count("// env: childEnv() is passed here\n/* env: childEnv() */\n * env: childEnv()\nconst a = childEnv();\nimport { childEnv } from './child-env.js';"), 0);
  assert.equal(count("spawn(x, [], { env: process.env }) // childEnv( would be better"), 0);
});

test('the spawn sites pass childEnv', () => {
  const sites: Record<string, number> = {
    'src/daemon.ts': 5, // four childEnv sites and the device command's step, through stepEnv
    'src/lib/master.ts': 1,
    'src/lib/plugin-jobs.ts': 1,
    'src/update.ts': 4,
    'src/lib/projects.ts': 3,
    'src/lib/project-sources.ts': 2,
    'src/lib/ksroot.ts': 1,
    'src/lib/auto-ready.ts': 2,
    'src/lib/linear-sync.ts': 1,
    'web/lib/shellrun.ts': 1,
    'web/lib/streamproc.ts': 1,
    'web/lib/detachedStream.ts': 1,
    'web/lib/profileServer.ts': 1,
    'web/app/api/run-command/route.ts': 2,
    'web/app/api/auto/route.ts': 1,
    'web/app/api/projects/stop/route.ts': 1,
    'web/app/api/transcript-backup/route.ts': 1,
    'web/app/api/backup-runs/route.ts': 1,
  };
  for (const [file, count] of Object.entries(sites)) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    assert.ok(/child-env/.test(text) || /stepEnv/.test(text), `${file} imports child-env`);
    const uses = (withoutComments(text).match(SITE) ?? []).length;
    assert.ok(uses >= count, `${file}: ${uses} sites that pass childEnv to a child, at least ${count} expected`);
  }
});

test("the Linear ribbon's CLI keeps the key keel-board loaded, the only token a child gets", () => {
  const text = withoutComments(readFileSync(join(ROOT, 'src', 'lib', 'linear-sync.ts'), 'utf8'));
  assert.ok(/LINEAR_API_KEY:\s*process\.env\.LINEAR_API_KEY/.test(text));
});
