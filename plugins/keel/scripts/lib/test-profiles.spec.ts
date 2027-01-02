// Run: node --import tsx --test lib/test-profiles.spec.ts
// `keel project browser` end to end, in a throwaway HOME with stand-in browsers and a stand-in `open`.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { SCRIPTS_DIR } from './env.js'
import { TEST_PROFILE_KEY, isProfileName } from './test-profiles.js'

const tmp = (): string => realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-tp-')))
const exe = (p: string, text: string) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, text); chmodSync(p, 0o755) }

test('a name is a folder name, never a path or an option', () => {
  for (const ok of ['personal', 'work-2', '1']) assert.equal(isProfileName(ok), true, ok)
  for (const bad of ['', 'none', '-x', '../x', 'a b', 'A', 'x'.repeat(31)]) assert.equal(isProfileName(bad), false, bad)
})

test('keel project browser: make, sign in, choose, none; only this Mac, and the launcher reads the same value', () => {
  const home = tmp(), root = tmp(), apps = join(home, 'apps'), log = join(home, 'open.log')
  const cfg = join(home, '.keel', 'config'), file = join(cfg, 'projects.json')
  for (const app of ['Google Chrome', 'Microsoft Edge']) exe(join(apps, `${app}.app/Contents/MacOS/${app}`), '#!/bin/bash\n')
  exe(join(home, 'open'), `#!/bin/bash\nprintf '%s\\n' "$@" >"${log}"\n`)
  execFileSync('git', ['init', '-q', '-b', 'main', root])
  mkdirSync(cfg, { recursive: true })
  const entry = { id: 'p1', name: 'p1', remotes: [], roots: [root], settings: { plugins: { 'keel-browser': { testProfile: 'synced' } } }, overrides: { agent: 'codex' } }
  writeFileSync(file, JSON.stringify({ v: 1, projects: { p1: entry } }))
  const env = { ...process.env, HOME: home, KEEL_CONFIG_DIR: cfg, CLAUDE_CONFIG_DIR: join(home, '.claude'), KEEL_BOARD_DATA: join(home, 'board'), KEEL_APPS_DIR: apps, KEEL_OPEN_BIN: join(home, 'open') }
  const kp = (...a: string[]) => spawnSync(join(SCRIPTS_DIR, 'keel-project'), a, { cwd: root, env, encoding: 'utf8' })
  const overrides = () => JSON.parse(readFileSync(file, 'utf8')).projects.p1.overrides
  const sh = () => spawnSync('/bin/bash', ['-c', '. "$1" && ksp_override "$2" "$3"', '_', join(SCRIPTS_DIR, 'lib', 'project.sh'), TEST_PROFILE_KEY, root], { env, encoding: 'utf8' })
  const dir = join(home, '.keel/plugins/keel-browser/data/profiles/work')

  assert.equal(sh().status, 1, "a value in the synced settings is never this Mac's choice")
  assert.equal(kp('browser', '--sign-in').status, 1, 'nothing chosen yet')
  assert.match(kp('browser', 'work', '--browser', 'brave').stderr, /Brave Browser isn't installed/)
  assert.ok(!existsSync(dir), 'a refused one makes nothing')

  const made = kp('browser', 'work', '--browser', 'edge')
  assert.equal(made.status, 0, made.stderr)
  assert.equal(readFileSync(join(dir, 'browser'), 'utf8'), 'Microsoft Edge\n')
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  const args = readFileSync(log, 'utf8').split('\n')
  assert.deepEqual(args.slice(0, 4), ['-na', join(apps, 'Microsoft Edge.app'), '--args', `--user-data-dir=${join(dir, 'data')}`])
  assert.ok(args.includes('--use-mock-keychain') && args.includes('--password-store=basic'), "agent-browser's own flags for a profile folder")
  assert.deepEqual(overrides(), { agent: 'codex', [TEST_PROFILE_KEY]: 'work' })
  assert.equal(sh().stdout.trim(), 'work')
  const json = JSON.parse(kp('browser', '--json').stdout)
  assert.deepEqual([json.chosen, json.profiles, json.browsers.map((b: { id: string }) => b.id)], ['work', [{ name: 'work', browser: 'Microsoft Edge' }], ['chrome', 'edge']])

  writeFileSync(log, '')
  assert.equal(kp('browser', 'work').status, 0)
  assert.equal(readFileSync(log, 'utf8'), '', 'choosing one that is there opens nothing')
  assert.match(kp('browser', 'work', '--browser', 'chrome').stderr, /is Microsoft Edge's/)
  assert.equal(kp('browser', '--sign-in').status, 0)
  assert.notEqual(readFileSync(log, 'utf8'), '')
  assert.notEqual(kp('override', 'set', TEST_PROFILE_KEY, '/tmp/x').status, 0, 'a path is refused there too')

  // A folder someone signed in to by hand, before Keel knew it: its browser is noted, and no window opens.
  mkdirSync(join(dir, '../old/data'), { recursive: true })
  writeFileSync(log, '')
  assert.equal(kp('browser', 'old').status, 0)
  assert.equal(readFileSync(join(dir, '../old/browser'), 'utf8'), 'Google Chrome\n')
  assert.equal(readFileSync(log, 'utf8'), '')

  assert.equal(kp('browser', 'none').status, 0)
  assert.deepEqual(overrides(), { agent: 'codex' })
  assert.ok(existsSync(dir), 'the profile stays')
})
