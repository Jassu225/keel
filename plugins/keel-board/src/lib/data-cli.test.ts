// `keel-board data …` run as the real CLI (data-cli.ts) against the in-memory store (KEEL_BOARD_DRYRUN=1,
// a fresh store per process), with a throwaway HOME, config folder and data folder: stdin, the plugin
// found through Claude's own files, and the exit codes. The command's logic is tested in plugin-records.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const TSX = pathToFileURL(createRequire(join(SRC, 'package.json')).resolve('tsx')).href;

const json = (path: string, v: unknown): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(v));
};

/** A home with a project `demo-aaaaaa` (followed: tracked.json) where plugin `my-plugin` is switched on and declares `notes`. */
function world() {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'ksf-data-')));
  const data = join(base, 'data');
  const mk = join(base, 'market');
  const project = join(base, 'proj');
  mkdirSync(data);
  mkdirSync(join(base, 'cfg'));
  mkdirSync(project);
  json(join(base, '.claude', 'plugins', 'known_marketplaces.json'), { mk: { source: { source: 'directory', path: mk }, installLocation: mk } });
  json(join(mk, '.claude-plugin', 'marketplace.json'), { name: 'mk', plugins: [{ name: 'my-plugin', source: './plugins/my-plugin' }] });
  json(join(mk, 'plugins', 'my-plugin', '.claude-plugin', 'plugin.json'), { name: 'my-plugin', version: '1.0.0' });
  json(join(mk, 'plugins', 'my-plugin', 'keel-plugin.json'), { data: { collections: ['notes'] } });
  json(join(base, 'cfg', 'projects.json'), { v: 1, projects: { 'demo-aaaaaa': { id: 'demo-aaaaaa', name: 'demo', roots: [project], keelPluginsApplied: ['my-plugin@mk'] } } });
  json(join(data, 'tracked.json'), { [join(project, '.git')]: { id: 'demo-aaaaaa', name: 'demo', root: project, backup: true } });
  return (args: string[], input = '') =>
    spawnSync(process.execPath, ['--import', TSX, join(SRC, 'data-cli.ts'), ...args], {
      cwd: base,
      input,
      env: {
        PATH: process.env.PATH,
        ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
        HOME: base,
        KEEL_BOARD_DATA: data,
        KEEL_CONFIG_DIR: join(base, 'cfg'),
        KEEL_DEVICE_ID: 'test-dev',
        KEEL_BOARD_DRYRUN: '1',
        KEEL_MEMORY_DIR: '',
      },
      encoding: 'utf8',
    });
}

test('keel-board data add: reads the data on stdin, prints the record; project by id or name', () => {
  const cli = world();
  const r = cli(['add', 'my-plugin/notes', '--project', 'demo-aaaaaa', '--device', 'dev-b'], '{"text":"hi"}');
  assert.equal(r.status, 0, r.stderr);
  const rec = JSON.parse(r.stdout);
  assert.deepEqual([rec.plugin, rec.collection, rec.projectId, rec.device, rec.createdBy, rec.data], ['my-plugin', 'notes', 'demo-aaaaaa', 'dev-b', 'test-dev', { text: 'hi' }]);
  assert.equal(cli(['add', 'my-plugin/notes', '--project', 'demo'], '{}').status, 0, 'by name');
});

test('keel-board data: exit 1 when refused (not declared, not switched on, bad input, unknown project, no such record), 0 for an empty list', () => {
  const cli = world();
  const undeclared = cli(['add', 'my-plugin/tasks', '--project', 'demo-aaaaaa'], '{}');
  assert.equal(undeclared.status, 1);
  assert.match(undeclared.stderr, /does not declare the collection "tasks"/);
  assert.equal(cli(['add', 'other-plugin/notes', '--project', 'demo-aaaaaa'], '{}').status, 1);
  assert.match(cli(['add', 'other-plugin/notes', '--project', 'demo-aaaaaa'], '{}').stderr, /not switched on/);
  assert.equal(cli(['add', 'my-plugin/notes', '--project', 'demo-aaaaaa'], 'not json').status, 1);
  assert.equal(cli(['add', 'my-plugin/notes', '--project', 'nope-bbbbbb'], '{}').status, 1);
  assert.equal(cli(['add', 'my-plugin/notes'], '{}').status, 1);
  assert.equal(cli(['get', 'my-plugin/notes', 'missing']).status, 1, 'no such record');
  const list = cli(['list', 'my-plugin/notes', '--project', 'demo-aaaaaa']);
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout), []);
  assert.equal(cli([]).status, 1);
});
