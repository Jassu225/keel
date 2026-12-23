// Run: npm test (node:test). The auto-mode context nudge in Codex (keel-hook, PostToolUse and Stop):
// keel-hook runs for real on a made-up session log and state.yaml, with no Codex binary. The real
// Codex, with its fake model, is `npm run test:codex`.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REAL = dirname(dirname(fileURLToPath(import.meta.url)))
const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-nudge-')))
after(() => rmSync(T, { recursive: true, force: true }))
const put = (p: string, text: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text) }

// A copy of the scripts the hook needs: its own text, a time-log that only records the events it is given.
const fake = join(T, 'plugin/scripts'), home = join(T, 'home'), wt = join(T, 'wt'), logged = join(T, 'logged')
mkdirSync(fake, { recursive: true })
writeFileSync(join(fake, 'keel-hook'), readFileSync(join(REAL, 'keel-hook')))
writeFileSync(join(fake, 'time-log.sh'), `#!/bin/bash\njq -r '.hook_event_name' >>"${logged}"\n`)
for (const f of ['keel-hook', 'time-log.sh']) chmodSync(join(fake, f), 0o755)
symlinkSync(join(REAL, 'lib'), join(fake, 'lib'))
symlinkSync(join(REAL, 'node_modules'), join(fake, 'node_modules'))
symlinkSync(join(REAL, 'auto-nudge.ts'), join(fake, 'auto-nudge.ts'))
symlinkSync(join(REAL, '../hooks'), join(fake, '../hooks'))
put(join(wt, '.codex/config.toml'), '[plugins."keel@keel"]\nenabled = true\n')
mkdirSync(join(wt, '.git'))

const state = (auto: boolean, phase1: string) =>
  `version: 2\nauto:\n  on: ${auto}\n  since: "2026-12-18T10:00:00.000Z"\n  by: you\nunit:\n  identifier: T-1\n  name: "T"\n  url: null\nphases:\n  - number: 1\n    name: context-creation\n    status: ${phase1}\n    started_at: null\n    ended_at: null\n    session: null\n    iterations: []\n  - number: 2\n    name: codebase-research\n    status: PENDING\n    started_at: null\n    ended_at: null\n    session: null\n    iterations: []\n`
const stateFile = join(wt, 'workflow/me/units/t-1/state.yaml')
const tokenLine = (used: number, window: number | null) =>
  JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: window === null ? null : { total_token_usage: { total_tokens: used * 9 }, last_token_usage: { total_tokens: used }, model_context_window: window } } })
const sessionLog = (id: string, ...lines: string[]) => { const f = join(T, `${id}.jsonl`); writeFileSync(f, lines.join('\n') + '\n'); return f }
const env = { ...process.env, HOME: home, KEEL_TIME_DIR: join(home, '.keel/time'), CODEX_HOME: join(home, '.codex') } as NodeJS.ProcessEnv
const data = join(home, '.keel/plugins/keel/data/codex-sessions')
const known = (id: string) => put(join(home, '.keel/time/.sessions', id), `T-1\t${stateFile}\tp\n`)
const hook = (event: string, id: string, log: string, extra: object = {}) => {
  const r = spawnSync(join(fake, 'keel-hook'), ['event'], { env, input: JSON.stringify({ hook_event_name: event, session_id: id, cwd: wt, transcript_path: log, ...extra }), encoding: 'utf8' })
  assert.equal(r.status, 0)
  return r.stdout.trim() ? JSON.parse(r.stdout) : null
}
const loggedEvents = () => (existsSync(logged) ? readFileSync(logged, 'utf8').split('\n').filter(Boolean) : [])
const FIFTY = 258_400 / 2

test('PostToolUse: the note goes out once, as additionalContext, when the fill reaches 50%', () => {
  put(stateFile, state(true, 'COMPLETED'))
  known('a1')
  const log = sessionLog('a1', tokenLine(1000, 258_400), tokenLine(FIFTY - 1, 258_400))
  assert.equal(hook('PostToolUse', 'a1', log, { tool_name: 'Bash' }), null, 'one token under 50%')
  writeFileSync(log, readFileSync(log, 'utf8') + tokenLine(FIFTY, 258_400) + '\n')
  const out = hook('PostToolUse', 'a1', log, { tool_name: 'Bash' })
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse')
  assert.match(out.hookSpecificOutput.additionalContext, /Context is past 50% \(auto-mode\)/)
  assert.ok(existsSync(join(data, 'a1.nudged')))
  assert.equal(hook('PostToolUse', 'a1', log, { tool_name: 'Bash' }), null, 'once per session')
  assert.equal(hook('Stop', 'a1', log), null, 'and not again at the Stop')
})

test('no note: Phase 1 in progress, auto off, a subagent, an unmeasured fill', () => {
  known('b1')
  const over = sessionLog('b-over', tokenLine(FIFTY + 5000, 258_400))
  put(stateFile, state(true, 'IN_PROGRESS'))
  assert.equal(hook('PostToolUse', 'b1', over), null, 'Phase 1 stays with the user')
  put(stateFile, state(false, 'COMPLETED'))
  assert.equal(hook('PostToolUse', 'b1', over), null, 'without auto')
  put(stateFile, state(true, 'COMPLETED'))
  assert.equal(hook('PostToolUse', 'b1', over, { agent_id: 'sub1' }), null, 'a subagent')
  assert.ok(!existsSync(join(data, 'b1.nudged')))
  assert.equal(hook('PostToolUse', 'b1', sessionLog('b-null', tokenLine(0, null))), null, 'no figure before the first response')
  assert.equal(hook('PostToolUse', 'b1', join(T, 'missing.jsonl')), null, 'no log')
  // Past the threshold with the figures a later token_count has: the last one counts.
  assert.equal(hook('PostToolUse', 'b1', sessionLog('b-back', tokenLine(FIFTY + 5000, 258_400), tokenLine(100, 258_400))), null)
  assert.ok(hook('PostToolUse', 'b1', over))
})

test('Stop: the note blocks the stop once, the turn goes on, and the stop is neither logged nor idle', () => {
  put(stateFile, state(true, 'COMPLETED'))
  known('c1'); known('c2')
  const log = sessionLog('c', tokenLine(FIFTY + 1, 258_400))
  const live = join(data, 'c1.live.json')
  put(live, JSON.stringify({ sessionId: 'c1', pid: 1, procStart: 'x', cwd: wt, startedAt: '2026-12-18T10:00:00Z', status: 'busy', statusAt: '2026-12-18T10:00:00Z', name: null }))
  rmSync(logged, { force: true })
  const out = hook('Stop', 'c1', log)
  assert.equal(out.decision, 'block')
  assert.match(out.reason, /keel session restart/)
  assert.ok(existsSync(join(data, 'c1.nudged')))
  assert.equal(JSON.parse(readFileSync(live, 'utf8')).status, 'busy', 'still working')
  assert.deepEqual(loggedEvents(), [], 'a blocked Stop is not a stop')
  // The next Stop (stop_hook_active) is a stop again.
  assert.equal(hook('Stop', 'c1', log, { stop_hook_active: true }), null)
  assert.equal(JSON.parse(readFileSync(live, 'utf8')).status, 'idle')
  assert.deepEqual(loggedEvents(), ['Stop'])
  // While stop_hook_active it never blocks, even with no .nudged file.
  assert.equal(hook('Stop', 'c2', log, { stop_hook_active: true }), null)
  assert.ok(!existsSync(join(data, 'c2.nudged')))
})

test('keel-hook finds the threshold in hooks/auto/nudge.ts by its line', () => {
  assert.match(readFileSync(join(REAL, '../hooks/auto/nudge.ts'), 'utf8'), /^export const THRESHOLD_PERCENT = [0-9]+/m)
})

test('the hook\'s awk gate and the mod\'s parser (parseState) agree on comments, the flow form, a phase written name-first and an iteration\'s status', async () => {
  const { parseState } = await import('../../hooks/statusline/workflow.ts').then((m: any) => m.default ?? m)
  const head = 'version: 2\nunit:\n  identifier: T-1\n  name: "T"\n'
  const cases: Array<[string, string, boolean]> = [
    ['auto:\n  on: true\n', 'phases:\n  - number: 1\n    name: a\n    status: COMPLETED\n', true],
    ['auto:\n  on: true # why\n', 'phases:\n  - number: 1\n    name: a\n    status: COMPLETED # done\n', true],
    ['auto:\n  on: true # why\n', 'phases:\n  - name: a\n    number: 1\n    status: IN_PROGRESS\n', false],
    ['auto:\n  on: true\n', 'phases:\n  - name: a\n    status: IN_PROGRESS\n    number: 1\n', false],
    ['auto:\n  on: true\n', 'phases:\n  - name: a\n    status: "IN_PROGRESS" # x\n    number: "1" # y\n', false],
    ['auto: { on: true }\n', 'phases:\n  - name: a\n    status: COMPLETED\n    number: 1\n  - number: 2\n    name: b\n    status: IN_PROGRESS\n', true],
    ['auto: { since: "x", by: you, on: true } # c\n', 'phases:\n  - number: 1\n    status: COMPLETED\n    iterations:\n      - session: s\n        status: IN_PROGRESS\n', true],
    ['auto: { on: false, by: true }\n', 'phases:\n  - number: 1\n    status: COMPLETED\n', false],
    ['auto:\n  on: false # no\n', 'phases:\n  - number: 1\n    status: COMPLETED\n', false],
    ['', 'phases:\n  - number: 1\n    status: COMPLETED\n', false],
  ]
  const over = sessionLog('agree', tokenLine(FIFTY + 5000, 258_400))
  cases.forEach(([auto, phases, nudge], i) => {
    const yaml = head + auto + phases
    const unit = parseState(yaml)
    assert.equal(!!unit.auto.on && !unit.phases.some((p: { number: number; status: string }) => p.number === 1 && p.status === 'IN_PROGRESS'), nudge, `the parser: ${JSON.stringify(yaml)}`)
    put(stateFile, yaml)
    known(`agree${i}`)
    assert.equal(hook('PostToolUse', `agree${i}`, over) !== null, nudge, `the hook: ${JSON.stringify(yaml)}`)
  })
})

test('what the session waits on: a permission, a question, a plan; over once it is answered', () => {
  put(stateFile, state(false, 'COMPLETED'))
  known('w1')
  const log = sessionLog('w1', '{}')
  const file = join(data, 'w1.wait.json')
  const wait = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null)
  const older = () => { const t = new Date(Date.now() - 10_000); utimesSync(file, t, t) }
  const ask = { tool_name: 'Bash', tool_input: { command: 'gcloud --version', description: 'why' } }

  hook('PermissionRequest', 'w1', log, ask)
  assert.equal(wait().tool, 'PermissionRequest')
  assert.ok(Date.parse(wait().since))
  assert.ok(!readFileSync(file, 'utf8').includes('gcloud'), "the command's text is never kept")
  hook('PreToolUse', 'w1', log, { tool_name: 'Bash', tool_input: { command: 'ls' } })
  hook('PostToolUse', 'w1', log, { tool_name: 'Bash', tool_input: { command: 'ls' } })
  assert.ok(wait(), 'a call made beside it does not end the wait')
  hook('PostToolUse', 'w1', log, { tool_name: 'Bash', tool_input: { command: 'gcloud --version' } })
  assert.equal(wait(), null, 'allowed: that call ran')

  hook('PermissionRequest', 'w1', log, ask)
  older()
  hook('PreToolUse', 'w1', log, { tool_name: 'Bash', tool_input: { command: 'ls' } })
  assert.equal(wait(), null, 'turned down: the session went on')
  for (const event of ['Stop', 'Interrupt', 'SessionEnd', 'UserPromptSubmit']) {
    hook('PermissionRequest', 'w1', log, ask)
    hook(event, 'w1', log)
    assert.equal(wait(), null, event)
  }
  hook('PermissionRequest', 'w1', log, { ...ask, agent_id: 'sub1' })
  assert.equal(wait(), null, "a subagent's is not the session's")

  // The question that stops the session, and the one that doesn't.
  const q = { tool_name: 'request_user_input', tool_input: { questions: [] } }
  hook('PreToolUse', 'w1', log, q)
  assert.equal(wait().tool, 'AskUserQuestion')
  hook('PostToolUse', 'w1', log, q)
  assert.equal(wait(), null)
  const later = { tool_name: 'request_user_input_async', tool_input: { questions: [] } }
  hook('PreToolUse', 'w1', log, later)
  hook('PostToolUse', 'w1', log, later)
  older()
  hook('PreToolUse', 'w1', log, { tool_name: 'Bash', tool_input: { command: 'ls' } })
  hook('SessionStart', 'w1', log, { source: 'compact' })
  hook('Stop', 'w1', log)
  assert.equal(wait()?.tool, 'AskUserQuestion', 'still open after the turn')
  hook('UserPromptSubmit', 'w1', log)
  assert.equal(wait(), null)

  // Plan mode: the turn that ends has a plan to review, except in auto-mode.
  const plan = sessionLog('w1', '{"payload":{"collaboration_mode_kind":"plan"}}')
  hook('Stop', 'w1', plan)
  assert.equal(wait()?.tool, 'ExitPlanMode')
  hook('UserPromptSubmit', 'w1', plan)
  put(stateFile, state(true, 'IN_PROGRESS'))
  hook('Stop', 'w1', plan)
  assert.equal(wait(), null, 'auto-mode: the plan goes to the master')
})
