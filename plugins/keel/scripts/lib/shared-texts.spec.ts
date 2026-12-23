// Run: npm test (node:test). The texts every agent reads (Keel's rules, its skills and their references,
// the master's instructions and skills) say how to reach the master, restart, and run in auto-mode
// without naming an app or a plugin: where a route isn't open to a session, its own instructions give
// another (keel-messaging's rule, added only where that plugin is on). A hit here is a text that
// got an app's name or a plugin's in it (docs/codex-auto-mode-plan.md, "2. Reaching the master").
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const KEEL = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const MASTER = join(dirname(KEEL), 'keel-master')
/** Skills that configure or inspect an app or a plugin by name: setup puts Codex in place. */
const NAMES_APPS = new Set(['setup'])

const markdown = (path: string): string[] =>
  !existsSync(path) ? [] : !statSync(path).isDirectory() ? (path.endsWith('.md') ? [path] : []) : readdirSync(path).flatMap(f => markdown(join(path, f)))
const skillsOf = (root: string) => readdirSync(join(root, 'skills')).filter(s => !NAMES_APPS.has(s) || root === MASTER).flatMap(s => markdown(join(root, 'skills', s)))
const texts = [join(KEEL, 'rules/keel-rules.md'), ...skillsOf(KEEL), join(MASTER, 'instructions.md'), ...skillsOf(MASTER)]

test('the shared texts name no app and no messaging plugin', () => {
  assert.ok(texts.length > 20, 'the texts were found')
  const hits = texts.flatMap(f => readFileSync(f, 'utf8').split('\n').flatMap((line, i) => (/codex|keel-messaging/i.test(line) ? [`${relative(dirname(KEEL), f)}:${i + 1}: ${line.trim().slice(0, 100)}`] : [])))
  assert.deepEqual(hits, [])
})

// Every Keel plugin's skills say what to do, never which of an app's own tools does it: a name one app
// has is noise in another, and each knows its tools. What works differently in Codex is on rules/codex.md.
// Not checked: the frontmatter (`allowed-tools` is Claude Code's own field), keel-messaging (its routes
// are each one app's tool) and a "subagent only" skill's own name.
const TOOLS = /AskUserQuestion|(Enter|Exit)PlanMode|allowedPrompts|\bTask(Create|Update|List|Get)\b|\bTeam(Create|Delete)\b|TodoWrite|subagent_type|general-purpose|SendMessage|ListAgents|WebFetch|WebSearch|run_in_background|CLAUDE_CODE_SESSION_ID|CODEX_THREAD_ID|request_user_input|update_plan|spawn_agent|\b(Bash|Read|Write|Edit|Grep|Glob|Agent|Skill|Task) tool\b|\bAgent\(|~\/\.claude\/plans/
const PLUGINS = ['keel-linear', 'keel-slack', 'keel-grain', 'keel-browser'].map(p => join(dirname(KEEL), p))

test("the shared texts name none of an app's own tools", () => {
  const all = [...texts, ...PLUGINS.flatMap(p => markdown(join(p, 'skills')))]
  const hits = all.flatMap(f => {
    const text = readFileSync(f, 'utf8')
    const body = text.replace(/^---\n[\s\S]*?\n---\n/, front => '\n'.repeat(front.split('\n').length - 1))
    return body.split('\n').flatMap((line, i) => (TOOLS.test(line) ? [`${relative(dirname(KEEL), f)}:${i + 1}: ${TOOLS.exec(line)![0]}`] : []))
  })
  assert.deepEqual(hits, [])
})

test('the long skills people name reach Codex whole (it shows the first 8,000 bytes)', () => {
  for (const s of ['project-manager', 'create_plan', 'implement-plan']) assert.ok(statSync(join(KEEL, 'skills', s, 'SKILL.md')).size <= 8000, s)
})

test('the auto texts and the auto skill are among those checked', () => {
  const rel = texts.map(f => relative(KEEL, f))
  for (const f of ['rules/keel-rules.md', 'skills/auto/SKILL.md', 'skills/project-manager/references/auto-mode.md', 'skills/implement-plan/references/auto-finish.md']) assert.ok(rel.includes(f), f)
  assert.ok(texts.includes(join(MASTER, 'skills/approve-plan/SKILL.md')))
})
