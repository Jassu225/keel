// Run: node --import tsx --test lib/session-env.spec.ts
// What a session Keel starts must not inherit (lib/session-env.sh): Keel's tokens and a Codex proxy
// left over from the session that started it; and where it is applied: the Ghostty window
// (lib/terminal.sh), keel-claude and keel-codex (a stand-in app records its environment), and
// loadEnv's names (lib/env.ts envWithoutLoaded). Real scripts under /bin/bash, fake token values.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { SCRIPTS_DIR } from './env.js'

const LIB = join(SCRIPTS_DIR, 'lib', 'session-env.sh')
const BASE = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-session-env-')))
after(() => rmSync(BASE, { recursive: true, force: true }))

const FAKE_TOKENS = {
  SLACK_TOKEN: 'fake-slack',
  LINEAR_API_KEY: 'fake-linear',
  GRAIN_API_TOKEN: 'fake-grain',
  GCS_PRIVATE_KEY: 'fake-key',
  GCS_CREDENTIALS: '/fake/key.json',
  POCKETBASE_ADMIN_PASSWORD: 'fake-pb',
  FIRESTORE_CREDENTIALS: '/fake/fs.json',
}
const CODEX_SSH = `CODEX_PROXY_GIT_SSH_COMMAND=1 ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:50886 %h %p'`
/** The family Codex sets for the commands it runs, HTTP on 50885 and SOCKS on 50886. */
const CODEX_PROXY = {
  all_proxy: 'socks5h://127.0.0.1:50886',
  ALL_PROXY: 'socks5h://127.0.0.1:50886',
  http_proxy: 'http://127.0.0.1:50885',
  HTTPS_PROXY: 'http://127.0.0.1:50885',
  npm_config_proxy: 'http://127.0.0.1:50885',
  YARN_HTTPS_PROXY: 'http://localhost:50885',
  PIP_PROXY: 'http://127.0.0.1:50885',
  NODE_USE_ENV_PROXY: '1',
  ELECTRON_GET_USE_PROXY: '1',
  GIT_SSH_COMMAND: CODEX_SSH,
}

/** Run a bash snippet with the library sourced, in exactly `env`; the sorted names it leaves, or the snippet's own output. */
function bash(env: Record<string, string>, snippet: string): string {
  const r = spawnSync('/bin/bash', ['-c', `. "${LIB}"; ${snippet}`], { env: { PATH: process.env.PATH ?? '', HOME: BASE, ...env }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
}
const names = (env: Record<string, string>, ...args: string[]): string[] =>
  bash(env, `kse_unset_args ${args.join(' ')}; printf '%s\\n' "\${KSE_UNSET[@]}"`)
    .split('\n')
    .filter((l) => l && l !== '-u')
    .sort()

test('every secret key of the key list, the gcs keys and keel-board secrets are named; plain keys and others stay', () => {
  // GCP_*, PB_*, DB_PROVIDER and GOOGLE_APPLICATION_CREDENTIALS may be a person's own: only the FIRESTORE_/FIREBASE_/POCKETBASE_ prefixes go.
  const env = { ...FAKE_TOKENS, KEEL_PROJECT_ROOT_PATH: '/x', GRAIN_STORAGE_DIR: '/g', DB_PROVIDER: 'firestore', GCP_PROJECT: 'p', PB_URL: 'u', FIREBASE_PROJECT_ID: 'f', GOOGLE_APPLICATION_CREDENTIALS: '/a', EDITOR: 'vi', SLACK_TOKEN_NOTE: 'x' }
  assert.deepEqual(names(env), [
    'FIREBASE_PROJECT_ID', 'FIRESTORE_CREDENTIALS', 'GCS_CREDENTIALS', 'GCS_PRIVATE_KEY',
    'GRAIN_API_TOKEN', 'LINEAR_API_KEY', 'POCKETBASE_ADMIN_PASSWORD', 'SLACK_TOKEN',
  ])
  assert.deepEqual(names(env, '--no-secrets'), [])
})

test('the key list drives the secrets: a secret key added there is cleaned without a code change', () => {
  const keys = join(BASE, 'keys.txt')
  writeFileSync(keys, '# x\nfoo FOO_SECRET secret d\nfoo FOO_PLAIN plain d\nslack SLACK_TOKEN plain d\n')
  assert.deepEqual(names({ KSE_KEYS_FILE: keys, FOO_SECRET: 'a', FOO_PLAIN: 'b', SLACK_TOKEN: 'c' }), ['FOO_SECRET'])
})

test("Codex's proxy goes: its ports from GIT_SSH_COMMAND, every variable that points at them, the two switches", () => {
  const env = { ...CODEX_PROXY, REAL_PROXY: 'http://127.0.0.1:3128', corp_proxy: 'http://proxy.corp:8080', FTP_PROXY: 'http://127.0.0.1:508851', NO_PROXY: 'localhost,127.0.0.1' }
  assert.deepEqual(names(env), [
    'ALL_PROXY', 'ELECTRON_GET_USE_PROXY', 'GIT_SSH_COMMAND', 'HTTPS_PROXY', 'NODE_USE_ENV_PROXY', 'PIP_PROXY', 'YARN_HTTPS_PROXY', 'all_proxy', 'http_proxy', 'npm_config_proxy',
  ])
})

test('a proxy the person set stays: a loopback one of another port, a real host, and every one when Codex left no marker', () => {
  const own = { HTTPS_PROXY: 'http://127.0.0.1:3128', http_proxy: 'http://127.0.0.1:3128', NODE_USE_ENV_PROXY: '1', GIT_SSH_COMMAND: 'ssh -i k' }
  assert.deepEqual(names(own), [])
  // The marker with ports that nothing points at: GIT_SSH_COMMAND goes, the person's proxy and its switch stay.
  assert.deepEqual(names({ ...own, GIT_SSH_COMMAND: CODEX_SSH }), ['GIT_SSH_COMMAND'])
  // Even with Codex's thread id: the launchers' rule is the marker alone.
  assert.deepEqual(names({ ...own, CODEX_THREAD_ID: 't' }), [])
})

test('a window opened from a Codex session: every loopback proxy variable is Codex\'s, a real host stays, GIT_SSH_COMMAND only with the marker', () => {
  const env = { CODEX_THREAD_ID: 't', HTTPS_PROXY: 'http://127.0.0.1:1234', http_proxy: 'http://localhost:1234', all_proxy: 'http://corp.example:8080', NODE_USE_ENV_PROXY: '1', GIT_SSH_COMMAND: 'ssh -i k' }
  assert.deepEqual(names(env, '--window'), ['HTTPS_PROXY', 'NODE_USE_ENV_PROXY', 'http_proxy'])
  assert.deepEqual(names({ ...env, CODEX_THREAD_ID: '', CODEX_CI: '1' }, '--window'), ['HTTPS_PROXY', 'NODE_USE_ENV_PROXY', 'http_proxy'])
  // Not from Codex, and no marker: nothing.
  const { CODEX_THREAD_ID: _t, ...plain } = env
  assert.deepEqual(names(plain, '--window'), [])
})

test('a no-proxy list is never removed and never triggers removing the two switches', () => {
  const lists = { NO_PROXY: 'localhost,127.0.0.1', no_proxy: '127.0.0.1,localhost', npm_config_noproxy: 'localhost', YARN_NOPROXY: '127.0.0.1', FOO_no_proxy_bar: 'localhost' }
  const switches = { NODE_USE_ENV_PROXY: '1', ELECTRON_GET_USE_PROXY: '1' }
  // A window opened from a Codex session, only NO_PROXY set: nothing is removed.
  assert.deepEqual(names({ CODEX_THREAD_ID: 't', NO_PROXY: 'localhost,127.0.0.1' }, '--window'), [])
  assert.deepEqual(names({ CODEX_THREAD_ID: 't', ...lists, ...switches }, '--window'), [])
  // With Codex's marker too: the lists stay, the switches go only for a real match.
  assert.deepEqual(names({ ...lists, ...switches, GIT_SSH_COMMAND: CODEX_SSH }), ['GIT_SSH_COMMAND'])
  assert.deepEqual(names({ ...lists, ...switches, HTTPS_PROXY: 'http://127.0.0.1:50885', GIT_SSH_COMMAND: CODEX_SSH }), ['ELECTRON_GET_USE_PROXY', 'GIT_SSH_COMMAND', 'HTTPS_PROXY', 'NODE_USE_ENV_PROXY'])
})

test('kse_clean unsets them in the shell and leaves the rest', () => {
  const out = bash({ ...FAKE_TOKENS, ...CODEX_PROXY, KEEP: '1', KEEL_X: '2' }, "kse_clean; env | cut -d= -f1 | grep -E '^(KEEP|KEEL_X|SLACK_TOKEN|HTTPS_PROXY|GIT_SSH_COMMAND|GCS_CREDENTIALS)$' | sort | tr '\\n' ' '")
  assert.equal(out.trim(), 'KEEL_X KEEP')
})

// ── where it is applied ─────────────────────────────────────────────────────

const LEAKS = { ...FAKE_TOKENS, ...CODEX_PROXY }
const LEAK_NAMES = Object.keys(LEAKS)
const STUB_APP = `#!/bin/bash
{ printf 'ARGS:'; printf ' [%s]' "$@"; printf '\\n'; env; } > "$STUB_OUT"
`

/** A copy of scripts/ (just what the launchers source) with a stand-in `claude` and `codex` that record their environment. */
function launcherFixture() {
  const dir = realpathSync(mkdtempSync(join(BASE, 'l-')))
  const scripts = join(dir, 'scripts')
  mkdirSync(join(scripts, 'lib'), { recursive: true })
  mkdirSync(join(dir, 'bin'))
  for (const f of ['keel-claude', 'keel-codex']) {
    copyFileSync(join(SCRIPTS_DIR, f), join(scripts, f))
    chmodSync(join(scripts, f), 0o755)
  }
  for (const f of ['session-env.sh', 'keel-config-keys.txt', 'keel-config.sh', 'keel-home.sh', 'keel-root.sh', 'project.sh', 'peer-name.sh', 'try-guard.sh', 'gitlink-guard.sh']) {
    copyFileSync(join(SCRIPTS_DIR, 'lib', f), join(scripts, 'lib', f))
  }
  // What the launchers run before the app: stand-ins that need no token and succeed.
  for (const f of ['codex-setup.mjs', 'session-procs.mjs']) writeFileSync(join(scripts, f), 'process.exit(0)\n')
  writeFileSync(join(scripts, 'session-title.sh'), '#!/bin/bash\n')
  chmodSync(join(scripts, 'session-title.sh'), 0o755)
  for (const a of ['claude', 'codex']) {
    writeFileSync(join(dir, 'bin', a), STUB_APP)
    chmodSync(join(dir, 'bin', a), 0o755)
  }
  const out = join(dir, 'app-out')
  const run = (launcher: string, env: Record<string, string>) =>
    spawnSync('/bin/bash', [join(scripts, launcher)], {
      cwd: dir,
      env: { PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, HOME: dir, STUB_OUT: out, KSC_LEGACY_FILES: '', KEEL_CONFIG_DIR: join(dir, 'config'), KEEL_SECURITY_BIN: '/usr/bin/false', ...env },
      encoding: 'utf8',
      timeout: 60_000,
    })
  return { dir, out, run }
}
const appEnv = (out: string): string[] =>
  readFileSync(out, 'utf8')
    .split('\n')
    .slice(1)
    .map((l) => l.slice(0, l.indexOf('=')))

for (const [launcher, what] of [['keel-claude', 'claude'], ['keel-codex', 'codex']] as const) {
  test(`${launcher}: the app starts without Keel's tokens and without Codex's proxy; the person's own variables stay`, () => {
    const f = launcherFixture()
    const r = f.run(launcher, { ...LEAKS, REAL_PROXY: 'http://127.0.0.1:3128', MY_VAR: '1' })
    assert.equal(r.status, 0, r.stderr + r.stdout)
    const seen = appEnv(f.out)
    for (const n of LEAK_NAMES) assert.ok(!seen.includes(n), `${n} reached ${what}`)
    assert.ok(seen.includes('MY_VAR') && seen.includes('REAL_PROXY'), 'what is not Keel\'s or Codex\'s is kept')
  })
}

test('keel-codex without a window: no update question; with one Codex may ask', () => {
  const f = launcherFixture()
  const args = (more: Record<string, string>) => { const r = f.run('keel-codex', more); assert.equal(r.status, 0, r.stderr + r.stdout); return readFileSync(f.out, 'utf8') }
  const hidden = args({ KEEL_NO_WINDOW: '1' })
  assert.match(hidden.split('\n')[0], /check_for_update_on_startup=false/)
  assert.ok(!appEnv(f.out).includes('KEEL_NO_WINDOW'), 'the session does not hand it on')
  assert.doesNotMatch(args({}), /check_for_update_on_startup/)
})

test('keel-claude and keel-codex clean before anything else runs (codex-setup sees no token)', () => {
  const f = launcherFixture()
  writeFileSync(join(f.dir, 'scripts', 'codex-setup.mjs'), `import { writeFileSync } from 'node:fs'\nwriteFileSync(process.env.STUB_OUT + '.setup', Object.keys(process.env).join('\\n'))\n`)
  const r = f.run('keel-codex', LEAKS)
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const seen = readFileSync(f.out + '.setup', 'utf8').split('\n')
  for (const n of LEAK_NAMES) assert.ok(!seen.includes(n), `${n} reached codex-setup`)
})

test('a window opened by Ghostty carries no token and no Codex proxy', () => {
  // The same stand-ins as try-windows.spec.ts: `open` records the names it was handed.
  const dir = realpathSync(mkdtempSync(join(BASE, 'w-')))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  mkdirSync(join(dir, 'Ghostty', 'Ghostty.app'), { recursive: true })
  writeFileSync(join(bin, 'open'), `#!/bin/bash\nenv | cut -d= -f1 | sort > "${dir}/open-env"\n`)
  writeFileSync(join(bin, 'lsappinfo'), '#!/bin/bash\nexit 1\n')
  writeFileSync(join(bin, 'ioreg'), '#!/bin/bash\nexit 0\n') // the screen is not locked, whatever this Mac's is
  for (const a of ['open', 'lsappinfo', 'ioreg']) chmodSync(join(bin, a), 0o755)
  const env = { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: dir, KEEL_GHOSTTY_DIRS: join(dir, 'Ghostty'), MY_VAR: '1', ...LEAKS, REAL_PROXY: 'http://127.0.0.1:3128' }
  for (const codex of [false, true]) {
    const r = spawnSync('/bin/bash', ['-c', `. "${join(SCRIPTS_DIR, 'lib', 'terminal.sh')}"; ks_open_terminal true`], { env: codex ? { ...env, CODEX_THREAD_ID: 't' } : env, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    const seen = readFileSync(join(dir, 'open-env'), 'utf8').split('\n')
    for (const n of LEAK_NAMES) assert.ok(!seen.includes(n), `${n} reached the window (codex=${codex})`)
    assert.ok(seen.includes('MY_VAR'))
    // A loopback proxy that is not Codex's goes only when the caller is a Codex session.
    assert.equal(seen.includes('REAL_PROXY'), !codex)
  }
})

// ── keel's own TypeScript loader ────────────────────────────────────────────

test('envWithoutLoaded drops what loadEnv put into the process and keeps what the environment already had', () => {
  const config = join(BASE, 'cfg')
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, 'keel.env'), 'KEEL_MEMORY_DIR=/from-store\n')
  const script = `import { envWithoutLoaded, loadEnv } from '${join(SCRIPTS_DIR, 'lib', 'env.ts')}'
process.env.LINEAR_API_KEY = 'already-there'
loadEnv()
const full = process.env
const clean = envWithoutLoaded()
console.log(JSON.stringify({ memoryLoaded: full.KEEL_MEMORY_DIR, memoryChild: clean.KEEL_MEMORY_DIR ?? null, linearChild: clean.LINEAR_API_KEY ?? null, pathChild: clean.PATH ? 'kept' : null }))`
  const file = join(BASE, 'probe.mts')
  writeFileSync(file, script)
  const r = spawnSync(process.execPath, ['--import', 'tsx', file], { cwd: SCRIPTS_DIR, env: { PATH: process.env.PATH ?? '', HOME: BASE, TMPDIR: process.env.TMPDIR ?? tmpdir(), KEEL_CONFIG_DIR: config, KEEL_SECURITY_BIN: '/usr/bin/false' }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').pop()!), { memoryLoaded: '/from-store', memoryChild: null, linearChild: 'already-there', pathChild: 'kept' })
})

// ── worktree.ts hands its children envWithoutLoaded ─────────────────────────

test('worktree.ts: --print-path, the session launcher and create-worktree run without what loadEnv loaded', () => {
  const lines = readFileSync(join(SCRIPTS_DIR, 'lib', 'worktree.ts'), 'utf8').split('\n')
  const code = lines.filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
  assert.ok(!code.some((l) => /\.\.\.process\.env\b|env:\s*process\.env\b/.test(l)), 'no spawn passes the full process.env')
  const uses = code.filter((l) => /\benv:\s*(\{\s*\.\.\.)?envWithoutLoaded\(\)/.test(l)).length
  assert.equal(uses, 3)
})
