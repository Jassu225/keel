// Run: npm test (node:test). keel-hook with Grok Build's entry (hook-apps.sh), fed the events the real grok 2.0.31 sent
// (fixtures/grok-events.json, recorded 2027-01-02 with a stand-in model; tool results left out). No Grok runs here.
import test, { after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REAL = dirname(dirname(fileURLToPath(import.meta.url)))
const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-hook-grok-')))
after(() => rmSync(T, { recursive: true, force: true }))
const put = (p: string, text: string, mode = 0o644) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); chmodSync(p, mode) }
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'advice.addEmbeddedRepo=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

const fake = join(T, 'plugin/scripts'), home = join(T, 'home'), logged = join(T, 'logged'), notices = join(T, 'notices'), bin = join(T, 'bin'), board = join(T, 'board')
put(join(fake, 'keel-hook'), readFileSync(join(REAL, 'keel-hook'), 'utf8'), 0o755)
put(join(fake, 'time-log.sh'), `#!/bin/bash\njq -r --arg a "$KEEL_APP" '[$a, .hook_event_name, .session_id, .agent_id // "-"] | join(" ")' >>"${logged}"\n`, 0o755)
put(join(fake, 'ensure-setup.sh'), `#!/bin/bash\ntouch "${T}/ensure-ran"\n`, 0o755)
for (const f of ['lib', 'node_modules', 'phase-guard.ts', 'state-check.mjs', 'auto-nudge.ts', 'session-title.sh', 'workflow-unit']) symlinkSync(join(REAL, f), join(fake, f))
symlinkSync(join(REAL, '../hooks'), join(fake, '../hooks'))
for (const s of ['notify-permission', 'notify-stop', 'notify-waiting', 'session-end']) put(join(board, `scripts/${s}.sh`), `#!/bin/bash\necho "${s} $KEEL_APP $(jq -r '.tool_name // "-"')" >>"${notices}"\n`, 0o755)
put(join(bin, 'ps'), '#!/bin/bash\ncase "$*" in (*lstart*) echo "Thu Dec  8 04:58:06 2026" ;; (*"-p 400") echo "/x/.grok/bin/grok" ;; (*) echo "/bin/zsh" ;; esac\n', 0o755)

const main = join(T, 'main'), wt = join(T, 'ABC-123')
mkdirSync(main); git(main, 'init', '-q', '-b', 'main'); git(main, 'commit', '-q', '--allow-empty', '-m', 'x'); git(main, 'worktree', 'add', '-q', wt, '-b', 'work')
put(join(wt, '.grok/hooks/keel.json'), '{}')
const folder = join(wt, 'workflow/me/units/t-1'), stateFile = join(folder, 'state.yaml'), data = join(home, '.keel/plugins/keel/data/grok-sessions')
const phase = (n: number, name: string, status: string, session: string) => `  - number: ${n}\n    name: ${name}\n    status: ${status}\n    started_at: null\n    ended_at: null\n    session: ${session}\n    iterations: []\n`
const state = (context: string, plan: [string, string]) => 'version: 2\nunit:\n  identifier: T-1\n  name: "T"\n  url: null\nphases:\n' + phase(1, 'context-creation', 'COMPLETED', context) + phase(2, 'codebase-research', 'COMPLETED', context) + phase(3, 'planning', ...plan)

const EVENTS: Record<string, any> = JSON.parse(readFileSync(join(REAL, 'lib/fixtures/grok-events.json'), 'utf8').replaceAll('@WT', wt).replaceAll('@HOME', home))
const env = { ...process.env, HOME: home, GROK_HOME: join(home, '.grok'), PATH: `${bin}:${process.env.PATH}`, KEEL_ROOT_KEEL_BOARD: board } as NodeJS.ProcessEnv
for (const k of Object.keys(env)) if (/^(KEEL_(?!ROOT_KEEL_BOARD)|CLAUDE|CODEX)/.test(k)) delete env[k]
/** One event through the hook; waits for what it left running in the background. */
const hook = (name: string, extra: object = {}) => {
  const r = spawnSync(join(fake, 'keel-hook'), ['event', 'grok'], { env, detached: true, input: JSON.stringify({ ...EVENTS[name], ...extra }), encoding: 'utf8' } as any)
  for (let i = 0; i < 500; i++) { try { process.kill(-r.pid!, 0) } catch (e: any) { if (e.code === 'ESRCH') break } spawnSync('sleep', ['0.02']) }
  assert.equal(r.status, 0)
  return r.stdout.trim() ? JSON.parse(String(r.stdout)) : null
}
const lines = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : [])
const rec = (f: string) => JSON.parse(readFileSync(join(data, f), 'utf8'))
const refusal = (out: any) => (assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny'), out.hookSpecificOutput.permissionDecisionReason as string)
beforeEach(() => {
  for (const f of [logged, notices, data]) rmSync(f, { recursive: true, force: true })
  put(stateFile, state('other', ['PENDING', 'null']))
  put(join(home, '.keel/time/.sessions/main-1'), `T-1\t${stateFile}\tp\n`)
  put(join(home, '.grok/active_sessions.json'), JSON.stringify([{ session_id: 'main-1', pid: 400, pid_start: 1, cwd: wt }]))
})

test('a session: its record has the window, the name and the state; the shutdown Stop counts for nothing', () => {
  assert.equal(hook('start'), null, 'no text: Grok would drop it')
  assert.ok(!existsSync(join(T, 'ensure-ran')), 'the launcher gives the rules')
  const r = rec('main-1.live.json')
  assert.deepEqual([r.sessionId, r.pid, r.procStart, r.cwd, r.status, r.name], ['main-1', 400, 'Thu Dec 8 04:58:06 2026', wt, 'idle', 'ABC-123'])
  hook('prompt'); assert.equal(rec('main-1.live.json').status, 'busy')
  hook('stop'); assert.equal(rec('main-1.live.json').status, 'idle')
  hook('shell'); assert.equal(rec('main-1.live.json').status, 'busy', 'a turn nobody typed')
  hook('stop', { hook_event_name: 'StopCancelled', reason: 'user_interrupt' }); assert.equal(rec('main-1.live.json').status, 'idle')
  hook('stop-shutdown'); hook('end'); hook('stop-shutdown')
  assert.ok(!existsSync(join(data, 'main-1.live.json')))
  assert.deepEqual(lines(logged), ['SessionStart', 'UserPromptSubmit', 'Stop', 'UserPromptSubmit', 'Stop', 'SessionEnd'].map(e => `grok ${e} main-1 -`))
  assert.deepEqual(lines(notices), ['notify-stop grok -', 'session-end grok -'])
})

test('a SessionStart that comes after the first prompt ends nothing; one of a session resumed later counts', () => {
  hook('prompt'); hook('start')
  assert.equal(rec('main-1.live.json').status, 'busy')
  assert.deepEqual(lines(logged), ['grok UserPromptSubmit main-1 -'])
  utimesSync(join(data, 'main-1.prompted'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
  hook('start', { source: 'load' })
  assert.equal(rec('main-1.live.json').status, 'idle')
  assert.equal(lines(logged).length, 2)
})

test('no window in the list of Grok, or a process that is no grok: no record', () => {
  put(join(home, '.grok/active_sessions.json'), JSON.stringify([{ session_id: 'main-1', pid: 999 }]))
  hook('prompt'); assert.ok(!existsSync(join(data, 'main-1.live.json')))
  put(join(home, '.grok/active_sessions.json'), '[]')
  hook('start'); assert.ok(!existsSync(join(data, 'main-1.live.json')))
})

test("a subagent's events count as its session's, and never as the session's own state", () => {
  hook('prompt'); hook('sub-start'); hook('sub-prompt'); hook('sub-write'); hook('sub-permission'); hook('sub-stop'); hook('sub-end')
  assert.equal(rec('main-1.live.json').status, 'busy')
  assert.ok(!existsSync(join(data, 'main-1.wait.json')))
  assert.deepEqual(lines(logged), ['grok UserPromptSubmit main-1 -', 'grok SubagentStart main-1 child-1', 'grok Notification main-1 child-1', 'grok SubagentStop main-1 child-1'])
  assert.deepEqual(lines(notices), [])
  // one started by a subagent belongs to the session too
  hook('sub-start', { session_id: 'child-1', agent_id: 'child-2' })
  assert.equal(readFileSync(join(data, 'parents/child-2'), 'utf8'), 'main-1\n')
  const id = (e: object) => spawnSync(join(REAL, 'keel'), ['session', 'id'], { env: { ...env, ...e }, encoding: 'utf8' }).stdout.trim()
  assert.equal(id({ GROK_SESSION_ID: 'child-2' }), 'main-1'); assert.equal(id({ GROK_SESSION_ID: 'main-1' }), 'main-1')
  assert.equal(id({ GROK_SESSION_ID: 'main-1', CLAUDE_PID: '1', CLAUDE_CODE_SESSION_ID: 'c' }), 'c')
})

test('what the session waits for: a question, a permission, a plan to review', () => {
  hook('ask'); assert.deepEqual([rec('main-1.wait.json').tool, rec('main-1.wait.json').until], ['AskUserQuestion', 'turn'])
  hook('ask-note'); assert.ok(existsSync(join(data, 'main-1.wait.json')))
  hook('ask-after'); assert.ok(!existsSync(join(data, 'main-1.wait.json')))
  hook('ask-note', { notification_type: 'permission_prompt' }); assert.equal(rec('main-1.wait.json').tool, 'PermissionRequest')
  hook('shell-after'); assert.ok(!existsSync(join(data, 'main-1.wait.json')))
  hook('plan-stop'); assert.deepEqual([rec('main-1.wait.json').tool, rec('main-1.wait.json').until], ['ExitPlanMode', 'prompt'])
  hook('prompt'); assert.ok(!existsSync(join(data, 'main-1.wait.json')))
  assert.deepEqual(lines(notices).sort(), ['notify-permission grok -', 'notify-stop grok -', 'notify-waiting grok AskUserQuestion', 'notify-waiting grok ExitPlanMode'])
})

test('keel plan-review: the card says a plan waits until the command itself takes that away, or the person writes', () => {
  hook('shell', { tool_input: { command: 'keel plan-review' } })
  assert.deepEqual([rec('main-1.wait.json').tool, rec('main-1.wait.json').until], ['ExitPlanMode', 'review'])
  for (const e of ['shell-after', 'stop', 'shell']) { hook(e); assert.ok(existsSync(join(data, 'main-1.wait.json')), e) }
  hook('prompt'); assert.ok(!existsSync(join(data, 'main-1.wait.json')))
  hook('shell', { tool_input: { command: 'echo keel plan-review' } }); assert.ok(!existsSync(join(data, 'main-1.wait.json')))
})

test("Grok's plan mode is refused only in the session that makes the plan, and only with Plannotator here", () => {
  const enter = () => hook('shell', { tool_name: 'enter_plan_mode', toolName: 'enter_plan_mode', tool_input: {} }), program = join(home, '.local/bin/plannotator')
  put(join(bin, 'plannotator'), '#!/bin/bash\n', 0o755)
  assert.equal(enter(), null, 'another session')
  put(stateFile, state('other', ['IN_PROGRESS', 'main-1']))
  assert.match(refusal(enter()), /keel plan-review/)
  rmSync(join(bin, 'plannotator')); rmSync(program, { force: true })
  const was = env.PATH
  env.PATH = was!.split(':').filter(d => !existsSync(join(d, 'plannotator'))).join(':')
  try { assert.equal(enter(), null, 'no Plannotator: its own plan mode stays') } finally { env.PATH = was }
})

test("the plan's skill is refused in the session that did the research: typed, read from either copy, or opened in a shell", () => {
  put(stateFile, state('main-1', ['PENDING', 'null']))
  const typed = (prompt: string) => hook('prompt', { prompt })
  assert.match(typed('/keel-create-plan for this').reason, /needs its own session/)
  assert.equal(typed('/keel-create-plan for this').decision, 'block')
  assert.equal(typed('read about keel-create-planner'), null)
  for (const p of [join(wt, '.grok/skills/keel-create-plan/SKILL.md'), '/x/keel/skills/create_plan/SKILL.md']) assert.match(refusal(hook('read', { resolvedPath: p })), /needs its own session/)
  for (const command of ['cat .grok/skills/keel-create-plan/SKILL.md', 'cd /x/skills/create_plan && cat SKILL.md']) assert.match(refusal(hook('shell', { tool_input: { command } })), /needs its own session/)
  assert.equal(hook('read', { resolvedPath: '/x/skills/create_plan/references/a.md' }), null)
  put(stateFile, state('other', ['PENDING', 'null']))
  assert.equal(typed('/keel-create-plan'), null)
})

test('after the plan, files outside the workflow folder are refused, a subagent\'s too; the plan, and any other session, are not', () => {
  const write = (path: string, name = 'write') => hook(name, { resolvedPath: path })
  assert.equal(write(join(wt, 'src/a.ts')), null, 'another session made no plan')
  put(stateFile, state('other', ['COMPLETED', 'main-1']))
  for (const name of ['write', 'edit', 'delete']) assert.match(refusal(write(join(wt, 'src/a.ts'), name)), /made the plan.*session of its own/)
  assert.match(refusal(write(join(folder, '../../../../src/a.ts'))), /made the plan/)
  assert.equal(write(join(folder, 'resources/implementation-plan-01.md')), null)
  assert.equal(write(join(home, '.cursor/plans/x.plan.md')), null)
  hook('sub-start'); assert.match(refusal(write(join(wt, 'src/a.ts'), 'sub-write')), /made the plan/)
  put(stateFile, state('other', ['SKIPPED', 'main-1']))
  assert.equal(write(join(wt, 'src/a.ts')), null)
})

test("Keel's own files in .grok/ are never changed by a session", () => {
  for (const p of ['hooks/keel.json', 'skills/keel-auto/SKILL.md', 'config.toml']) assert.match(refusal(hook('write', { resolvedPath: join(wt, '.grok', p) })), /written by Keel at each start/)
  assert.match(refusal(hook('edit', { resolvedPath: join(wt, '.GROK/hooks/keel.json') })), /written by Keel/)
})

test('a nested repository and a broken state.yaml are said where the text arrives: after a tool, not at a prompt', () => {
  const d = join(wt, 'nest'); mkdirSync(d); git(d, 'init', '-q', '-b', 'main'); git(d, 'commit', '-q', '--allow-empty', '-m', 'n'); git(wt, 'add', '--', 'nest')
  put(stateFile, 'version: 2\n  bad: [\n')
  assert.equal(hook('prompt'), null)
  const text = hook('shell-after').hookSpecificOutput.additionalContext
  assert.match(text, /unstaged a nested git repository at nest:/); assert.match(text, /state\.yaml can no longer be read/)
  assert.equal(hook('shell-after'), null, 'once')
})

test('a checkout without the hooks file of Keel: nothing at all', () => {
  rmSync(join(wt, '.grok'), { recursive: true })
  for (const e of ['start', 'prompt', 'shell', 'stop']) assert.equal(hook(e), null)
  assert.deepEqual(lines(logged), [])
  put(join(wt, '.grok/hooks/keel.json'), '{}')
})
