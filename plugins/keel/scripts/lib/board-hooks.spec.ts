// Run: npm test (node:test). The board's hooks are keel's (docs/keel-board-merge-plan.md, step 2): each runs
// through keel's run.sh with keel's CLAUDE_PLUGIN_* and only in a listed project with its board on. A throwaway
// HOME; launchctl, npm, curl and terminal-notifier are stand-ins.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url)))
const KEEL = dirname(SCRIPTS)
const HOOKS = JSON.parse(readFileSync(join(KEEL, 'hooks', 'hooks.json'), 'utf8')).hooks as Record<string, { hooks: { command: string }[] }[]>
const NOTIFY = ['notify-stop', 'session-end', 'notify-waiting', 'notify-permission', 'notify-elicitation']

function fixture() {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-hooks-')))
  const stubs = join(home, 'stubs')
  const log = (name: string) => join(home, `${name}.log`)
  const stub = (name: string, body: string) => {
    mkdirSync(stubs, { recursive: true })
    writeFileSync(join(stubs, name), `#!/bin/bash\necho "$*" >>"${log(name)}"\n${body}\n`, { mode: 0o755 })
  }
  stub('launchctl', '[ "$1" != print ] || exit 1')
  // The install brings the local store's program too: without it the next start builds again.
  stub('npm', 'case "$*" in *"run build"*) mkdir -p dist; : >dist/daemon.js ;; *) b=node_modules/@firenook/cli-darwin-' + process.arch + '/bin; mkdir -p "$b"; : >"$b/firenook"; chmod +x "$b/firenook" ;; esac')
  for (const n of ['curl', 'lsof', 'pkill', 'pgrep', 'open', 'osascript']) stub(n, 'exit 1')
  stub('terminal-notifier', '')

  const dirs = { on: join(home, 'on'), off: join(home, 'off'), outside: join(home, 'outside') }
  for (const d of Object.values(dirs)) spawnSync('git', ['init', '-q', d])
  const config = join(home, '.keel', 'config')
  mkdirSync(config, { recursive: true })
  writeFileSync(
    join(config, 'projects.json'),
    JSON.stringify({
      v: 1,
      legacyImported: '2026-12-01T00:00:00.000Z',
      projects: { a: { id: 'a', name: 'on', roots: [dirs.on] }, b: { id: 'b', name: 'off', roots: [dirs.off], board: false } },
    }),
  )
  const env = {
    HOME: home,
    PATH: `${stubs}:${dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin`,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    CLAUDE_PLUGIN_ROOT: KEEL,
    CLAUDE_PLUGIN_DATA: join(home, 'keel-plugin-data'),
    CLAUDE_PLUGIN_OPTION_db_provider: 'firestore',
    CLAUDE_PLUGIN_OPTION_firestore_mode: 'emulator',
    KEEL_SECURITY_BIN: '/usr/bin/false',
    KSC_LEGACY_FILES: '',
    KEEL_BOARD_NO_BROWSER: '1',
  }
  const data = spawnSync('/bin/bash', ['-c', `. "${join(SCRIPTS, 'lib', 'keel-home.sh')}"; kh_board_data`], { env, encoding: 'utf8' }).stdout
  const hook = (script: string, cwd: string, session: string) => ({
    args: [join(KEEL, 'hooks', 'run.sh'), 'keel', `board/scripts/${script}.sh`],
    opts: { cwd, env: script === 'bootstrap' ? { ...env, KEEL_BOARD_HOOK: '1' } : env },
    input: JSON.stringify({ cwd, session_id: session, tool_name: 'AskUserQuestion' }),
  })
  const run = (script: string, cwd: string, session = 's') => {
    const h = hook(script, cwd, session)
    return spawnSync('/bin/bash', h.args, { ...h.opts, input: h.input, encoding: 'utf8', timeout: 120_000 })
  }
  const start = (script: string, cwd: string, session: string) => {
    const h = hook(script, cwd, session)
    const child = spawn('/bin/bash', h.args, h.opts)
    child.stdin.end(h.input)
    child.stdout.resume()
    child.stderr.resume()
    return new Promise<number | null>((done) => child.on('close', done))
  }
  const lines = (name: string) => (existsSync(log(name)) ? readFileSync(log(name), 'utf8').split('\n').filter(Boolean) : [])
  return { home, dirs, data, run, start, lines }
}

/** What the daemon writes about the projects it follows (the board-off one too: the file can lag the switch). */
function followed(f: ReturnType<typeof fixture>) {
  mkdirSync(f.data, { recursive: true })
  writeFileSync(
    join(f.data, 'tracked.json'),
    JSON.stringify({ [join(f.dirs.on, '.git')]: { id: 'a', name: 'on' }, [join(f.dirs.off, '.git')]: { id: 'b', name: 'off' } }),
  )
}

test('keel\'s hooks.json runs the board\'s six events through run.sh, as keel', () => {
  const commands = Object.values(HOOKS).flatMap((list) => list.flatMap((e) => e.hooks.map((h) => h.command))).filter((c) => c.includes('board/'))
  assert.equal(commands.length, 6)
  for (const name of ['bootstrap', ...NOTIFY])
    assert.ok(commands.some((c) => c.includes(`"\${CLAUDE_PLUGIN_ROOT}/hooks/run.sh" keel board/scripts/${name}.sh`)), name)
})

test('outside a project on the list, and with the board switched off, no hook does anything', () => {
  const f = fixture()
  followed(f)
  for (const cwd of [f.dirs.outside, f.dirs.off]) {
    for (const script of ['bootstrap', ...NOTIFY]) {
      const r = f.run(script, cwd)
      assert.equal(r.status, 0, `${script}: ${r.stderr}`)
      assert.equal(r.stdout, '', script)
    }
  }
  for (const name of ['launchctl', 'npm', 'terminal-notifier']) assert.deepEqual(f.lines(name), [], name)
  assert.ok(!existsSync(join(f.home, 'Library', 'LaunchAgents', 'com.keel.board.plist')))
  assert.ok(!existsSync(join(f.data, 'events.jsonl')))
  assert.ok(!existsSync(join(f.data, 'daemon')))
})

test('a session start: the board sets itself up from keel\'s board/ into the board\'s data folder, once for two at once', async () => {
  const f = fixture()
  assert.deepEqual(await Promise.all([f.start('bootstrap', f.dirs.on, 'one'), f.start('bootstrap', f.dirs.on, 'two')]), [0, 0])
  assert.ok(f.data.startsWith(join(f.home, '.keel')), f.data)
  const plist = readFileSync(join(f.home, 'Library', 'LaunchAgents', 'com.keel.board.plist'), 'utf8')
  assert.ok(plist.includes(`<string>${f.data}</string>`), plist)
  assert.ok(!plist.includes('keel-plugin-data') && !existsSync(join(f.home, 'keel-plugin-data')), 'never keel\'s plugin data folder')
  const build = JSON.parse(readFileSync(join(f.data, 'daemon', 'build.json'), 'utf8')) as { pluginRoot: string }
  assert.equal(build.pluginRoot, realpathSync(join(KEEL, 'board')))
  assert.equal(f.lines('npm').filter((l) => l.includes('run build')).length, 1)
})

test('two hooks for one event at once: one notice, and both events recorded for the board-on project', async () => {
  const f = fixture()
  followed(f)
  assert.deepEqual(await Promise.all([f.start('notify-waiting', f.dirs.on, 'n'), f.start('notify-waiting', f.dirs.on, 'n')]), [0, 0])
  // The notifier is started in the background.
  for (let i = 0; i < 100 && f.lines('terminal-notifier').length === 0; i++) await new Promise((done) => setTimeout(done, 50))
  await new Promise((done) => setTimeout(done, 300))
  assert.equal(f.lines('terminal-notifier').length, 1)
  assert.equal(readFileSync(join(f.data, 'events.jsonl'), 'utf8').trim().split('\n').length, 2)
})
