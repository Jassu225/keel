// Run: npm test (node:test). Starting Grok Build with Keel on: keel-grok, the permission rules it writes, what it refuses,
// keel setup grok and its doctor lines. A stand-in `grok`; the real one is `npm run test:grok`.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { renameSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { configText, inspectProblem, modeOf, wantedFiles } from '../grok-files.mjs'
import { codexCommands, grokRules, keelCommands } from './grok-permissions.mjs'

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url))), KEEL = dirname(SCRIPTS), PLUGINS = dirname(KEEL)
const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-grok-launch-')))
after(() => rmSync(T, { recursive: true, force: true }))
const put = (p: string, text: string, mode = 0o644) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); chmodSync(p, mode) }
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

// ── the permission rules ──
/** Grok's matching, as measured: a pattern with * or [ is a glob over the whole command, else a prefix. */
const hits = (rule: string, command: string) => {
  const p = rule.replace(/^Bash\(|\)$/g, '')
  return /[*[]/.test(p) ? new RegExp(`^${p.replace(/[.+?^${}()|\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 's').test(command) : command.startsWith(p)
}
const verdict = (command: string) => {
  const r = grokRules()
  return r.deny.some(x => hits(x, command)) ? 'deny' : r.ask.some(x => hits(x, command)) ? 'ask' : r.allow.some(x => hits(x, command)) ? 'allow' : 'mode'
}

test("Grok's rules hold every command of Codex's file, and a rule that can't be read stops it", () => {
  const codex = codexCommands(readFileSync(join(KEEL, 'codex/keel.rules'), 'utf8')), all = keelCommands()
  assert.ok(codex.allow.length > 30 && codex.prompt.length > 30)
  for (const c of codex.allow) assert.ok(all.allow.includes(c.join(' ')), c.join(' '))
  for (const c of codex.prompt) assert.equal(verdict(c.join(' ')), 'ask', c.join(' '))
  assert.throws(() => codexCommands('prefix_rule(\n  pattern=["x"], decision="allow")'), /1 of 1 rules can't be read/)
  assert.throws(() => codexCommands('prefix_rule(pattern=["x"], decision="forbidden")'), /decision "forbidden"/)
  assert.throws(() => codexCommands(''), /can't be read/)
})

test('what runs unasked, what asks, what is refused', () => {
  const want = {
    allow: ['keel doctor', 'keel doctor --json', 'keel session id', 'keel session restart', 'keel session restart --rc', 'keel session restart --dry-run', 'keel setup version --json', 'keel project list', 'keel board peers --md', 'linear issue get KAR-1'],
    ask: ['gcloud run deploy', 'vercel --prod', 'npx vercel', 'npx --yes vercel deploy', 'keel update', 'keel setup grok --remove', 'keel setup codex --yes', 'keel session restart KAR-1 --master --stop',
      'keel session restart --rc --apply 1 /x p codex', 'keel session restart KAR-1 --codex-session x', 'keel project profile --set /x', 'keel project profile --json --set /x', 'keel project plugins add x@y', 'keel config secret linear.X', 'keel board store-switch --go', 'keel board master stop --project x', 'keel project import-legacy /x', 'keel board open', 'linear issue update KAR-1', 'linear issue files KAR-1'],
    deny: ['security find-generic-password -s x'],
    mode: ['ls', 'git status', 'git push origin x', 'git -C /x push', 'gh pr create', 'git commit -m "x push y"', 'keel timeout', 'keel doctorx', 'ghostty', 'npx tsc vercel.json', 'rm -rf x'],
  }
  for (const [how, list] of Object.entries(want)) for (const c of list) assert.equal(verdict(c), how, c)
})

test('every subcommand of keel, keel setup, keel project and the board: allowed, asked, or named here as left to the mode', () => {
  // A new subcommand fails here until someone decides: codex/keel.rules, grok/permissions.json, or this list with why.
  const left: Record<string, string> = {
    'keel help': 'prints', 'keel setup help': 'prints', 'keel setup doctor': 'only names keel doctor', 'keel setup update': 'only names keel update', 'keel setup versions': 'reads',
    'keel statusline': 'prints', 'keel codex-statusline': 'prints', 'keel grok-statusline': 'prints', 'keel setup': 'its subcommands', 'keel project': 'its subcommands', 'keel session': 'its subcommands', 'keel board': 'its subcommands',
    'keel project profile': 'its options', 'keel board briefing': "the master's, which doesn't run in Grok", 'keel board desk': 'desk show is allowed', 'keel board auto': 'on and off ask', 'keel board projects': 'reads', 'keel board master': 'start and stop ask',
  }
  const arms = (text: string, indent: number) => [...text.matchAll(new RegExp(`^ {${indent}}\\(?([a-z][a-z |-]*)\\)`, 'gm'))].flatMap(m => m[1].split('|').map(x => x.trim())).filter(x => !x.startsWith('-'))
  const of = (f: string) => readFileSync(join(KEEL, f), 'utf8')
  const all = [
    ...arms(of('scripts/keel').split('case "$cmd" in')[1], 2).map(x => `keel ${x}`),
    ...arms(of('scripts/keel-setup').split('sub="${1:-help}"')[1], 2).map(x => `keel setup ${x}`),
    ...[...of('scripts/keel-project.ts').matchAll(/^(?:const \w+ = )?(\w+)\s*\.command\('([a-z-]+)/gm)].map(m => `keel project ${{ program: '', profileCmd: 'profile ', overrideCmd: 'override ' }[m[1]] ?? `${m[1]}? `}${m[2]}`),
    ...arms(of('board/bin/keel-board'), 2).map(x => `keel board ${x}`),
  ]
  assert.ok(all.includes('keel update') && all.includes('keel setup grok') && all.includes('keel project add') && all.includes('keel project profile set') && all.includes('keel board store-switch'), all.join(', '))
  const open = all.filter(c => verdict(c) === 'mode' && !(c in left))
  assert.deepEqual(open, [])
})

// ── the config file ──
test("the config: the rules, and a plugin's server with its variables by name, never their values", () => {
  const text = configText([{ name: 'keel-browser', root: join(PLUGINS, 'keel-browser') }], { KEEL_MASTER_DIR: 'SECRET-VALUE', OTHER: 'x' })
  assert.match(text, /^\[permission\]\nallow = \[\n {2}"Bash\(keel docto\[r\]\)",$/m)
  const server = /\[mcp_servers\.([\w-]+)\]\ncommand = "\/bin\/bash"\nargs = \["-c", "ROOT=.*keel\\" root keel-browser/.exec(text)
  assert.ok(server, text.slice(-600))
  assert.ok(text.includes(`"MCPTool(${server[1]}__*)"`))
  assert.ok(text.includes('KEEL_MASTER_DIR = "${KEEL_MASTER_DIR:-}"') && !text.includes('SECRET-VALUE') && !text.includes('OTHER'))
  assert.ok(!text.includes('.grok'.concat('/**')), 'no ban on the folder')
})

test('the mode Grok starts in: its own setting first, else the one it takes from Claude Code', () => {
  const h = join(T, 'mode'), g = join(h, '.grok')
  assert.equal(modeOf(h, g).isAll, false)
  put(join(h, '.claude/settings.json'), '{"permissions":{"defaultMode":"bypassPermissions"}}')
  assert.deepEqual(modeOf(h, g), { isAll: true, from: "Claude Code's settings" })
  put(join(g, 'config.toml'), '[other]\npermission_mode = "always-approve"\n[ui]\npermission_mode = "default"\n')
  assert.equal(modeOf(h, g).isAll, false)
  put(join(g, 'config.toml'), '[ui]\npermission_mode = "always-approve"\n')
  assert.deepEqual(modeOf(h, g), { isAll: true, from: 'its own settings' })
})

// ── the launcher, with a stand-in grok ──
const home = join(T, 'home'), bin = join(T, 'bin'), main = join(T, 'main'), wt = join(T, 'ABC-1'), apps = join(home, '.keel/config/apps.json')
mkdirSync(main, { recursive: true }); git(main, 'init', '-q', '-b', 'main'); git(main, 'commit', '-q', '--allow-empty', '-m', 'x'); git(main, 'worktree', 'add', '-q', wt, '-b', 'work')
put(join(home, '.keel/config/projects.json'), JSON.stringify({ v: 1, legacyImported: 'x', projects: { p: { id: 'p', name: 'P', roots: [main], remotes: [], board: false, keelPluginsApplied: ['keel@keel'] } } }))
put(join(home, '.local/bin/keel'), `#!/bin/bash\nexec "${join(SCRIPTS, 'keel')}" "$@"\n`, 0o755)
// `grok inspect --json` answers from a file; a start writes down its arguments and environment.
const seenFile = join(T, 'seen.json'), started = join(T, 'started')
put(join(bin, 'grok'), `#!/bin/bash\ncase "$1" in (--version) echo "grok 2.0.31 (x)" ;; (inspect) cat "${seenFile}" ;; (*) printf '%s\\0' "$@" > "${started}"; env > "${started}.env"; echo "$$" > "${started}.pid" ;; esac\n`, 0o755)
const env = { HOME: home, PATH: `${bin}:${dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin`, TMPDIR: tmpdir(), CLAUDE_CODE_SESSION_ID: 'x', CLAUDECODE: '1', GROK_AGENT: '1', LINEAR_API_KEY: 'token' } as NodeJS.ProcessEnv
const run = (script: string, args: string[], cwd = wt, more = {}) => spawnSync(join(SCRIPTS, script), args, { cwd, env: { ...env, ...more }, encoding: 'utf8' })
/** What the real Grok answers when it loads all of Keel's. */
const good = () => {
  const { files, names } = wantedFiles([{ name: 'keel', root: KEEL }]), snake = (e: string) => e.replace(/(?<=[a-z])[A-Z]/g, c => `_${c}`).toLowerCase()
  return {
    projectTrusted: true, plugins: [] as object[], mcpServers: [],
    skills: names.filter(n => n.startsWith('.grok/skills/')).map(n => ({ name: n.slice(13), source: { path: join(wt, n, 'SKILL.md') } })),
    hooks: Object.entries(JSON.parse(String(files.get('.grok/hooks/keel.json')!.text)).hooks as Record<string, { hooks: { command: string }[] }[]>).flatMap(([e, gs]) => gs.flatMap(g => g.hooks.map(h => ({ event: snake(e), target: h.command, source: { type: 'project', path: join(wt, '.grok/hooks') } })))),
    permissions: { sources: [`${join(wt, '.grok/config.toml')} (project)`], skipped: [] as object[] },
  }
}
const answer = (x: object) => put(seenFile, JSON.stringify(x))

test('keel setup grok: nothing without a yes; then its own word in apps.json and its status line', () => {
  put(apps, '{"claude":{"installs":"user"}}')
  const no = run('keel-setup', ['grok'])
  assert.match(no.stdout, /Nothing changed/); assert.equal(readFileSync(apps, 'utf8'), '{"claude":{"installs":"user"}}')
  answer({ projectTrusted: false })
  const yes = run('keel-setup', ['grok', '--yes'])
  assert.equal(yes.status, 0, yes.stderr)
  assert.match(yes.stdout, /is set up for Keel[\s\S]*P: Grok Build doesn't trust it yet/)
  assert.deepEqual(JSON.parse(readFileSync(apps, 'utf8')), { claude: { installs: 'user' }, grok: { on: true, titleBefore: 'section' } })
  assert.match(readFileSync(join(home, '.grok/config.toml'), 'utf8'), /^\[ui\.status_line\]\ntype = "command"\ncommand = "~\/\.local\/bin\/keel grok-statusline"\n\n\[ui\.notifications\.title\]\nenabled = false\n$/)
  assert.ok(!existsSync(join(home, '.claude'))); assert.deepEqual(readdirSync(join(home, '.grok')), ['config.toml'])
  run('keel-setup', ['grok', '--remove'])
  assert.equal(JSON.parse(readFileSync(apps, 'utf8')).grok.on, false)
  put(apps, 'broken')
  assert.equal(run('keel-setup', ['grok', '--yes']).status, 1); assert.equal(readFileSync(apps, 'utf8'), 'broken')
  put(apps, '{"grok":{"on":true}}')
})

test("its doctor lines: the version, each project's trust, Keel on twice, a command that is gone", () => {
  const lines = () => spawnSync(process.execPath, [join(SCRIPTS, 'grok-setup.mjs'), 'doctor'], { env, encoding: 'utf8' }).stdout.trim().split('\n').map(l => l.split('\t'))
  answer({ ...good(), plugins: [{ name: 'keel', enabled: true }] })
  assert.deepEqual(lines().map(l => l.slice(0, 3).join(' ')), ['grok:command info 1', 'grok:trust:p info 1', 'grok:keel-twice warn 0', 'grok:statusline info 0', 'grok:title info 0'])
  answer({ projectTrusted: false })
  assert.deepEqual(lines().map(l => l.slice(0, 3).join(' ')), ['grok:command info 1', 'grok:trust:p info 0', 'grok:statusline info 0', 'grok:title info 0'])
  // Grok says "trusted" of a checkout with nothing to trust; its own list, then a scratch checkout, tell.
  const list = join(home, '.grok/trusted_folders.toml'), trust = () => lines().find(l => l[0] === 'grok:trust:p')![2]
  put(join(bin, 'grok-real'), readFileSync(join(bin, 'grok'), 'utf8'), 0o755)
  put(join(bin, 'grok'), `#!/bin/bash\n[ "$1" = inspect ] && [ -f AGENTS.md ] && { echo '{"projectTrusted":false}'; exit; }\nexec "${join(bin, 'grok-real')}" "$@"\n`, 0o755)
  answer(good())
  assert.equal(trust(), '0')
  put(list, `[folders."/other"]\ntrusted = true\n\n[folders."${realpathSync(main)}"]\ntrusted = true\ndecided_at = 1\n`)
  assert.equal(trust(), '1')
  put(list, `[folders."${realpathSync(main)}"]\ntrusted = false\n\n[folders."/other"]\ntrusted = true\n`)
  assert.equal(trust(), '0')
  rmSync(join(home, '.grok'), { recursive: true }); renameSync(join(bin, 'grok-real'), join(bin, 'grok'))
  const gone = spawnSync(process.execPath, [join(SCRIPTS, 'grok-setup.mjs'), 'doctor'], { env: { ...env, PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
  assert.match(gone.stdout, /^grok:command\twarn\t0\t.*not on this Mac/)
})

test('keel session start --app grok: the rules and the first message go in, no token or mark of another session does', () => {
  answer(good())
  put(join(wt, 'workflow/me/units/t-1/state.yaml'), `version: 2\nworktree_dir: "${wt}"\napp: grok\nunit:\n  identifier: T-1\n  name: "T"\n  url: null\nphases: []\n`)
  const r = run('claude-keel', ['/keel:create_plan for ./x:y', '--', '-r', 'id'])
  assert.equal(r.status, 0, r.stderr)
  const args = readFileSync(started, 'utf8').split('\0')
  assert.equal(args[0], '--rules')
  for (const f of ['keel-rules.md', 'keel-rules-ticket.md', 'grok.md']) assert.ok(args[1].includes(readFileSync(join(KEEL, 'rules', f), 'utf8').trim()), f)
  assert.deepEqual(args.slice(2, 5), ['-r', 'id', '/keel-create-plan for ./x:y'])
  const e = readFileSync(`${started}.env`, 'utf8')
  for (const k of ['CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'GROK_AGENT', 'LINEAR_API_KEY']) assert.ok(!new RegExp(`^${k}=`, 'm').test(e), k)
  assert.ok(existsSync(join(wt, '.grok/config.toml')) && existsSync(join(wt, '.grok/skills/keel-create-plan/SKILL.md')))
  rmSync(join(wt, 'workflow'), { recursive: true })
})

test('it starts nothing when Grok would leave something of Keel out, and says what', () => {
  const refused = (change: (x: ReturnType<typeof good>) => void, why: RegExp) => {
    const x = good(); change(x); answer(x); rmSync(started, { force: true })
    const r = run('keel-grok', ['hi'])
    assert.equal(r.status, 1, String(why)); assert.match(r.stderr, why); assert.ok(!existsSync(started), String(why))
  }
  refused(x => { x.projectTrusted = false }, /doesn't trust this project yet.*cd ".*\/main" && grok --trust/)
  refused(x => { x.plugins = [{ name: 'keel', enabled: true, path: '/x' }] }, /also load the Keel that Claude Code has on for every project/)
  refused(x => { x.skills.pop() }, /doesn't load Keel's skill keel-/)
  refused(x => { x.skills[0].source.path = '/home/x/SKILL.md' }, /it takes \/home\/x\/SKILL\.md/)
  refused(x => { x.hooks = x.hooks.filter(h => h.event !== 'pre_tool_use') }, /doesn't run Keel's hook for PreToolUse/)
  refused(x => { x.hooks[0].target = 'other' }, /doesn't run Keel's hook for/)
  refused(x => { x.permissions.sources = [] }, /doesn't read Keel's permission rules/)
  refused(x => { x.permissions.skipped = [{ rule: `${join(wt, '.grok/config.toml')}: Bash(x`, reason: 'bad' }] }, /leaves out one of Keel's permission rules/)
  put(seenFile, 'not json'); assert.match(run('keel-grok', []).stderr, /gave no JSON/)
  answer(good())
  assert.match(run('keel-grok', ['--rules', 'x']).stderr, /--rules is taken/)
  assert.match(run('keel-grok', [], wt, { KEEL_MASTER_LAUNCH: 'x' }).stderr, /master can't run in Grok Build yet/)
  assert.equal(inspectProblem(good(), wt, { ...wantedFiles([{ name: 'keel', root: KEEL }]) }), null)
})

test('keel start --app grok in a project Grok does not trust: refused before anything is made', () => {
  answer({ projectTrusted: false })
  const r = run('keel-start', ['Try grok', '--app', 'grok', '--no-launch'], main)
  assert.equal(r.status, 1, r.stdout); assert.match(r.stderr, /doesn't trust this project yet/)
  assert.ok(!existsSync(join(main, 'workflow'))); assert.equal(readdirSync(T).filter(f => /try-grok/i.test(f)).length, 0)
})
