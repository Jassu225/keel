// Run: node --import tsx --test lib/migrate-from-ks.spec.ts
// `keel-setup migrate-from-ks` against a throwaway HOME holding the old KS layout,
// with a fake `security` (a folder of files) and a fake `launchctl`. Never the
// real HOME, Keychain or launchd.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { SCRIPTS_DIR } from './env.js'

const SLACK = 'xoxp-secret-slack-1'
const LINEAR = 'lin_api_secret_2'
const GRAIN = 'grain-secret-3'

// A file-backed `security`: <store>/<service>__<account> holds the password.
// FAKE_SECURITY_CORRUPT=1 makes `add` store something else (a failed read-back).
const FAKE_SECURITY = `#!/bin/bash
store="$FAKE_SECURITY_STORE"; mkdir -p "$store"
cmd="$1"; shift
s=""; a=""; w=""; want=0
while [ $# -gt 0 ]; do
  case "$1" in -s) s="$2"; shift ;; -a) a="$2"; shift ;; -w) if [ -n "\${2:-}" ] && [ "$cmd" = add-generic-password ]; then w="$2"; shift; else want=1; fi ;; -l) shift ;; esac
  shift
done
f="$store/\${s}__\${a}"
case "$cmd" in
  find-generic-password) [ -f "$f" ] || exit 44; if [ "$want" = 1 ]; then cat "$f"; echo; else echo 'keychain: "genp"'; fi ;;
  add-generic-password) if [ "\${FAKE_SECURITY_CORRUPT:-}" = 1 ]; then printf '%s' "garbled" >"$f"; else printf '%s' "$w" >"$f"; fi ;;
  delete-generic-password) [ -f "$f" ] || exit 44; rm -f "$f" ;;
  *) exit 1 ;;
esac
`

// launchd: <state>/<label> holds "running" or "loaded"; bootout removes it.
const FAKE_LAUNCHCTL = `#!/bin/bash
state="$FAKE_LAUNCHD_STATE"; echo "$*" >>"$state/calls"
label="\${2##*/}"
case "$1" in
  print) [ -f "$state/$label" ] || exit 113
    if [ "$(cat "$state/$label")" = running ]; then printf 'state = running\\n\\tpid = 4242\\n'; else printf 'state = waiting\\n'; fi ;;
  bootout) rm -f "$state/$label" ;;
esac
`

function exe(path: string, text: string) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text, { mode: 0o755 })
}
function write(path: string, text: string) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}
function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'ignore' })
}

/** A Mac as the old KS left it. */
function oldMac() {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-migrate-')))
  const proj = join(home, 'proj')
  const wt = join(home, 'proj-wt')
  const store = join(home, 'fake-keychain')
  const launchd = join(home, 'fake-launchd')
  mkdirSync(launchd, { recursive: true })
  exe(join(home, 'fakebin', 'security'), FAKE_SECURITY)
  exe(join(home, 'fakebin', 'launchctl'), FAKE_LAUNCHCTL)

  // config folders
  const cfg = join(home, '.config', 'ks')
  write(join(cfg, 'ks.env'), `KS_PROJECT_ROOT_PATH=${proj}\nKS_REMOTE_CONTROL=1\nexport KS_FLOW_THING="a b"\nOTHER=1\n`)
  write(join(cfg, 'gcs.env'), 'GCS_BUCKET=bkt\n')
  write(join(cfg, 'plugins.json'), JSON.stringify({ ks: { root: '/x/ks', mode: 'local' }, 'ks-flow': { root: '/x/f', mode: 'local' }, 'keel-browser': { root: '/x/b', mode: 'local' } }))
  write(join(cfg, 'projects.json'), JSON.stringify({ v: 1, legacyImported: true, projects: { 'p-1': { id: 'p-1', name: 'proj', roots: [proj], remotes: [] } } }))
  write(join(home, '.config', 'ks-try', 'ks.env'), 'KS_DEVICE_ID=try-dev\n')

  // the board's data folder, and the links bootstrap left behind
  const data = join(home, '.claude', 'plugins', 'data', 'ks-flow')
  write(join(data, 'mac', '.env'), 'KS_FLOW_PORT=4317\nFIRESTORE_PROJECT=p\n')
  write(join(data, 'mac', 'daemon', 'dist', 'main.js'), '// daemon')
  symlinkSync(join(data, 'mac'), join(home, '.claude', 'plugins', 'data', 'ks-flow-legacy'))
  write(join(home, '.claude', 'ks-time', 'proj', 'KAR-1.jsonl'), '{"t":1}\n')

  // launchd
  const la = join(home, 'Library', 'LaunchAgents')
  write(join(la, 'com.ksflow.ingester.plist'), '<plist/>')
  write(join(la, 'com.ksflow.ingester.try.plist'), '<plist/>')
  write(join(la, 'com.other.plist'), '<plist/>')
  write(join(launchd, 'com.ksflow.ingester'), 'loaded')

  // shims and the rc file
  write(join(home, '.local', 'bin', 'ks-setup'), '#!/bin/bash\n# ks-shim v3\nexit 0\n')
  write(join(home, '.local', 'bin', 'claude-ks'), '#!/bin/bash\n# ks shim\nexit 0\n')
  write(join(home, '.local', 'bin', 'mytool'), '#!/bin/bash\nexit 0\n')
  write(
    join(home, '.zshrc'),
    'export EDITOR=vim\n\nexport PATH="$HOME/.local/bin:$PATH"  # KS plugins (ks-setup)\n\n# >>> ks remote-control (ks-setup remote-control) >>>\nclaude() { command claude --rc "$@"; }\n# <<< ks remote-control <<<\nalias l=ls\n',
  )

  // a project checkout and one worktree, each with its own settings
  mkdirSync(proj, { recursive: true })
  git(proj, 'init', '-q', '-b', 'main')
  git(proj, 'commit', '-q', '--allow-empty', '-m', 'init')
  git(proj, 'worktree', 'add', '-q', wt, '-b', 'feat')
  const enabled = { 'ks@karmasuite': true, 'ks-flow@karmasuite': true, 'ks-master@karmasuite': false, 'ks-suite@karmasuite': true, 'ks-karmasuite@karmasuite': true, 'other@market': true }
  write(join(proj, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: enabled, statusLine: { command: '~/.local/bin/statusline' } }))
  write(join(wt, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: enabled, env: { A: '1' } }))
  write(join(proj, 'workflow', 'jassu', 'ks-master', 'handoffs', 'x.md'), 'handoff')

  // Claude's own files
  write(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({
      sandbox: { enabled: true, excludedCommands: ['ks-setup', 'ks-setup *', 'ks-flow', 'ks-flow *', 'linear', 'linear *', 'keel-setup'] },
      permissions: { deny: ['Bash(security *)', 'Bash(ks-flow *)'] },
      env: { KS_MOD_STATUSLINE: '1' },
    }),
  )
  write(
    join(home, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { 'ks@karmasuite': [{ scope: 'local', projectPath: proj, installPath: '/x' }], 'ks-suite@karmasuite': [{ scope: 'local', projectPath: proj, installPath: '/y' }] } }),
  )

  // Keychain
  write(join(store, 'ks.slack__SLACK_TOKEN'), SLACK)
  write(join(store, 'ks.linear__LINEAR_API_KEY'), LINEAR)
  write(join(store, 'ks.grain__GRAIN_API_TOKEN'), GRAIN)

  const answer = join(home, 'answer')
  write(answer, 'y\n')
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    SHELL: '/bin/zsh',
    KEEL_SECURITY_BIN: join(home, 'fakebin', 'security'),
    KEEL_LAUNCHCTL_BIN: join(home, 'fakebin', 'launchctl'),
    KEEL_LSOF_BIN: '/usr/bin/false',
    KEEL_PGREP_BIN: '/usr/bin/false',
    KEEL_MIGRATE_TTY: answer,
    KEEL_CLAUDE_BIN: '/usr/bin/false',
    KSC_LEGACY_FILES: '',
    FAKE_SECURITY_STORE: store,
    FAKE_LAUNCHD_STATE: launchd,
  }
  return { home, proj, wt, store, launchd, answer, env }
}
type Mac = ReturnType<typeof oldMac>

function run(m: Mac, args: string[] = [], env: Record<string, string> = {}) {
  const r = spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['migrate-from-ks', ...args], { encoding: 'utf8', cwd: m.home, env: { ...m.env, ...env }, timeout: 180_000 })
  return { status: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout }
}

/** Every path under a folder with its content (or link target), to compare before and after. */
function snapshot(dir: string, base = dir, acc: Record<string, string> = {}) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    const rel = p.slice(base.length)
    if (e.isSymbolicLink()) acc[rel] = `-> ${readlinkSync(p)}`
    else if (e.isDirectory()) {
      acc[rel] = '/'
      snapshot(p, base, acc)
    } else acc[rel] = readFileSync(p, 'utf8')
  }
  return acc
}
/** The Mac's files now, without the fake launchctl's call log (it logs every query). */
function snap(m: Mac) {
  const s = snapshot(m.home)
  delete s['/fake-launchd/calls']
  return s
}
const read = (...p: string[]) => readFileSync(join(...p), 'utf8')
const json = (...p: string[]) => JSON.parse(read(...p)) as Record<string, any>
const gone = (...p: string[]) => assert.equal(existsSync(join(...p)) || isLink(join(...p)), false, `${join(...p)} should be gone`)
function isLink(p: string) {
  try {
    return lstatSync(p).isSymbolicLink()
  } catch {
    return false
  }
}
const stored = (m: Mac, service: string, account: string) => {
  const f = join(m.store, `${service}__${account}`)
  return existsSync(f) ? readFileSync(f, 'utf8') : null
}

test('refuses while the old launchd job is running, and changes nothing', () => {
  const m = oldMac()
  writeFileSync(join(m.launchd, 'com.ksflow.ingester'), 'running')
  const before = snap(m)
  const r = run(m)
  assert.equal(r.status, 1)
  assert.match(r.out, /old KS board is still running/)
  assert.match(r.out, /com\.ksflow\.ingester is running/)
  assert.match(r.out, /ks-flow stop/)
  assert.deepEqual(snap(m), before)
})

test('refuses while a process in the old data folder listens on the board port', () => {
  const m = oldMac()
  const data = join(m.home, '.claude', 'plugins', 'data', 'ks-flow', 'mac')
  exe(
    join(m.home, 'fakebin', 'lsof'),
    `#!/bin/bash\ncase "$*" in *-sTCP:LISTEN*) case "$*" in *tcp:4317*) echo 777 ;; esac ;; *-Fn*) echo "n${data}" ;; esac\n`,
  )
  const r = run(m, [], { KEEL_LSOF_BIN: join(m.home, 'fakebin', 'lsof') })
  assert.equal(r.status, 1)
  assert.match(r.out, /listens on port 4317/)
  assert.ok(existsSync(join(m.home, '.config', 'ks')))
})

test('--dry-run prints the plan and changes nothing', () => {
  const m = oldMac()
  const before = snap(m)
  const r = run(m, ['--dry-run'])
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /move ~\/\.config\/ks → ~\/\.config\/keel/)
  assert.match(r.out, /Keychain: ks\.slack SLACK_TOKEN → keel\.slack SLACK_TOKEN/)
  assert.match(r.out, /dry run: nothing was changed/)
  assert.doesNotMatch(r.out, /Move\?/)
  assert.deepEqual(snap(m), before)
  assert.equal(stored(m, 'ks.slack', 'SLACK_TOKEN'), SLACK)
})

test('answering no changes nothing', () => {
  const m = oldMac()
  writeFileSync(m.answer, 'n\n')
  const before = snap(m)
  const r = run(m)
  assert.equal(r.status, 1)
  assert.match(r.out, /Move\? \[y\/N\]/)
  assert.deepEqual(snap(m), before)
})

test('full run: everything on the Keel names, old names gone, then apply', () => {
  const m = oldMac()
  const r = run(m)
  assert.equal(r.status, 0, r.out)
  const { home } = m

  // config folders: ks.env → keel.env with KEEL_ keys, other files along
  gone(home, '.config', 'ks')
  const env = read(home, '.config', 'keel', 'keel.env')
  assert.match(env, /^KEEL_PROJECT_ROOT_PATH=/m)
  assert.match(env, /^KEEL_REMOTE_CONTROL=1$/m)
  assert.match(env, /^export KEEL_BOARD_THING="a b"$/m)
  assert.match(env, /^OTHER=1$/m)
  assert.doesNotMatch(env, /KS_/)
  gone(home, '.config', 'keel', 'ks.env')
  assert.equal(read(home, '.config', 'keel', 'gcs.env'), 'GCS_BUCKET=bkt\n')
  gone(home, '.config', 'ks-try')
  assert.equal(read(home, '.config', 'keel-try', 'keel.env'), 'KEEL_DEVICE_ID=try-dev\n')
  assert.deepEqual(Object.keys(json(home, '.config', 'keel', 'plugins.json')).filter((k) => /^ks/.test(k)), [])
  assert.ok(json(home, '.config', 'keel', 'plugins.json')['keel-browser'], 'new-name entries stay')
  assert.ok(json(home, '.config', 'keel', 'projects.json').projects['p-1'])

  // board data folder, its .env, the link into it
  gone(home, '.claude', 'plugins', 'data', 'ks-flow')
  assert.equal(read(home, '.claude', 'plugins', 'data', 'keel-board', 'mac', '.env'), 'KEEL_BOARD_PORT=4317\nFIRESTORE_PROJECT=p\n')
  assert.equal(read(home, '.claude', 'plugins', 'data', 'keel-board', 'mac', 'daemon', 'dist', 'main.js'), '// daemon')
  gone(home, '.claude', 'plugins', 'data', 'ks-flow-legacy')

  // time logs, launchd
  gone(home, '.claude', 'ks-time')
  assert.equal(read(home, '.claude', 'keel-time', 'proj', 'KAR-1.jsonl'), '{"t":1}\n')
  gone(home, 'Library', 'LaunchAgents', 'com.ksflow.ingester.plist')
  gone(home, 'Library', 'LaunchAgents', 'com.ksflow.ingester.try.plist')
  assert.ok(existsSync(join(home, 'Library', 'LaunchAgents', 'com.other.plist')))
  assert.match(read(m.launchd, 'calls'), /bootout gui\/\d+\/com\.ksflow\.ingester/)
  gone(m.launchd, 'com.ksflow.ingester')

  // the master's folder
  gone(m.proj, 'workflow', 'jassu', 'ks-master')
  assert.equal(read(m.proj, 'workflow', 'jassu', 'keel-master', 'handoffs', 'x.md'), 'handoff')

  // checkout and worktree settings: old plugins out, the rest kept
  for (const dir of [m.proj, m.wt]) {
    const s = json(dir, '.claude', 'settings.local.json')
    assert.deepEqual(Object.keys(s.enabledPlugins).sort(), ['ks-karmasuite@karmasuite', 'ks-suite@karmasuite', 'other@market'])
  }
  assert.equal(json(m.proj, '.claude', 'settings.local.json').statusLine.command, '~/.local/bin/statusline')
  assert.equal(json(m.wt, '.claude', 'settings.local.json').env.A, '1')

  // ~/.claude/settings.json: commands renamed, no duplicates, backup written
  const user = json(home, '.claude', 'settings.json')
  assert.deepEqual(user.sandbox.excludedCommands, ['keel-setup', 'keel-setup *', 'keel-board', 'keel-board *', 'linear', 'linear *'])
  assert.deepEqual(user.permissions.deny, ['Bash(security *)', 'Bash(keel-board *)'])
  assert.deepEqual(user.env, { KEEL_MOD_STATUSLINE: '1' })
  assert.ok(existsSync(join(home, '.claude', 'settings.json.bak-ks')))

  // shims: old ones gone, a foreign one kept, new ones written by apply
  gone(home, '.local', 'bin', 'ks-setup')
  gone(home, '.local', 'bin', 'claude-ks')
  assert.ok(existsSync(join(home, '.local', 'bin', 'mytool')))
  assert.match(read(home, '.local', 'bin', 'keel-setup'), /^# keel-shim v3$/m)
  const rc = read(home, '.zshrc')
  assert.match(rc, /# Keel plugins \(keel-setup\)/)
  assert.doesNotMatch(rc, /KS plugins|ks remote-control|claude\(\)/)
  assert.match(rc, /EDITOR=vim[\s\S]*alias l=ls/)

  // Keychain: copied, old deleted
  assert.equal(stored(m, 'keel.slack', 'SLACK_TOKEN'), SLACK)
  assert.equal(stored(m, 'keel.linear', 'LINEAR_API_KEY'), LINEAR)
  assert.equal(stored(m, 'keel.grain', 'GRAIN_API_TOKEN'), GRAIN)
  assert.equal(stored(m, 'ks.slack', 'SLACK_TOKEN'), null)
  assert.equal(stored(m, 'ks.linear', 'LINEAR_API_KEY'), null)

  // what is left for the person
  assert.match(r.out, /claude plugin uninstall ks@karmasuite --scope local/)
  assert.doesNotMatch(r.out, /ks-suite@karmasuite --scope/)
  assert.match(r.out, /keel-setup apply/)
  assert.doesNotMatch(r.out, /launchctl bootstrap/, 'the board is not started')
})

test('never prints a secret', () => {
  const m = oldMac()
  const dry = run(m, ['--dry-run'])
  const bad = run(m, [], { FAKE_SECURITY_CORRUPT: '1' })
  const full = run(m)
  for (const r of [dry, bad, full]) for (const s of [SLACK, LINEAR, GRAIN, 'garbled']) assert.ok(!r.out.includes(s), `output leaked ${s}`)
})

test('Keychain: a failed read-back keeps the old item and fails the run', () => {
  const m = oldMac()
  const r = run(m, [], { FAKE_SECURITY_CORRUPT: '1' })
  assert.equal(r.status, 1)
  assert.match(r.out, /FAILED: Keychain: ks\.slack SLACK_TOKEN/)
  assert.equal(stored(m, 'ks.slack', 'SLACK_TOKEN'), SLACK, 'the old item stays')
  assert.equal(stored(m, 'ks.linear', 'LINEAR_API_KEY'), LINEAR)
  assert.equal(stored(m, 'keel.slack', 'SLACK_TOKEN'), null, 'the bad copy is removed')
  // the rest of the move still happened; a rerun finishes the Keychain
  gone(m.home, '.config', 'ks')
  const again = run(m)
  assert.equal(again.status, 0, again.out)
  assert.equal(stored(m, 'keel.slack', 'SLACK_TOKEN'), SLACK)
  assert.equal(stored(m, 'ks.slack', 'SLACK_TOKEN'), null)
})

test('merges only what is missing: nothing existing is overwritten', () => {
  const m = oldMac()
  // the Keel names already hold some state (apply or a first session ran before)
  write(join(m.home, '.config', 'keel', 'keel.env'), 'KEEL_PROJECT_ROOT_PATH=\nKEEL_REMOTE_CONTROL=0\n')
  write(join(m.home, '.config', 'keel', 'gcs.env'), 'GCS_BUCKET=other\n')
  write(join(m.home, '.claude', 'keel-time', 'proj', 'KAR-1.jsonl'), '{"t":"new"}\n')
  write(join(m.home, '.claude', 'ks-time', 'proj', 'KAR-2.jsonl'), '{"t":2}\n')
  write(join(m.store, 'keel.slack__SLACK_TOKEN'), 'already-here')
  const r = run(m)
  assert.equal(r.status, 0, r.out)
  // keel.env: the empty key is filled, the key with another value keeps the new one
  const env = read(m.home, '.config', 'keel', 'keel.env')
  assert.match(env, /^KEEL_PROJECT_ROOT_PATH=.+proj$/m)
  assert.match(env, /^KEEL_REMOTE_CONTROL=0$/m)
  assert.doesNotMatch(env, /KEEL_REMOTE_CONTROL=1/)
  assert.match(env, /^export KEEL_BOARD_THING="a b"$/m)
  assert.equal(read(m.home, '.config', 'keel', 'gcs.env'), 'GCS_BUCKET=other\n')
  assert.match(read(m.home, '.config', 'ks', 'gcs.env'), /bkt/, 'the old copy of a conflicting file stays')
  // time logs: the existing one wins, the missing one moves
  assert.equal(read(m.home, '.claude', 'keel-time', 'proj', 'KAR-1.jsonl'), '{"t":"new"}\n')
  assert.equal(read(m.home, '.claude', 'ks-time', 'proj', 'KAR-1.jsonl'), '{"t":1}\n')
  assert.equal(read(m.home, '.claude', 'keel-time', 'proj', 'KAR-2.jsonl'), '{"t":2}\n')
  // Keychain: the existing new item wins; the old one stays
  assert.equal(stored(m, 'keel.slack', 'SLACK_TOKEN'), 'already-here')
  assert.equal(stored(m, 'ks.slack', 'SLACK_TOKEN'), SLACK)
  assert.equal(stored(m, 'ks.linear', 'LINEAR_API_KEY'), null)
  // and it said so
  assert.match(r.out, /kept as it was/)
  assert.match(r.out, /keel\.slack SLACK_TOKEN already holds another value/)
  assert.ok(!r.out.includes('already-here'))
})

test('a second run finds nothing to do', () => {
  const m = oldMac()
  assert.equal(run(m).status, 0)
  const before = snap(m)
  writeFileSync(m.answer, 'n\n') // it must not even ask
  before['/answer'] = 'n\n'
  const r = run(m)
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /nothing: this Mac is already on the Keel names/)
  assert.doesNotMatch(r.out, /Move\?/)
  assert.deepEqual(snap(m), before)
  // the old plugin entry is still listed for the person
  assert.match(r.out, /claude plugin uninstall ks@karmasuite/)
})

const PATH_LINES = (home: string) =>
  [
    '# FIRESTORE_CREDENTIALS=~/.config/ks/commented.json',
    `FIRESTORE_CREDENTIALS=${home}/.config/ks/key.json`,
    'KS_FLOW_PORT=4317',
    `export GCS_CREDENTIALS="~/.config/ks/key.json"`,
    'A=$HOME/.config/ks/k.json',
    'B="${HOME}/.config/ks"',
    'C=~/.config/ks-try/a',
    'D=~/.claude/ks-time/x',
    'E=~/.claude/plugins/data/ks-flow/mac/.env',
    'F=~/.claude/plugins/data/ks-flow-karmasuite/x',
    'G=~/.config/ksx/y',
    '',
  ].join('\n')

test('paths to the old folders inside settings values follow the move', () => {
  const m = oldMac()
  const home = m.home
  write(join(home, '.config', 'ks', 'gcs.env'), `GCS_BUCKET=bkt\nGCS_CREDENTIALS=~/.config/ks/key.json\n# note ~/.config/ks/key.json\n`)
  write(join(home, '.claude', 'plugins', 'data', 'ks-flow', 'mac', '.env'), PATH_LINES(home))
  write(join(home, '.config', 'ks-try', 'gcs.env'), 'GCS_CREDENTIALS=~/.config/ks-try/a\n')
  const r = run(m)
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /rewrite paths to the old folders in 3 settings file\(s\) \(e\.g\. [A-Z_, ]+\)/)
  assert.equal(read(home, '.config', 'keel', 'gcs.env'), `GCS_BUCKET=bkt\nGCS_CREDENTIALS=~/.config/keel/key.json\n# note ~/.config/ks/key.json\n`)
  assert.equal(read(home, '.config', 'keel-try', 'gcs.env'), 'GCS_CREDENTIALS=~/.config/keel-try/a\n')
  const env = read(home, '.claude', 'plugins', 'data', 'keel-board', 'mac', '.env')
  assert.match(env, new RegExp(`^FIRESTORE_CREDENTIALS=${home}/\\.config/keel/key\\.json$`, 'm'))
  assert.match(env, /^KEEL_BOARD_PORT=4317$/m)
  assert.match(env, /^export GCS_CREDENTIALS="~\/\.config\/keel\/key\.json"$/m)
  assert.match(env, /^A=\$HOME\/\.config\/keel\/k\.json$/m)
  assert.match(env, /^B="\$\{HOME\}\/\.config\/keel"$/m)
  assert.match(env, /^C=~\/\.config\/keel-try\/a$/m)
  assert.match(env, /^D=~\/\.claude\/keel-time\/x$/m)
  assert.match(env, /^E=~\/\.claude\/plugins\/data\/keel-board\/mac\/\.env$/m)
  assert.match(env, /^# FIRESTORE_CREDENTIALS=~\/\.config\/ks\/commented\.json$/m) // a comment stays
  assert.match(env, /^F=~\/\.claude\/plugins\/data\/ks-flow-karmasuite\/x$/m) // frozen legacy name stays
  assert.match(env, /^G=~\/\.config\/ksx\/y$/m) // not a whole segment
})

test('a Mac already on the Keel folders gets its stale paths rewritten, once', () => {
  const m = oldMac()
  assert.equal(run(m).status, 0)
  const env = join(m.home, '.claude', 'plugins', 'data', 'keel-board', 'mac', '.env')
  writeFileSync(env, `FIRESTORE_CREDENTIALS=${m.home}/.config/ks/ks-flow-key.json\nFIRESTORE_PROJECT=p\n`)
  const before = snap(m)
  const dry = run(m, ['--dry-run'])
  assert.match(dry.out, /rewrite paths to the old folders in 1 settings file\(s\) \(e\.g\. FIRESTORE_CREDENTIALS\)/)
  assert.doesNotMatch(dry.out, /ks-flow-key/)
  assert.deepEqual(snap(m), before)
  const r = run(m)
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /rewrite paths to the old folders/)
  assert.equal(read(env), `FIRESTORE_CREDENTIALS=${m.home}/.config/keel/ks-flow-key.json\nFIRESTORE_PROJECT=p\n`)
  const after = snap(m)
  const again = run(m)
  assert.match(again.out, /nothing: this Mac is already on the Keel names/)
  assert.deepEqual(snap(m), after)
})

test('--dry-run lists the path rewrite at the old places and changes nothing', () => {
  const m = oldMac()
  write(join(m.home, '.claude', 'plugins', 'data', 'ks-flow', 'mac', '.env'), PATH_LINES(m.home))
  const before = snap(m)
  const r = run(m, ['--dry-run'])
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /rewrite paths to the old folders in 1 settings file\(s\) \(e\.g\. FIRESTORE_CREDENTIALS, GCS_CREDENTIALS, A\)/)
  assert.deepEqual(snap(m), before)
})
