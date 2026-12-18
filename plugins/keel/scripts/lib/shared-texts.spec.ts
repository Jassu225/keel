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

test('the auto texts and the auto skill are among those checked', () => {
  const rel = texts.map(f => relative(KEEL, f))
  for (const f of ['rules/keel-rules.md', 'skills/auto/SKILL.md', 'skills/project-manager/references/auto-mode.md', 'skills/implement-plan/references/auto-finish.md']) assert.ok(rel.includes(f), f)
  assert.ok(texts.includes(join(MASTER, 'skills/approve-plan/SKILL.md')))
})
