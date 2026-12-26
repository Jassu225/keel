// Run: node --import tsx --test lib/plugin-sync.spec.ts
// keel setup sync: the planner (lib/plugin-sync-plan.ts), and `keel setup sync` end to end in a throwaway HOME
// with a stub `claude` (no Codex: KEEL_CODEX_BIN points nowhere).
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SCRIPTS_DIR } from './env.js'
import {
  type MacInput,
  type ProjectInput,
  installActions,
  listProblems,
  marketplaceActions,
  marketplaceArg,
  mayTry,
  mayTurnOn,
  nextAttempt,
  switchActions,
  userKeys,
  BACKOFF_FIRST_MS,
  BACKOFF_MAX_MS,
} from './plugin-sync-plan.js'

const manifests: Record<string, { dependencies?: string[] }> = {
  'keel@keel': {},
  'keel-browser@keel': { dependencies: ['keel'] },
  'keel-linear@keel': { dependencies: ['keel'] },
  'keel-grain@keel': { dependencies: ['keel'] },
  'ks-karmasuite@karmasuite': { dependencies: ['keel@keel'] },
  'ks-suite@karmasuite': { dependencies: ['keel@keel', 'keel-linear@keel', 'keel-grain@keel', 'ks-karmasuite'] },
  'other@karmasuite': {},
}

function mac(over: Partial<MacInput> & { installed?: string[]; files?: Record<string, Record<string, unknown>>; markets?: string[] } = {}): MacInput {
  const installed = new Set(over.installed ?? [])
  return {
    keelPlugins: new Set(['keel', 'keel-browser', 'keel-linear', 'keel-grain', 'keel-master']),
    manifest: (n, m) => manifests[`${n}@${m}`] ?? null,
    claude: {
      markets: new Set(over.markets ?? ['keel', 'karmasuite']),
      installedFor: (k) => installed.has(k),
      installedKeys: () => [...installed],
      enabled: (f) => over.files?.[f] ?? null,
    },
    codex: null,
    ...over,
  }
}
const proj = (list: string[], over: Partial<ProjectInput> = {}): ProjectInput => ({ id: 'p', roots: ['/r'], worktrees: [], list, markets: {}, keep: [], ...over })

test('marketplaceArg: git and github only; SSH gets an HTTPS retry', () => {
  assert.deepEqual(marketplaceArg({ source: 'github', repo: 'a/b' }), { arg: 'a/b', https: null })
  assert.deepEqual(marketplaceArg({ source: 'git', url: 'git@github.com:karmasuite/ks.git' }), { arg: 'git@github.com:karmasuite/ks.git', https: 'https://github.com/karmasuite/ks.git' })
  assert.deepEqual(marketplaceArg({ source: 'git', url: 'https://x.org/a.git' }), { arg: 'https://x.org/a.git', https: null })
  assert.equal(marketplaceArg({ source: 'directory', path: '/Users/x/clone' }), null)
  assert.equal(marketplaceArg({ source: 'git', url: '/local/path' }), null)
  assert.equal(marketplaceArg(null), null)
})

test('marketplaceActions: only unknown names, never re-pointed; no source → problem', () => {
  const m = mac({ markets: ['keel'] })
  const r = marketplaceActions(proj(['ks-karmasuite@karmasuite'], { markets: { karmasuite: { source: 'git', url: 'git@github.com:karmasuite/ks.git' } } }), m)
  assert.equal(r.actions.length, 1)
  assert.equal(r.problems.length, 0)
  assert.equal(marketplaceActions(proj(['ks-karmasuite@karmasuite']), m).problems.length, 1)
  assert.equal(marketplaceActions(proj(['keel-browser@keel']), m).actions.length, 0)
  // An empty list still installs keel@keel, so the keel marketplace is added where Claude Code lacks it.
  const empty = marketplaceActions(proj([]), mac({ markets: [] }))
  assert.deepEqual(empty.actions.map((a) => 'market' in a && a.market), ['keel'])
})

test('listProblems: keel and keel-master never count as missing dependencies; a bundle needs its tracked dependencies listed', () => {
  assert.deepEqual(listProblems(proj(['keel-browser@keel', 'ks-karmasuite@karmasuite']), mac()), [])
  const p = listProblems(proj(['ks-suite@karmasuite', 'keel-linear@keel', 'ks-karmasuite@karmasuite']), mac())
  assert.equal(p.length, 1)
  assert.match(p[0], /needs keel-grain/)
  assert.deepEqual(listProblems(proj(['ks-suite@karmasuite', 'keel-linear@keel', 'keel-grain@keel', 'ks-karmasuite@karmasuite']), mac()), [])
})

test('listProblems: scope re-checked here; a plugin missing from this Mac is a problem', () => {
  assert.match(listProblems(proj(['other@karmasuite']), mac())[0], /does not depend on keel/)
  assert.match(listProblems(proj(['keel-nope@keel']), mac())[0], /no plugin keel-nope/)
  assert.match(listProblems(proj(['keel@keel']), mac())[0], /always on/)
})

test('installActions: what Claude Code lacks for each checkout, keel included', () => {
  const plan = installActions(proj(['keel-browser@keel'], { roots: ['/a', '/b'] }), mac({ installed: ['keel@keel'] }))
  assert.deepEqual(plan.actions.map((a) => a.kind === 'install' && 'key' in a ? `${a.key} ${a.root}` : ''), ['keel-browser@keel /a', 'keel-browser@keel /b'])
})

test('installActions: Codex gets the listed plugins with a Codex form only, whatever their marketplace', () => {
  const m = mac({ claude: null, codex: { has: new Set(['keel@keel']), hasManifest: (k) => k !== 'keel-browser@keel', worktrees: [] } })
  const plan = installActions(proj(['keel-browser@keel', 'keel-linear@keel']), m)
  assert.deepEqual(plan.actions, [{ app: 'codex', kind: 'install', key: 'keel-linear@keel' }])
  const own = proj(['ks-karmasuite@karmasuite'])
  assert.deepEqual(installActions(own, m).actions, [{ app: 'codex', kind: 'install', key: 'ks-karmasuite@karmasuite' }])
  const without = installActions(own, mac({ claude: null, codex: { has: new Set(['keel@keel']), hasManifest: () => false, worktrees: [] } }))
  assert.deepEqual(without.actions, [])
  assert.match(without.notes[0], /has no Codex form/)
})

test('switchActions: listed on, a tracked unlisted plugin the file names off, outside plugins and masterPlugins untouched', () => {
  const file = '/r/.claude/settings.local.json'
  const m = mac({ installed: ['keel@keel', 'keel-browser@keel', 'keel-grain@keel'], files: { [file]: { 'keel@keel': true, 'keel-grain@keel': true, 'caveman@caveman': true, 'other@karmasuite': true, 'ks-karmasuite@karmasuite': true } } })
  const plan = switchActions(proj(['keel-browser@keel'], { keep: ['ks-karmasuite'] }), m)
  assert.deepEqual(plan.actions, [{ app: 'claude', kind: 'switch', file, set: { 'keel-browser@keel': true, 'keel-grain@keel': false } }])
  assert.deepEqual(plan.turnsOff, ['keel-grain@keel'])
})

test('switchActions: nothing when the files match; a worktree file only for the tracked plugins it names', () => {
  const root = '/r/.claude/settings.local.json'
  const wt = '/w/.claude/settings.local.json'
  const m = mac({ installed: ['keel@keel', 'keel-browser@keel'], files: { [root]: { 'keel@keel': true, 'keel-browser@keel': true }, [wt]: { 'keel-grain@keel': true, 'x@y': false } } })
  const plan = switchActions(proj(['keel-browser@keel'], { worktrees: ['/w'] }), m)
  assert.deepEqual(plan.actions, [{ app: 'claude', kind: 'switch', file: wt, set: { 'keel-grain@keel': false } }])
})

test('switchActions: Codex worktrees get the list, a plugin Codex lacks is not switched on', () => {
  const m = mac({ claude: null, codex: { has: new Set(['keel@keel', 'keel-browser@keel']), hasManifest: () => true, worktrees: [{ dir: '/w', enabled: { 'keel@keel': true, 'keel-grain@keel': true } }] } })
  const plan = switchActions(proj(['keel-browser@keel', 'keel-linear@keel']), m)
  assert.deepEqual(plan.actions, [{ app: 'codex', kind: 'switch', dir: '/w', set: { 'keel-grain@keel': false, 'keel-browser@keel': true } }])
  // Another marketplace's plugin follows the list the same way: on when listed, off when no longer.
  const codex = (enabled: Record<string, boolean>) => mac({ claude: null, codex: { has: new Set(['keel@keel', 'ks-karmasuite@karmasuite']), hasManifest: () => true, worktrees: [{ dir: '/w', enabled: { 'keel@keel': true, ...enabled } }] } })
  assert.deepEqual(switchActions(proj(['ks-karmasuite@karmasuite']), codex({})).actions, [{ app: 'codex', kind: 'switch', dir: '/w', set: { 'ks-karmasuite@karmasuite': true } }])
  assert.deepEqual(switchActions(proj([]), codex({ 'ks-karmasuite@karmasuite': true, 'theirs@else': true })).actions, [{ app: 'codex', kind: 'switch', dir: '/w', set: { 'ks-karmasuite@karmasuite': false } }])
})

test('attempts: a failure backs off doubling to 6 h; a new list starts over; one notice per list', () => {
  let a = nextAttempt(undefined, 's1', false, 0)
  assert.equal(a.nextTryAt, BACKOFF_FIRST_MS)
  assert.equal(mayTry(a, 's1', 1), false)
  assert.equal(mayTry(a, 's2', 1), true)
  for (let i = 0; i < 10; i++) a = nextAttempt(a, 's1', false, 0)
  assert.equal(a.nextTryAt, BACKOFF_MAX_MS)
  a.noticed = 's1'
  assert.equal(nextAttempt(a, 's1', false, 0).noticed, 's1')
  assert.equal(nextAttempt(a, 's2', false, 0).noticed, undefined)
  assert.equal(nextAttempt(a, 's1', true, 5).nextTryAt, 0)
})

test('a leftover keel-board on a list is as if not listed: no issue, never installed, switched off where on', () => {
  const file = '/r/.claude/settings.local.json'
  // The marketplace here has no keel-board; keel-linear's copy is an older one that still depends on it.
  const m = mac({
    installed: ['keel@keel', 'keel-linear@keel', 'keel-board@keel'],
    files: { [file]: { 'keel@keel': true, 'keel-linear@keel': true, 'keel-board@keel': true } },
    keelPlugins: new Set(['keel', 'keel-linear']),
    manifest: (n) => (n === 'keel' ? {} : n === 'keel-linear' ? { dependencies: ['keel', 'keel-board'] } : null),
  })
  const p = proj(['keel-board@keel', 'keel-linear@keel'])
  assert.deepEqual(listProblems(p, m), [])
  assert.deepEqual(installActions(p, m).actions, [])
  assert.deepEqual(switchActions(p, m).actions, [{ app: 'claude', kind: 'switch', file, set: { 'keel-board@keel': false } }])
  assert.deepEqual(switchActions(p, m).turnsOff, ['keel-board@keel'])
  assert.deepEqual(userKeys([p], m).keys, ['keel@keel', 'keel-linear@keel'])
  // Claude Code would switch it on with the older copy, so it is among what the install switches back.
  assert.ok(mayTurnOn('keel-linear@keel', m).includes('keel-board@keel'))
  assert.deepEqual(installActions(p, mac({ keelPlugins: new Set(['keel', 'keel-linear']), manifest: (n) => ({ dependencies: n === 'keel' ? [] : ['keel'] }) })).actions.map((a) => a.kind === 'install' && a.key), ['keel@keel', 'keel-linear@keel'])
  // Codex: nothing of it installed or switched on.
  const codex = mac({ claude: null, codex: { has: new Set(['keel@keel']), hasManifest: () => true, worktrees: [{ dir: '/w', enabled: {} }] } })
  assert.deepEqual(installActions(proj(['keel-board@keel']), codex).actions, [])
  assert.deepEqual(switchActions(proj(['keel-board@keel']), codex).actions, [{ app: 'codex', kind: 'switch', dir: '/w', set: { 'keel@keel': true } }])
})

// ── end to end ──


test('a leftover keel-board stays on while the keel Claude Code loads has no board in it', () => {
  const root = '/r/.claude/settings.local.json'
  const wt = '/w/.claude/settings.local.json'
  const on = { 'keel@keel': true, 'keel-board@keel': true }
  const p = proj(['keel-board@keel'], { worktrees: ['/w'] })
  const run = (apart: string[]) => {
    const m = mac({ installed: ['keel@keel', 'keel-board@keel'], files: { [root]: on, [wt]: on } })
    m.claude!.boardApart = (d) => apart.includes(d)
    return switchActions(p, m)
  }
  for (const apart of [['/r'], ['/w'], ['/r', '/w']]) assert.deepEqual([run(apart).actions, run(apart).turnsOff], [[], []], apart.join())
  assert.deepEqual(run([]).turnsOff, ['keel-board@keel'])
  assert.equal(run([]).actions.length, 2)
})
const tmp = (): string => realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-psync-')))
const put = (p: string, v: unknown) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v, null, 2)) }
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'))

function world(list: string[] | null, enabled: Record<string, boolean>) {
  const home = tmp()
  const root = join(home, 'proj')
  mkdirSync(root, { recursive: true })
  spawnSync('git', ['init', '-q', root])
  const market = join(home, 'market')
  put(join(market, '.claude-plugin/marketplace.json'), { name: 'keel', plugins: ['keel', 'keel-browser', 'keel-grain'].map((n) => ({ name: n, source: `./plugins/${n}` })) })
  for (const n of ['keel', 'keel-browser', 'keel-grain']) put(join(market, 'plugins', n, '.claude-plugin/plugin.json'), { name: n, version: '1.0.0', dependencies: n === 'keel' ? [] : ['keel'] })
  put(join(home, '.claude/plugins/known_marketplaces.json'), { keel: { source: { source: 'git', url: 'https://github.com/Jassu225/keel.git' }, installLocation: market } })
  put(join(home, '.claude/plugins/installed_plugins.json'), { version: 2, plugins: Object.fromEntries(Object.keys(enabled).map((k) => [k, [{ scope: 'local', projectPath: root, version: '1.0.0' }]])) })
  put(join(root, '.claude/settings.local.json'), { env: { KEEP: '1' }, enabledPlugins: enabled })
  put(join(home, '.keel/config/projects.json'), { v: 1, projects: { p1: { id: 'p1', name: 'proj', roots: ['~/proj'], remotes: [], board: false, backup: false, ...(list ? { settings: { keelPlugins: list } } : {}) } } })
  // A stub `claude`: logs its arguments; `plugin install <key> --scope local` records the install and switches it on, as Claude Code does.
  const log = join(home, 'claude.log')
  const stub = join(home, 'bin/claude')
  put(stub, `#!/bin/bash
echo "$PWD :: $*" >> "${log}"
if [ "$1 $2" = "plugin install" ]; then
  node -e '
    const fs = require("fs"); const [ip, key, cwd] = process.argv.slice(1)
    const j = JSON.parse(fs.readFileSync(ip, "utf8")); (j.plugins[key] ??= []).push({ scope: "local", projectPath: cwd, version: "1.0.0" })
    fs.writeFileSync(ip, JSON.stringify(j))
    const sf = cwd + "/.claude/settings.local.json"; const s = JSON.parse(fs.readFileSync(sf, "utf8")); s.enabledPlugins[key] = true; fs.writeFileSync(sf, JSON.stringify(s))
  ' "${home}/.claude/plugins/installed_plugins.json" "$3" "$PWD"
fi
`)
  chmodSync(stub, 0o755)
  const env = { ...process.env, HOME: home, KEEL_CONFIG_DIR: join(home, '.keel/config'), CLAUDE_CONFIG_DIR: join(home, '.claude'), KEEL_CLAUDE_BIN: stub, KEEL_CODEX_BIN: join(home, 'no-codex') }
  const sync = (...a: string[]) => spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['sync', '--json', ...a], { encoding: 'utf8', env, cwd: root })
  const status = () => spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['sync', '--status', '--json'], { encoding: 'utf8', env, cwd: root })
  return { home, root, log, sync, status }
}

test('e2e: no list → nothing done, nothing applied', () => {
  const w = world(null, { 'keel@keel': true })
  const r = w.sync()
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout).projects, [])
  assert.equal(existsSync(w.log), false)
})

test('e2e: installs what is missing, switches the rest, writes keelPluginsApplied; a second run does nothing', () => {
  const w = world(['keel-browser@keel'], { 'keel@keel': true, 'keel-grain@keel': true })
  const r = w.sync()
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const out = JSON.parse(r.stdout).projects[0]
  assert.equal(out.state, 'applied')
  assert.deepEqual(out.turnedOff, ['keel-grain@keel'])
  assert.match(readFileSync(w.log, 'utf8'), /plugin install keel-browser@keel --scope local/)
  const s = read(join(w.root, '.claude/settings.local.json'))
  assert.deepEqual(s.enabledPlugins, { 'keel@keel': true, 'keel-grain@keel': false, 'keel-browser@keel': true })
  assert.deepEqual(s.env, { KEEP: '1' }, 'the rest of the file untouched')
  assert.deepEqual(read(join(w.home, '.keel/config/projects.json')).projects.p1.keelPluginsApplied, ['keel-browser@keel'])
  const again = w.sync('--if-changed')
  assert.equal(again.status, 0)
  assert.deepEqual(JSON.parse(again.stdout).projects, [])
})

test('e2e: a leftover keel-board is left on until Claude Code has a keel with the board in it', () => {
  const w = world(['keel-board@keel'], { 'keel@keel': true, 'keel-board@keel': true })
  const file = join(w.home, '.claude/plugins/installed_plugins.json')
  const keel = join(w.home, 'cache/keel')
  mkdirSync(keel, { recursive: true })
  const records = read(file)
  records.plugins['keel@keel'][0].installPath = keel
  put(file, records)
  const board = () => read(join(w.root, '.claude/settings.local.json')).enabledPlugins['keel-board@keel']
  const first = JSON.parse(w.sync().stdout).projects[0]
  assert.deepEqual([first.state, first.turnedOff, board()], ['unchanged', [], true])
  put(join(keel, 'board/bin/keel-board'), '#!/bin/bash\n')
  assert.deepEqual([JSON.parse(w.sync().stdout).projects[0].turnedOff, board()], [['keel-board@keel'], false])
})

test('e2e: a leftover keel-board is switched off, the list applied as it is shared, and nothing runs again for it', () => {
  const w = world(['keel-board@keel', 'keel-grain@keel'], { 'keel@keel': true, 'keel-board@keel': true })
  const r = w.sync()
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const out = JSON.parse(r.stdout).projects[0]
  assert.deepEqual([out.state, out.turnedOff, out.problems], ['applied', ['keel-board@keel'], []])
  assert.doesNotMatch(readFileSync(w.log, 'utf8'), /keel-board|uninstall/)
  assert.deepEqual(read(join(w.root, '.claude/settings.local.json')).enabledPlugins, { 'keel@keel': true, 'keel-board@keel': false, 'keel-grain@keel': true })
  const entry = read(join(w.home, '.keel/config/projects.json')).projects.p1
  assert.deepEqual(entry.settings.keelPlugins, ['keel-board@keel', 'keel-grain@keel'], 'the shared list keeps it')
  assert.deepEqual(entry.keelPluginsApplied, ['keel-board@keel', 'keel-grain@keel'])
  assert.deepEqual(JSON.parse(w.sync('--if-changed').stdout).projects, [], 'not due again')
  assert.equal(JSON.parse(w.sync().stdout).projects[0].state, 'unchanged')
  const s = JSON.parse(w.status().stdout).projects[0]
  assert.deepEqual([s.applied, s.plugins.map((x: { key: string }) => x.key)], [true, ['keel@keel', 'keel-grain@keel']])
})

test('e2e: an install that fails stops before any switch, keeps the applied list, backs off with --auto', () => {
  const w = world(['keel-browser@keel', 'keel-grain@keel'], { 'keel@keel': true })
  put(join(w.home, 'bin/claude'), '#!/bin/bash\necho "$*" >> ' + w.log + '\necho "boom" >&2; exit 1\n')
  const r = w.sync('--auto')
  assert.equal(r.status, 1)
  const out = JSON.parse(r.stdout).projects[0]
  assert.equal(out.state, 'failed')
  assert.equal(out.notice, true)
  assert.deepEqual(read(join(w.root, '.claude/settings.local.json')).enabledPlugins, { 'keel@keel': true })
  assert.equal(read(join(w.home, '.keel/config/projects.json')).projects.p1.keelPluginsApplied, undefined)
  const later = w.sync('--auto')
  assert.equal(JSON.parse(later.stdout).projects[0].state, 'waiting')
})

test('e2e: busy while another run holds update.lock (a live pid)', () => {
  const w = world(['keel-browser@keel'], { 'keel@keel': true })
  const lock = join(w.home, '.keel/config/update.lock')
  mkdirSync(lock)
  writeFileSync(join(lock, 'pid'), `${process.pid}\n`)
  const r = w.sync()
  assert.equal(r.status, 3)
  assert.equal(JSON.parse(r.stdout).state, 'busy')
  const under = spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['sync', '--json'], { encoding: 'utf8', cwd: w.root, env: { ...process.env, HOME: w.home, KEEL_CONFIG_DIR: join(w.home, '.keel/config'), CLAUDE_CONFIG_DIR: join(w.home, '.claude'), KEEL_CLAUDE_BIN: join(w.home, 'bin/claude'), KEEL_CODEX_BIN: '/nonexistent', KEEL_UPDATE_LOCK_PID: String(process.pid) } })
  assert.equal(under.status, 0, under.stderr)
})

test('e2e: an install that fails after another went through puts back what that one switched on', () => {
  const w = world(['keel-browser@keel', 'keel-grain@keel'], { 'keel@keel': true })
  const real = readFileSync(join(w.home, 'bin/claude'), 'utf8')
  // keel-grain refuses to install; keel-browser goes through (and switches itself on, as Claude Code does).
  put(join(w.home, 'bin/claude'), real.replace('#!/bin/bash\n', '#!/bin/bash\n[ "$3" = keel-grain@keel ] && { echo "nope" >&2; exit 1; }\n'))
  const r = w.sync()
  assert.equal(r.status, 1)
  assert.equal(JSON.parse(r.stdout).projects[0].state, 'failed')
  assert.match(readFileSync(w.log, 'utf8'), /install keel-browser@keel/)
  assert.deepEqual(read(join(w.root, '.claude/settings.local.json')).enabledPlugins, { 'keel@keel': true }, 'keel-browser switched back')
})

test('e2e: a plugin newer than this Mac\'s marketplace copy: one refresh, then installed', () => {
  const w = world(['keel-new@keel'], { 'keel@keel': true })
  const market = join(w.home, 'market')
  const real = readFileSync(join(w.home, 'bin/claude'), 'utf8')
  // The refresh brings keel-new into the copy.
  put(join(w.home, 'bin/claude'), real.replace('#!/bin/bash\n', `#!/bin/bash\nif [ "$1 $2 $3" = "plugin marketplace update" ]; then
  node -e 'const fs=require("fs");const f=process.argv[1];const j=JSON.parse(fs.readFileSync(f,"utf8"));j.plugins.push({name:"keel-new",source:"./plugins/keel-new"});fs.writeFileSync(f,JSON.stringify(j))' "${market}/.claude-plugin/marketplace.json"
  mkdir -p "${market}/plugins/keel-new/.claude-plugin"; echo '{"name":"keel-new","dependencies":["keel"]}' > "${market}/plugins/keel-new/.claude-plugin/plugin.json"
fi\n`))
  const r = w.sync()
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(readFileSync(w.log, 'utf8'), /plugin marketplace update keel[\s\S]*plugin install keel-new@keel/)
  assert.deepEqual(read(join(w.home, '.keel/config/projects.json')).projects.p1.keelPluginsApplied, ['keel-new@keel'])
})

test('e2e: another Mac\'s project (no checkout here) is skipped, not failed', () => {
  const w = world(['keel-browser@keel'], { 'keel@keel': true })
  const f = join(w.home, '.keel/config/projects.json')
  const reg = read(f)
  reg.projects.p1.roots = ['~/not-here']
  writeFileSync(f, JSON.stringify(reg))
  const r = w.sync()
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout).projects, [])
})

test('e2e: --status says what is here and changes nothing, before the first sync and after a failed one', () => {
  const w = world(['keel-browser@keel', 'keel-grain@keel'], { 'keel@keel': true, 'keel-grain@keel': false })
  const before = readFileSync(join(w.home, '.keel/config/projects.json'), 'utf8')
  const states = () => {
    const r = w.status()
    assert.equal(r.status, 0, r.stderr)
    const s = JSON.parse(r.stdout)
    assert.deepEqual(s.apps, ['claude'])
    return Object.fromEntries(s.projects[0].plugins.map((p: { key: string; claude: { state: string } }) => [p.key, p.claude.state]))
  }
  assert.deepEqual(states(), { 'keel@keel': 'ok', 'keel-browser@keel': 'pending', 'keel-grain@keel': 'pending' })
  assert.equal(readFileSync(join(w.home, '.keel/config/projects.json'), 'utf8'), before)
  assert.equal(existsSync(w.log), false, 'claude was not run')
  put(join(w.home, 'bin/claude'), '#!/bin/bash\necho "boom" >&2; exit 1\n')
  w.sync()
  assert.deepEqual(states(), { 'keel@keel': 'ok', 'keel-browser@keel': 'failed', 'keel-grain@keel': 'off' })
})
