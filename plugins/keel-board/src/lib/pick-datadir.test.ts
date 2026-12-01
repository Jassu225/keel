// Tests for lib/pick-datadir.ts and lib/datadir.mjs: one data folder per Mac
// (docs/ks-flow-multi-project-spec.md D5), KEEL_BOARD_DATA still overriding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickDataDir } from './pick-datadir.js';
import { macDataDir, resolveDataDir } from './datadir.mjs';

test('pickDataDir: flag, then KEEL_BOARD_DATA, then the per-Mac folder', () => {
  assert.equal(pickDataDir({ flag: '/x', env: { KEEL_BOARD_DATA: '/y' } }).dir, '/x');
  assert.equal(pickDataDir({ env: { KEEL_BOARD_DATA: '/y' } }).dir, '/y');
  const p = pickDataDir({ env: {}, home: '/Users/q' });
  assert.deepEqual(p, { dir: '/Users/q/.claude/plugins/data/keel-board/mac', why: 'this Mac’s data folder', ambiguous: false });
  // A project path option no longer picks a per-repo folder.
  assert.equal(pickDataDir({ env: { CLAUDE_PLUGIN_OPTION_project_path: '/repo' }, home: '/h' }).dir, '/h/.claude/plugins/data/keel-board/mac');
});

test('resolveDataDir: KEEL_BOARD_DATA, else the mac folder, whatever cwd it is given', () => {
  const saved = process.env.KEEL_BOARD_DATA;
  try {
    delete process.env.KEEL_BOARD_DATA;
    assert.equal(resolveDataDir({ cwd: '/some/repo' }), macDataDir());
    assert.equal(resolveDataDir(), macDataDir());
    process.env.KEEL_BOARD_DATA = '/override';
    assert.equal(resolveDataDir({ cwd: '/some/repo' }), '/override');
  } finally {
    if (saved === undefined) delete process.env.KEEL_BOARD_DATA;
    else process.env.KEEL_BOARD_DATA = saved;
  }
});

test('datadir.mjs CLI: --cwd / --project still accepted, print the per-Mac folder', () => {
  const home = mkdtempSync(join(tmpdir(), 'ksf-dd-home-'));
  const mjs = join(fileURLToPath(new URL('.', import.meta.url)), 'datadir.mjs');
  // The test may run from dist/ (compiled) or src: datadir.mjs sits beside this file in src/lib only.
  const src = mjs.includes('/dist/') ? mjs.replace('/dist/', '/') : mjs;
  const env = { ...process.env, HOME: home };
  delete (env as Record<string, string | undefined>).KEEL_BOARD_DATA;
  for (const args of [[], ['--cwd', '/repo'], ['--project', '/repo']]) {
    const out = execFileSync(process.execPath, [src, ...args], { env, encoding: 'utf8' });
    assert.equal(out, join(home, '.claude', 'plugins', 'data', 'keel-board', 'mac'));
  }
});
