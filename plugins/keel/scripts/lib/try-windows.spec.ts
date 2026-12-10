// Run: node --import tsx --test lib/try-windows.spec.ts
// Try mode in a session opened in a NEW window or pane (docs/ks-flow-multi-project-spec.md
// 8.14 M3), and the guard's fail-closed cases (L3). Real scripts, a throwaway HOME,
// stand-ins for tmux, open, osascript and claude on PATH: the stand-ins log their
// arguments and, for a window's command, run it the way the tmux server / Launch
// Services would, in an EMPTY environment (env -i), so what reaches `claude` is
// exactly what the built command carried.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { SCRIPTS_DIR } from './env.js'

const TRY_KEYS = [
  'KEEL_TRY',
  'KEEL_BOARD_DATA',
  'KEEL_CONFIG_DIR',
  'KEEL_ROOT_KEEL',
  'KEEL_ROOT_KEEL_BOARD',
  'KEEL_TRY_BOARD_PORT',
  'KEEL_TRY_PB_PORT',
  'CLAUDE_PLUGIN_OPTION_board_port',
  'CLAUDE_PLUGIN_OPTION_pocketbase_port',
  'CLAUDE_PLUGIN_OPTION_db_provider',
  'KEEL_PROJECT_ROOT_PATH',
  'KEEL_MEMORY_DIR',
]

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

const STUB_TMUX = `#!/bin/bash
# Logs its arguments; a window's command runs in an empty environment, as in the tmux server.
n=$(ls "$STUB_DIR" | wc -l | tr -d ' ')
printf '%s\\0' tmux "$@" > "$STUB_DIR/call-$n-tmux"
case "$1" in
  has-session) for a in "$@"; do [ "$a" = -t ] && exit 1; done; exit 0 ;;
  display-message) [ -n "\${STUB_PANE_OK:-}" ] && exit 0; exit 1 ;;
  new-window) echo main:3 ;;
esac
case "$1" in
  new-window | new-session | respawn-pane)
    args=("$@")
    for ((i = 1; i < \${#args[@]}; i++)); do
      if [ "\${args[i]}" = -lc ]; then
        env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" STUB_DIR="$STUB_DIR" STUB_OUT="$STUB_OUT" "\${args[i-1]}" -lc "\${args[i+1]}" </dev/null >/dev/null 2>&1
      fi
    done ;;
esac
exit 0
`
const STUB_OPEN = `#!/bin/bash
n=$(ls "$STUB_DIR" | wc -l | tr -d ' ')
printf '%s\\0' open "$@" > "$STUB_DIR/call-$n-open"
while [ $# -gt 0 ] && [ "$1" != -e ]; do shift; done
shift
env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" STUB_DIR="$STUB_DIR" STUB_OUT="$STUB_OUT" "$@" </dev/null >/dev/null 2>&1
exit 0
`
const STUB_OSASCRIPT = `#!/bin/bash
n=$(ls "$STUB_DIR" | wc -l | tr -d ' ')
printf '%s\\0' osascript "$@" > "$STUB_DIR/call-$n-osascript"
exit 0
`
// ps is blocked in the Bash sandbox: a stand-in that says pid 4242 is a claude process started at a fixed time.
const STUB_PS = `#!/bin/bash
case "$*" in
  *lstart=*) echo 'Mon Dec  1 10:00:00 2026' ;;
  *command=*) echo '/usr/local/bin/claude --rc' ;;
esac
exit 0
`
const STUB_CLAUDE = `#!/bin/bash
{ printf 'ARGS:'; printf ' [%s]' "$@"; printf '\\n'; env | grep -E '^(KEEL_|CLAUDE_PLUGIN_OPTION_)' | sort; } > "$STUB_OUT"
`

function fixture() {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-try-win-')))
  const home = join(base, 'home')
  const bin = join(base, 'bin')
  const stubDir = join(base, 'calls')
  const out = join(base, 'claude-out')
  for (const d of [join(home, '.claude', 'plugins'), join(home, '.config', 'keel'), bin, stubDir]) mkdirSync(d, { recursive: true })
  for (const [name, body] of [['tmux', STUB_TMUX], ['open', STUB_OPEN], ['osascript', STUB_OSASCRIPT], ['claude', STUB_CLAUDE], ['ps', STUB_PS]]) {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }
  const repo = join(home, 'personal')
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init')
  const plugin = (name: string) => {
    const d = join(base, 'clone', 'plugins', name)
    mkdirSync(join(d, '.claude-plugin'), { recursive: true })
    writeFileSync(join(d, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, version: '1.0.0' }))
    return d
  }
  const ksDir = plugin('keel')
  const flowDir = plugin('keel-board')
  // A data folder and config folder whose names hold spaces, a quote and a double quote.
  const odd = join(base, `odd dir's "x" & y`)
  mkdirSync(odd, { recursive: true })
  const tryEnv: Record<string, string> = {
    KEEL_TRY: '1',
    KEEL_BOARD_DATA: join(odd, 'data'),
    KEEL_CONFIG_DIR: join(odd, 'config'),
    KEEL_ROOT_KEEL: ksDir,
    KEEL_ROOT_KEEL_BOARD: flowDir,
    KEEL_TRY_BOARD_PORT: '4318',
    KEEL_TRY_PB_PORT: '8091',
  }
  mkdirSync(tryEnv.KEEL_BOARD_DATA, { recursive: true })
  mkdirSync(tryEnv.KEEL_CONFIG_DIR, { recursive: true })
  const env = (more: Record<string, string> = {}): Record<string, string> => ({
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    SHELL: '/bin/bash',
    STUB_DIR: stubDir,
    STUB_OUT: out,
    KSC_LEGACY_FILES: '',
    ...more,
  })
  const f = {
    base,
    home,
    repo,
    out,
    tryEnv,
    env,
    /** Every stand-in call, in order: [name, ...args]. */
    calls(): string[][] {
      return readdirSync(stubDir)
        .sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]))
        .map((n) => readFileSync(join(stubDir, n), 'utf8').split('\0').slice(0, -1))
    },
    /** What the stand-in claude saw (null when it never ran). */
    claude(): { args: string; env: Record<string, string> } | null {
      if (!existsSync(out)) return null
      const [first, ...rest] = readFileSync(out, 'utf8').trimEnd().split('\n')
      const e: Record<string, string> = {}
      for (const l of rest) e[l.slice(0, l.indexOf('='))] = l.slice(l.indexOf('=') + 1)
      return { args: first, env: e }
    },
    run(cmd: string, args: string[], more: Record<string, string> = {}, cwd = repo) {
      return spawnSync(join(SCRIPTS_DIR, cmd), args, { cwd, env: env(more), encoding: 'utf8', timeout: 60_000 })
    },
  }
  return f
}

/** The try variables as claude should see them (the ones keel-board-try exports, ports and the two empties included). */
function expectedTry(f: ReturnType<typeof fixture>): Record<string, string> {
  return {
    KEEL_TRY: '1',
    KEEL_BOARD_DATA: f.tryEnv.KEEL_BOARD_DATA,
    KEEL_CONFIG_DIR: f.tryEnv.KEEL_CONFIG_DIR,
    KEEL_ROOT_KEEL: f.tryEnv.KEEL_ROOT_KEEL,
    KEEL_ROOT_KEEL_BOARD: f.tryEnv.KEEL_ROOT_KEEL_BOARD,
    KEEL_TRY_BOARD_PORT: '4318',
    KEEL_TRY_PB_PORT: '8091',
    CLAUDE_PLUGIN_OPTION_board_port: '4318',
    CLAUDE_PLUGIN_OPTION_pocketbase_port: '8091',
    CLAUDE_PLUGIN_OPTION_db_provider: 'pocketbase',
    KEEL_PROJECT_ROOT_PATH: '',
    KEEL_MEMORY_DIR: '',
  }
}

function assertCarried(f: ReturnType<typeof fixture>) {
  const c = f.claude()
  assert.ok(c, 'claude ran in the new window')
  const want = expectedTry(f)
  for (const k of TRY_KEYS) assert.equal(c.env[k], want[k], `${k} reached claude through the new window`)
  assert.match(c.args, /--plugin-dir/, 'keel-claude ran in try mode: both clone plugins loaded')
}

test('claude-keel --dir (tmux new window) under KEEL_TRY=1: the window command carries the quoted try variables to claude', () => {
  const f = fixture()
  const r = f.run('claude-keel', ['--dir', f.repo, 'hello'], f.tryEnv)
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const nw = f.calls().find((c) => c[1] === 'new-window')
  assert.ok(nw, 'tmux new-window was called')
  const inner = nw[nw.indexOf('-lc') + 1]
  assert.match(inner, /&& env (-u \w+ )+KEEL_TRY=1 /, 'the prefix is in the command itself')
  for (const k of TRY_KEYS) assert.ok(inner.includes(`${k}=`), `${k} is in the command`)
  assert.match(inner, /KEEL_PROJECT_ROOT_PATH= KEEL_MEMORY_DIR= /, 'the two empties')
  assert.ok(!inner.includes(f.tryEnv.KEEL_BOARD_DATA), 'a value with spaces and quotes is never in the command raw')
  assertCarried(f) // the odd dir names (spaces, ' and ") arrived intact
})

test('claude-keel --dir --pane under KEEL_TRY=1: respawn-pane carries them too', () => {
  const f = fixture()
  const r = f.run('claude-keel', ['--dir', f.repo, '--pane', '%7'], { ...f.tryEnv, STUB_PANE_OK: '1' })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.ok(f.calls().some((c) => c[1] === 'respawn-pane'))
  assertCarried(f)
})

test('claude-keel --dir without KEEL_TRY: nothing extra in the window command', () => {
  const f = fixture()
  const r = f.run('claude-keel', ['--dir', f.repo, '--rc', 'hello'])
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const nw = f.calls().find((c) => c[1] === 'new-window')!
  const inner = nw[nw.indexOf('-lc') + 1]
  assert.ok(!/KEEL_TRY|KEEL_BOARD_DATA|KEEL_CONFIG_DIR|KEEL_PROJECT_ROOT_PATH|CLAUDE_PLUGIN_OPTION/.test(inner), inner)
  assert.match(inner, /&& env KEEL_REMOTE_CONTROL=1 /, 'only the --rc env, as before')
})

test('claude-keel --dir under KEEL_TRY=1 refuses when a try variable is missing, and opens nothing', () => {
  const f = fixture()
  const { KEEL_ROOT_KEEL_BOARD: _drop, ...partial } = f.tryEnv
  const r = f.run('claude-keel', ['--dir', f.repo], partial)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /lacks KEEL_ROOT_KEEL_BOARD/)
  assert.equal(f.calls().length, 0)
})

test('claude-keel-start under KEEL_TRY=1 (Ghostty): the tmux session command carries the try variables', () => {
  const f = fixture()
  mkdirSync(join(f.home, 'Applications', 'Ghostty.app'), { recursive: true })
  const r = f.run('claude-keel-start', [f.repo, 'hello'], { ...f.tryEnv, KEEL_GHOSTTY_DIRS: join(f.home, 'Applications') })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const ns = f.calls().find((c) => c[1] === 'new-session')
  assert.ok(ns, 'tmux new-session')
  const inner = ns[ns.indexOf('-lc') + 1]
  assert.match(inner, /&& env (-u \w+ )+KEEL_TRY=1 /)
  assert.ok(!inner.includes(f.tryEnv.KEEL_CONFIG_DIR))
  assertCarried(f)
})

test('claude-keel-start without KEEL_TRY (Ghostty): nothing extra', () => {
  const f = fixture()
  mkdirSync(join(f.home, 'Applications', 'Ghostty.app'), { recursive: true })
  const r = f.run('claude-keel-start', [f.repo, 'hello'], { KEEL_GHOSTTY_DIRS: join(f.home, 'Applications') })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const ns = f.calls().find((c) => c[1] === 'new-session')!
  const inner = ns[ns.indexOf('-lc') + 1]
  assert.ok(!/KEEL_TRY|KEEL_BOARD_DATA|KEEL_CONFIG_DIR|KEEL_PROJECT_ROOT_PATH|CLAUDE_PLUGIN_OPTION|\benv /.test(inner), inner)
})

test('claude-keel-start under KEEL_TRY=1 (Terminal.app): the do script text, unescaped as AppleScript does, carries the try variables', () => {
  const f = fixture()
  // No Ghostty anywhere (KEEL_GHOSTTY_DIRS points at an empty folder): lib/terminal.sh falls back to Terminal.app.
  const r = f.run('claude-keel-start', [f.repo, 'say "hi" and \\n'], { ...f.tryEnv, KEEL_GHOSTTY_DIRS: f.base })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const osa = f.calls().find((c) => c[0] === 'osascript' && c.some((a) => a.includes('do script')))
  assert.ok(osa, 'osascript do script')
  const line = osa.find((a) => a.includes('do script'))!
  const m = /do script "(.*)"$/.exec(line)
  assert.ok(m, line)
  const script = m[1].replace(/\\(["\\])/g, '$1') // AppleScript's string escapes
  assert.match(script, /new-session/)
  assert.match(script, /KEEL_TRY=1/)
  // Run it as Terminal's shell would, in an empty environment.
  const run = spawnSync('/bin/bash', ['-c', script], { env: { PATH: f.env().PATH, HOME: f.home, TMPDIR: f.env().TMPDIR, STUB_DIR: f.env().STUB_DIR, STUB_OUT: f.out }, encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  assertCarried(f)
})

/** A ticket whose worktree keel-board says has a live claude session (pid 4242, tmux pane %9). */
function restartFixture(stateYaml?: string) {
  const f = fixture()
  const wt = join(f.home, 'personal-wt')
  mkdirSync(join(wt, 'workflow'), { recursive: true })
  if (stateYaml !== undefined) writeFileSync(join(wt, 'workflow', 'state.yaml'), stateYaml)
  mkdirSync(join(f.tryEnv.KEEL_ROOT_KEEL_BOARD, 'bin'), { recursive: true })
  const live = { pid: 4242, procStart: 'Mon Dec 1 10:00:00 2026', tmuxPane: '%9' }
  const info = { worktreeDir: wt, workflowDir: join(wt, 'workflow'), liveSessions: [live], activeSession: live }
  writeFileSync(join(f.tryEnv.KEEL_ROOT_KEEL_BOARD, 'bin', 'keel-board'), `#!/bin/bash\ncat <<'EOF'\n${JSON.stringify(info)}\nEOF\n`)
  chmodSync(join(f.tryEnv.KEEL_ROOT_KEEL_BOARD, 'bin', 'keel-board'), 0o755)
  return f
}

test('claude-keel-restart under KEEL_TRY=1: the run-shell command carries the try variables', () => {
  const f = restartFixture()
  const r = f.run('claude-keel-restart', ['KAR-12'], f.tryEnv)
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const rs = f.calls().find((c) => c[1] === 'run-shell')
  assert.ok(rs, 'tmux run-shell')
  const cmd = rs[rs.length - 1]
  assert.match(cmd, / env (-u \w+ )+KEEL_TRY=1 /)
  for (const k of TRY_KEYS) assert.ok(cmd.includes(`${k}=`), `${k} in the run-shell command`)
  assert.ok(!cmd.includes(f.tryEnv.KEEL_BOARD_DATA), 'quoted, not raw')
  // The words the server's shell would see: a value with spaces and quotes survives the quoting.
  const words = spawnSync('/bin/bash', ['-c', `set -- ${cmd.replace(/^PATH=\S+ /, '').replace(/ >>.*$/, '')}; printf '%s\\n' "$@"`], { encoding: 'utf8' }).stdout.split('\n')
  assert.ok(words.includes(`KEEL_BOARD_DATA=${f.tryEnv.KEEL_BOARD_DATA}`))
  assert.ok(words.includes(`KEEL_CONFIG_DIR=${f.tryEnv.KEEL_CONFIG_DIR}`))
  assert.ok(words.includes('--apply'), 'then the apply stage, which hands them on to claude-keel --dir')
})

test('claude-keel-restart without KEEL_TRY: nothing extra in the run-shell command', () => {
  const f = restartFixture()
  const r = f.run('claude-keel-restart', ['KAR-12'], { KEEL_ROOT_KEEL_BOARD: f.tryEnv.KEEL_ROOT_KEEL_BOARD, KEEL_ROOT_KEEL: f.tryEnv.KEEL_ROOT_KEEL })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const cmd = f.calls().find((c) => c[1] === 'run-shell')!.at(-1)!
  assert.ok(!/KEEL_TRY|KEEL_BOARD_DATA|KEEL_CONFIG_DIR|CLAUDE_PLUGIN_OPTION|\benv /.test(cmd), cmd)
})

// ── auto-mode: --local-plugin, and what a restart adds by itself ─────────────────

const FLOW_ENV = (f: ReturnType<typeof fixture>) => ({ KEEL_ROOT_KEEL_BOARD: f.tryEnv.KEEL_ROOT_KEEL_BOARD, KEEL_ROOT_KEEL: f.tryEnv.KEEL_ROOT_KEEL })
/** The words the tmux server's shell sees after `--apply`: pid, dir, prompt, pane, rc, then the plugins. */
function applyWords(f: ReturnType<typeof fixture>): string[] {
  const cmd = f.calls().find((c) => c[1] === 'run-shell')!.at(-1)!
  const words = spawnSync('/bin/bash', ['-c', `set -- ${cmd.replace(/^PATH=\S+ /, '').replace(/ >>.*$/, '')}; printf '%s\\n' "$@"`], { encoding: 'utf8' }).stdout.split('\n')
  return words.slice(words.indexOf('--apply') + 1, -1)
}
const AUTO_ON = 'worktree_dir: "~/x"\nauto:\n  on: true\n  since: "2026-12-02T10:00:00.000Z"\n  by: "you"\nphases: []\n'

test('claude-keel-restart --local-plugin: the plugins reach the apply stage; no auto, no Remote Control added', () => {
  const f = restartFixture('worktree_dir: "~/x"\nphases: []\n')
  const r = f.run('claude-keel-restart', ['KAR-12', '--local-plugin', 'plugin-a', '--local-plugin', 'other'], FLOW_ENV(f))
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const [, , , , rc, ...plugins] = applyWords(f)
  assert.equal(rc, '')
  assert.deepEqual(plugins, ['plugin-a', 'other'])
  assert.doesNotMatch(r.stdout, /Auto-mode/)
})

test('claude-keel-restart on a ticket with auto.on: adds --rc by itself, once, and no plugin', () => {
  const f = restartFixture(AUTO_ON)
  const r = f.run('claude-keel-restart', ['KAR-12'], FLOW_ENV(f))
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(r.stdout, /Auto-mode is on for KAR-12/)
  assert.match(r.stdout, /Remote Control on/)
  const [, , , , rc, ...plugins] = applyWords(f)
  assert.equal(rc, '1')
  assert.deepEqual(plugins, [])
  assert.doesNotMatch(r.stdout, /keel-browser/)

  // the caller's own --local-plugin still passes through, and --rc is not doubled
  const g = restartFixture(AUTO_ON)
  const r2 = g.run('claude-keel-restart', ['KAR-12', '--rc', '--local-plugin', 'other'], FLOW_ENV(g))
  assert.equal(r2.status, 0, r2.stderr + r2.stdout)
  const [, , , , rc2, ...plugins2] = applyWords(g)
  assert.equal(rc2, '1')
  assert.deepEqual(plugins2, ['other'])
})

test('claude-keel-restart with auto off or absent adds nothing; --dry-run says what it would do and schedules nothing', () => {
  const off = restartFixture('auto:\n  on: false\n  since: "2026-12-02T10:00:00.000Z"\n  by: "you"\nphases:\n  - number: 1\n    on: true\n')
  const r = off.run('claude-keel-restart', ['KAR-12'], FLOW_ENV(off))
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.deepEqual(applyWords(off).slice(4), [''])
  assert.doesNotMatch(r.stdout, /Auto-mode/)

  const on = restartFixture(AUTO_ON)
  const dry = on.run('claude-keel-restart', ['KAR-12', '--dry-run'], FLOW_ENV(on))
  assert.equal(dry.status, 0, dry.stderr + dry.stdout)
  assert.match(dry.stdout, /Remote Control on/)
  assert.doesNotMatch(dry.stdout, /Plugins loaded for it/)
  assert.match(dry.stdout, /dry run/)
  assert.ok(!on.calls().some((c) => c[1] === 'run-shell'))
})

test('claude-keel-restart --master refuses --local-plugin', () => {
  const f = restartFixture()
  const r = f.run('claude-keel-restart', ['--master', '--local-plugin', 'plugin-a'], FLOW_ENV(f))
  assert.equal(r.status, 2)
})

test('claude-keel-restart --apply hands the plugins and Remote Control to claude-keel --dir', () => {
  const f = fixture()
  // A copy of the script beside a stand-in claude-keel that prints its arguments.
  const dir = join(f.base, 'scripts')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'claude-keel-restart'), readFileSync(join(SCRIPTS_DIR, 'claude-keel-restart'), 'utf8'))
  chmodSync(join(dir, 'claude-keel-restart'), 0o755)
  symlinkSync(join(SCRIPTS_DIR, 'lib'), join(dir, 'lib'))
  writeFileSync(join(dir, 'claude-keel'), `#!/bin/bash\nprintf '[%s]' "$@" > "${f.out}"\n`)
  chmodSync(join(dir, 'claude-keel'), 0o755)
  const run = (args: string[]) => spawnSync(join(dir, 'claude-keel-restart'), ['--apply', ...args], { cwd: f.repo, env: f.env(FLOW_ENV(f)), encoding: 'utf8', timeout: 60_000 })

  const r = run(['999999', '/some/dir', 'the prompt', '%9', '1', 'plugin-a', 'other'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(f.out, 'utf8'), '[--dir][/some/dir][--pane][%9][--rc][--local-plugin][plugin-a][--local-plugin][other][the prompt]')

  // as before when there are none (a six-argument call from an older script)
  const plain = run(['999999', '/some/dir', 'the prompt', '', ''])
  assert.equal(plain.status, 0, plain.stderr)
  assert.equal(readFileSync(f.out, 'utf8'), '[--dir][/some/dir][the prompt]')
})

test('claude-keel-restart under KEEL_TRY=1 refuses when a try variable is missing (nothing scheduled)', () => {
  const f = restartFixture()
  const { KEEL_CONFIG_DIR: _drop, ...partial } = f.tryEnv
  const r = f.run('claude-keel-restart', ['KAR-12'], partial)
  assert.equal(r.status, 1, r.stderr + r.stdout)
  assert.match(r.stderr, /lacks KEEL_CONFIG_DIR/)
  assert.ok(!f.calls().some((c) => c[1] === 'run-shell'))
})

// ── round 27: a new window matches keel-board-try's environment exactly ──────────

const TRY_UNSET = [
  'POCKETBASE_URL', 'DB_PROVIDER', 'FIRESTORE_MODE', 'FIREBASE_PROJECT_ID', 'FIRESTORE_CREDENTIALS',
  'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY', 'FIRESTORE_EMULATOR_HOST', 'KEEL_MASTER_DIR',
  'CLAUDE_PLUGIN_OPTION_firestore_mode', 'CLAUDE_PLUGIN_OPTION_gcp_project_id', 'CLAUDE_PLUGIN_OPTION_firestore_credentials',
  'CLAUDE_PLUGIN_OPTION_firestore_client_email', 'CLAUDE_PLUGIN_OPTION_firestore_private_key', 'CLAUDE_PLUGIN_OPTION_project_path',
]

test('ktg_try_env_args: the prefix env -u\'s every variable keel-board-try unsets, and the child sees none of them but every try variable', () => {
  const f = fixture()
  const carried = Object.fromEntries(TRY_UNSET.map((k) => [k, `live-${k}`]))
  const script = `. "${SCRIPTS_DIR}/lib/try-guard.sh"; ktg_try_env_args || exit 1; "\${KTG_TRY_ENV[@]}" /usr/bin/env`
  const r = spawnSync('/bin/bash', ['-c', script], { cwd: f.home, env: { ...f.env(f.tryEnv), ...carried }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const seen = new Map(r.stdout.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
  for (const k of TRY_UNSET) assert.ok(!seen.has(k), `${k} is unset in the new window`)
  const want = expectedTry(f)
  for (const k of TRY_KEYS) assert.equal(seen.get(k), want[k], `${k} is carried`)
  // the list is the one stash/bin/keel-board-try unsets
  const tryScript = readFileSync(join(SCRIPTS_DIR, '..', '..', 'keel-board', 'stash', 'bin', 'keel-board-try'), 'utf8')
  const unsetLine = /try_env\(\) \{[\s\S]*?\n  unset ([\s\S]*?)\n  export KEEL_TRY=1/.exec(tryScript)![1]
  assert.deepEqual(unsetLine.replace(/\\\n/g, ' ').split(/\s+/).filter(Boolean).sort(), [...TRY_UNSET].sort(), 'same list as keel-board-try')
})

test('ktg_try_env_args outside try mode adds nothing (no env -u either)', () => {
  const f = fixture()
  const r = spawnSync('/bin/bash', ['-c', `. "${SCRIPTS_DIR}/lib/try-guard.sh"; ktg_try_env_args && printf '[%s]' "\${#KTG_TRY_ENV[@]}" && ktg_try_env_quoted`], { cwd: f.home, env: f.env(), encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, '[0]')
})

// ── L3: the guard fails closed ────────────────────────────────────────────────

function guard(f: ReturnType<typeof fixture>, more: Record<string, string> = {}, path?: string) {
  return spawnSync('/bin/bash', ['-c', `. "${SCRIPTS_DIR}/lib/try-guard.sh"; ktg_check "$1" "test"`, 'x', f.repo], { cwd: f.home, env: { ...f.env(more), ...(path ? { PATH: path } : {}) }, encoding: 'utf8' })
}

test('ktg_check without jq refuses, naming jq', () => {
  const f = fixture()
  // A PATH with bash's own needs (git, sed, etc.) but no jq: a folder of links to everything else.
  const bare = join(f.base, 'nojq')
  mkdirSync(bare)
  for (const tool of ['git', 'sed', 'tr', 'dirname', 'cat', 'ls', 'mkdir', 'pwd']) {
    const p = spawnSync('/bin/bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim()
    if (p) execFileSync('ln', ['-s', p, join(bare, tool)])
  }
  const r = guard(f, {}, bare)
  assert.equal(r.status, 1, r.stderr)
  assert.match(r.stderr, /jq is not installed/)
  assert.match(r.stderr, /refusing to run try mode/)
  assert.equal(guard(f).status, 0, 'with jq, nothing installed: passes (control)')
})

test('ktg_check refuses an installed_plugins.json that cannot be parsed or read; a missing one is fine', () => {
  const f = fixture()
  const ip = join(f.home, '.claude', 'plugins', 'installed_plugins.json')
  assert.equal(guard(f).status, 0, 'missing file: no installs')
  writeFileSync(ip, '{ not json')
  const bad = guard(f)
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /installed_plugins\.json cannot be parsed/)
  writeFileSync(ip, JSON.stringify({ version: 2, plugins: 'oops' }))
  assert.equal(guard(f).status, 1, 'a plugins field of the wrong type cannot be read either')
  writeFileSync(ip, JSON.stringify({ version: 2, plugins: {} }))
  assert.equal(guard(f).status, 0, 'a valid, empty file passes')
  writeFileSync(ip, '{ not json')
  chmodSync(ip, 0o000)
  try {
    const r = guard(f)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /cannot be read/)
  } finally {
    chmodSync(ip, 0o644)
  }
})

test('keel-claude with KEEL_TRY=1 and a broken installed_plugins.json refuses to start', () => {
  const f = fixture()
  writeFileSync(join(f.home, '.claude', 'plugins', 'installed_plugins.json'), '{ not json')
  const r = f.run('keel-claude', [], f.tryEnv)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /cannot be parsed/)
  assert.equal(f.claude(), null)
})
