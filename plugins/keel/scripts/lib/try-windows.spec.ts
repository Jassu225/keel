// Run: node --import tsx --test lib/try-windows.spec.ts
// Sessions opened in a new window (keel session start --dir, keel session restart,
// keel master start|restart), try mode carried into them (docs/ks-flow-multi-project-spec.md
// 8.14 M3), and the guard's fail-closed cases (L3). Real scripts, a throwaway HOME,
// stand-ins for open, osascript, ps and claude on PATH: the stand-ins log their
// arguments and run a window's command in an EMPTY environment (env -i), so what
// reaches `claude` is exactly what the built command carried. A tmux stand-in fails
// the test run that calls it: Keel must never need tmux. The screen one starts nothing
// unless a test sets STUB_HIDDEN: it is asked only when no window opens.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
  'KEEL_TRY_STORE_PORT',
  'CLAUDE_PLUGIN_OPTION_board_port',
  'CLAUDE_PLUGIN_OPTION_store_port',
  'CLAUDE_PLUGIN_OPTION_db_provider',
  'KEEL_PROJECT_ROOT_PATH',
  'KEEL_MEMORY_DIR',
]

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

const STUB_TMUX = `#!/bin/bash
n=$(ls "$STUB_DIR" | wc -l | tr -d ' ')
printf '%s\\0' tmux "$@" > "$STUB_DIR/call-$n-tmux"
exit 1
`
const STUB_SCREEN = `#!/bin/bash
n=$(ls "$STUB_DIR" | wc -l | tr -d ' ')
printf '%s\\0' screen "$@" > "$STUB_DIR/call-$n-screen"
env | grep -E '^(CLAUDE|CODEX_|KEEL_|TMUX|SLACK_TOKEN)' | cut -d= -f1 | sort > "$STUB_DIR/../hidden-env"
case "$*" in *hardcopy*) for f in "$@"; do :; done; printf '\\n  \\377 \\342\\224 keel: refused, because\\n\\n' > "$f"; exit 0 ;; esac
[ -n "\${STUB_HIDDEN:-}" ] || exit 0 # the real one says 0 too when it could start nothing
while [ $# -gt 0 ] && [ "$1" != /bin/bash ]; do shift; done
env -i STY=1.x PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" STUB_DIR="$STUB_DIR" STUB_OUT="$STUB_OUT" "$@" </dev/null >/dev/null 2>&1
exit 0
`
const STUB_OPEN = `#!/bin/bash
n=$(ls "$STUB_DIR" | wc -l | tr -d ' ')
printf '%s\\0' open "$@" > "$STUB_DIR/call-$n-open"
env | grep -E '^(CLAUDE|CODEX_|KEEL_|TMUX|NO_COLOR|TERM=|COLORTERM|PAGER|SLACK_TOKEN|LINEAR_API_KEY|POCKETBASE_|FIRESTORE_|GCS_|GIT_SSH_COMMAND|GROK_|CURSOR_|GIT_EDITOR|GIT_TERMINAL_PROMPT|FORCE_COLOR|CI=|[A-Za-z_]*[Pp][Rr][Oo][Xx][Yy])' | cut -d= -f1 | sort > "$STUB_DIR/../open-env"
[ -z "\${STUB_NO_WINDOW:-}" ] || exit 1
: > "$STUB_DIR/../in-window" # from here on pid 4242 has been ended by the window
while [ $# -gt 0 ] && [ "$1" != -e ]; do shift; done
shift
env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" STUB_DIR="$STUB_DIR" STUB_OUT="$STUB_OUT" "$@" </dev/null >/dev/null 2>&1
exit 0
`
// Terminal.app: runs the `do script` text as its shell would (AppleScript's escapes undone), in an empty environment.
const STUB_OSASCRIPT = `#!/bin/bash
n=$(ls "$STUB_DIR" | wc -l | tr -d ' ')
printf '%s\\0' osascript "$@" > "$STUB_DIR/call-$n-osascript"
[ -z "\${STUB_NO_WINDOW:-}" ] || exit 0
for a in "$@"; do
  case "$a" in *'do script "'*)
    s="\${a#*do script \\"}"; s="\${s%\\"}"
    s="$(printf '%s' "$s" | sed -E 's/\\\\(["\\\\])/\\1/g')"
    env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" STUB_DIR="$STUB_DIR" STUB_OUT="$STUB_OUT" /bin/bash -c "$s" </dev/null >/dev/null 2>&1 ;;
  esac
done
exit 0
`
// The screen: locked when STUB_LOCKED is set, whatever this Mac's is.
const STUB_IOREG = `#!/bin/bash
[ -z "\${STUB_LOCKED:-}" ] || echo '  "IOConsoleUsers" = ({"CGSSessionScreenIsLocked"=Yes,"kCGSSessionOnConsoleKey"=Yes})'
`
// ps is blocked in the Bash sandbox: a stand-in that says pid 4242 is a claude process started at a fixed time.
const STUB_PS = `#!/bin/bash
case "$*" in
  *-A*) echo '1 0 Mon Dec  1 10:00:00 2026 /sbin/launchd' ;; # the whole table: 4242 is gone, so nothing real is signalled
  *lstart=*) echo 'Mon Dec  1 10:00:00 2026' ;;
  *4242*command=*) [ ! -f "$STUB_DIR/../in-window" ] && echo '/usr/local/bin/claude --rc' ;;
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
  for (const d of [join(home, '.claude', 'plugins'), join(home, '.keel', 'config'), bin, stubDir]) mkdirSync(d, { recursive: true })
  for (const [name, body] of [['tmux', STUB_TMUX], ['screen', STUB_SCREEN], ['open', STUB_OPEN], ['osascript', STUB_OSASCRIPT], ['claude', STUB_CLAUDE], ['ps', STUB_PS], ['lsappinfo', '#!/bin/bash\nexit 1\n'], ['ioreg', STUB_IOREG]]) {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }
  // A login shell puts the system folders first again (path_helper): the stand-ins go back in front.
  writeFileSync(join(home, '.bash_profile'), `export PATH="${bin}:$PATH"\n`)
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
    KEEL_TRY_STORE_PORT: '8091',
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
    bin,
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
    KEEL_TRY_STORE_PORT: '8091',
    CLAUDE_PLUGIN_OPTION_board_port: '4318',
    CLAUDE_PLUGIN_OPTION_store_port: '8091',
    CLAUDE_PLUGIN_OPTION_db_provider: 'local',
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

const GHOSTTY = (f: ReturnType<typeof fixture>) => {
  mkdirSync(join(f.home, 'Applications', 'Ghostty.app'), { recursive: true })
  return { KEEL_GHOSTTY_DIRS: join(f.home, 'Applications') }
}
/** The command line of the window the open stand-in was asked for (after `-lc`). */
function windowCommand(f: ReturnType<typeof fixture>): string {
  const c = f.calls().find((c) => c[0] === 'open')
  assert.ok(c, 'a window was opened')
  return c[c.indexOf('-lc') + 1]
}

test('claude-keel-start under KEEL_TRY=1 (Ghostty): the window command carries the try variables', () => {
  const f = fixture()
  mkdirSync(join(f.home, 'Applications', 'Ghostty.app'), { recursive: true })
  const r = f.run('claude-keel-start', [f.repo, 'hello'], { ...f.tryEnv, KEEL_GHOSTTY_DIRS: join(f.home, 'Applications') })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const inner = windowCommand(f)
  assert.match(inner, / env (-u \w+ )+KEEL_TRY=1 /)
  assert.ok(!inner.includes(f.tryEnv.KEEL_CONFIG_DIR))
  assertCarried(f)
})

test('claude-keel-start without KEEL_TRY (Ghostty): nothing extra', () => {
  const f = fixture()
  mkdirSync(join(f.home, 'Applications', 'Ghostty.app'), { recursive: true })
  const r = f.run('claude-keel-start', [f.repo, 'hello'], { KEEL_GHOSTTY_DIRS: join(f.home, 'Applications') })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const inner = windowCommand(f)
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
  assert.match(script, /keel-window/)
  assert.match(script, /KEEL_TRY=1/)
  assertCarried(f)
})

// ── started means the window ran its command ─────────────────────────────────

/** `open` says 0 and makes no window (Ghostty behind a locked screen); the command it was given is kept in the call. */
const NO_WINDOW = `#!/bin/bash
n=$(ls "$STUB_DIR" | wc -l | tr -d ' ')
printf '%s\\0' open "$@" > "$STUB_DIR/call-$n-open"
exit 0
`
const windowEnv = (f: ReturnType<typeof fixture>) => ({ PATH: f.env().PATH, HOME: f.home, TMPDIR: f.env().TMPDIR, STUB_DIR: f.env().STUB_DIR, STUB_OUT: f.out })

test('a window that never opens is a failure, and one that opens later runs nothing', () => {
  const f = fixture()
  writeFileSync(join(f.bin, 'open'), NO_WINDOW)
  const r = f.run('claude-keel-start', [f.repo, 'hello'], { ...GHOSTTY(f), KS_WINDOW_WAIT: '1' })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.doesNotMatch(r.stdout, /started/)
  assert.match(r.stderr, /did not start: no window opened, and it did not start without one either/)
  assert.match(r.stderr, /nothing was started/)
  const late = spawnSync('/bin/bash', ['-c', windowCommand(f)], { env: windowEnv(f), encoding: 'utf8' })
  assert.equal(late.status, 0, late.stderr)
  assert.match(late.stderr, /opened too late/)
  assert.equal(f.claude(), null, 'no session from the late window')
})

test('a locked screen: the window is Terminal.app\'s, not brought to the front, even with Ghostty there', () => {
  const f = fixture()
  const r = f.run('claude-keel-start', [f.repo, 'hello'], { ...GHOSTTY(f), STUB_LOCKED: '1' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /in a new Terminal window/)
  assert.ok(!f.calls().some((c) => c[0] === 'open'), 'Ghostty is not asked')
  assert.ok(!f.calls().some((c) => c.some((a) => a.includes('to activate'))))
  assert.match(f.claude()!.args, /\[hello\]/)
})

test('a locked screen and no window from Terminal.app either: a failure that names the lock', () => {
  const f = fixture()
  const r = f.run('claude-keel-start', [f.repo, 'hello'], { ...GHOSTTY(f), STUB_LOCKED: '1', STUB_NO_WINDOW: '1', KS_WINDOW_WAIT: '1' })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /screen is locked/)
  assert.equal(f.claude(), null)
})

test('no window opens: the session starts without one, Remote Control on, the caller\'s variables out, and the line says how to see it', () => {
  const f = fixture()
  writeFileSync(join(f.bin, 'open'), NO_WINDOW)
  const r = f.run('claude-keel-start', [f.repo, 'hello'], { ...GHOSTTY(f), KS_WINDOW_WAIT: '1', KS_HIDDEN_WATCH: '1', STUB_HIDDEN: '1', KEEL_MASTER_DIR: '/x', CLAUDE_PID: '1', SLACK_TOKEN: 't' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /started .* without a window \(no window opened\)/)
  assert.match(r.stdout, /screen -r [A-Za-z0-9_-]+\n/)
  assert.match(f.claude()!.args, /\[--rc\]/)
  assert.match(f.claude()!.args, /\[hello\]/)
  assert.equal(readFileSync(join(f.base, 'hidden-env'), 'utf8').replace(/KEEL_GHOSTTY_DIRS\n/, ''), '')
  const call = f.calls().find((c) => c[0] === 'screen')!
  assert.ok(call[call.indexOf('-lc') + 1].includes('--no-window'), 'no shell is left behind when it ends')
  // The window it gave up on opens after all: nothing runs a second time.
  assert.ok(!f.calls().some((c) => c[0] === 'tmux'))
  rmSync(f.out)
  const late = spawnSync('/bin/bash', ['-c', windowCommand(f)], { env: windowEnv(f), encoding: 'utf8' })
  assert.match(late.stderr, /opened too late/)
  assert.equal(f.claude(), null)
})

/** A ticket whose worktree keel-board says has a live claude session (pid 4242). */
function restartFixture(stateYaml?: string) {
  const f = fixture()
  const wt = join(f.home, 'personal-wt')
  mkdirSync(join(wt, 'workflow'), { recursive: true })
  if (stateYaml !== undefined) writeFileSync(join(wt, 'workflow', 'state.yaml'), stateYaml)
  mkdirSync(join(f.tryEnv.KEEL_ROOT_KEEL_BOARD, 'bin'), { recursive: true })
  const live = { pid: 4242, procStart: 'Mon Dec 1 10:00:00 2026' }
  const info = { worktreeDir: wt, workflowDir: join(wt, 'workflow'), liveSessions: [live], activeSession: live }
  writeFileSync(join(f.tryEnv.KEEL_ROOT_KEEL_BOARD, 'bin', 'keel-board'), `#!/bin/bash\ncat <<'EOF'\n${JSON.stringify(info)}\nEOF\n`)
  chmodSync(join(f.tryEnv.KEEL_ROOT_KEEL_BOARD, 'bin', 'keel-board'), 0o755)
  return f
}

const FLOW_ENV = (f: ReturnType<typeof fixture>) => ({ KEEL_ROOT_KEEL_BOARD: f.tryEnv.KEEL_ROOT_KEEL_BOARD, KEEL_ROOT_KEEL: f.tryEnv.KEEL_ROOT_KEEL, KEEL_SESSION_PROCS_DIR: join(f.base, 'procs'), ...GHOSTTY(f) })
/** The window's words after `--apply`: pid, dir, prompt, agent, rc, then the plugins. */
function applyWords(f: ReturnType<typeof fixture>): string[] {
  const words = spawnSync('/bin/bash', ['-c', `set -- ${windowCommand(f)}; printf '%s\\n' "$@"`], { encoding: 'utf8' }).stdout.split('\n')
  return words.slice(words.indexOf('--apply') + 1, -1)
}

test('claude-keel-restart opens a new window that ends the old session and becomes the new one; no tmux', () => {
  const f = restartFixture()
  const r = f.run('claude-keel-restart', ['KAR-12'], FLOW_ENV(f))
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const call = f.calls().find((c) => c[0] === 'open')!
  assert.equal(call[1], '-na', 'never -g: Ghostty makes no window until it is the active app')
  const [pid, dir, prompt] = applyWords(f)
  assert.deepEqual([pid, dir], ['4242', join(f.home, 'personal-wt')])
  assert.equal(prompt, "/keel:project-manager Let's work on ./workflow/ project")
  assert.ok(!/KEEL_TRY|KEEL_BOARD_DATA|KEEL_CONFIG_DIR|CLAUDE_PLUGIN_OPTION/.test(windowCommand(f)))
  assert.match(f.claude()!.args, /\[\/keel:project-manager Let's work on \.\/workflow\/ project\]/, 'the window ended in claude, with the prompt')
  assert.ok(!f.calls().some((c) => c[0] === 'tmux'))
})

test('without a window, a session that ends at once with an error is a failure, told with what its screen showed', () => {
  const f = fixture()
  writeFileSync(join(f.bin, 'open'), NO_WINDOW)
  writeFileSync(join(f.bin, 'claude'), '#!/bin/bash\nexit 3\n')
  const r = f.run('claude-keel-start', [f.repo, 'hello'], { ...GHOSTTY(f), KS_WINDOW_WAIT: '1', KS_HIDDEN_WATCH: '1', STUB_HIDDEN: '1' })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.doesNotMatch(r.stdout, /started/)
  assert.match(r.stderr, /ended at once \(exit 3\):\n.*keel: refused, because/)
  assert.match(readFileSync(join(f.home, 'Library/Logs/keel-no-window.log'), 'utf8'), /exit 3 in .*\n.*keel: refused, because/)
})

test('claude-keel-restart with no window: the new session starts without one, and ends the old', () => {
  const f = restartFixture()
  writeFileSync(join(f.bin, 'open'), NO_WINDOW)
  const r = f.run('claude-keel-restart', ['KAR-12'], { ...FLOW_ENV(f), KS_WINDOW_WAIT: '1', KS_HIDDEN_WATCH: '1', STUB_HIDDEN: '1' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /without a window/)
  assert.match(f.claude()!.args, /project-manager/)
})

test('claude-keel-restart whose window never opens fails; opened later, that window ends nothing', () => {
  const f = restartFixture()
  writeFileSync(join(f.bin, 'open'), NO_WINDOW)
  const r = f.run('claude-keel-restart', ['KAR-12'], { ...FLOW_ENV(f), KS_WINDOW_WAIT: '1' })
  assert.notEqual(r.status, 0, r.stdout + r.stderr)
  assert.doesNotMatch(r.stdout, /Restart scheduled|started .* in a new/)
  const late = spawnSync('/bin/bash', ['-c', windowCommand(f)], { env: windowEnv(f), encoding: 'utf8' })
  assert.match(late.stderr, /opened too late/)
  assert.equal(f.claude(), null, 'the late window neither ended the old session nor became a new one')
})

/** A Codex session in a unit's worktree: \above is the process two above the restart (pid 4242), one above is a shell. */
function codexFixture(above: string) {
  const f = fixture()
  const unit = join(f.repo, 'workflow', 'me', 'units', 't-1')
  mkdirSync(unit, { recursive: true })
  writeFileSync(join(unit, 'state.yaml'), `version: 2\nworktree_dir: "${f.repo}"\napp: codex\nunit:\n  identifier: T-1\n  name: "T"\n  url: null\nphases: []\n`)
  writeFileSync(join(f.bin, 'ps'), `#!/bin/bash
case "$*" in
  *-A*) echo '1 0 Mon Dec  1 10:00:00 2026 /sbin/launchd' ;;
  '-p 4242 -o ppid=') echo 1 ;;
  '-p 4243 -o ppid=') echo 4242 ;;
  *ppid=) echo 4243 ;;
  '-p 4242 -o command=') echo '${above}' ;;
  *command=) echo '/bin/zsh -lc keel session restart' ;;
esac
`)
  const env = { ...FLOW_ENV(f), CODEX_THREAD_ID: 'x', CODEX_CI: '1', NO_COLOR: '1', TERM: 'dumb', COLORTERM: '', PAGER: 'cat' }
  return { f, run: (...args: string[]) => spawnSync(join(SCRIPTS_DIR, 'claude-keel-restart'), args, { cwd: f.repo, env: f.env(env), encoding: 'utf8' }) }
}

test('keel session restart in a Codex session of its own: the same new window, with codex and the clone it works from', () => {
  const { f, run } = codexFixture('/Users/x/.local/bin/codex --no-daemon $keel:project-manager go')
  const dry = run('--dry-run')
  assert.match(dry.stdout, /4242 .*codex --no-daemon[\s\S]*replacing Codex session pid 4242[\s\S]*dry run/, dry.stderr)
  assert.ok(!f.calls().some((c) => c[0] === 'open'))
  const r = run()
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.deepEqual(applyWords(f), ['4242', f.repo, "/keel:project-manager Let's work on ./workflow/me/units/t-1/ project", 'codex'])
  assert.ok(windowCommand(f).includes(`KEEL_ROOT_KEEL=${f.tryEnv.KEEL_ROOT_KEEL}`), windowCommand(f))
  assert.equal(readFileSync(join(f.base, 'open-env'), 'utf8').trim(), '', 'nothing of the old session reaches the window: NO_COLOR would take its colours')
  assert.equal(f.claude(), null, 'never Claude Code instead')
})

/**
 * Codex under a sandbox that hides processes: ps shows nothing above the command (and `ps -p 1` fails). keel-board is a stand-in
 * that logs its arguments. The checkout is a listed project (`projects`: how many projects the Mac lists, this one first), and
 * the session ("x") has a live record there (`record`: where its cwd is; null: no record).
 */
function blindFixture(boardExit = 0, { projects = 1, record = 'here' as string | null, listed = true } = {}) {
  const { f, run } = codexFixture('unused')
  writeFileSync(join(f.bin, 'ps'), '#!/bin/bash\nexit 1\n')
  const boardBin = join(f.tryEnv.KEEL_ROOT_KEEL_BOARD, 'bin')
  mkdirSync(boardBin, { recursive: true })
  writeFileSync(join(boardBin, 'keel-board'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${join(f.base, 'board-calls')}"\n[ ${boardExit} = 0 ] && echo 'B: restart-session ok: replaced' || echo 'no Firestore' >&2\nexit ${boardExit}\n`)
  chmodSync(join(boardBin, 'keel-board'), 0o755)
  const ids = Array.from({ length: projects }, (_, n) => (n === 0 ? 'personal-a1b2c3' : `other${n}-d4e5f6`))
  const other = join(f.base, 'other-checkout')
  mkdirSync(other, { recursive: true })
  const entries = ids.map((id, n) => [id, { id, name: id.split('-')[0], roots: [n === 0 ? f.repo : join(other, String(n))] }])
  writeFileSync(join(f.home, '.keel', 'config', 'projects.json'), JSON.stringify({ v: 1, projects: Object.fromEntries(listed ? entries : entries.slice(1)) }))
  if (record !== null) {
    const dir = join(f.home, '.keel', 'plugins', 'keel', 'data', 'codex-sessions')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'x.live.json'), JSON.stringify({ sessionId: 'x', pid: 4242, procStart: 'Mon Dec 1 10:00:00 2026', cwd: record === 'here' ? f.repo : record }))
  }
  const boardCalls = () => (existsSync(join(f.base, 'board-calls')) ? readFileSync(join(f.base, 'board-calls'), 'utf8').trim().split('\n') : [])
  return { f, run, boardCalls, id: ids[0] }
}

test("keel session restart in Codex that can't see its own process asks keel-board's daemon, and says so when that fails", () => {
  const ok = blindFixture()
  const r = ok.run()
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.deepEqual(ok.boardCalls(), [`device-run self restart-session T-1 --project ${ok.id} --session x --from keel session restart --wait 30`])
  assert.match(r.stdout, /keel-board's daemon replaces the session/)
  assert.ok(!ok.f.calls().some((c) => c[0] === 'open'), 'this process opens no window itself')
  // The daemon can't do it (no store, a refusal): the line to type, exit 1, so an auto-mode session knows.
  const bad = blindFixture(1)
  const b = bad.run()
  assert.equal(b.status, 1, b.stdout)
  assert.match(b.stderr, /no Firestore/)
  assert.match(b.stderr, /keel session start --app codex "\/keel:project-manager Let's work on \.\/workflow\/me\/units\/t-1\/ project"/)
  // No keel-board on this Mac: the same.
  const none = blindFixture()
  rmSync(join(none.f.tryEnv.KEEL_ROOT_KEEL_BOARD, 'bin', 'keel-board'))
  const n = none.run()
  assert.equal(n.status, 1)
  assert.match(n.stderr, /keel-board .*is not installed/)
  assert.match(n.stderr, /keel session start --app codex/)
})

test("keel session restart in Codex: on a Mac that lists several projects the daemon is told which one (--project); a checkout in none is not sent", () => {
  const many = blindFixture(0, { projects: 2 })
  const r = many.run()
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.equal(many.boardCalls().length, 1)
  assert.match(many.boardCalls()[0], new RegExp(`^device-run self restart-session T-1 --project ${many.id} `))
  const unlisted = blindFixture(0, { listed: false })
  const u = unlisted.run()
  assert.equal(u.status, 1, u.stdout)
  assert.match(u.stderr, /is not in a project on this Mac's list/)
  assert.match(u.stderr, /keel session start --app codex/)
  assert.deepEqual(unlisted.boardCalls(), [])
})

test("keel session restart in Codex: --wait running out (exit 3) says the daemon has not taken it, that it won't after a minute and a half, and gives the line to type; exit 1", () => {
  const late = blindFixture(3)
  const r = late.run()
  assert.equal(r.status, 1, r.stdout)
  assert.match(r.stderr, /has not taken the restart yet/)
  assert.match(r.stderr, /within a minute and a half/)
  assert.match(r.stderr, /keel session start --app codex "\/keel:project-manager Let's work on \.\/workflow\/me\/units\/t-1\/ project"/)
  assert.doesNotMatch(r.stderr, /did not restart this session/)
  // Any other failure keeps its wording.
  const failed = blindFixture(1).run()
  assert.match(failed.stderr, /did not restart this session/)
  assert.doesNotMatch(failed.stderr, /minute and a half/)
})

test('keel session restart --dry-run where the daemon would do it: names the line, checks the live record and the project, sends nothing; exit 1 when it could not happen', () => {
  const d = blindFixture()
  const r = d.run('--dry-run')
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(r.stdout, new RegExp(`keel board device-run self restart-session T-1 --project ${d.id} --session x --wait 30`))
  assert.match(r.stdout, /dry run: nothing sent/)
  assert.match(r.stdout, /Next, in this order:\n1\. Write the handoff\.\n[\s\S]*\n3\. keel session restart\n/)
  assert.doesNotMatch(r.stdout, /--stop-shells/, 'does nothing in Codex')
  assert.deepEqual(d.boardCalls(), [])
  // No keel-board.
  rmSync(join(d.f.tryEnv.KEEL_ROOT_KEEL_BOARD, 'bin', 'keel-board'))
  assert.equal(d.run('--dry-run').status, 1)
  // No live record for this session, a record in another folder, a checkout that is in no listed project.
  const cases: [string, ReturnType<typeof blindFixture>, RegExp][] = [
    ['no record', blindFixture(0, { record: null }), /no live record for this Codex session/],
    ['record elsewhere', blindFixture(0, { record: '/tmp' }), /live record puts it in \/tmp, not in /],
    ['not listed', blindFixture(0, { listed: false }), /is not in a project on this Mac's list/],
  ]
  for (const [why, x, msg] of cases) {
    const y = x.run('--dry-run')
    assert.equal(y.status, 1, why + y.stdout)
    assert.match(y.stderr, msg, why)
    assert.deepEqual(x.boardCalls(), [], why)
  }
})

test('keel session restart in Codex that sees a process which is not Keel\'s does not go to the daemon (the direct path\'s line, as before)', () => {
  const { f, run } = codexFixture('/Users/x/.local/bin/codex app-server')
  const board = join(f.tryEnv.KEEL_ROOT_KEEL_BOARD, 'bin')
  mkdirSync(board, { recursive: true })
  writeFileSync(join(board, 'keel-board'), `#!/bin/bash\necho called >> "${join(f.base, 'board-calls')}"\n`)
  chmodSync(join(board, 'keel-board'), 0o755)
  const r = run()
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /keel session start --app codex/)
  assert.ok(!existsSync(join(f.base, 'board-calls')))
})

/** The daemon's side: `keel session restart <unit> --codex-session <id>`, no Codex or Claude variables, a live record and a ps that sees the process. */
function daemonFixture(over: { record?: object | null; cwd?: string; command?: string; lstart?: string; procCwd?: string | null; workflowOutside?: boolean } = {}) {
  const f = fixture()
  const unit = over.workflowOutside ? join(f.base, 'elsewhere', 'workflow', 'units', 't-1') : join(f.repo, 'workflow', 'me', 'units', 't-1')
  mkdirSync(unit, { recursive: true })
  writeFileSync(join(unit, 'state.yaml'), `version: 2\nworktree_dir: "${f.repo}"\napp: codex\nunit:\n  identifier: T-1\n  name: "T"\n  url: null\nphases: []\n`)
  writeFileSync(join(f.bin, 'ps'), `#!/bin/bash
case "$*" in
  *-A*) echo '1 0 Mon Dec  1 10:00:00 2026 /sbin/launchd' ;;
  *lstart=*) echo '${over.lstart ?? 'Mon Dec  1 10:00:00 2026'}' ;;
  *4242*command=*) [ -f "$STUB_DIR/../in-window" ] || echo '${over.command ?? '/Users/x/.local/bin/codex --no-daemon $keel:project-manager go'}' ;;
esac
exit 0
`)
  // lsof says where the process really works (its folder now, not what its record said at its start); null: nothing to read.
  writeFileSync(join(f.bin, 'lsof'), over.procCwd === null ? '#!/bin/bash\nexit 1\n' : `#!/bin/bash\nprintf 'p4242\\nfcwd\\nn%s\\n' '${over.procCwd ?? f.repo}'\n`)
  chmodSync(join(f.bin, 'lsof'), 0o755)
  const info = { worktreeDir: f.repo, workflowDir: unit, liveSessions: [{ pid: 9999, procStart: 'Mon Dec 1 10:00:00 2026' }], activeSession: { pid: 9999, procStart: 'Mon Dec 1 10:00:00 2026' } }
  const boardBin = join(f.tryEnv.KEEL_ROOT_KEEL_BOARD, 'bin')
  mkdirSync(boardBin, { recursive: true })
  writeFileSync(join(boardBin, 'keel-board'), `#!/bin/bash\ncat <<'EOF'\n${JSON.stringify(info)}\nEOF\n`)
  chmodSync(join(boardBin, 'keel-board'), 0o755)
  const dir = join(f.home, '.keel', 'plugins', 'keel', 'data', 'codex-sessions')
  mkdirSync(dir, { recursive: true })
  const record = over.record === undefined ? { sessionId: 'sess-1', pid: 4242, procStart: 'Mon Dec 1 10:00:00 2026', cwd: over.cwd ?? f.repo, status: 'idle' } : over.record
  if (record) writeFileSync(join(dir, 'sess-1.live.json'), JSON.stringify(record))
  const base = { ...FLOW_ENV(f), KEEL_RESTART_DELAY: '0', NO_COLOR: '1' }
  return { f, run: (args: string[] = ['T-1', '--codex-session', 'sess-1'], more: Record<string, string> = {}) => spawnSync(join(SCRIPTS_DIR, 'claude-keel-restart'), args, { cwd: f.repo, env: f.env({ ...base, ...more }), encoding: 'utf8' }) }
}

test("keel session restart <unit> --codex-session <id> (keel-board's daemon): the same window and --apply stage as the in-session path, with a longer wait", () => {
  const { f, run } = daemonFixture()
  const dry = run(['T-1', '--codex-session', 'sess-1', '--dry-run'])
  assert.equal(dry.status, 0, dry.stderr + dry.stdout)
  assert.match(dry.stdout, /replacing Codex session pid 4242/)
  assert.ok(!f.calls().some((c) => c[0] === 'open'))
  // The window command with a wait of its own: the window is not run (no window can be opened), its words are read.
  const held = run(undefined, { KEEL_RESTART_DELAY: '', STUB_NO_WINDOW: '1' })
  assert.equal(held.status, 1)
  assert.match(windowCommand(f), /KEEL_RESTART_DELAY=10 /)
  const g = daemonFixture()
  const r = g.run()
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.deepEqual(applyWords(g.f), ['4242', g.f.repo, "/keel:project-manager Let's work on ./workflow/me/units/t-1/ project", 'codex'])
  assert.match(windowCommand(g.f), /KEEL_RESTART_DELAY=0 /)
  assert.equal(g.f.claude(), null, 'never Claude Code instead')
})

test("keel session restart --codex-session with a workflow folder outside the worktree: the prompt names it by its own path, not ./ before an absolute one", () => {
  const { f, run } = daemonFixture({ workflowOutside: true })
  const r = run()
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const wf = join(f.base, 'elsewhere', 'workflow', 'units', 't-1')
  assert.deepEqual(applyWords(f), ['4242', f.repo, `/keel:project-manager Let's work on ${wf}/ project`, 'codex'])
  assert.ok(!r.stdout.includes('./' + wf), r.stdout)
})

test('keel session restart --codex-session refuses a wrong cwd, a pid with another start time, another command, a missing or foreign record; nothing is opened', () => {
  const cases: [string, Parameters<typeof daemonFixture>[0], RegExp][] = [
    ['wrong cwd', { cwd: '/tmp' }, /not in T-1's worktree/],
    ['another start time', { lstart: 'Tue Dec  2 11:11:11 2026' }, /no longer Codex session sess-1/],
    ['not a codex process', { command: '/usr/local/bin/claude --rc' }, /no longer Codex session sess-1/],
    ["Codex's shared server", { command: '/Users/x/.local/bin/codex app-server' }, /no longer Codex session sess-1/],
    ['process working elsewhere though its record says here', { procCwd: '/tmp' }, /pid 4242 works in \/tmp, not in T-1's worktree/],
    ['process folder unreadable', { procCwd: null }, /pid 4242 works in an unreadable folder/],
    ['no record', { record: null }, /no live record/],
    ['another session\'s record', { record: { sessionId: 'other', pid: 4242, procStart: 'Mon Dec 1 10:00:00 2026', cwd: '/x' } }, /not Codex session sess-1's/],
  ]
  for (const [why, over, msg] of cases) {
    const { f, run } = daemonFixture(over)
    const r = run()
    assert.equal(r.status, 1, why + r.stdout)
    assert.match(r.stderr, msg, why)
    assert.ok(!f.calls().some((c) => c[0] === 'open'), why)
    assert.equal(f.claude(), null, why)
  }
})

test('keel session restart --codex-session: not for a Claude or Codex session, a bad id, or any flag that is not for it', () => {
  const { run } = daemonFixture()
  assert.equal(run(undefined, { CODEX_THREAD_ID: 'x' }).status, 2)
  assert.match(run(undefined, { CLAUDE_PID: '1' }).stderr, /not for a session/)
  for (const args of [['T-1', '--codex-session', '../x'], ['T-1', '--codex-session', '--dry-run'], ['--codex-session', 'sess-1'], ['T-1', '--codex-session', 'sess-1', '--rc'], ['T-1', '--codex-session', 'sess-1', '--master']]) {
    assert.equal(run(args).status, 2, args.join(' '))
  }
})

test('keel session restart <unit> from outside, for a ticket of Codex: its live session is replaced, the Claude Code one beside it is not', () => {
  const { f, run } = daemonFixture()
  const dry = run(['T-1', '--dry-run'])
  assert.equal(dry.status, 0, dry.stderr + dry.stdout)
  assert.match(dry.stdout, /replacing Codex session pid 4242/)
  assert.match(dry.stdout, /a Claude Code session is open in this worktree too; it is left alone/)
  assert.ok(!f.calls().some((c) => c[0] === 'open'))
  // From a Claude Code session that isn't the ticket's (a master), too.
  assert.match(run(['T-1', '--dry-run'], { CLAUDE_PID: '77' }).stdout, /replacing Codex session pid 4242/)
  // The Claude Code session of this worktree restarts itself, as before.
  assert.doesNotMatch(run(['T-1', '--dry-run'], { CLAUDE_PID: '9999' }).stdout, /Codex session pid/)
  const r = run(['T-1'])
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.deepEqual(applyWords(f), ['4242', f.repo, "/keel:project-manager Let's work on ./workflow/me/units/t-1/ project", 'codex'])
  assert.equal(f.claude(), null, 'never Claude Code instead')
})

test('keel session restart <unit> from outside: of several live records of Codex the one heard from last; stale ones and other folders do not count', () => {
  const { f, run } = daemonFixture()
  const dir = join(f.home, '.keel', 'plugins', 'keel', 'data', 'codex-sessions')
  const rec = (id: string, more: object) => writeFileSync(join(dir, `${id}.live.json`), JSON.stringify({ sessionId: id, pid: 4242, procStart: 'Mon Dec 1 10:00:00 2026', cwd: f.repo, statusAt: '2026-12-01T12:00:00Z', ...more }))
  rec('sess-2', {})
  rec('sess-3', { pid: 4343, statusAt: '2026-12-01T11:00:00Z' })
  rec('stale', { procStart: 'Tue Dec 2 10:00:00 2026', statusAt: '2026-12-09T12:00:00Z' })
  rec('elsewhere', { cwd: '/tmp', statusAt: '2026-12-09T12:00:00Z' })
  writeFileSync(join(dir, 'broken.live.json'), '{')
  const r = run(['T-1', '--dry-run'])
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(r.stdout, /2 Codex sessions are open in this worktree; only the one heard from last/)
  assert.match(r.stdout, /replacing Codex session pid 4242/)
})

test('keel session restart <unit> from outside: no live Codex session, or another app\'s only: the line to type, exit 1, nothing opened', () => {
  for (const over of [{ record: null }, { lstart: 'Tue Dec  2 11:11:11 2026' }, { cwd: '/tmp' }]) {
    const { f, run } = daemonFixture(over)
    const r = run(['T-1'])
    assert.equal(r.status, 1, r.stdout)
    assert.match(r.stderr, /T-1 runs in Codex, and no Codex session Keel started is open/)
    assert.match(r.stderr, /keel session start --app codex/)
    assert.ok(!f.calls().some((c) => c[0] === 'open'))
  }
})

/**
 * A ticket of Grok Build with a session of Keel's: pid 4242, with a live record; 4243 is a shell below it, which runs the
 * command when `inside`. `second`: another record, of pid 4343.
 */
function grokFixture(over: { app?: string; record?: object | null; command?: string; lstart?: string; procCwd?: string; above?: number; second?: object } = {}) {
  const { f, run } = daemonFixture({ record: null, procCwd: over.procCwd })
  const unit = join(f.repo, 'workflow', 'me', 'units', 't-1', 'state.yaml')
  writeFileSync(unit, readFileSync(unit, 'utf8').replace('app: codex', `app: ${over.app ?? 'grok'}`))
  writeFileSync(join(f.bin, 'ps'), `#!/bin/bash
case "$*" in
  *-A*) echo '1 0 Mon Dec  1 10:00:00 2026 /sbin/launchd' ;;
  *lstart=*) echo '${over.lstart ?? 'Mon Dec  1 10:00:00 2026'}' ;;
  '-p 4242 -o ppid=' | '-p 4343 -o ppid=') echo 1 ;;
  '-p 4243 -o ppid=') echo ${over.above ?? 4242} ;;
  *ppid=) echo 4243 ;;
  '-p 4242 -o command=' | '-p 4343 -o command=') echo '${over.command ?? '/Users/x/.grok/bin/grok --rules # Keel rules'}' ;;
  *command=) echo '/bin/bash -c keel session restart' ;;
esac
`)
  const dir = join(f.home, '.keel', 'plugins', 'keel', 'data', 'grok-sessions')
  mkdirSync(join(dir, 'parents'), { recursive: true })
  const base = { sessionId: 'g-1', pid: 4242, procStart: 'Mon Dec 1 10:00:00 2026', cwd: f.repo, statusAt: '2026-12-01T12:00:00Z' }
  if (over.record !== null) writeFileSync(join(dir, 'g-1.live.json'), JSON.stringify({ ...base, ...over.record }))
  if (over.second) writeFileSync(join(dir, 'g-2.live.json'), JSON.stringify({ ...base, sessionId: 'g-2', ...over.second }))
  writeFileSync(join(dir, 'parents', 'child-1'), 'g-1\n')
  const IN = { GROK_AGENT: '1', GROK_SESSION_ID: 'g-1', GROK_HOST_SERVER_HOOK_ENV: '{}', CURSOR_AGENT: '1', CURSOR_REQUEST_ID: 'r', GIT_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0', FORCE_COLOR: '0', CI: 'true' }
  return { f, outside: (...a: string[]) => run(a), inside: (a: string[] = [], more: Record<string, string> = {}) => run(a, { ...IN, ...more }), opened: () => f.calls().some((c) => c[0] === 'open') }
}
const GROK_APPLY = (f: ReturnType<typeof fixture>) => ['4242', f.repo, "/keel:project-manager Let's work on ./workflow/me/units/t-1/ project", 'grok']

test('keel session restart in a Grok Build session of its own: the same new window, with grok, and nothing of the old session in it', () => {
  const { f, inside, opened } = grokFixture()
  const dry = inside(['--dry-run'])
  assert.equal(dry.status, 0, dry.stderr + dry.stdout)
  assert.match(dry.stdout, /replacing Grok Build session pid 4242[\s\S]*dry run[\s\S]*Next, in this order:\n1\. Write the handoff/)
  assert.doesNotMatch(dry.stdout, /stop-shells|Remote Control/)
  assert.ok(!opened())
  const r = inside(['t-1', '--rc'])
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(r.stdout, /--rc is for Claude Code; left out/)
  assert.deepEqual(applyWords(f), GROK_APPLY(f))
  assert.equal(readFileSync(join(f.base, 'open-env'), 'utf8').trim(), '', "Grok's marks, its GIT_EDITOR=true and its plain-text settings stay behind")
  assert.equal(f.claude(), null, 'never Claude Code instead')
})

test('keel session restart in Grok Build refuses what is not provably this session; nothing is opened', () => {
  const cases: [string, Parameters<typeof grokFixture>[0], Record<string, string>, number, RegExp][] = [
    ['a subagent', {}, { GROK_SESSION_ID: 'child-1' }, 2, /a subagent never replaces/],
    ['opened by hand', { command: '/Users/x/.grok/bin/grok' }, {}, 0, /keel session start --app grok/],
    ['not above this command', { above: 1 }, {}, 0, /keel session start --app grok/],
    ['no record', { record: null }, {}, 1, /no live record/],
    ["another session's process", { record: { pid: 4343 } }, {}, 1, /doesn't name this Grok Build session's process/],
    ['another start time', { lstart: 'Tue Dec  2 11:11:11 2026' }, {}, 1, /no longer Grok Build session/],
    ['recorded in another folder', { record: { cwd: '/tmp' } }, {}, 1, /works in \/tmp, not in/],
    ["another app's ticket", { app: 'claude' }, {}, 1, /doesn't say it runs in Grok Build/],
    ['working in another folder', { procCwd: '/tmp' }, {}, 1, /works in \/tmp, not in/],
  ]
  for (const [why, over, env, status, msg] of cases) {
    const g = grokFixture(over)
    const r = g.inside([], env)
    assert.equal(r.status, status, why + r.stdout + r.stderr)
    assert.match(r.stdout + r.stderr, msg, why)
    assert.ok(!g.opened(), why)
    assert.notEqual(g.inside(['--dry-run'], env).status, 0, `${why}: a dry run says no`)
  }
})

test('keel session restart <unit> from outside, for a ticket of Grok Build: its session, with the Claude Code one beside it left alone', () => {
  const g = grokFixture({ second: { pid: 4343, statusAt: '2026-12-01T11:00:00Z' } })
  const dry = g.outside('T-1', '--dry-run')
  assert.equal(dry.status, 0, dry.stderr + dry.stdout)
  assert.match(dry.stdout, /2 Grok Build sessions are open[\s\S]*Claude Code session is open[\s\S]*replacing Grok Build session pid 4242/)
  assert.doesNotMatch(dry.stdout, /Next, in this order/)
  const r = g.outside('T-1')
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.deepEqual(applyWords(g.f), GROK_APPLY(g.f))
  for (const over of [{ record: null }, { command: '/Users/x/.grok/bin/grok' }, { lstart: 'Tue Dec  2 11:11:11 2026' }]) {
    const none = grokFixture(over)
    const n = none.outside('T-1')
    assert.equal(n.status, 1, n.stdout)
    assert.match(n.stderr, /no Grok Build session Keel started is open[\s\S]*keel session start --app grok/)
    assert.ok(!none.opened())
  }
})

test("keel session restart never ends Codex's shared server or the ChatGPT app", () => {
  for (const above of ['/Users/x/.local/bin/codex app-server', '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT', '/bin/zsh -c codex --no-daemon']) {
    const { f, run } = codexFixture(above)
    const r = run()
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /keel session start --app codex/)
    assert.ok(!f.calls().some((c) => c[0] === 'open'), above)
  }
})

test('claude-keel-restart: when no window can be opened it fails and leaves the old session alone', () => {
  const f = restartFixture()
  const r = f.run('claude-keel-restart', ['KAR-12'], { ...FLOW_ENV(f), STUB_NO_WINDOW: '1' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /could not open a terminal window.*left as it is/)
  assert.equal(f.claude(), null)
})

test('claude-keel-restart under KEEL_TRY=1: the window command carries the try variables, and they reach claude', () => {
  const f = restartFixture()
  const r = f.run('claude-keel-restart', ['KAR-12'], { ...f.tryEnv, ...GHOSTTY(f) })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(windowCommand(f), / env (-u \w+ )+KEEL_TRY=1 /)
  assertCarried(f)
})

/** A project on the list whose master runs as pid 4242, with keel and keel-board installed there. */
function masterFixture() {
  const f = fixture()
  const id = 'personal-a1b2c3'
  const dir = join(f.base, 'data', 'master', id)
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(f.repo, '.claude'), { recursive: true })
  writeFileSync(join(f.repo, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'keel@keel': true, 'keel-board@keel': true } }))
  const entry = [{ scope: 'local', projectPath: f.repo }]
  writeFileSync(join(f.home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'keel@keel': entry, 'keel-board@keel': entry } }))
  writeFileSync(join(f.home, '.keel', 'config', 'projects.json'), JSON.stringify({ version: 1, projects: { [id]: { name: 'personal', roots: [f.repo] } } }))
  const file = join(dir, 'session.json')
  const old = { v: 1, sessionId: 'old', pid: 4242, tmuxPane: '%3', cwd: f.repo, startedAt: '2026-12-01T10:00:00.000Z', handoff: '/h.md' }
  writeFileSync(file, JSON.stringify(old))
  const env = { ...FLOW_ENV(f), KEEL_MASTER_DIR: dir }
  return { f, id, env, old, session: () => JSON.parse(readFileSync(file, 'utf8')) }
}

test('keel master restart: a new window ends the old master and becomes the new one; the handoff carries over', () => {
  const { f, id, env, session } = masterFixture()
  const r = f.run('claude-keel-restart', ['--master', '--project', id, '--force'], env)
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const c = f.claude()
  assert.ok(c, 'claude started in the window')
  assert.match(c.args, /\[--name\] \[personal-master\].*\[--remote-control\] \[personal-master\] \[\/keel-master:start\]/)
  assert.equal(c.env.KEEL_MASTER_PROJECT, id)
  const now = session()
  assert.notEqual(now.sessionId, 'old')
  assert.deepEqual([now.pid, now.tmuxPane, now.handoff], [null, null, '/h.md'])
  assert.equal(f.calls().filter((x) => x[0] === 'open').length, 1, 'one window, not a second one from inside it')
  assert.ok(!f.calls().some((x) => x[0] === 'tmux'))
})

test('keel master start and restart: no window, nothing changes', () => {
  const { f, id, env, old, session } = masterFixture()
  const r = f.run('claude-keel-restart', ['--master', '--project', id, '--force'], { ...env, STUB_NO_WINDOW: '1' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /the running master is left as it is/)
  assert.deepEqual(session(), old)
  // a start: the old master is gone (its window closed), and the record it left is put back
  writeFileSync(join(f.base, 'in-window'), '')
  const s = f.run('claude-keel-master', ['--project', id, '--detached'], { ...env, STUB_NO_WINDOW: '1' })
  assert.equal(s.status, 1)
  assert.match(s.stderr, /personal-master is not started/)
  assert.deepEqual(session(), old)
})

test('keel master stop: ends the master from outside its session and starts nothing', async () => {
  const { f, id, env, session } = masterFixture()
  const r = f.run('claude-keel-restart', ['--master', '--stop', '--project', id, '--force'], env)
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(r.stdout, /Stop scheduled/)
  const log = join(f.home, 'Library', 'Logs', 'claude-keel-restart.log')
  for (let i = 0; i < 80 && !(existsSync(log) && /stopped/.test(readFileSync(log, 'utf8'))); i++) await new Promise((r) => setTimeout(r, 100))
  assert.match(readFileSync(log, 'utf8'), new RegExp(`master ${id} stopped`))
  assert.equal(f.claude(), null)
  assert.equal(session().sessionId, 'old')
  assert.ok(!f.calls().some((x) => x[0] === 'open'))
})

test("a window opened from a session does not get that session's variables", () => {
  const f = fixture()
  const r = f.run('claude-keel-start', [f.repo], {
    ...GHOSTTY(f), CLAUDE_PID: '77', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'old', KEEL_MASTER_DIR: '/m', KEEL_RULES_APPENDED: '1', TMUX: 'x', CLAUDE_CONFIG_DIR: join(f.home, '.claude'),
  })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.equal(readFileSync(join(f.base, 'open-env'), 'utf8').trim(), 'CLAUDE_CONFIG_DIR')
})

test("a window opened from a session gets none of Keel's tokens", () => {
  const f = fixture()
  const r = f.run('claude-keel-start', [f.repo], {
    ...GHOSTTY(f), SLACK_TOKEN: 'fake', LINEAR_API_KEY: 'fake', POCKETBASE_ADMIN_PASSWORD: 'fake', FIRESTORE_CREDENTIALS: '/fake', GCS_CREDENTIALS: '/fake',
  })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.equal(readFileSync(join(f.base, 'open-env'), 'utf8').trim(), '')
})

// ── auto-mode: --local-plugin, and what a restart adds by itself ─────────────────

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
  assert.deepEqual(applyWords(off).slice(3), ['claude', ''])
  assert.doesNotMatch(r.stdout, /Auto-mode/)

  const on = restartFixture(AUTO_ON)
  const dry = on.run('claude-keel-restart', ['KAR-12', '--dry-run'], { ...FLOW_ENV(on), CLAUDE_PID: '4242' })
  assert.equal(dry.status, 0, dry.stderr + dry.stdout)
  assert.match(dry.stdout, /Remote Control on/)
  assert.doesNotMatch(dry.stdout, /Plugins loaded for it/)
  assert.match(dry.stdout, /dry run: nothing killed\)\nNext, in this order:\n1\. keel session restart --stop-shells\n[\s\S]*2\. Write the handoff\. Copy those lines under "Was running"[\s\S]*\n4\. keel session restart --rc\n/)
  assert.ok(!on.calls().some((c) => c[0] === 'open'))
  // Another session, or a person, asks about it: no steps, they are for the session itself.
  const outside = on.run('claude-keel-restart', ['KAR-12', '--dry-run'], { ...FLOW_ENV(on), CLAUDE_PID: '1' })
  assert.match(outside.stdout, /dry run: nothing killed/)
  assert.doesNotMatch(outside.stdout, /Next, in this order/)
  assert.match(outside.stdout, /would replace session pid 4242, not the session this command ran in/)
})

test('claude-keel-restart --master refuses --local-plugin', () => {
  const f = restartFixture()
  const r = f.run('claude-keel-restart', ['--master', '--local-plugin', 'plugin-a'], FLOW_ENV(f))
  assert.equal(r.status, 2)
})

test('claude-keel-restart --apply hands the plugins and Remote Control to claude-keel', () => {
  const f = fixture()
  // A copy of the script beside a stand-in claude-keel that prints its arguments.
  const dir = join(f.base, 'scripts')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'claude-keel-restart'), readFileSync(join(SCRIPTS_DIR, 'claude-keel-restart'), 'utf8'))
  chmodSync(join(dir, 'claude-keel-restart'), 0o755)
  for (const n of ['lib', 'session-procs.mjs']) symlinkSync(join(SCRIPTS_DIR, n), join(dir, n))
  const wt = join(f.base, 'some dir')
  mkdirSync(wt)
  writeFileSync(join(dir, 'claude-keel'), `#!/bin/bash\nprintf '[%s]' "$PWD" "$@" > "${f.out}"\n`)
  chmodSync(join(dir, 'claude-keel'), 0o755)
  const run = (args: string[]) => spawnSync(join(dir, 'claude-keel-restart'), ['--apply', ...args], { cwd: f.repo, env: f.env(FLOW_ENV(f)), encoding: 'utf8', timeout: 60_000 })

  const r = run(['999999', wt, 'the prompt', 'claude', '1', 'plugin-a', 'other'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(f.out, 'utf8'), `[${wt}][--app][claude][--rc][--local-plugin][plugin-a][--local-plugin][other][the prompt]`)

  const plain = run(['999999', wt, 'the prompt', 'claude', ''])
  assert.equal(plain.status, 0, plain.stderr)
  assert.equal(readFileSync(f.out, 'utf8'), `[${wt}][--app][claude][the prompt]`)
  run(['999999', wt, 'the prompt', 'codex'])
  assert.equal(readFileSync(f.out, 'utf8'), `[${wt}][--app][codex][the prompt]`)
})

test('claude-keel-restart under KEEL_TRY=1 refuses when a try variable is missing (nothing scheduled)', () => {
  const f = restartFixture()
  const { KEEL_CONFIG_DIR: _drop, ...partial } = f.tryEnv
  const r = f.run('claude-keel-restart', ['KAR-12'], partial)
  assert.equal(r.status, 1, r.stderr + r.stdout)
  assert.match(r.stderr, /lacks KEEL_CONFIG_DIR/)
  assert.ok(!f.calls().some((c) => c[0] === 'open'))
})

// ── round 27: a new window matches keel-board-try's environment exactly ──────────

const TRY_UNSET = [
  'DB_PROVIDER', 'FIRESTORE_MODE', 'FIREBASE_PROJECT_ID', 'FIRESTORE_CREDENTIALS',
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
  const tryScript = readFileSync(join(SCRIPTS_DIR, '..', 'board', 'stash', 'bin', 'keel-board-try'), 'utf8')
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
