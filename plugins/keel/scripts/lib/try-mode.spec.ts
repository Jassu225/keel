// Run: node --import tsx --test lib/try-mode.spec.ts
// Try mode (KEEL_TRY=1, set only by plugins/keel/board/stash/bin/keel-board-try): the keel
// plugin's SessionStart hook writes nothing outside the try folders. Every case
// runs the real scripts in a throwaway HOME and config folder.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { SCRIPTS_DIR } from './env.js'
import { findStoreProject } from './flow-projects.js'
import { flowDataDir } from './worktree.js'

const PLUGIN_ROOT = join(SCRIPTS_DIR, '..')

function fixture() {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-try-')))
  const home = join(base, 'home')
  const cfg = join(home, '.config', 'keel-try')
  const repo = join(home, 'proj')
  mkdirSync(cfg, { recursive: true })
  mkdirSync(repo, { recursive: true })
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: repo, stdio: 'ignore' })
  git('init', '-q', '-b', 'main')
  git('commit', '-q', '--allow-empty', '-m', 'init')
  // An old (v2) shim, which the hook rewrites once outside try mode.
  const shim = join(home, '.local', 'bin', 'keel')
  writeFileSync(shim, '#!/bin/bash\n# keel-shim v2\nn=keel c=keel\nexit 0\n', { mode: 0o755 })
  // Keel's own copy: without one the hook leaves the old shim.
  const code = join(home, '.keel-copy', '1.0.0')
  mkdirSync(join(code, '.claude-plugin'), { recursive: true })
  writeFileSync(join(code, '.claude-plugin', 'plugin.json'), '{"name":"keel"}')
  const withCopy = () => {
    mkdirSync(join(home, '.keel', 'plugins', 'keel', 'code'), { recursive: true })
    symlinkSync(code, join(home, '.keel', 'plugins', 'keel', 'code', 'current'))
  }
  const run = (more: Record<string, string>) =>
    spawnSync(join(SCRIPTS_DIR, 'ensure-setup.sh'), [], {
      cwd: repo,
      input: JSON.stringify({ cwd: repo }),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        KEEL_CONFIG_DIR: cfg,
        KSC_LEGACY_FILES: '',
        KEEL_SECURITY_BIN: '/usr/bin/false',
        CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT,
        KEEL_PROJECT_ROOT_PATH: repo,
        ...more,
      },
    })
  return { home, cfg, repo, shim, run, withCopy }
}

test('ensure-setup.sh outside try mode: rewrites the old shim and imports the legacy checkout (control)', () => {
  const f = fixture()
  f.withCopy()
  const r = f.run({})
  assert.equal(r.status, 0, r.stderr)
  assert.match(readFileSync(f.shim, 'utf8'), /# keel-shim v4/, 'the old shim is rewritten')
  assert.ok(existsSync(join(f.cfg, 'projects.json')), 'the legacy checkout is imported')
  assert.match(readFileSync(join(f.cfg, 'projects.json'), 'utf8'), /legacyImported/)
})

test('ensure-setup.sh with KEEL_TRY=1: no shim rewrite, no legacy import, nothing written', () => {
  const f = fixture()
  const before = readFileSync(f.shim, 'utf8')
  const r = f.run({ KEEL_TRY: '1' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(f.shim, 'utf8'), before, 'the shim is untouched')
  assert.ok(!existsSync(join(f.cfg, 'projects.json')), 'nothing imported onto the list')
  assert.ok(!existsSync(join(f.cfg, 'projects.import-failed')))
  assert.ok(!existsSync(join(f.cfg, 'plugins.json')), 'the registry from before keel 2.39 is no longer written')
  assert.ok(!existsSync(join(f.home, '.config', 'keel')), 'the normal config folder is never created')
  assert.ok(!existsSync(join(f.home, '.keel')), 'nor is ~/.keel')
})

test('ensure-setup.sh with KEEL_TRY=1 and no KEEL_CONFIG_DIR: writes no registry at all', () => {
  const f = fixture()
  const r = f.run({ KEEL_TRY: '1', KEEL_CONFIG_DIR: '' })
  assert.equal(r.status, 0, r.stderr)
  assert.ok(!existsSync(join(f.home, '.config', 'keel', 'plugins.json')))
})

test('ksp_import_legacy itself is a no-op in try mode (every hook that asks the list goes through it)', () => {
  const f = fixture()
  const script = `. "${SCRIPTS_DIR}/lib/keel-config.sh"; . "${SCRIPTS_DIR}/lib/project.sh"; ksp_import_legacy force; ksp_project_root "${f.repo}" >/dev/null; echo "rc=$?"`
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: f.home,
    KEEL_CONFIG_DIR: f.cfg,
    KSC_LEGACY_FILES: '',
    KEEL_SECURITY_BIN: '/usr/bin/false',
    KEEL_PROJECT_ROOT_PATH: f.repo,
  }
  const r = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8', env: { ...env, KEEL_TRY: '1' } })
  assert.match(r.stdout, /rc=1/, 'not a project: nothing was imported')
  assert.ok(!existsSync(join(f.cfg, 'projects.json')))
})

test('keel-board data folder in try mode is the try folder, and a store lookup is skipped', () => {
  assert.equal(flowDataDir({ HOME: '/h', KEEL_TRY: '1' }), '/h/.claude/plugins/data/keel-board/try')
  assert.equal(flowDataDir({ HOME: '/h' }), '/h/.keel/plugins/keel/data/board')
  assert.equal(flowDataDir({ HOME: '/h', KEEL_TRY: '1', KEEL_BOARD_DATA: '/x' }), '/x')
  const sh = spawnSync('/bin/bash', ['-c', `. "${SCRIPTS_DIR}/lib/keel-config.sh"; . "${SCRIPTS_DIR}/lib/project.sh"; ksp_flow_data_dir`], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: '/h', KEEL_TRY: '1' },
  })
  assert.equal(sh.stdout.trim(), '/h/.claude/plugins/data/keel-board/try')
  // In try mode findStoreProject still asks keel-board: the keel-board it runs
  // inherits KEEL_TRY / KEEL_BOARD_DATA, so it answers from the try board's store.
  const was = process.env.KEEL_TRY
  process.env.KEEL_TRY = '1'
  try {
    const calls: string[] = []
    const r = findStoreProject(['github.com/a/b'], (cmd) => (calls.push(cmd), null))
    assert.deepEqual(r, { kind: 'no-flow' })
    assert.equal(calls.length, 1)
  } finally {
    if (was === undefined) delete process.env.KEEL_TRY
    else process.env.KEEL_TRY = was
  }
})
