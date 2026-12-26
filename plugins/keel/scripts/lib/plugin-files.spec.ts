// Run: npm test (node:test). What has to stay level between the files two agents load:
// each plugin's versions (Claude Code's manifest and list, Codex's manifest) and each
// Claude Code agent file with the skill that holds its text.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const KEEL = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const REPO = dirname(dirname(KEEL))
const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'))
// An installed copy is one plugin's folder, without the repo around it.
const skip = existsSync(join(REPO, '.agents/plugins/marketplace.json')) ? false : 'not in the repo'

test("each plugin's versions are the same in every manifest", { skip }, () => {
  const listed = Object.fromEntries(json(join(REPO, '.claude-plugin/marketplace.json')).plugins.map((p: { name: string; version?: string }) => [p.name, p.version]))
  for (const name of Object.keys(listed)) {
    const dir = join(REPO, 'plugins', name)
    const own = json(join(dir, '.claude-plugin/plugin.json')).version
    assert.equal(listed[name], own, `${name}: marketplace.json`)
    if (existsSync(join(dir, 'plugin.json'))) assert.equal(json(join(dir, 'plugin.json')).version, own, `${name}: plugin.json (Codex)`)
  }
})

test("what Codex's list offers has a manifest Codex reads, with no hooks of its own", { skip }, () => {
  for (const { name } of json(join(REPO, '.agents/plugins/marketplace.json')).plugins) {
    const m = json(join(REPO, 'plugins', name, 'plugin.json'))
    // Without this $schema Codex falls back to Claude's manifest, and to its hooks file.
    assert.equal(m.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name)
    assert.deepEqual(m.extensions['com.openai'].hooks, {}, name)
  }
})

test("keel's board/ says it is keel-board, at exactly keel's version", () => {
  const board = json(join(KEEL, 'board/.claude-plugin/plugin.json'))
  assert.equal(board.name, 'keel-board')
  assert.equal(board.version, json(join(KEEL, '.claude-plugin/plugin.json')).version)
})

const skills = readdirSync(join(KEEL, 'skills')).filter((s) => existsSync(join(KEEL, 'skills', s, 'SKILL.md')))

test('no plugin has agents/ or commands/ files (Codex reads neither), and a subagent-only skill says so', () => {
  for (const p of readdirSync(join(REPO, 'plugins'))) {
    for (const dir of ['agents', 'commands']) {
      const at = join(REPO, 'plugins', p, dir)
      assert.deepEqual(existsSync(at) ? readdirSync(at).filter((f) => f.endsWith('.md')) : [], [], `${p}/${dir}`)
    }
    const skills = join(REPO, 'plugins', p, 'skills')
    for (const s of existsSync(skills) ? readdirSync(skills) : []) {
      const file = join(skills, s, 'SKILL.md')
      const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
      const says = [/^description: Subagent only\./m, /^user-invocable: false$/m, /^> \*\*This skill runs in a subagent\.\*\*/m].map((r) => r.test(text))
      if (says[0] || says[2]) assert.deepEqual(says, [true, true, true], `${p}/${s}`)
      if (text.includes('It only reads: change no file.')) assert.match(text, /^disallowed-tools: Edit, Write, NotebookEdit$/m, s)
    }
  }
})

test('a skill is named after its folder', () => {
  for (const s of skills) assert.match(readFileSync(join(KEEL, 'skills', s, 'SKILL.md'), 'utf8'), new RegExp(`^---\\nname: ${s}\\n`), s)
})

// Codex puts only the first 8,000 bytes of a skill a message names into the context. These
// are the ones every ticket runs; rules/codex.md tells the agent to read any longer one whole.
for (const s of ['project-manager', 'create_plan', 'implement-plan']) {
  test(`${s} and its references fit in what Codex reads, and each reference is there and used`, () => {
    const dir = join(KEEL, 'skills', s)
    const text = readFileSync(join(dir, 'SKILL.md'), 'utf8')
    const refs = readdirSync(join(dir, 'references')).map((f) => `references/${f}`)
    for (const f of ['SKILL.md', ...refs]) assert.ok(readFileSync(join(dir, f)).length <= 8000, f)
    const named = new Set(text.match(/references\/[\w-]+\.md/g))
    for (const f of refs) assert.ok(named.has(f), `${f} is never read`)
    // A phase's skill may also send the reader to one of project-manager's.
    for (const f of named) assert.ok(refs.includes(f) || existsSync(join(KEEL, 'skills/project-manager', f)), `${f} is missing`)
  })
}

// The master's run unattended (a Briefing at 06:00), so none may depend on the agent noticing a cut.
test("every keel-master skill fits in what Codex reads when a message names it, and each reference is there and used", { skip }, () => {
  const root = join(REPO, 'plugins/keel-master/skills')
  for (const s of readdirSync(root)) {
    const dir = join(root, s), refDir = join(dir, 'references')
    const text = readFileSync(join(dir, 'SKILL.md'), 'utf8')
    const refs = existsSync(refDir) ? readdirSync(refDir).filter((f) => f.endsWith('.md')).map((f) => `references/${f}`) : []
    // Only SKILL.md arrives with the message; a reference is a file the agent opens itself.
    assert.ok(Buffer.byteLength(text) <= 8000, s)
    // A reference may send the reader on to another one.
    const all = [text, ...refs.map((f) => readFileSync(join(dir, f), 'utf8'))].join('\n')
    for (const f of refs) assert.ok(all.replaceAll(`# ${f}`, '').includes(f.replace('references/', '')), `${s}/${f} is never read`)
    for (const f of new Set(text.match(/references\/[\w-]+\.md/g))) assert.ok(refs.includes(f), `${s}/${f} is missing`)
  }
})

test('rules/codex.md says any skill may arrive cut off at 8,000 bytes, without naming one', () => {
  const rule = readFileSync(join(KEEL, 'rules/codex.md'), 'utf8').match(/^- \*\*Long skills arrive cut off:.*$/m)?.[0] ?? ''
  assert.match(rule, /8,000 bytes/)
  assert.match(rule, /read its whole `SKILL\.md`/)
  // The page goes to every Keel session in Codex, whatever plugins it has: no skill is named in that line.
  assert.deepEqual([...rule.matchAll(/`([^`]+)`/g)].map((m) => m[1]), ['SKILL.md', '<path>'])
})
