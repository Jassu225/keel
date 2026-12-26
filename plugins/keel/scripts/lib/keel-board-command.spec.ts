// Run: npm test (node:test). `keel board …` (docs/keel-board-merge-plan.md, step 4): the dispatcher, the old
// name `keel-board` (bin/ and its ~/.local/bin shim), the sandbox excludes and the Codex rules. Everything in a
// throwaway HOME with a fake board.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error plain JS, no types
import { renderRules } from '../codex-setup.mjs'

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url)))
const KEEL = dirname(SCRIPTS)
const PATH = process.env.PATH ?? ''

const put = (file: string, text: string, mode = 0o755) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, { mode })
}
// Says who it is, its arguments one per line in brackets and its stdin; exits 7.
const fake = (file: string, who: string) =>
  put(file, `#!/bin/bash\necho "${who}"\nfor a in "$@"; do printf '[%s]\\n' "$a"; done\ncat\nexit 7\n`)
const temp = () => realpathSync(mkdtempSync(join(tmpdir(), 'keel-board-cmd-')))
const run = (cmd: string, args: string[], env: Record<string, string> = {}, input = '') =>
  spawnSync(cmd, args, { encoding: 'utf8', input, env: { PATH, HOME: env.HOME ?? temp(), ...env }, timeout: 120_000 })

/** A keel folder with the real dispatcher and old-name script, and a fake board inside it. */
function keelFolder() {
  const root = join(temp(), 'keel')
  mkdirSync(join(root, 'scripts'), { recursive: true })
  mkdirSync(join(root, 'bin'), { recursive: true })
  copyFileSync(join(SCRIPTS, 'keel'), join(root, 'scripts', 'keel'))
  copyFileSync(join(KEEL, 'bin', 'keel-board'), join(root, 'bin', 'keel-board'))
  fake(join(root, 'board', 'bin', 'keel-board'), 'own board')
  return root
}

test('keel board and keel-board run the board of their own keel: arguments, stdin and exit code as they are', () => {
  const root = keelFolder()
  for (const [cmd, pre] of [[join(root, 'scripts', 'keel'), ['board']], [join(root, 'bin', 'keel-board'), []]] as const) {
    const r = run(cmd, [...pre, 'data', 'add', 'a b', '', '--x=*'], {}, 'from stdin')
    assert.equal(r.status, 7, r.stderr)
    assert.equal(r.stdout, 'own board\n[data]\n[add]\n[a b]\n[]\n[--x=*]\nfrom stdin')
  }
})

test('KEEL_ROOT_KEEL_BOARD names another board, for both names', () => {
  const root = keelFolder()
  const trial = join(temp(), 'trial')
  fake(join(trial, 'bin', 'keel-board'), 'trial board')
  for (const [cmd, pre] of [[join(root, 'scripts', 'keel'), ['board']], [join(root, 'bin', 'keel-board'), []]] as const)
    assert.equal(run(cmd, [...pre, 'status'], { KEEL_ROOT_KEEL_BOARD: trial }).stdout, 'trial board\n[status]\n')
})

test("a bare `keel board` asks for the board's list, not its default (status); keel help names it", () => {
  const root = keelFolder()
  assert.equal(run(join(root, 'scripts', 'keel'), ['board']).stdout, 'own board\n[help]\n')
  // The real board prints its usage for `help`.
  const real = run(join(SCRIPTS, 'keel'), ['board'], { KEEL_ROOT_KEEL_BOARD: join(KEEL, 'board') })
  assert.match(real.stderr, /^usage: .*\{start\|open\|/m)
  assert.match(run(join(SCRIPTS, 'keel'), ['help']).stdout, /^ {2}keel board …/m)
})

test('keel setup shims writes keel-board for the board, over an older shim, and it runs keel\'s board/', () => {
  const home = temp()
  const clone = join(home, 'clone')
  put(join(clone, 'plugins/keel/.claude-plugin/plugin.json'), '{"name":"keel","version":"9.0.0"}', 0o644)
  fake(join(clone, 'plugins/keel/bin/keel'), 'keel')
  put(join(clone, 'plugins/keel/board/.claude-plugin/plugin.json'), '{"name":"keel-board","version":"9.0.0"}', 0o644)
  fake(join(clone, 'plugins/keel/board/bin/keel-board'), 'the board')
  put(join(home, '.keel/config/dev.json'), JSON.stringify({ root: clone }), 0o644)
  const shim = join(home, '.local/bin/keel-board')
  put(shim, '#!/bin/bash\n# keel-shim v4\n# keel-shim-rev 5\n# keel-shim-rev 6\nn=keel-board c=keel-board-old\nexit 1\n')
  const env = { HOME: home, KEEL_SECURITY_BIN: '/usr/bin/false', KSC_LEGACY_FILES: '', KEEL_CLAUDE_BIN: '/usr/bin/false' }
  for (let i = 0; i < 2; i++) {
    const r = run(join(SCRIPTS, 'keel-setup'), ['shims'], env)
    assert.equal(r.status, 0, r.stderr)
    assert.match(readFileSync(shim, 'utf8'), /^n=keel-board c=keel-board$/m)
  }
  assert.equal(run(shim, ['status'], env).stdout, 'the board\n[status]\n')
})

test('the sandbox excludes hold `keel board` and `keel-board` with no keel-board plugin, and the doctor names what is missing', () => {
  const home = temp()
  const settings = join(home, '.claude', 'settings.json')
  put(settings, JSON.stringify({ sandbox: { enabled: true, excludedCommands: ['keel setup', 'keel setup *', 'keel-board', 'keel-board *'] } }), 0o644)
  const none = join(home, 'none')
  const env = {
    HOME: home, KEEL_APPS: 'claude', KEEL_SECURITY_BIN: '/usr/bin/false', KSC_LEGACY_FILES: '', KEEL_CLAUDE_BIN: '/usr/bin/false',
    KEEL_ROOT_KEEL: KEEL, KEEL_ROOT_KEEL_BOARD: none,
  }
  const sandbox = () => {
    const r = run(join(SCRIPTS, 'keel-setup'), ['doctor', '--json'], env)
    return (JSON.parse(r.stdout) as { checks: { id: string; ok: boolean; message: string }[] }).checks.find((c) => c.id === 'sandbox')
  }
  const before = sandbox()
  assert.equal(before?.ok, false)
  assert.match(before?.message ?? '', /does not exclude: .*\bkeel board\b/)
  run(join(SCRIPTS, 'keel-setup'), ['claude-settings', '--yes'], env)
  const excluded = JSON.parse(readFileSync(settings, 'utf8')).sandbox.excludedCommands as string[]
  for (const e of ['keel board', 'keel board *', 'keel-board', 'keel-board *']) assert.ok(excluded.includes(e), e)
  assert.equal(sandbox()?.ok, true)
})

const RULES = readFileSync(join(KEEL, 'codex', 'keel.rules'), 'utf8')
/** The rules whose pattern starts with `words` → their decision and the rest of the pattern, as written. */
const rulesOf = (words: string) =>
  [...RULES.matchAll(/^prefix_rule\(pattern=\[(.*?)\], decision="(\w+)"/gm)]
    .filter(([, p]) => p.startsWith(words))
    .map(([, p, decision]) => `${p.slice(words.length)} ${decision}`)

test('codex rules: each keel-board rule has its `keel board` twin, and `keel board` alone is never allowed', () => {
  const old = rulesOf('"keel-board", ')
  assert.ok(old.length >= 6)
  assert.deepEqual(rulesOf('"keel", "board", '), old)
  assert.doesNotMatch(RULES, /pattern=\["keel", "board"\]/)
  assert.doesNotMatch(RULES, /pattern=\["keel", \[[^\]]*"board"/)
})

test('codex execpolicy: `keel board <sub>` is decided as `keel-board <sub>` is', { skip: spawnSync('codex', ['--version']).status !== 0 && 'no codex here' }, () => {
  const home = temp()
  const file = join(home, 'keel.rules')
  writeFileSync(file, renderRules(RULES, home))
  const decision = (args: string[]) => {
    const r = spawnSync('codex', ['execpolicy', 'check', '--resolve-host-executables', '--rules', file, ...args], { encoding: 'utf8', env: { PATH, HOME: home, CODEX_HOME: home } })
    assert.equal(r.status, 0, r.stderr) // a rule's match / not_match example that fails fails the load
    return (JSON.parse(r.stdout).decision ?? null) as string | null
  }
  const keel = join(home, '.local/bin/keel'), board = join(home, '.local/bin/keel-board')
  for (const [line, want] of [['', null], ['open', null], ['status', 'allow'], ['peers --md', 'allow'], ['desk show KS-D7', 'allow'], ['auto status', 'allow'], ['auto on', 'prompt'], ['device-run self ping', 'prompt'], ['briefing daily', null]] as const) {
    const args = line ? line.split(' ') : []
    assert.equal(decision([board, ...args]), want, `keel-board ${line}`)
    assert.equal(decision([keel, 'board', ...args]), want, `keel board ${line}`)
  }
  assert.equal(decision(['./keel', 'board', 'status']), null, 'only the shim')
})
