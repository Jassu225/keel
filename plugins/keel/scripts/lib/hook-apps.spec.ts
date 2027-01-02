// Run: npm test (node:test). The table of apps behind `keel hook event` (lib/hook-apps.sh): every entry is whole,
// and keel-hook itself names no event, tool or file of one app.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGENTS } from './agents.mjs'

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url)))
const TABLE = readFileSync(join(SCRIPTS, 'lib/hook-apps.sh'), 'utf8')
const APPS = [...TABLE.matchAll(/^    \(([a-z-]+)\)$/gm)].map(m => m[1])
const bash = (script: string, ...args: string[]) => spawnSync('/bin/bash', ['-c', `. "${SCRIPTS}/lib/hook-apps.sh"; ${script}`, 'x', ...args], { encoding: 'utf8' })

test('every entry is an app Keel knows, and is whole', () => {
  assert.ok(APPS.includes('codex'))
  for (const app of APPS) {
    assert.ok(AGENTS.some(a => a.id === app), app)
    const r = bash(`kha_use "$1" && printf '%s\\n' "$KHA_APP" "$KHA_RECORDS" "$KHA_PROC" "$KHA_NOTE_IMPLEMENT" "$KHA_PAGE" "$KHA_PAGE_QUEUE" "$KHA_PAGE_PLAN"`, app)
    assert.equal(r.status, 0, r.stderr)
    const [id, records, proc, note, ...pages] = r.stdout.trimEnd().split('\n')
    assert.equal(id, app)
    assert.ok(records && proc && note)
    for (const p of pages) assert.ok(existsSync(join(SCRIPTS, '../rules', p)), p)
    for (const f of ['on', 'messaging_on', 'fill', 'plan_mode', 'name', 'name_lost', 'set_name']) assert.equal(bash(`kha_use "$1" && declare -F "kha_$2" >/dev/null`, app, f).status, 0, `${app}: kha_${f}`)
  }
})

test('an app without an entry, Claude Code too: refused, and the hook does nothing', () => {
  for (const app of ['claude', 'nonsense', '']) assert.equal(bash('kha_use "$1"', app).status, 1, app)
  const r = spawnSync(join(SCRIPTS, 'keel-hook'), ['event', 'nonsense'], { input: JSON.stringify({ hook_event_name: 'Stop', session_id: 's', cwd: SCRIPTS }), encoding: 'utf8' })
  assert.deepEqual([r.status, r.stdout], [0, ''])
})

const ask = (app: string, what: string, event: object) =>
  JSON.parse(execFileSync('/bin/bash', ['-c', `. "${SCRIPTS}/lib/hook-apps.sh"; kha_use "$1" && jq -c "$KHA_JQ $2"`, 'x', app, what], { input: JSON.stringify(event), encoding: 'utf8' }))

test("Codex's events: what opens a phase's skill, what waits on the person, what the time log gets", () => {
  const bashCall = (command: string) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } })
  const skill = (e: object) => ask('codex', 'skill', e)
  assert.equal(skill({ hook_event_name: 'UserPromptSubmit', prompt: 'now $keel:create_plan please' }), 'create_plan')
  assert.equal(skill({ hook_event_name: 'UserPromptSubmit', prompt: '$keel:implement-planner' }), null)
  assert.equal(skill(bashCall('cat /x/skills/implement-plan/SKILL.md')), 'implement-plan')
  assert.equal(skill(bashCall('cd /x/skills/create_plan && cat SKILL.md')), 'create_plan')
  assert.equal(skill(bashCall('cat create_plan.md')), null)
  assert.equal(skill({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: 'text' }), null)
  const asks = (e: object) => ask('codex', 'asks', e)
  assert.deepEqual(asks({ hook_event_name: 'PermissionRequest', tool_name: 'Bash' }), { tool: 'PermissionRequest', until: 'turn' })
  assert.deepEqual(asks({ hook_event_name: 'PreToolUse', tool_name: 'request_user_input' }), { tool: 'AskUserQuestion', until: 'turn' })
  assert.deepEqual(asks({ hook_event_name: 'PreToolUse', tool_name: 'request_user_input_async' }), { tool: 'AskUserQuestion', until: 'prompt' })
  assert.equal(asks({ hook_event_name: 'PostToolUse', tool_name: 'request_user_input' }), null)
  assert.deepEqual(ask('codex', 'logged', { hook_event_name: 'PermissionRequest', a: 1 }), { hook_event_name: 'Notification', a: 1, notification_type: 'permission_prompt' })
  assert.deepEqual(ask('codex', 'logged', { hook_event_name: 'Interrupt' }), { hook_event_name: 'Stop' })
})

test('keel-hook names no tool, log field or file of one app outside its comments', () => {
  const code = readFileSync(join(SCRIPTS, 'keel-hook'), 'utf8').split('\n').filter(l => !/^\s*#/.test(l)).join('\n')
  assert.doesNotMatch(code, /request_user_input|token_count|collaboration_mode|session_index|CODEX_HOME|codex-sessions|kcx_|codex-setup/)
})
