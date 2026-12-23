// Run: node --import tsx --test lib/keel-hook-guard.spec.ts
// The nested-repo guard in Codex's hook (keel-hook; docs/codex-worktree-git-plan.md section 6): keel-hook
// runs for real in a real git worktree with a nested repository staged, and each event prints at most ONE
// JSON object, with the guard's text merged into the nudge's, or alone. No Codex binary.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REAL = dirname(dirname(fileURLToPath(import.meta.url)))
const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-hook-guard-')))
after(() => rmSync(T, { recursive: true, force: true }))
const put = (p: string, text: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text) }
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'advice.addEmbeddedRepo=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

// The scripts the hook needs: its own text, a time-log that only records events, an ensure-setup that says nothing.
const fake = join(T, 'plugin/scripts'), home = join(T, 'home'), logged = join(T, 'logged')
mkdirSync(fake, { recursive: true })
writeFileSync(join(fake, 'keel-hook'), readFileSync(join(REAL, 'keel-hook')))
writeFileSync(join(fake, 'time-log.sh'), `#!/bin/bash\njq -r '.hook_event_name' >>"${logged}"\n`)
writeFileSync(join(fake, 'ensure-setup.sh'), '#!/bin/bash\ncat >/dev/null\n')
for (const f of ['keel-hook', 'time-log.sh', 'ensure-setup.sh']) chmodSync(join(fake, f), 0o755)
symlinkSync(join(REAL, 'lib'), join(fake, 'lib'))
symlinkSync(join(REAL, 'node_modules'), join(fake, 'node_modules'))
symlinkSync(join(REAL, 'auto-nudge.ts'), join(fake, 'auto-nudge.ts'))
symlinkSync(join(REAL, 'state-check.mjs'), join(fake, 'state-check.mjs'))
symlinkSync(join(REAL, '../hooks'), join(fake, '../hooks'))
symlinkSync(join(REAL, '../rules'), join(fake, '../rules'))

// A main checkout and a linked worktree with Keel switched on.
const main = join(T, 'main'), wt = join(T, 'wt')
mkdirSync(main)
git(main, 'init', '-q', '-b', 'main')
git(main, 'commit', '-q', '--allow-empty', '-m', 'init')
git(main, 'worktree', 'add', '-q', wt, '-b', 'work')
put(join(wt, '.codex/config.toml'), '[plugins."keel@keel"]\nenabled = true\n')

const env = { ...process.env, HOME: home, KEEL_TIME_DIR: join(home, '.keel/time'), CODEX_HOME: join(home, '.codex') } as NodeJS.ProcessEnv
const stage = (name: string) => {
  const d = join(wt, name)
  mkdirSync(d, { recursive: true })
  git(d, 'init', '-q', '-b', 'main')
  git(d, 'commit', '-q', '--allow-empty', '-m', 'n')
  git(wt, 'add', '--', name)
}
const gitlinks = () => git(wt, 'ls-files', '-s').split('\n').filter((l) => l.startsWith('160000'))

const stateFile = join(wt, 'workflow/me/units/t-1/state.yaml')
const state = 'version: 2\nauto:\n  on: true\n  since: "2026-12-18T10:00:00.000Z"\n  by: you\nunit:\n  identifier: T-1\n  name: "T"\n  url: null\nphases:\n  - number: 1\n    name: context-creation\n    status: COMPLETED\n    started_at: null\n    ended_at: null\n    session: null\n    iterations: []\n'
const tokenLine = (used: number) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: used * 9 }, last_token_usage: { total_tokens: used }, model_context_window: 258_400 } } })
const sessionLog = (id: string, used: number) => { const f = join(T, `${id}.jsonl`); writeFileSync(f, tokenLine(used) + '\n'); return f }
const known = (id: string) => put(join(home, '.keel/time/.sessions', id), `T-1\t${stateFile}\tp\n`)

// The hook's whole stdout must be nothing or ONE JSON object.
const hook = (event: string, id: string, log: string, extra: object = {}) => {
  const r = spawnSync(join(fake, 'keel-hook'), ['event'], { env, input: JSON.stringify({ hook_event_name: event, session_id: id, cwd: wt, transcript_path: log, ...extra }), encoding: 'utf8' })
  assert.equal(r.status, 0)
  const out = r.stdout.trim()
  return { json: out ? JSON.parse(out) : null, stderr: r.stderr }
}
const NUDGE = /Context is past 50% \(auto-mode\)/
const GUARD = /Keel unstaged a nested git repository at (\S+):/
const none = join(T, 'none.jsonl')

test('PostToolUse: a staged nested repository is unstaged and said, in one object of its own', () => {
  stage('nest1')
  assert.equal(gitlinks().length, 1)
  const { json, stderr } = hook('PostToolUse', 'p1', none, { tool_name: 'Bash' })
  assert.equal(json.hookSpecificOutput.hookEventName, 'PostToolUse')
  assert.match(json.hookSpecificOutput.additionalContext, /Keel unstaged a nested git repository at nest1:/)
  assert.match(stderr, /Keel unstaged a nested git repository at nest1:/)
  assert.deepEqual(gitlinks(), [])
  assert.ok(existsSync(join(wt, 'nest1/.git')))
  assert.equal(hook('PostToolUse', 'p1', none).json, null, 'then nothing to say')
})

test('PostToolUse with the nudge due as well: both texts in ONE object', () => {
  put(stateFile, state)
  known('n1')
  stage('nest2')
  const { json } = hook('PostToolUse', 'n1', sessionLog('n1', 258_400 / 2), { tool_name: 'Bash' })
  assert.match(json.hookSpecificOutput.additionalContext, NUDGE)
  assert.match(json.hookSpecificOutput.additionalContext, GUARD)
  assert.deepEqual(gitlinks(), [])
})

test('Stop: an unstage blocks the stop with the text as the reason; never while stop_hook_active, never for a subagent', () => {
  stage('nest3')
  rmSync(logged, { force: true })
  const { json } = hook('Stop', 's1', none)
  assert.equal(json.decision, 'block')
  assert.match(json.reason, /Keel unstaged a nested git repository at nest3:/)
  assert.ok(!existsSync(logged), 'a blocked Stop is not logged as a stop')
  stage('nest4')
  assert.equal(hook('Stop', 's1', none, { stop_hook_active: true }).json, null)
  assert.deepEqual(gitlinks(), [], 'unstaged all the same')
  stage('nest5')
  assert.equal(hook('Stop', 's1', none, { agent_id: 'sub1' }).json, null)
  assert.deepEqual(gitlinks(), [])
})

test('Stop with the nudge due: one block object, both texts in the reason; a report alone blocks nothing', () => {
  put(stateFile, state)
  known('n2')
  stage('nest6')
  const { json } = hook('Stop', 'n2', sessionLog('n2', 258_400 / 2))
  assert.equal(json.decision, 'block')
  assert.match(json.reason, NUDGE)
  assert.match(json.reason, /Keel unstaged a nested git repository at nest6:/)
  // an untracked nested repository: reported to stderr, the stop is a stop
  mkdirSync(join(wt, 'loose'))
  git(join(wt, 'loose'), 'init', '-q')
  const r = hook('Stop', 's2', none)
  assert.equal(r.json, null)
  assert.match(r.stderr, /nested git repository at loose that is not staged/)
})

test('UserPromptSubmit: its own object; SessionStart: merged into the one context object, with the untracked report', () => {
  stage('nest7')
  const u = hook('UserPromptSubmit', 'u1', none, { prompt: 'hello' })
  assert.equal(u.json.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
  assert.match(u.json.hookSpecificOutput.additionalContext, /Keel unstaged a nested git repository at nest7:/)
  stage('nest8')
  const s = hook('SessionStart', 'u2', none, { source: 'startup' })
  assert.equal(s.json.hookSpecificOutput.hookEventName, 'SessionStart')
  const ctx: string = s.json.hookSpecificOutput.additionalContext
  assert.match(ctx, /Keel unstaged a nested git repository at nest8:/)
  assert.match(ctx, /nested git repository at loose that is not staged/)
  assert.ok(ctx.includes('# Keel in Codex') && ctx.indexOf('Keel unstaged') > ctx.indexOf('**git and gh:**'), 'after the whole Codex page')
  assert.deepEqual(gitlinks(), [])
})

test('nothing staged: the hook prints what it printed before (nothing)', () => {
  rmSync(join(wt, 'loose'), { recursive: true })
  for (const e of ['PostToolUse', 'UserPromptSubmit', 'Stop']) assert.equal(hook(e, 'q1', none).json, null, e)
})

test('a state.yaml that no longer parses is said once per change, in one object', () => {
  put(stateFile, state)
  known('y1')
  assert.equal(hook('PostToolUse', 'y1', none, { tool_name: 'Bash' }).json, null)
  put(stateFile, state + 'time_spent:\n  engaged_minutes: 3\n  - number: 2\n    name: codebase-research\n')
  const text = hook('PostToolUse', 'y1', none, { tool_name: 'Bash' }).json.hookSpecificOutput.additionalContext
  assert.match(text, /state\.yaml can no longer be read: .+ Fix the file now/)
  assert.equal(hook('PostToolUse', 'y1', none, { tool_name: 'Bash' }).json, null)
  put(stateFile, state)
  assert.equal(hook('PostToolUse', 'y1', none, { tool_name: 'Bash' }).json, null)
})
