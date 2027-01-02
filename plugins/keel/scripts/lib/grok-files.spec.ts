// Run: npm test (node:test). What Grok Build loads in a worktree (grok-files.mjs): Keel's skills under names Grok takes,
// its hooks file, and every case where it must not write. No Grok; the real one is `npm run test:grok`.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { grokName, grokPlugins, wantedFiles, withName } from '../grok-files.mjs'

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url))), PLUGINS = dirname(dirname(SCRIPTS))
const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-grok-files-')))
after(() => rmSync(T, { recursive: true, force: true }))
const put = (p: string, text: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text) }
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

const home = join(T, 'home')
let n = 0
const project = (list = ['keel@keel']) => {
  const main = join(T, `main${++n}`), wt = join(T, `wt${n}`)
  mkdirSync(main); git(main, 'init', '-q', '-b', 'main'); git(main, 'commit', '-q', '--allow-empty', '-m', 'x'); git(main, 'worktree', 'add', '-q', wt, '-b', 'work')
  put(join(home, '.keel/config/projects.json'), JSON.stringify({ projects: { p: { id: 'p', roots: [main], keelPluginsApplied: list } } }))
  return { main, wt }
}
const env = { ...process.env, HOME: home, KEEL_ROOT_KEEL_LINEAR: join(PLUGINS, 'keel-linear'), KEEL_ROOT_KEEL_MESSAGING: join(PLUGINS, 'keel-messaging') } as NodeJS.ProcessEnv
for (const k of ['KEEL_CONFIG_DIR', 'KEEL_PROJECT_ROOT_PATH']) delete env[k]
const write = (dir: string) => { const r = spawnSync('node', [join(SCRIPTS, 'grok-files.mjs'), 'write', dir], { env, encoding: 'utf8' }); return { code: r.status, err: r.stderr.trim() } }

test("every Keel plugin's skills: names Grok takes, no two alike, the text unchanged but for the name", () => {
  const all = readdirSync(PLUGINS).filter(p => existsSync(join(PLUGINS, p, 'skills'))).map(name => ({ name, root: join(PLUGINS, name) }))
  const { files, names } = wantedFiles(all) // throws when two would be called the same
  const skills = names.filter(x => x.startsWith('.grok/skills/'))
  assert.ok(skills.length >= 20, String(skills.length))
  for (const s of skills) assert.match(s.slice('.grok/skills/'.length), /^[a-z0-9]+(-[a-z0-9]+)*$/)
  for (const s of skills) assert.ok(s.length - '.grok/skills/'.length <= 64, s)
  const plan = String(files.get('.grok/skills/keel-create-plan/SKILL.md')?.text), was = readFileSync(join(PLUGINS, 'keel/skills/create_plan/SKILL.md'), 'utf8')
  assert.equal(plan, was.replace('name: create_plan', 'name: keel-create-plan'))
  assert.ok([...files.keys()].some(f => f.startsWith('.grok/skills/keel-create-plan/references/')))
})

test('a name is made and put in', () => {
  assert.equal(grokName('keel', 'create_plan'), 'keel-create-plan')
  assert.equal(withName('---\nname: a\ndescription: name: b\n---\ntext\nname: c\n', 'x'), '---\nname: x\ndescription: name: b\n---\ntext\nname: c\n')
  assert.equal(withName('no head', 'x'), '---\nname: x\n---\nno head')
  const two = (name: string) => { put(join(T, 'two', name, 'skills/b_c/SKILL.md'), '---\nname: b\n---\n'); return { name, root: join(T, 'two', name) } }
  put(join(T, 'two/a/skills/b-c/SKILL.md'), '---\nname: b\n---\n')
  assert.throws(() => wantedFiles([two('a')]), /two skills would be called a-b-c/)
})

test("which plugins: Keel's own unless they name other apps; another marketplace's only when it names grok", () => {
  const root = (name: string, apps?: string[]) => { put(join(T, 'pl', name, 'keel-plugin.json'), JSON.stringify(apps ? { apps } : {})); return join(T, 'pl', name) }
  const roots: Record<string, string> = { keel: root('keel'), 'keel-linear': root('keel-linear'), 'keel-tasks': root('keel-tasks', ['codex']), ready: root('ready', ['claude', 'grok']), guard: root('guard') }
  const got = grokPlugins(['keel@keel', 'keel-linear@keel', 'keel-tasks@keel', 'ready@other', 'guard@other', 'gone@keel'], p => roots[p] ?? null)
  assert.deepEqual(got.on.map(p => p.name), ['keel', 'keel-linear', 'ready'])
  assert.deepEqual(got.left, ['keel-tasks', 'guard', 'gone'])
  assert.deepEqual(JSON.parse(readFileSync(join(PLUGINS, 'keel-messaging/keel-plugin.json'), 'utf8')).apps, ['claude', 'codex'])
})

test('a worktree: written, out of git status, the main checkout untouched; a second run changes nothing; a plugin that goes takes its files along', () => {
  const { main, wt } = project(['keel@keel', 'keel-linear@keel', 'keel-messaging@keel'])
  const r = write(wt)
  assert.equal(r.code, 0, r.err)
  assert.match(r.err, /not loaded in Grok Build: keel-messaging$/)
  assert.ok(existsSync(join(wt, '.grok/skills/keel-linear-linear/SKILL.md')))
  assert.match(readFileSync(join(wt, '.grok/hooks/keel.json'), 'utf8'), /hook event grok/)
  assert.equal(git(wt, 'status', '--porcelain'), '')
  assert.ok(!existsSync(join(main, '.grok')))
  put(join(wt, '.grok/skills/theirs/SKILL.md'), 'x')
  assert.match(git(wt, 'status', '--porcelain', '-uall'), /\.grok\/skills\/theirs/, "someone else's file still shows")
  const exclude = readFileSync(join(main, '.git/info/exclude'), 'utf8')
  put(join(wt, '.grok/skills/keel-auto/SKILL.md'), 'changed by an agent'); put(join(wt, '.grok/skills/keel-auto/extra.md'), 'x')
  put(join(home, '.keel/config/projects.json'), readFileSync(join(home, '.keel/config/projects.json'), 'utf8').replace('"keel-linear@keel",', ''))
  assert.equal(write(wt).code, 0)
  assert.match(readFileSync(join(wt, '.grok/skills/keel-auto/SKILL.md'), 'utf8'), /^---\nname: keel-auto\n/)
  assert.ok(!existsSync(join(wt, '.grok/skills/keel-auto/extra.md')))
  assert.ok(!existsSync(join(wt, '.grok/skills/keel-linear-linear')), 'its plugin is off now')
  assert.ok(existsSync(join(wt, '.grok/skills/theirs/SKILL.md')))
  assert.equal(readFileSync(join(main, '.git/info/exclude'), 'utf8'), exclude)
})

test('refused, with nothing written: committed files with its names, files that are not its own, a hook nobody committed, a link', () => {
  const refused = (make: (wt: string) => void, why: RegExp) => {
    const { wt } = project()
    make(wt)
    const before = git(wt, 'status', '--porcelain', '-uall')
    const r = write(wt)
    assert.equal(r.code, 1); assert.match(r.err, why)
    assert.equal(git(wt, 'status', '--porcelain', '-uall'), before)
    assert.ok(!existsSync(join(wt, '.grok/skills/keel-config')))
  }
  refused(wt => { put(join(wt, '.grok/hooks/keel.json'), '{}'); git(wt, 'add', '.'); git(wt, 'commit', '-q', '-m', 'x') }, /commits files under Keel's own names/)
  refused(wt => put(join(wt, '.grok/skills/keel-auto/SKILL.md'), 'mine'), /keel-auto is there and not Keel's/)
  refused(wt => put(join(wt, '.grok/hooks/other.json'), '{}'), /other\.json is there, not committed and not Keel's/)
  refused(wt => { mkdirSync(join(T, 'away'), { recursive: true }); symlinkSync(join(T, 'away'), join(wt, '.grok')) }, /\.grok is a link/)
  const { wt } = project()
  put(join(wt, '.grok/hooks/team.json'), '{}'); git(wt, 'add', '.'); git(wt, 'commit', '-q', '-m', 'x')
  assert.equal(write(wt).code, 0, "the repository's own committed hook is its own business")
})
