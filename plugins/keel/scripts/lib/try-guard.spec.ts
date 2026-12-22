// Run: node --import tsx --test lib/try-guard.spec.ts
// Try mode's one refusal (lib/try-guard.sh; docs/ks-flow-multi-project-spec.md
// 8.9, 8.12 H2/H3), and keel-claude under KEEL_TRY=1. Real git and the real scripts
// in a throwaway HOME, with a `claude` stand-in that prints its arguments.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { SCRIPTS_DIR } from './env.js'

type Entry = { scope: string; projectPath?: string; installPath?: string }

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function fixture() {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-try-guard-')))
  const home = join(base, 'home')
  const bin = join(base, 'bin')
  mkdirSync(join(home, '.claude', 'plugins'), { recursive: true })
  mkdirSync(join(home, '.config', 'keel-try'), { recursive: true })
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'claude'), '#!/bin/bash\nprintf \'%s\\n\' "$@"\n')
  chmodSync(join(bin, 'claude'), 0o755)
  const repo = (name: string) => {
    const d = join(home, name)
    mkdirSync(d, { recursive: true })
    git(d, 'init', '-q', '-b', 'main')
    git(d, 'commit', '-q', '--allow-empty', '-m', 'init')
    return d
  }
  // Two plugin folders that look like this clone's keel and keel-board.
  const plugin = (name: string, root = base) => {
    const d = join(root, 'clone', 'plugins', name)
    mkdirSync(join(d, '.claude-plugin'), { recursive: true })
    writeFileSync(join(d, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, version: '1.0.0' }))
    return d
  }
  const f = {
    base,
    home,
    repo,
    plugin,
    installs(plugins: Record<string, Entry[]>) {
      writeFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }))
    },
    env(more: Record<string, string> = {}): Record<string, string> {
      return { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir(), KEEL_CONFIG_DIR: join(home, '.config', 'keel-try'), KSC_LEGACY_FILES: '', ...more }
    },
    /** Source the guard and call ktg_check on a folder. */
    check(folder: string, more: Record<string, string> = {}) {
      return spawnSync('/bin/bash', ['-c', `. "${SCRIPTS_DIR}/lib/try-guard.sh"; ktg_check "$1" "test"`, 'x', folder], { cwd: home, env: f.env(more), encoding: 'utf8' })
    },
    claude(cwd: string, args: string[], more: Record<string, string> = {}) {
      return spawnSync(join(SCRIPTS_DIR, 'keel-claude'), args, { cwd, env: f.env(more), encoding: 'utf8', timeout: 60_000 })
    },
  }
  return f
}

const e = (scope: string, projectPath?: string): Entry[] => [{ scope, projectPath, installPath: '/x' }]

test('ktg_check: nothing installed, or only unrelated installs, passes', () => {
  const f = fixture()
  const repo = f.repo('personal')
  assert.equal(f.check(repo).status, 0, 'no installed_plugins.json entries')
  f.installs({ 'other@karmasuite': e('user'), 'keel@keel': e('local', join(f.home, 'elsewhere')), 'keel-board@keel': e('project', join(f.home, 'personal-2')) })
  const r = f.check(repo)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stderr, '')
})

test('ktg_check: user scope, the folder, a parent, the main checkout, a worktree, any marketplace, keel / keel-board', () => {
  const f = fixture()
  const repo = f.repo('personal')
  const wt = join(f.home, 'personal-wt')
  git(repo, 'worktree', 'add', '-q', '-b', 'side', wt)
  const refused = (folder: string, plugins: Record<string, Entry[]>, why: RegExp) => {
    f.installs(plugins)
    const r = f.check(folder)
    assert.equal(r.status, 1, `${JSON.stringify(plugins)} for ${folder}`)
    assert.match(r.stderr, /test: refusing to run try mode/)
    assert.match(r.stderr, why)
    assert.match(r.stderr, /Try mode can only run where no Keel plugin/)
  }
  refused(repo, { 'keel@keel': e('user') }, /keel@keel is installed at user scope/)
  refused(repo, { 'keel@elsewhere': e('managed') }, /keel@elsewhere is installed at managed scope/)
  refused(repo, { 'keel-board@keel': e('local', repo) }, /keel-board@keel is installed for .*personal \(scope local/)
  refused(repo, { 'keel@keel': e('project', f.home) }, /scope project/)
  refused(wt, { 'keel@keel': e('local', repo) }, /installed for .*personal \(/)
  refused(repo, { 'keel@keel': e('local', wt) }, /personal-wt \(/)
  refused(repo, { 'keel@keel': e('local', `${repo}/`) }, /installed for/) // a trailing slash
  refused(repo, { 'keel@keel': [...e('local', '/nowhere'), ...e('local', repo)] }, /installed for/)
})

test('ktg_check: the folder\'s own settings, and the user settings, name them as enabled', () => {
  const f = fixture()
  const repo = f.repo('personal')
  mkdirSync(join(repo, '.claude'), { recursive: true })
  writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'keel@keel': true } }))
  assert.match(f.check(repo).stderr, /keel@keel is enabled in .*settings\.local\.json/)
  writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'keel@keel': false, 'other@x': true } }))
  assert.equal(f.check(repo).status, 0, 'off, or another plugin')
  writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'keel-board@elsewhere': true } }))
  assert.match(f.check(repo).stderr, /keel-board@elsewhere is enabled in .*settings\.json/)
  writeFileSync(join(repo, '.claude', 'settings.json'), '{}')
  writeFileSync(join(f.home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'keel-board@keel': true } }))
  assert.match(f.check(repo).stderr, /keel-board@keel is enabled in .*\.claude\/settings\.json/)
})

test('ktg_check: an install for the whole user that a settings file switches off counts only where another switches it on', () => {
  const f = fixture()
  const repo = f.repo('personal')
  const wt = join(f.home, 'personal-wt')
  git(repo, 'worktree', 'add', '-q', '-b', 'side', wt)
  f.installs({ 'keel@keel': e('user'), 'keel-board@keel': e('user') })
  writeFileSync(join(f.home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'keel@keel': false, 'keel-board@keel': false } }))
  assert.equal(f.check(repo).status, 0, 'as a moved Mac has it')
  // The main checkout's local file, which Claude Code reads in every worktree.
  mkdirSync(join(repo, '.claude'), { recursive: true })
  writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'keel@keel': true } }))
  assert.match(f.check(wt).stderr, /keel@keel is enabled in .*personal\/\.claude\/settings\.local\.json/)
})

test('ktg_check follows CLAUDE_CONFIG_DIR, as keel-claude and keel-root do', () => {
  const f = fixture()
  const repo = f.repo('personal')
  const other = join(f.base, 'cfg')
  mkdirSync(join(other, 'plugins'), { recursive: true })
  writeFileSync(join(other, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'keel@keel': e('user') } }))
  assert.equal(f.check(repo).status, 0)
  assert.equal(f.check(repo, { CLAUDE_CONFIG_DIR: other }).status, 1)
})

// ── keel-claude under KEEL_TRY=1 (H3) ────────────────────────────────────────────

test('keel-claude with KEEL_TRY=1 always loads this clone\'s keel and keel-board with --plugin-dir, never anything installed', () => {
  const f = fixture()
  const repo = f.repo('personal')
  const keel = f.plugin('keel')
  const flow = f.plugin('keel-board')
  // An install of keel@keel for ANOTHER project, whose path ks_root could return: it must not be used.
  f.installs({ 'keel@keel': [{ scope: 'local', projectPath: join(f.home, 'karmasuite'), installPath: join(f.home, '.claude', 'plugins', 'cache', 'keel', 'keel', '9.9.9') }] })
  const r = f.claude(repo, ['hello'], { KEEL_TRY: '1', KEEL_ROOT_KEEL: keel, KEEL_ROOT_KEEL_BOARD: flow, KEEL_PROJECT_ROOT_PATH: '' })
  assert.equal(r.status, 0, r.stderr)
  const args = r.stdout.split('\n')
  assert.deepEqual(args.slice(0, 4), ['--plugin-dir', keel, '--plugin-dir', flow])
  assert.equal(args.filter((a) => a === '--plugin-dir').length, 2, 'both and only both')
  assert.ok(!r.stdout.includes('/plugins/cache/'), 'no installed path')
  assert.ok(args.includes('hello'), 'the caller\'s arguments are kept')
})

test('keel-claude with KEEL_TRY=1 refuses a missing, wrong or cached plugin folder, and starts nothing', () => {
  const f = fixture()
  const repo = f.repo('personal')
  const keel = f.plugin('keel')
  const flow = f.plugin('keel-board')
  const run = (env: Record<string, string>) => f.claude(repo, [], { KEEL_TRY: '1', ...env })
  let r = run({ KEEL_ROOT_KEEL: keel })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /needs KEEL_ROOT_KEEL_BOARD to be this clone's keel-board plugin folder/)
  assert.equal(r.stdout, '', 'claude was not run')
  r = run({ KEEL_ROOT_KEEL_BOARD: flow })
  assert.match(r.stderr, /needs KEEL_ROOT_KEEL to be/)
  r = run({ KEEL_ROOT_KEEL: flow, KEEL_ROOT_KEEL_BOARD: keel }) // swapped: the names do not match the folders
  assert.equal(r.status, 1)
  assert.match(r.stderr, /needs KEEL_ROOT_KEEL to be this clone's keel plugin folder/)
  r = run({ KEEL_ROOT_KEEL: join(f.base, 'nope'), KEEL_ROOT_KEEL_BOARD: flow })
  assert.equal(r.status, 1)
  const cache = join(f.home, '.claude', 'plugins', 'cache', 'karmasuite')
  const cks = f.plugin('keel', cache)
  r = run({ KEEL_ROOT_KEEL: cks, KEEL_ROOT_KEEL_BOARD: flow })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /installed \(cached\) copy/)
})

test('keel-claude with KEEL_TRY=1 runs the same refusal as keel-board-try for the folder it is started in', () => {
  const f = fixture()
  const repo = f.repo('personal')
  const keel = f.plugin('keel')
  const flow = f.plugin('keel-board')
  const env = { KEEL_TRY: '1', KEEL_ROOT_KEEL: keel, KEEL_ROOT_KEEL_BOARD: flow }
  f.installs({ 'keel-board@keel': e('local', repo) })
  let r = f.claude(repo, [], env)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /keel-claude \(try mode\): refusing to run try mode/)
  assert.match(r.stderr, /keel-board@keel is installed for/)
  assert.equal(r.stdout, '')
  f.installs({ 'keel@keel': e('user') })
  r = f.claude(repo, [], env)
  assert.equal(r.status, 1)
  f.installs({})
  r = f.claude(repo, [], env)
  assert.equal(r.status, 0, r.stderr)
})

test('keel-claude without KEEL_TRY: the same installs are not refused (control)', () => {
  const f = fixture()
  const repo = f.repo('personal')
  f.installs({ 'keel@keel': e('user') })
  const r = f.claude(repo, ['x'], { KEEL_PROJECT_ROOT_PATH: '' })
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(r.stderr, /try mode/)
})
