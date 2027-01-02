// Run: npm test (node:test). Which agent a session gets, as the rules in agents.mjs and as the
// commands that start one behave: the scripts run for real, with a fake `claude` and `codex`.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { absentNote, appOf, builtinAgent, isAutoOn, notReadyNote, pickAgent, pickNote, withApp } from './agents.mjs'
import { appBin, appsPresent } from './apps.mjs'

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url)))

test('pickAgent: flag, ticket, this Mac, the project, Claude Code, in that order', () => {
  const all = { flag: 'claude', ticket: 'codex', mac: 'claude', project: 'codex', isTyped: true }
  assert.deepEqual(pickAgent(all), { id: 'claude', from: 'flag' })
  assert.deepEqual(pickAgent({ ...all, flag: undefined }), { id: 'codex', from: 'ticket' })
  assert.deepEqual(pickAgent({ mac: 'claude', project: 'codex', isTyped: true }), { id: 'claude', from: 'mac' })
  assert.deepEqual(pickAgent({ project: 'codex', isTyped: true }), { id: 'codex', from: 'project' })
  assert.deepEqual(pickAgent({ isTyped: true }), { id: 'claude', from: 'builtin' })
})

test('pickAgent: a default counts only for a typed command; the flag and the ticket always do', () => {
  const untyped = pickAgent({ project: 'codex' })
  assert.deepEqual(untyped, { id: 'claude', from: 'builtin', skipped: 'codex' })
  assert.match(pickNote(untyped) ?? '', /default agent is Codex.*start in Claude Code/)
  assert.equal(pickAgent({ ticket: 'codex' }).id, 'codex')
  assert.equal(pickAgent({ flag: 'codex' }).id, 'codex')
  assert.equal(pickNote(pickAgent({ project: 'claude' })), null)
})

test('pickAgent: a default only a newer Keel knows is said, not guessed', () => {
  const p = pickAgent({ project: 'gemini', isTyped: true })
  assert.deepEqual(p, { id: 'claude', from: 'builtin', unknown: 'gemini' })
  assert.match(pickNote(p) ?? '', /"gemini"/)
})

test('the built-in is the one app present; with both or none, Claude Code', () => {
  assert.equal(builtinAgent(['codex']), 'codex')
  assert.equal(builtinAgent(['claude']), 'claude')
  assert.equal(builtinAgent(['claude', 'codex']), 'claude')
  assert.equal(builtinAgent([]), 'claude')
  assert.deepEqual(pickAgent({ isTyped: true, present: ['codex'] }), { id: 'codex', from: 'builtin' })
  // An untyped session passes over a default that isn't the built-in.
  assert.deepEqual(pickAgent({ project: 'codex', present: ['claude', 'codex'] }), { id: 'claude', from: 'builtin', skipped: 'codex' })
  assert.deepEqual(pickAgent({ project: 'codex', present: ['codex'] }), { id: 'codex', from: 'project' })
  assert.equal(pickAgent({ project: 'gemini', isTyped: true, present: ['codex'] }).id, 'codex')
  // A shared default naming an app this Mac lacks falls back, said; the flag and the ticket never do.
  const absent = pickAgent({ project: 'codex', isTyped: true, present: ['claude'] })
  assert.deepEqual(absent, { id: 'claude', from: 'builtin', absent: 'codex' })
  assert.match(pickNote(absent) ?? '', /Codex, which is not installed on this Mac: starting Claude Code/)
  assert.equal(pickAgent({ flag: 'codex', present: ['claude'] }).id, 'codex')
  assert.equal(pickAgent({ ticket: 'codex', present: ['claude'] }).id, 'codex')
})

test('an app this Mac lacks is said, never swapped; with no app found nothing is refused here', () => {
  assert.match(absentNote('codex', ['claude']) ?? '', /^Codex is not installed on this Mac \(found: Claude Code\)$/)
  assert.equal(absentNote('claude', ['claude', 'codex']), null)
  assert.equal(absentNote('claude', []), null)
  assert.equal(absentNote('gemini', ['claude']), null)
})

test('apps.mjs: KEEL_APPS decides for tests; else the command on PATH or where it installs itself', () => {
  assert.deepEqual(appsPresent({ KEEL_APPS: 'codex', HOME: '/nonexistent' }), ['codex'])
  assert.deepEqual(appsPresent({ KEEL_APPS: 'none', HOME: '/nonexistent' }), [])
  assert.deepEqual(appsPresent({ KEEL_APPS: '', HOME: '/nonexistent' }), [])
  assert.deepEqual(appsPresent({ KEEL_APPS: 'claude, codex', HOME: '/nonexistent' }), ['claude', 'codex'])
  const d = mkdtempSync(join(tmpdir(), 'keel-apps-'))
  try {
    mkdirSync(join(d, 'home/.local/bin'), { recursive: true })
    writeFileSync(join(d, 'home/.local/bin/codex'), '')
    assert.deepEqual(appsPresent({ HOME: join(d, 'home'), PATH: '/nonexistent' }).filter(a => a === 'codex'), ['codex'])
    assert.equal(appBin('claude', { HOME: join(d, 'home'), PATH: '/nonexistent', KEEL_CLAUDE_BIN: join(d, 'nope') }), null)
    // Claude Code running this counts, CLI or not.
    assert.equal(appBin('claude', { HOME: join(d, 'home'), PATH: '/nonexistent', CLAUDECODE: '1' }), 'claude')
    assert.equal(appBin('claude', { HOME: join(d, 'home'), PATH: '/nonexistent' }), null)
    // The shell twin answers the same.
    const sh = (apps: string, more: Record<string, string> = {}) => execFileSync('/bin/bash', ['-c', `. "${SCRIPTS}/lib/apps.sh"; keel_apps_present`], { encoding: 'utf8', env: { HOME: join(d, 'home'), PATH: '/nonexistent', ...more, ...(apps === '-' ? {} : { KEEL_APPS: apps }) } }).trim()
    assert.equal(sh('codex'), 'codex')
    assert.equal(sh('none'), '')
    assert.equal(sh('-').split('\n').includes('codex'), true)
    assert.equal(sh('-', { CLAUDECODE: '1' }).split('\n').includes('claude'), true)
    assert.equal(sh('-').split('\n').includes('claude'), false)
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('Grok Build counts only once it is set up for Keel here: its command alone changes nothing', () => {
  const d = mkdtempSync(join(tmpdir(), 'keel-grok-')), h = join(d, 'home'), cfg = join(h, '.keel/config/apps.json')
  try {
    mkdirSync(join(h, '.local/bin'), { recursive: true }); mkdirSync(dirname(cfg), { recursive: true })
    writeFileSync(join(h, '.local/bin/grok'), '')
    const e = { HOME: h, PATH: '/usr/bin:/bin:/opt/homebrew/bin' }
    const both = () => [appsPresent(e).includes('grok'), execFileSync('/bin/bash', ['-c', `. "${SCRIPTS}/lib/apps.sh"; keel_app_present grok && echo yes || echo no`], { encoding: 'utf8', env: e }).trim()]
    assert.deepEqual(both(), [false, 'no'])
    for (const [text, on] of [['{"grok":{"on":true}}', true], ['{"grok":{"on":"true"}}', false], ['{"grok":{}}', false], ['not json', false]] as const) {
      writeFileSync(cfg, text)
      assert.deepEqual(both(), [on, on ? 'yes' : 'no'], text)
    }
    writeFileSync(cfg, '{"grok":{"on":true}}'); rmSync(join(h, '.local/bin/grok'))
    assert.equal(appBin('grok', { HOME: h, PATH: '/nonexistent' }), null)
  } finally { rmSync(d, { recursive: true, force: true }) }
  assert.match(absentNote('grok', ['claude']) ?? '', /Grok Build is not set up for Keel on this Mac \(keel setup grok\)/)
  assert.equal(notReadyNote('grok'), null)
  assert.equal(pickAgent({ isTyped: true, present: ['codex', 'grok'] }).id, 'codex')
})

test('app in state.yaml: absent is Claude Code; setting it changes one line', () => {
  const old = 'version: 2\nworktree_dir: "~/wt/x"\nunit:\n  app: codex\n  name: "app: codex"\nphases: []\n'
  assert.equal(appOf(old), 'claude')
  assert.equal(withApp(old, 'claude'), old)
  const codex = withApp(old, 'codex')
  assert.equal(codex, old.replace('"~/wt/x"\n', '"~/wt/x"\napp: codex\n'))
  assert.equal(appOf(codex), 'codex')
  assert.equal(withApp(codex, 'claude'), codex.replace('app: codex\nunit', 'app: claude\nunit'))
  assert.equal(appOf(withApp('# c\nversion: 2\nunit: {}\n', 'codex')), 'codex')
  assert.equal(appOf('app: "codex" # x\n'), 'codex')
})

test('isAutoOn reads both ways auto is written', () => {
  assert.ok(isAutoOn('auto:\n  on: true\n  by: you\nticket: {}\n'))
  assert.ok(isAutoOn('auto: { on: true, by: you }\n'))
  assert.ok(!isAutoOn('auto:\n  on: false\nticket:\n  on: true\n'))
  assert.ok(!isAutoOn('ticket:\n  on: true\n'))
})

// ── the commands ──
const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-agents-')))
after(() => rmSync(T, { recursive: true, force: true }))
const home = join(T, 'home'), bin = join(T, 'bin'), repo = join(T, 'repo'), reg = join(home, '.keel/config/projects.json')
const put = (p: string, text: string, mode = 0o644) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); chmodSync(p, mode) }
const env: NodeJS.ProcessEnv = { HOME: home, PATH: `${bin}:${process.env.PATH}`, TMPDIR: process.env.TMPDIR }
put(join(bin, 'claude'), '#!/bin/bash\necho "CLAUDE $*"\n', 0o755)
put(join(bin, 'codex'), '#!/bin/bash\n[ "$1" = --version ] && exit 0\necho "CODEX $*"\n', 0o755)
// ps shows a chain with no Codex in it (ps is blocked in some sandboxes, which restart reads as "can't see": it then asks keel-board's daemon).
put(join(bin, 'ps'), `#!/bin/bash
case "$*" in
  '-p 4243 -o ppid=') echo 1 ;;
  *ppid=) echo 4243 ;;
  '-p 4243 -o command=') echo '/bin/zsh -lc keel session restart' ;;
esac
exit 0
`, 0o755)
mkdirSync(repo, { recursive: true })
for (const a of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x']]) execFileSync('git', a, { cwd: repo, env })
const project = (extra: object) => put(reg, JSON.stringify({ v: 1, projects: { 'trial-abc': { id: 'trial-abc', name: 'trial', roots: [repo], remotes: [], ...extra } } }))
const run = (script: string, args: string[], cwd = repo) => spawnSync(join(SCRIPTS, script), args, { cwd, env, encoding: 'utf8' })
const state = join(repo, 'workflow/me/units/t-1/state.yaml')
const ticket = (app?: string) => put(state, `version: 2\nworktree_dir: "${repo}"\n${app ? `app: ${app}\n` : ''}unit:\n  identifier: T-1\n  name: "T"\n  url: null\nphases: []\n`)

test('keel session start: Codex as the default reaches a typed session outside a ticket, never a ticket from before', () => {
  project({ settings: { agent: 'codex' } })
  // Codex is not set up for Keel in this home: it stops there and says so, and starts nothing.
  const typed = run('claude-keel', ['hi'])
  assert.equal(typed.status, 1)
  assert.match(typed.stderr, /not set up for Keel.*keel setup codex/)
  assert.doesNotMatch(typed.stdout, /CLAUDE|CODEX/)
  ticket()
  assert.match(run('claude-keel', ['hi']).stdout, /^CLAUDE .*hi$/m)
  ticket('codex')
  assert.match(run('claude-keel', ['hi']).stderr, /not set up for Keel/)
  // A ticket stays in the app it was started in, whichever that is.
  for (const [own, other, name] of [['codex', 'claude', 'Codex'], ['claude', 'codex', 'Claude Code']]) {
    ticket(own)
    const r = run('claude-keel', ['--app', other, 'hi'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, new RegExp(`this ticket was started in ${name} and stays in it`))
    assert.doesNotMatch(r.stdout, /CLAUDE|CODEX/)
    assert.equal(appOf(readFileSync(state, 'utf8')), own)
  }
  assert.match(run('claude-keel', ['--app', 'claude', 'hi']).stdout, /^CLAUDE .*hi$/m, 'its own app, named')
  rmSync(state)
})

test('keel session start: this Mac wins over the project; a bad --app and Claude-only flags are refused', () => {
  project({ settings: { agent: 'codex' }, overrides: { agent: 'claude' } })
  assert.match(run('claude-keel', ['hi']).stdout, /^CLAUDE/m)
  assert.equal(run('claude-keel', ['--app', 'nope']).status, 2)
  assert.equal(run('claude-keel', ['--app']).status, 2)
  const rc = run('claude-keel', ['--app', 'codex', '--rc'])
  assert.equal(rc.status, 2)
  assert.match(rc.stderr, /--rc is for Claude Code only/)
})

test('keel session start: everything after -- goes to the agent as it is', () => {
  project({})
  const keel = (...a: string[]) => run('keel', ['session', 'start', ...a])
  assert.match(keel('hi', '--', '--model', 'm', '--dir', 'x', '--app', 'codex').stdout, /^CLAUDE .*hi --model m --dir x --app codex$/m)
  assert.match(keel('--', '-c').stdout, /^CLAUDE .*-c$/m)
  assert.match(keel('--local-plugin', 'keel', 'hi').stdout, /^CLAUDE .*hi$/m)
  for (const app of ['claude', 'codex']) for (const wrong of [['resume', 'abc'], ['--model', 'm'], ['-c']]) {
    const r = keel('--app', app, ...wrong)
    assert.equal(r.status, 2)
    assert.match(r.stderr, /comes last, after --/)
    assert.equal(keel('--dir', repo, ...wrong).status, 2, 'before a window opens')
  }
})

test('a session nobody typed (a new window: the master, the board) passes the default over, and says so', () => {
  project({ settings: { agent: 'codex' } })
  const r = spawnSync(process.execPath, [join(SCRIPTS, 'lib/agents.mjs'), 'session', repo], { cwd: T, env, encoding: 'utf8' })
  assert.equal(r.stdout.trim(), 'claude')
  assert.match(r.stderr, /default agent is Codex/)
  ticket('codex')
  assert.equal(spawnSync(process.execPath, [join(SCRIPTS, 'lib/agents.mjs'), 'session', repo], { cwd: T, env, encoding: 'utf8' }).stdout.trim(), 'codex')
  rmSync(state)
})

test('keel session restart in a Codex session Keel did not start prints the line for the next one and replaces nothing', () => {
  ticket('codex')
  const r = spawnSync(join(SCRIPTS, 'claude-keel-restart'), [], { cwd: repo, env: { ...env, CODEX_THREAD_ID: 'x' }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.ok(r.stdout.includes(`cd "${repo}" && keel session start --app codex "/keel:project-manager Let's work on ./workflow/me/units/t-1/ project"`), r.stdout)
  rmSync(state)
})

test('keel start --no-launch follows the project default like a typed start, and --app overrides it; Codex that cannot start is refused before anything is made', () => {
  project({ settings: { agent: 'codex' }, unitPrefix: 'TR', board: false })
  const start = (...a: string[]) => run('keel-start', [...a, '--no-launch'])
  const noState = () => !existsSync(join(repo, 'workflow')) || !execFileSync('find', [join(repo, 'workflow'), '-name', 'state.yaml'], { encoding: 'utf8' }).trim()
  const refused = start('Try the codex flag', '--app', 'codex')
  assert.equal(refused.status, 1, refused.stdout)
  assert.match(refused.stderr, /not set up for Keel/)
  assert.ok(noState())
  // Nobody typed it (--no-launch: the master, the board), and the default is still followed.
  const dflt = start('Try the default agent')
  assert.equal(dflt.status, 1, dflt.stdout)
  assert.match(dflt.stderr, /not set up for Keel/)
  assert.doesNotMatch(dflt.stdout, /default agent is Codex/, 'no "passed over" note: it is followed')
  assert.ok(noState())
  const made = start('Try the claude flag', '--app', 'claude')
  assert.equal(made.status, 0, made.stderr + made.stdout)
  const wt = /KEEL_WORKTREE=(.+)/.exec(made.stdout)![1]
  const file = execFileSync('find', [join(wt, 'workflow'), '-name', 'state.yaml'], { encoding: 'utf8' }).trim()
  assert.equal(appOf(readFileSync(file, 'utf8')), 'claude')
  assert.ok(!existsSync(join(wt, '.codex')))
})

test('keel session start --dir drops --rc for a Codex session and says so; Claude Code keeps it', () => {
  project({})
  ticket('codex')
  // Nothing may start from a test: no Ghostty to find, an osascript that fails, and no screen. What is checked is the note before it.
  for (const c of ['osascript', 'screen']) put(join(bin, c), '#!/bin/bash\nexit 1\n', 0o755)
  const start = () => spawnSync(join(SCRIPTS, 'claude-keel-start'), [repo, '--rc'], { cwd: repo, env: { ...env, KEEL_GHOSTTY_DIRS: join(T, 'no-apps') }, encoding: 'utf8' })
  assert.match(start().stderr, /Remote Control is Claude Code's; this session is in another app \(codex\), so it starts without --rc/)
  ticket()
  assert.doesNotMatch(start().stderr, /starts without --rc/)
  rmSync(state)
})

test('keel session restart --dry-run in a Codex session Keel did not start fails; without --dry-run it prints the line', () => {
  ticket('codex')
  const dry = spawnSync(join(SCRIPTS, 'claude-keel-restart'), ['--dry-run'], { cwd: repo, env: { ...env, CODEX_THREAD_ID: 'x' }, encoding: 'utf8' })
  assert.equal(dry.status, 1, dry.stderr)
  assert.match(dry.stdout, /keel session start --app codex/)
  rmSync(state)
})

test('keel session restart from a Codex session: only its own unit; never --master, never the --apply stages (the rules allow the plain restart unasked)', () => {
  ticket('codex')
  const codex = (...a: string[]) => spawnSync(join(SCRIPTS, 'claude-keel-restart'), a, { cwd: repo, env: { ...env, CODEX_THREAD_ID: 'x' }, encoding: 'utf8' })
  for (const a of [['--master'], ['--master', '--stop'], ['--rc', '--master'], ['--master', '--force', '--project', 'trial-abc']]) {
    const r = codex(...a)
    assert.equal(r.status, 2, a.join(' ') + r.stdout + r.stderr)
    assert.match(r.stderr, /--master is not for a Codex session/)
  }
  for (const a of [['--apply', '1', repo, 'p', 'codex'], ['--apply-master', '1', '-', 'trial-abc', 'stop']]) {
    const r = codex(...a)
    assert.equal(r.status, 2, a.join(' ') + r.stdout + r.stderr)
    assert.match(r.stderr, /second stage of a restart/)
  }
  const other = codex('OTHER-1', '--dry-run')
  assert.equal(other.status, 2, other.stdout + other.stderr)
  assert.match(other.stderr, /OTHER-1 is not for a Codex session: .*only its own \(T-1\)/)
  // Its own unit, by name or by leaving it out, is the plain restart (a Codex session Keel did not start: the line for the next one).
  for (const own of [[], ['T-1'], ['t-1']]) assert.match(codex(...own).stdout, /keel session start --app codex/, own.join(' '))
  // A Claude Code session is limited to its own project's master, from that master (KEEL_MASTER_PROJECT): a ticket session is not it.
  project({})
  const claude = (extra: NodeJS.ProcessEnv, ...a: string[]) => spawnSync(join(SCRIPTS, 'claude-keel-restart'), ['--master', '--project', 'trial-abc', '--dry-run', ...a], { cwd: repo, env: { ...env, CLAUDE_PID: '1', ...extra }, encoding: 'utf8' })
  for (const extra of [{}, { KEEL_MASTER_PROJECT: 'another-project' }]) {
    const r = claude(extra)
    assert.equal(r.status, 2, r.stdout + r.stderr)
    assert.match(r.stderr, /--master is for the master session of project trial-abc itself/)
  }
  assert.doesNotMatch(claude({ KEEL_MASTER_PROJECT: 'trial-abc' }).stderr, /is for the master session/, 'the project\'s own master gets past this check (it then fails on what it finds)')
  // No agent variables: a person's terminal and keel-board's daemon, as before.
  const person = spawnSync(join(SCRIPTS, 'claude-keel-restart'), ['--master', '--project', 'trial-abc', '--dry-run'], { cwd: repo, env, encoding: 'utf8' })
  assert.doesNotMatch(person.stderr, /is for the master session/)
  rmSync(state)
})

test('keel session restart from a Grok Build session: every form about a master, another session or unit is refused; without a session of its own it ends nothing', () => {
  ticket('claude')
  const run = (extra: NodeJS.ProcessEnv, ...a: string[]) => spawnSync(join(SCRIPTS, 'claude-keel-restart'), a, { cwd: repo, env: { ...env, GROK_AGENT: '1', ...extra }, encoding: 'utf8' })
  for (const a of [['T-2'], ['--dry-run', '--master'], ['--stop'], ['--force'], ['T-1', '--codex-session', 'x'], ['--local-plugin', 'x'], ['--master', '--project', 'trial-abc', '--dry-run'], ['--master', '--stop'], ['--apply', '1', repo, 'p', 'claude'], ['--apply-master', '1', '-', 'trial-abc', 'stop']]) {
    const r = run({}, ...a)
    assert.equal(r.status, 2, a.join(' ') + r.stdout + r.stderr)
    assert.match(r.stderr, /not for a Grok Build session/)
  }
  for (const a of [[], ['T-1'], ['--dry-run']]) {
    const r = run({ GROK_SESSION_ID: '../x' }, ...a)
    assert.equal(r.status, 1, a.join(' ') + r.stdout + r.stderr)
    assert.match(r.stderr, /not a session id/)
  }
  assert.match(run({}, '--stop-shells').stdout, /Nothing to stop by hand in Grok Build/)
  // Claude Code or Codex started inside Grok Build is that app's session.
  for (const own of [{ CLAUDE_PID: '1' }, { CODEX_THREAD_ID: 'x' }]) assert.doesNotMatch(run(own, '--dry-run').stderr, /Grok Build/)
  rmSync(state)
})

test('keel project agent: the shared default, this Mac\'s own, and removing them', () => {
  project({ settings: { reminders: { enabled: true } } })
  const agent = (...a: string[]) => spawnSync(process.execPath, ['--import', join(SCRIPTS, 'node_modules/tsx/dist/loader.mjs'), join(SCRIPTS, 'keel-project.ts'), 'agent', ...a], { cwd: repo, env, encoding: 'utf8' })
  const entry = () => JSON.parse(readFileSync(reg, 'utf8')).projects['trial-abc']
  assert.equal(agent('codex').status, 0)
  assert.deepEqual(entry().settings, { reminders: { enabled: true }, agent: 'codex' })
  assert.equal(agent('claude', '--this-mac').status, 0)
  assert.deepEqual(entry().overrides, { agent: 'claude' })
  assert.match(agent().stdout, /Codex.*This Mac: Claude Code/)
  assert.equal(agent('default', '--this-mac').status, 0)
  assert.equal(entry().overrides, undefined)
  assert.equal(agent('gemini').status, 1)
})

test('keel session id: the id of the session it runs in, in either app', () => {
  const { CODEX_THREAD_ID: _c, CLAUDE_CODE_SESSION_ID: _s, CLAUDE_PID: _p, ...bare } = process.env
  const id = (env: Record<string, string>) => {
    const r = spawnSync(join(SCRIPTS, 'keel'), ['session', 'id'], { env: { ...bare, ...env }, encoding: 'utf8' })
    return [r.status, r.stdout.trim()]
  }
  assert.deepEqual(id({ CLAUDE_CODE_SESSION_ID: 'cl', CLAUDE_PID: '7' }), [0, 'cl'])
  assert.deepEqual(id({ CODEX_THREAD_ID: 'co' }), [0, 'co'])
  // Claude Code started from a Codex shell inherits its variable.
  assert.deepEqual(id({ CODEX_THREAD_ID: 'co', CLAUDE_CODE_SESSION_ID: 'cl', CLAUDE_PID: '7' }), [0, 'cl'])
  assert.deepEqual(id({}), [1, ''])
})

test('keel start: work already started stays in its app', () => {
  project({})
  const start = (...a: string[]) => run('keel-start', [...a, '--no-launch'])
  const first = start('Lock me in')
  assert.equal(first.status, 0, first.stderr)
  const again = start('Lock me in', '--app', 'codex')
  assert.notEqual(again.status, 0)
  assert.match(again.stderr, /this ticket was started in Claude Code and stays in it/)
  assert.equal(start('Lock me in', '--app', 'claude').status, 0)
})

test('--app grok before keel setup grok: refused, and nothing starts', () => {
  project({})
  put(join(bin, 'grok'), '#!/bin/bash\necho "GROK $*"\n', 0o755)
  const r = run('claude-keel', ['--app', 'grok'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /Grok Build is not set up for Keel on this Mac \(keel setup grok\)/)
  assert.doesNotMatch(r.stdout, /CLAUDE|CODEX|GROK/)
  rmSync(join(bin, 'grok'))
})
