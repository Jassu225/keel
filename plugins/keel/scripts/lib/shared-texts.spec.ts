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
const texts = [join(KEEL, 'rules/keel-rules.md'), join(KEEL, 'rules/keel-rules-ticket.md'), ...skillsOf(KEEL), join(MASTER, 'instructions.md'), ...skillsOf(MASTER)]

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

// Keel knows no project: a project's paths, stack, ticket keys and conventions are in its own instructions,
// its plugin's rules and its profile. A hit is a project's name or ticket key back in
// a text every project gets; its page names and stack words can't be told apart here.
test("no plugin's skills or rules name a project", () => {
  const plugins = readdirSync(dirname(KEEL)).map(p => join(dirname(KEEL), p)).filter(p => existsSync(join(p, 'skills')) || existsSync(join(p, 'rules')))
  assert.ok(plugins.length >= 6, 'the plugins were found')
  const all = plugins.flatMap(p => ['skills', 'rules', 'instructions.md'].flatMap(d => markdown(join(p, d))))
  const hits = all.flatMap(f => readFileSync(f, 'utf8').split('\n').flatMap((line, i) => (/karmasuite|karmie|ks-docs|\bKAR\b(?!-123\b)/i.test(line) ? [`${relative(dirname(KEEL), f)}:${i + 1}: ${line.trim().slice(0, 100)}`] : [])))
  assert.deepEqual(hits, [])
})

test('the long skills people name reach Codex whole (it shows the first 8,000 bytes)', () => {
  for (const s of ['project-manager', 'create_plan', 'implement-plan']) assert.ok(statSync(join(KEEL, 'skills', s, 'SKILL.md')).size <= 8000, s)
})

// Run by itself, the implementation has nobody else to record it: both ends and the checks after a late fix.
test('implement-plan records its own start and end', () => {
  const text = readFileSync(join(KEEL, 'skills/implement-plan/SKILL.md'), 'utf8')
  for (const part of ['**Phase start:**', '## Complete the phase', '`status: "COMPLETED"`', 'run the checks again, commit and push']) assert.ok(text.includes(part), part)
  // Auto-mode's part is on a page of its own, which the skill and the auto-mode page both name.
  const page = readFileSync(join(KEEL, 'skills/implement-plan/references/auto-mode.md'), 'utf8')
  assert.ok(page.includes('**Browser and a way to the master first,**'))
  assert.ok(text.includes('read `references/auto-mode.md`'))
  assert.ok(readFileSync(join(KEEL, 'skills/project-manager/references/auto-mode.md'), 'utf8').includes('`skills/implement-plan/references/auto-mode.md`'))
})

// One finish with and without auto-mode: the docs in the repository come after the tests and before the merge.
test('the implementation ends with the PR, its review, the P0 tests, then the docs', () => {
  const page = readFileSync(join(KEEL, 'skills/implement-plan/references/finish.md'), 'utf8')
  assert.deepEqual([...page.matchAll(/^## \d\. (.+)$/gm)].map(m => m[1]), ['The PR', 'The code review', 'The P0 tests', 'The docs in this repository', 'The report'])
  assert.ok(readFileSync(join(KEEL, 'skills/implement-plan/SKILL.md'), 'utf8').includes('read `references/finish.md`'))
  // The plan's heading is the one the finish looks for.
  assert.match(readFileSync(join(KEEL, 'skills/create_plan/references/plan-template.md'), 'utf8'), /^## Docs \(if applicable\)$/m)
  assert.match(page, /the plan's "Docs" section/)
})

// The other three share one text for both ends, which leans on a step of project-manager by its number.
test("a yes given before a session switch is written and read in the same words", () => {
  // The handoff carries it to the next session, which then doesn't ask again.
  for (const s of ['project-manager', 'create_handoff']) {
    assert.match(readFileSync(join(KEEL, 'skills', s, 'SKILL.md'), 'utf8'), /User said yes to Phase N/, s)
  }
})

test("the context, research and plan skills record their phase when run by themselves", () => {
  const section = "A phase's command run by itself"
  assert.ok(readFileSync(join(KEEL, 'skills/project-manager/references/state.md'), 'utf8').includes(`\n## ${section}\n`))
  for (const s of ['user-context-generator', 'research_codebase', 'create_plan']) {
    const text = readFileSync(join(KEEL, 'skills', s, 'SKILL.md'), 'utf8')
    assert.ok(text.includes(`"${section}"`) && text.includes('skills/project-manager/references/state.md'), s)
    assert.match(text, /[Rr]ecord the end of the phase|End the phase/, s)
  }
  assert.match(readFileSync(join(KEEL, 'skills/project-manager/SKILL.md'), 'utf8'), /\n4\. Record the start:/)
})

// The rules and two skills tell a session to read the page unless it is in its context, by its title: no other text may start so.
test("the auto-mode page's title is its own", () => {
  const starts = texts.filter(f => /^# Auto-mode page$/m.test(readFileSync(f, 'utf8'))).map(f => relative(KEEL, f))
  assert.deepEqual(starts, ['skills/project-manager/references/auto-mode.md'])
  for (const f of ['rules/keel-rules-ticket.md', 'skills/auto/SKILL.md', 'skills/project-manager/SKILL.md']) assert.ok(readFileSync(join(KEEL, f), 'utf8').includes('begins "# Auto-mode page"'), f)
})

// What every session starts with, so its size is spent in every one of them. A text over its limit: move what is
// needed only at one moment to where that moment is (a skill, a hook's note, a command's output).
test('the texts a session starts with stay short', () => {
  const limits: [string, number][] = [
    [join(KEEL, 'rules/keel-rules.md'), 3400],
    [join(KEEL, 'rules/keel-rules-ticket.md'), 2900],
    [join(KEEL, 'skills/project-manager/references/auto-mode.md'), 2900],
    [join(KEEL, 'rules/codex.md'), 1500],
    [join(KEEL, 'rules/grok.md'), 1500],
    [join(MASTER, 'instructions.md'), 5000],
    [join(dirname(KEEL), 'keel-messaging/rules/messaging.md'), 600],
  ]
  for (const [f, max] of limits) assert.ok(readFileSync(f, 'utf8').length <= max, `${relative(dirname(KEEL), f)}: ${readFileSync(f, 'utf8').length} of ${max}`)
})

test('the auto texts and the auto skill are among those checked', () => {
  const rel = texts.map(f => relative(KEEL, f))
  for (const f of ['rules/keel-rules.md', 'rules/keel-rules-ticket.md', 'skills/auto/SKILL.md', 'skills/project-manager/references/auto-mode.md', 'skills/implement-plan/references/finish.md']) assert.ok(rel.includes(f), f)
  assert.ok(texts.includes(join(MASTER, 'skills/approve-plan/SKILL.md')))
})
