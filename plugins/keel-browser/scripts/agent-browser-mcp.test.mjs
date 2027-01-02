// The launcher's install, refresh and prune of agent-browser, with a stub `npm` and a fake HOME:
// no network, no Keychain, no real browser. Run it: node --test plugins/keel-browser/scripts/agent-browser-mcp.test.mjs
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const LAUNCHER = join(HERE, 'agent-browser-mcp')
const KEEL = join(HERE, '../../keel')

const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-ab-')))
after(() => rmSync(T, { recursive: true, force: true }))
const home = join(T, 'home'), bin = join(T, 'bin'), checkout = join(T, 'checkout')
const base = join(home, '.keel/plugins/keel-browser/data/agent-browser')
const npmLog = join(T, 'npm.log')
const exe = (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); chmodSync(p, 0o755) }

// keel root keel → this repository's keel plugin (for keel-home.sh).
exe(join(home, '.local/bin/keel'), `#!/bin/bash\n[ "$1 $2" = "root keel" ] && echo "${KEEL}"\n`)
// npm install --prefix <dir> agent-browser@<spec>: STUB_LATEST stands for `latest`. npm view: STUB_LATEST.
exe(join(bin, 'npm'), `#!/bin/bash
echo "npm $*" >>"${npmLog}"
if [ "$1" = view ]; then echo "$STUB_LATEST"; exit 0; fi
[ -n "$STUB_NPM_FAIL" ] && exit 1
prefix=""; spec=""
while [ $# -gt 0 ]; do case "$1" in (--prefix) prefix="$2"; shift ;; (agent-browser@*) spec="\${1#agent-browser@}" ;; esac; shift; done
v="$spec"; [ "$v" = latest ] && v="$STUB_LATEST"
mkdir -p "$prefix/node_modules/agent-browser" "$prefix/node_modules/.bin"
echo "{\\"version\\":\\"$v\\"}" >"$prefix/node_modules/agent-browser/package.json"
printf '#!/bin/bash\\necho "ran %s $*"\\n' "$v" >"$prefix/node_modules/.bin/agent-browser"
chmod +x "$prefix/node_modules/.bin/agent-browser"
`)
mkdirSync(checkout, { recursive: true })

const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, AGENT_BROWSER_ENCRYPTION_KEY: 'a'.repeat(64), STUB_LATEST: '1.0.0' }
for (const k of ['KEEL_AGENT_BROWSER_VERSION', 'KEEL_HOME', 'KEEL_ROOT_KEEL']) delete env[k]
const start = (extra = {}) => spawnSync('/bin/bash', [LAUNCHER], { env: { ...env, ...extra }, cwd: checkout, encoding: 'utf8', timeout: 60_000 })
const versions = () => (existsSync(base) ? readdirSync(base).filter(f => /^\d/.test(f)).sort() : [])
const checked = () => (existsSync(join(base, '.checked')) ? readFileSync(join(base, '.checked'), 'utf8').trim() : null)
const installs = () => (existsSync(npmLog) ? readFileSync(npmLog, 'utf8').split('\n').filter(l => l.startsWith('npm install')).length : 0)
const age = (p, days) => { const t = new Date(Date.now() - days * 86_400_000); utimesSync(p, t, t) }
const stale = () => age(join(base, '.checked'), 1) // past the 6-hour gate
async function until(check, what) {
  for (let i = 0; i < 100; i++) { if (check()) return; await new Promise(r => setTimeout(r, 100)) }
  assert.fail(`timed out: ${what}`)
}

test('the first start installs the newest release once and runs it', () => {
  const r = start()
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^ran 1\.0\.0 mcp --tools core,debug,state,tabs$/m)
  assert.deepEqual(versions(), ['1.0.0'])
  assert.equal(checked(), '1.0.0')
  assert.ok(existsSync(join(base, '1.0.0/.used')), 'a start marks the copy as used')
})

test('a second start reuses the copy: no npm call, no wait', () => {
  const before = readFileSync(npmLog, 'utf8')
  const r = start()
  assert.match(r.stdout, /ran 1\.0\.0/)
  assert.equal(readFileSync(npmLog, 'utf8'), before)
})

test('a refresh installs what the registry says is latest, and the next start runs it', async () => {
  stale()
  const r = start({ STUB_LATEST: '1.1.0' })
  assert.match(r.stdout, /ran 1\.0\.0/, 'this start does not wait for it')
  await until(() => checked() === '1.1.0' && versions().includes('1.1.0'), 'the refresh installed 1.1.0')
  assert.match(start({ STUB_LATEST: '1.1.0' }).stdout, /ran 1\.1\.0/)
})

test('a lower latest (a release pulled back) wins over a higher folder, and is not fetched again', async () => {
  // A higher copy is there (an earlier release, or a pin once): it must not win.
  stale()
  start({ STUB_LATEST: '1.0.0' })
  await until(() => checked() === '1.0.0', 'the registry version recorded')
  assert.ok(versions().includes('1.1.0'), 'the higher copy is kept: it was used a moment ago')
  const r = start({ STUB_LATEST: '1.0.0' })
  assert.match(r.stdout, /ran 1\.0\.0/)
  const n = installs()
  stale()
  start({ STUB_LATEST: '1.0.0' })
  await until(() => statSync(join(base, '.checked')).mtimeMs > Date.now() - 20_000 && checked() === '1.0.0', 'the refresh ran')
  await new Promise(r => setTimeout(r, 500))
  assert.equal(installs(), n, 'the folder exists: nothing downloaded')
})

test('a prune keeps a copy a session may be running, deletes one not started for 14 days, never the registry version', async () => {
  for (const v of ['0.5.0', '0.6.0']) { exeVersion(v) }
  age(join(base, '0.5.0/.used'), 20) // not started for 20 days
  age(join(base, '0.6.0/.used'), 3) // a session started 3 days ago may still run it
  age(join(base, '1.1.0/.used'), 30) // old, and not the registry's version either
  stale()
  start({ STUB_LATEST: '1.0.0' })
  await until(() => !versions().includes('0.5.0'), 'the old copy was pruned')
  assert.deepEqual(versions(), ['0.6.0', '1.0.0'])
  // The copy that runs is the registry's, even when it has not been started for a long time.
  age(join(base, '1.0.0/.used'), 40)
  stale()
  start({ STUB_LATEST: '1.0.0' })
  await new Promise(r => setTimeout(r, 1000))
  assert.ok(versions().includes('1.0.0'))
})
function exeVersion(v) {
  exe(join(base, v, 'node_modules/.bin/agent-browser'), `#!/bin/bash\necho "ran ${v} $*"\n`)
  mkdirSync(join(base, v, 'node_modules/agent-browser'), { recursive: true })
  writeFileSync(join(base, v, 'node_modules/agent-browser/package.json'), JSON.stringify({ version: v }))
  writeFileSync(join(base, v, '.used'), '')
}

test('a staging folder left by a killed install is swept when the next install starts; a fresh one is kept', () => {
  const old = join(base, '.staging.OLD123'), fresh = join(base, '.staging.NEW123')
  for (const d of [old, fresh]) mkdirSync(join(d, 'node_modules'), { recursive: true })
  age(old, 1)
  const r = start({ KEEL_AGENT_BROWSER_VERSION: '2.0.0', STUB_LATEST: '2.0.0' }) // a pin that isn't there: installs it
  assert.match(r.stdout, /ran 2\.0\.0/, r.stderr)
  assert.ok(!existsSync(old), 'the old staging folder is gone')
  assert.ok(existsSync(fresh), 'a recent one may be another start\'s install')
  rmSync(fresh, { recursive: true })
})

test('a pin runs that version and starts no refresh or prune', async () => {
  age(join(base, '0.6.0/.used'), 30)
  const before = installs()
  const r = start({ KEEL_AGENT_BROWSER_VERSION: '2.0.0' })
  assert.match(r.stdout, /ran 2\.0\.0/)
  await new Promise(r => setTimeout(r, 500))
  assert.equal(installs(), before)
  assert.ok(versions().includes('0.6.0'), 'no prune under a pin')
})

test('the same version installed twice at once ends as one clean folder', async () => {
  rmSync(base, { recursive: true, force: true })
  const runs = await Promise.all([1, 2, 3].map(() => new Promise(done => {
    const p = spawn('/bin/bash', [LAUNCHER], { env: { ...env, STUB_LATEST: '3.0.0', KEEL_AGENT_BROWSER_VERSION: '3.0.0' }, cwd: checkout })
    let stdout = '', stderr = ''
    p.stdout.on('data', d => { stdout += d }); p.stderr.on('data', d => { stderr += d })
    p.on('close', () => done({ stdout, stderr }))
  })))
  for (const r of runs) assert.match(r.stdout, /ran 3\.0\.0/, r.stderr)
  assert.deepEqual(versions(), ['3.0.0'])
  assert.deepEqual(readdirSync(join(base, '3.0.0')).sort(), ['.used', 'node_modules'])
})

test('an install that fails leaves nothing behind and falls back to npx', () => {
  rmSync(base, { recursive: true, force: true })
  exe(join(bin, 'npx'), '#!/bin/bash\necho "npx $*"\n')
  const r = start({ STUB_NPM_FAIL: '1' })
  assert.match(r.stdout, /^npx -y agent-browser@latest mcp/m)
  assert.deepEqual(versions(), [])
  assert.deepEqual(existsSync(base) ? readdirSync(base).filter(f => f.startsWith('.staging')) : [], [])
})

test("a home folder with an apostrophe in its name (O'Brien) does not break the install", () => {
  const odd = join(T, "o'brien")
  exe(join(odd, '.local/bin/keel'), `#!/bin/bash\n[ "$1 $2" = "root keel" ] && echo "${KEEL}"\n`)
  const r = start({ HOME: odd, STUB_LATEST: '2.0.0' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^ran 2\.0\.0 mcp --tools core,debug,state,tabs$/m, r.stdout + r.stderr)
  assert.ok(existsSync(join(odd, '.keel/plugins/keel-browser/data/agent-browser/2.0.0/node_modules/.bin/agent-browser')), 'installed under that home')
})

// ── the test profile chosen for a project (`keel project browser`) ───────────
const showEnv = '#!/bin/bash\nfor k in PROFILE EXECUTABLE_PATH NAMESPACE RESTORE STATE; do n="AGENT_BROWSER_$k"; echo "$k=${!n-<unset>}"; done\n'
const seen = r => Object.fromEntries(r.stdout.split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
const project = join(T, 'project'), worktree = join(T, 'project-wt'), STARTER = join(HERE, 'test-profile-browser')
mkdirSync(project)
for (const a of [['init', '-q', '-b', 'main'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x'], ['worktree', 'add', '-q', worktree]]) spawnSync('git', ['-C', project, ...a])
function profileHome(chosen, app = 'Microsoft Edge') {
  const h = mkdtempSync(join(T, 'profile-')), dir = join(h, '.keel/plugins/keel-browser/data/profiles/work')
  exe(join(h, '.local/bin/keel'), `#!/bin/bash\n[ "$1 $2" = "root keel" ] && echo "${KEEL}"\n`)
  exe(join(h, '.keel/plugins/keel-browser/data/agent-browser/9.0.0/node_modules/.bin/agent-browser'), showEnv)
  exe(join(h, 'apps/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'), '#!/bin/bash\necho "edge $*"\n[ -n "$STAY" ] && sleep 20\nexit 0\n')
  mkdirSync(join(dir, 'data'), { recursive: true })
  writeFileSync(join(dir, 'browser'), `${app}\n`)
  mkdirSync(join(h, '.keel/config'), { recursive: true })
  const overrides = chosen ? { 'plugins.keel-browser.testProfile': chosen } : {}
  writeFileSync(join(h, '.keel/config/projects.json'), JSON.stringify({ v: 1, projects: { p: { id: 'p', name: 'p', remotes: [], roots: [project], overrides } } }))
  return { HOME: h, KEEL_APPS_DIR: join(h, 'apps'), KEEL_AGENT_BROWSER_VERSION: '9.0.0', dir }
}
const startIn = (cwd, { dir: _dir, ...extra }) => spawnSync('/bin/bash', [LAUNCHER], { env: { ...env, ...extra }, cwd, encoding: 'utf8', timeout: 60_000 })

test('a chosen test profile: its folder, its own browser, nothing saved beside it, in the worktrees too', () => {
  const extra = { ...profileHome('work'), AGENT_BROWSER_STATE: '/x' }
  for (const cwd of [project, worktree]) {
    const r = startIn(cwd, extra), got = seen(r)
    assert.equal(got.PROFILE, join(extra.dir, 'data'), r.stderr)
    assert.equal(got.EXECUTABLE_PATH, STARTER)
    assert.match(got.NAMESPACE, /^ks-[0-9a-f]{7}$/)
    assert.equal(got.RESTORE, '<unset>')
    assert.equal(got.STATE, '<unset>')
  }
})

test('no choice, whatever the environment says: a clean browser with its saved sign-in', () => {
  const got = seen(startIn(project, { ...profileHome(null), AGENT_BROWSER_PROFILE: 'Default', AGENT_BROWSER_EXECUTABLE_PATH: '/x' }))
  assert.deepEqual([got.PROFILE, got.EXECUTABLE_PATH, got.NAMESPACE, got.RESTORE], ['<unset>', '<unset>', 'ks-browser', 'keel'])
})

test('a profile that is gone, a path, or a browser that is not installed: a clean browser, and it says so', () => {
  for (const h of [profileHome('gone'), profileHome('../profiles/work'), profileHome('work', 'Vivaldi')]) {
    const r = startIn(project, h), got = seen(r)
    assert.equal(got.PROFILE, '<unset>')
    assert.equal(got.RESTORE, 'keel')
    assert.match(r.stderr, /keel project browser/)
  }
})

test('the starter runs the browser of the profile, and refuses a second one on a profile in use', () => {
  const { dir, ...extra } = profileHome('work'), arg = `--user-data-dir=${join(dir, 'data')}`
  const run = () => spawnSync(STARTER, ['--x', arg], { env: { ...env, ...extra }, encoding: 'utf8' })
  assert.equal(run().stdout, `edge --x ${arg}\n`)
  const first = spawn(STARTER, [arg], { env: { ...env, ...extra, STAY: '1' }, stdio: 'ignore' })
  try {
    symlinkSync(`my-host.local-${first.pid}`, join(dir, 'data/SingletonLock'))
    spawnSync('sleep', ['0.5'])
    const second = run()
    assert.equal(second.status, 3, second.stdout)
    assert.match(second.stderr, /"work" is in use/)
  } finally {
    first.kill()
  }
  rmSync(join(dir, 'data/SingletonLock'))
  if (spawnSync('ps', ['-p', String(process.pid)]).status !== 0) return // a sandbox without `ps` can't tell whose number it is
  symlinkSync(`my-host.local-${process.pid}`, join(dir, 'data/SingletonLock')) // left by a crash, its number reused
  assert.equal(run().status, 0)
})
