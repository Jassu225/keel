// Run: node --import tsx --test lib/keel-setup.spec.ts
// `keel-setup doctor --json` is what keel setup apply reads: pin its shape, and that it
// reports missing config without touching anything (throwaway HOME).
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { SCRIPTS_DIR } from './env.js'
import { planAdd, writeRegistry } from './project.js'

test('doctor --json: mode, error count and well-formed checks', () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-setup-'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  const r = spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['doctor', '--json'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      KEEL_SECURITY_BIN: '/usr/bin/false',
      KSC_LEGACY_FILES: '',
      KEEL_CLAUDE_BIN: '/usr/bin/false',
    },
    timeout: 60_000,
  })
  const out = JSON.parse(r.stdout) as {
    mode: string
    errors: number
    checks: { id: string; level: string; ok: boolean; message: string; fix: string | null }[]
  }
  assert.equal(out.mode, 'launcher')
  assert.ok(out.errors >= 2, 'project path and Linear key are missing')
  assert.equal(r.status, 1)
  for (const c of out.checks) {
    assert.match(c.level, /^(error|warn|info)$/)
    assert.equal(typeof c.ok, 'boolean')
    assert.ok(c.message)
  }
  const linear = out.checks.find((c) => c.id === 'config:LINEAR_API_KEY')
  assert.equal(linear?.ok, false)
  assert.match(linear?.fix ?? '', /keel config secret linear\.LINEAR_API_KEY/)
  // The sandbox is off in these settings: nothing needs excluding.
  const sandbox = out.checks.find((c) => c.id === 'sandbox')
  assert.equal(sandbox?.ok, true)
  assert.equal(sandbox?.level, 'info')
  assert.equal(out.checks.find((c) => c.id === 'sandbox:keel-setup'), undefined)
})

test('doctor --json: sandbox on → keel-setup first, then the Keel commands', () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-setup-'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ sandbox: { enabled: true } }))
  const r = spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['doctor', '--json'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: home, KEEL_SECURITY_BIN: '/usr/bin/false', KSC_LEGACY_FILES: '', KEEL_CLAUDE_BIN: '/usr/bin/false' },
    timeout: 60_000,
  })
  const out = JSON.parse(r.stdout) as { checks: { id: string; level: string; ok: boolean; fix: string | null }[] }
  const self = out.checks.find((c) => c.id === 'sandbox:keel-setup')
  assert.equal(self?.ok, false)
  assert.equal(self?.level, 'error')
  assert.equal(self?.fix, '! keel setup claude-settings --self')
  const sandbox = out.checks.find((c) => c.id === 'sandbox')
  assert.equal(sandbox?.ok, false)
  assert.equal(sandbox?.level, 'warn')
})

test('keel doctor prints each line as it is checked, the same checks as --json; the old names only name the new', async () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-setup-'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  const env = { PATH: process.env.PATH ?? '', HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir(), KEEL_SECURITY_BIN: '/usr/bin/false', KSC_LEGACY_FILES: '', KEEL_CLAUDE_BIN: '/usr/bin/false' }
  const keel = join(SCRIPTS_DIR, 'keel')
  const json = spawnSync(keel, ['doctor', '--json'], { encoding: 'utf8', env, timeout: 90_000 })
  const { mode, errors, checks } = JSON.parse(json.stdout) as { mode: string; errors: number; checks: { level: string; ok: boolean; message: string; fix: string | null }[] }

  const chunks: string[] = []
  const child = spawn(keel, ['doctor'], { env, stdio: ['ignore', 'pipe', 'ignore'] })
  child.stdout.setEncoding('utf8').on('data', (d: string) => chunks.push(d))
  const code = await new Promise((done) => child.on('close', done))
  const mark = (c: { level: string; ok: boolean }) => (c.ok ? 'ok   ' : c.level === 'error' ? 'ERR  ' : c.level === 'warn' ? 'warn ' : 'info ')
  assert.equal(
    chunks.join(''),
    [`load mode: ${mode}`, ...checks.flatMap((c) => [`  ${mark(c)}${c.message}`, ...(!c.ok && c.fix ? [`         → ${c.fix}`] : [])]), ''].join('\n'),
  )
  assert.ok(chunks.length > 3, `it came in ${chunks.length} piece(s)`)
  assert.equal(code, errors ? 1 : 0)
  assert.equal(json.status, code)

  for (const c of ['doctor', 'update']) {
    const r = spawnSync(keel, ['setup', c], { encoding: 'utf8', env, timeout: 20_000 })
    assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', `keel setup ${c} is now: keel ${c}\n`])
  }
})

test('doctor: a Keychain entry with an EMPTY value counts as unset', () => {
  // `security find-generic-password -w` exits 0 and prints only a newline for
  // an item stored with an empty password; the CLIs treat that as no token.
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-setup-'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  const sec = join(home, 'security')
  writeFileSync(sec, '#!/bin/sh\necho ""\nexit 0\n', { mode: 0o755 })
  const r = spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['doctor', '--json'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      KEEL_SECURITY_BIN: sec,
      KSC_LEGACY_FILES: '',
      KEEL_CLAUDE_BIN: '/usr/bin/false',
    },
    timeout: 60_000,
  })
  const out = JSON.parse(r.stdout) as { checks: { id: string; ok: boolean; fix: string | null }[] }
  const linear = out.checks.find((c) => c.id === 'config:LINEAR_API_KEY')
  assert.equal(linear?.ok, false)
  assert.match(linear?.fix ?? '', /keel config secret linear\.LINEAR_API_KEY/)
})

test('claude-settings --yes adds the Keychain deny rules and the ask rules; doctor then passes both', () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-setup-'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  const settings = join(home, '.claude', 'settings.json')
  writeFileSync(settings, JSON.stringify({ permissions: { deny: ['Read(.env)', 'Bash(vercel *)'], ask: ['Bash(x)', 'Bash(gcloud)'] } }))
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    KEEL_SECURITY_BIN: '/usr/bin/false',
    KSC_LEGACY_FILES: '',
    KEEL_CLAUDE_BIN: '/usr/bin/false',
  }
  const before = JSON.parse(
    spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['doctor', '--json'], { encoding: 'utf8', env, timeout: 60_000 }).stdout,
  ) as { checks: { id: string; ok: boolean }[] }
  assert.equal(before.checks.find((c) => c.id === 'secrets:deny')?.ok, false)
  assert.equal(before.checks.find((c) => c.id === 'ask:production')?.ok, false)

  const r = spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['claude-settings', '--yes'], { encoding: 'utf8', env, timeout: 60_000 })
  assert.equal(r.status, 0, r.stderr)
  const s = JSON.parse(readFileSync(settings, 'utf8')) as { permissions: { deny: string[]; ask: string[] } }
  assert.deepEqual(s.permissions.deny, ['Read(.env)', 'Bash(vercel *)', 'Bash(security *)', 'Bash(/usr/bin/security *)'])
  // What was there stays, and one the person denies is not asked for.
  assert.deepEqual(s.permissions.ask, ['Bash(x)', 'Bash(gcloud)', 'Bash(gcloud *)', 'Bash(vercel)', 'Bash(npx vercel)', 'Bash(npx vercel *)'])

  const after = JSON.parse(
    spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['doctor', '--json'], { encoding: 'utf8', env, timeout: 60_000 }).stdout,
  ) as { checks: { id: string; ok: boolean }[] }
  assert.equal(after.checks.find((c) => c.id === 'secrets:deny')?.ok, true)
  assert.equal(after.checks.find((c) => c.id === 'ask:production')?.ok, true)
})

// keel-board:device — this device on the shared board. A fake board folder's `keel-board`
// (KEEL_ROOT_KEEL_BOARD, which `keel board` runs) answers `device-id --json`; a fake daemon store-check (in the data dir, where
// bootstrap builds the real one) answers whether meta/settings exists.
function deviceDoctor(store: 'firestore' | 'pocketbase', check: object | null, version: object | null = null) {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-setup-'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  const board = join(home, 'board')
  const bin = join(board, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, 'keel-board'),
    '#!/bin/sh\n[ "$1 $2" = "device-id --json" ] && echo \'{"deviceId":"0123456789abcdef","defaultName":"Test Mac"}\' && exit 0\nexit 2\n',
    { mode: 0o755 },
  )
  const proj = join(home, 'karmasuite')
  mkdirSync(proj)
  const data = join(home, 'keel-board-data')
  mkdirSync(join(data, 'daemon', 'dist'), { recursive: true })
  writeFileSync(join(data, 'project.conf'), '{}')
  writeFileSync(
    join(data, '.env'),
    store === 'firestore'
      ? 'DB_PROVIDER=firestore\nFIRESTORE_MODE=cloud\nFIREBASE_PROJECT_ID=test-project\n'
      : 'DB_PROVIDER=pocketbase\n',
  )
  if (version) writeFileSync(join(data, 'version-status.json'), JSON.stringify(version))
  if (check) {
    // Answers only when the doctor hands it this data dir.
    writeFileSync(
      join(data, 'daemon', 'dist', 'store-check.js'),
      `if (process.env.KEEL_BOARD_DATA === ${JSON.stringify(data)}) console.log(${JSON.stringify(JSON.stringify(check))})\n`,
    )
  }
  const r = spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['doctor', '--json'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      KEEL_SECURITY_BIN: '/usr/bin/false',
      KSC_LEGACY_FILES: '',
      KEEL_CLAUDE_BIN: '/usr/bin/false',
      KEEL_PROJECT_ROOT_PATH: proj,
      KEEL_ROOT_KEEL_BOARD: board,
      KEEL_BOARD_DATA: data,
    },
    timeout: 60_000,
  })
  const out = JSON.parse(r.stdout) as {
    checks: { id: string; level: string; ok: boolean; message: string; fix: string | null }[]
  }
  return {
    data,
    device: out.checks.find((c) => c.id === 'keel-board:device'),
    store: out.checks.find((c) => c.id === 'keel-board:store'),
    version: out.checks.find((c) => c.id === 'keel-board:version'),
    release: out.checks.find((c) => c.id === 'keel-board:release'),
  }
}

test('keel-board:device: Firestore not set up for devices → the backfill command, with this data dir', () => {
  const { data, device } = deviceDoctor('firestore', { ok: true, devicesSetUp: false })
  assert.equal(device?.level, 'info')
  assert.equal(device?.ok, false)
  assert.match(device?.message ?? '', /this device: Test Mac \(0123456789abcdef\)/)
  assert.match(device?.message ?? '', /meta\/settings/)
  assert.match(device?.fix ?? '', /^run the device backfill: /)
  assert.match(device?.fix ?? '', /backfill-devices\.ts --data-dir/)
  assert.ok(device?.fix?.includes(data), 'the fix names this data dir')
  assert.match(device?.fix ?? '', /--dry-run/)
})

test('keel-board:device: set up → ok, points to each project\'s master device', () => {
  const { device } = deviceDoctor('firestore', { ok: true, devicesSetUp: true })
  assert.equal(device?.ok, true)
  assert.match(device?.message ?? '', /each project's master device: keel-board Settings → Masters/)
})

test('keel-board:device: the store does not answer → unknown, not the backfill', () => {
  const { device } = deviceDoctor('firestore', { ok: false, error: 'no answer in 8s' })
  assert.equal(device?.ok, false)
  assert.match(device?.message ?? '', /unknown/)
  assert.doesNotMatch(device?.fix ?? '', /backfill/)
})

test('keel-board:device: PocketBase → just the id and name', () => {
  const { device } = deviceDoctor('pocketbase', null)
  assert.equal(device?.ok, true)
  assert.equal(device?.message, 'this device: Test Mac (0123456789abcdef)')
})

test('keel-board:store: PocketBase says the board is this Mac only and names the move; Firestore does not', () => {
  const pb = deviceDoctor('pocketbase', null).store
  assert.equal(pb?.level, 'info')
  assert.match(pb?.message ?? '', /this Mac only/)
  assert.match(pb?.message ?? '', /keel board store-switch --go --project <id> --credentials <key\.json>/)
  const fs = deviceDoctor('firestore', { ok: true, devicesSetUp: true, masterDeviceId: 'x' }).store
  assert.match(fs?.message ?? '', /^keel-board store: firestore \(project test-project\)/)
  assert.doesNotMatch(fs?.message ?? '', /store-switch/)
})

// keel-board:version — this device's keel-board against the store's, from the
// daemon's version-status.json in the data dir.
const VERSION_BASE = {
  version: '1.4.2',
  schemaVersion: 1,
  dev: false,
  devReason: null,
  storeVersion: '1.4.2',
  storeSchemaVersion: 1,
  versionBehind: false,
  schemaBehind: false,
  readOnly: false,
  update: null,
}

test('keel-board:version: no status file yet → unknown, start the daemon', () => {
  const { version } = deviceDoctor('pocketbase', null)
  assert.equal(version?.ok, false)
  assert.equal(version?.level, 'info')
  assert.match(version?.message ?? '', /unknown/)
  assert.equal(version?.fix, 'keel board start')
})

test('keel-board:version: up to date → ok with the version; a dev build says so', () => {
  const { version } = deviceDoctor('pocketbase', null, VERSION_BASE)
  assert.equal(version?.ok, true)
  assert.equal(version?.message, 'Keel 1.4.2 (data format 1), up to date with the store')
  const dev = deviceDoctor('pocketbase', null, { ...VERSION_BASE, dev: true, devReason: 'uncommitted changes' }).version
  assert.equal(dev?.ok, true)
  assert.match(dev?.message ?? '', /; dev build: uncommitted changes$/)
})

test('keel-board:version: behind on the release → a warning naming both versions', () => {
  const { version } = deviceDoctor('pocketbase', null, { ...VERSION_BASE, storeVersion: '1.5.0', versionBehind: true })
  assert.equal(version?.level, 'warn')
  assert.equal(version?.ok, false)
  assert.equal(version?.message, "Keel 1.4.2 on this device is behind the store's 1.5.0; it updates itself")
  assert.equal(version?.fix, 'keel update')
  // Behind because a person went back.
  const held = deviceDoctor('pocketbase', null, { ...VERSION_BASE, storeVersion: '1.5.0', versionBehind: true, heldFrom: '1.5.0' }).version
  assert.match(held?.message ?? '', /behind the store's 1\.5\.0; held by keel setup copies use until a release newer than 1\.5\.0/)
  assert.equal(held?.fix, 'keel setup copies use keel 1.5.0, then keel board restart')
})

test('keel-board:version: behind on the data format → an error: read-only, with the failed update', () => {
  const { version } = deviceDoctor('pocketbase', null, {
    ...VERSION_BASE,
    storeVersion: '2.0.0',
    storeSchemaVersion: 2,
    versionBehind: true,
    schemaBehind: true,
    readOnly: true,
    update: { state: 'refused', startedAt: '2026-11-16T00:00:00Z', reason: 'the clone has uncommitted changes' },
  })
  assert.equal(version?.level, 'error')
  assert.equal(version?.ok, false)
  assert.match(version?.message ?? '', /behind the store's data format \(schema 1 < 2\): its board is read-only/)
  assert.match(version?.message ?? '', /the last update failed: the clone has uncommitted changes$/)
})

// keel-board:release — the daemon's hourly `keel-setup update --check` (version-status.json .release).
test('keel-board:release: absent → no line; available → a warning naming the versions; current → ok', () => {
  assert.equal(deviceDoctor('pocketbase', null, VERSION_BASE).release, undefined)
  const plugins = [
    { plugin: 'keel', installed: '1.0.6', latest: '1.0.7' },
    { plugin: 'keel-board', installed: '0.3.0', latest: '0.3.0' },
  ]
  const avail = deviceDoctor('pocketbase', null, {
    ...VERSION_BASE,
    release: { checkedAt: '2026-11-16T10:00:00Z', state: 'available', plugins, reason: null },
  }).release
  assert.equal(avail?.level, 'warn')
  assert.equal(avail?.ok, false)
  assert.equal(avail?.message, 'a new Keel release: keel 1.0.6 → 1.0.7 (checked 2026-11-16 10:00)')
  assert.match(avail?.fix ?? '', /^keel update/)
  const cur = deviceDoctor('pocketbase', null, {
    ...VERSION_BASE,
    release: { checkedAt: '2026-11-16T10:00:00Z', state: 'current', plugins: [], reason: null },
  }).release
  assert.equal(cur?.ok, true)
})

// ── keel-setup update ─────────────────────────────────────────────────────────
// A throwaway HOME with Claude's plugin files, the keel marketplace and
// its cache, and a stub `claude` that logs "<cwd>|<argv>" and acts like the
// real one on these files: `plugin marketplace update` applies $HOME/bump.json
// to the marketplace's plugin.json versions; `plugin update <p>@keel
// --scope <s>` copies the entry's folder to cache/<p>/<new version> and points
// the entry (scope + cwd) at it. The cached keel has a stub scripts/keel-setup and
// a stub board/bin/keel-board, each logging where it ran from.

interface UpdateOut {
  state: string
  mode: string | null
  plugins: { plugin: string; from: string | null; to: string | null; projects: { path: string | null; scope: string; from: string | null; to: string | null; ok: boolean }[] }[]
  reason: string | null
  log: string
  by: string
  restarted: boolean
}

const CLAUDE_STUB = String.raw`#!/bin/bash
H="__HOME__"
printf '%s|%s\n' "$PWD" "$*" >> "$H/claude-calls"
pd="$H/.claude/plugins"
case "$1 $2" in
  "plugin marketplace")
    [ -f "$H/bump.json" ] || exit 0
    mk="$pd/marketplaces/$4"
    for p in $(jq -r 'keys[]' "$H/bump.json"); do
      f="$mk/plugins/$p/.claude-plugin/plugin.json"
      [ -f "$f" ] || continue
      jq --arg v "$(jq -r --arg p "$p" '.[$p]' "$H/bump.json")" '.version = $v' "$f" >"$f.t" && mv "$f.t" "$f"
    done ;;
  "plugin update")
    id="$3"; p="$(printf %s "$id" | cut -d@ -f1)"; s="$5"; pp="$PWD"; [ "$s" = user ] && pp=""
    m="$(printf %s "$id" | cut -d@ -f2)"; mk="$pd/marketplaces/$m"
    [ -f "$H/fail-$p" ] && { echo "boom: $p"; exit 1; }
    v="$(jq -r .version "$mk/plugins/$p/.claude-plugin/plugin.json")"
    old="$(jq -r --arg id "$id" --arg s "$s" --arg pp "$pp" '.plugins[$id][] | select(.scope == $s and (.projectPath // "") == $pp) | .installPath' "$pd/installed_plugins.json" | head -1)"
    new="$pd/cache/$m/$p/$v"
    if [ ! -d "$new" ]; then
      cp -R "$old" "$new"
      jq --arg v "$v" '.version = $v' "$new/.claude-plugin/plugin.json" >"$new/t" && mv "$new/t" "$new/.claude-plugin/plugin.json"
      b="$new/board/.claude-plugin/plugin.json"
      if [ -f "$b" ]; then jq --arg v "$v" '.version = $v' "$b" >"$new/t" && mv "$new/t" "$b"; fi
    fi
    f="$pd/installed_plugins.json"
    jq --arg id "$id" --arg s "$s" --arg pp "$pp" --arg v "$v" --arg ip "$new" \
      '.plugins[$id] |= map(if .scope == $s and (.projectPath // "") == $pp then .version = $v | .installPath = $ip else . end)' "$f" >"$f.t" && mv "$f.t" "$f"
    echo '{"ok":true}' ;;
  "plugin list") echo '[]' ;;
esac
exit 0
`

function exe(path: string, text: string) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text, { mode: 0o755 })
}
function pluginDir(dir: string, name: string, version: string) {
  mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
  writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, version }))
  return dir
}
/** Stubs for the copy's own keel-setup (shims) and keel-board (restart): they log their folder. */
function stubCommands(home: string, keel: string | null, flow: string | null) {
  // `sync` (the shared plugin lists, run last by update) is logged apart, with whether it runs under the update's lock.
  if (keel) exe(join(keel, 'scripts', 'keel-setup'), `#!/bin/bash\nif [ "$1" = sync ]; then printf '%s|%s|%s\\n' "$(cd "$(dirname "$0")/.." && pwd)" "$*" "\${KEEL_UPDATE_LOCK_PID:+locked}" >> "${home}/sync-calls"; exit 0; fi\nprintf '%s|%s\\n' "$(cd "$(dirname "$0")/.." && pwd)" "$*" >> "${home}/shims-calls"\n`)
  if (flow) {
    // Like the real one, it leaves build.json at its own version; with <home>/fail-board it fails first.
    exe(
      join(flow, 'bin', 'keel-board'),
      `#!/bin/bash\nprintf '%s|%s|%s|NB=%s\\n' "$(cd "$(dirname "$0")/.." && pwd)" "$PWD" "$*" "$KEEL_BOARD_NO_BROWSER" >> "${home}/flow-calls"\n[ ! -f "${home}/fail-board" ] || { echo 'npm exploded'; exit 1; }\nprintf '{"version":"%s"}' "$(jq -r .version "$(dirname "$0")/../.claude-plugin/plugin.json")" >"${home}/board-data/daemon/build.json"\n`,
    )
  }
}
/** The board as built on this Mac: <data>/daemon/build.json at `version` (runUpdate points KEEL_BOARD_DATA there). */
function builtBoard(home: string, version: string) {
  mkdirSync(join(home, 'board-data', 'daemon'), { recursive: true })
  writeFileSync(join(home, 'board-data', 'daemon', 'build.json'), JSON.stringify({ version }))
}

function marketplaceFixture(keel = '1.0.6') {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-update-')))
  const pd = join(home, '.claude', 'plugins')
  const mk = join(pd, 'marketplaces', 'keel')
  const mkk = join(pd, 'marketplaces', 'karmasuite')
  const cache = join(pd, 'cache', 'keel')
  const proj = join(home, 'karmasuite')
  const wt1 = join(home, 'worktrees', 'kar-1')
  const wt2 = join(home, 'worktrees', 'kar-2-removed') // never created: the worktree is gone
  mkdirSync(proj, { recursive: true })
  mkdirSync(wt1, { recursive: true })
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  const versions: Record<string, string> = { 'ks-suite': '1.0.0', keel }
  // The bundle ks-suite is KarmaSuite's (marketplace karmasuite): keel-setup update leaves it alone.
  const mkOf = (p: string) => (p === 'ks-suite' ? mkk : mk)
  const cacheOf = (p: string) => (p === 'ks-suite' ? join(pd, 'cache', 'karmasuite') : cache)
  for (const [p, v] of Object.entries(versions)) {
    pluginDir(join(mkOf(p), 'plugins', p), p, v)
    pluginDir(join(cacheOf(p), p, v), p, v)
  }
  pluginDir(join(cache, 'keel', keel, 'board'), 'keel-board', keel)
  stubCommands(home, join(cache, 'keel', keel), join(cache, 'keel', keel, 'board'))
  builtBoard(home, keel)
  // Left over from when keel-board was a plugin of its own: the marketplace no longer offers it.
  const leftover = pluginDir(join(cache, 'keel-board', '0.2.2'), 'keel-board', '0.2.2')
  const old = (projectPath: string) => ({ scope: 'local', projectPath, installPath: leftover, version: '0.2.2' })
  for (const [m, name] of [[mk, 'keel'], [mkk, 'karmasuite']]) {
    mkdirSync(join(m, '.claude-plugin'), { recursive: true })
    writeFileSync(
      join(m, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({ name, plugins: Object.entries(versions).filter(([p]) => mkOf(p) === m).map(([n, version]) => ({ name: n, source: `./plugins/${n}`, version })) }),
    )
  }
  writeFileSync(
    join(pd, 'known_marketplaces.json'),
    JSON.stringify({
      keel: { source: { source: 'github', repo: 'example/keel' }, installLocation: mk },
      karmasuite: { source: { source: 'github', repo: 'example/ks' }, installLocation: mkk },
    }),
  )
  const entry = (p: string, projectPath: string) => ({
    scope: 'local',
    projectPath,
    installPath: join(cacheOf(p), p, versions[p]),
    version: versions[p],
  })
  writeFileSync(
    join(pd, 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'ks-suite@karmasuite': [entry('ks-suite', proj)],
        'keel@keel': [entry('keel', proj), entry('keel', wt1), entry('keel', wt2)],
        'keel-board@keel': [old(proj), old(wt1)],
      },
    }),
  )
  const bin = join(home, 'stub-bin')
  exe(join(bin, 'claude'), CLAUDE_STUB.replace('__HOME__', home))
  return { home, proj, wt1, wt2, cache, pd, bin }
}

function lines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []
}

function runUpdate(home: string, bin: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['update', ...args], {
    encoding: 'utf8',
    cwd: home,
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HOME: home,
      KEEL_SECURITY_BIN: '/usr/bin/false',
      KSC_LEGACY_FILES: '',
      KEEL_CLAUDE_BIN: join(bin, 'claude'),
      KEEL_PROJECT_ROOT_PATH: join(home, 'karmasuite'),
      KEEL_BOARD_DATA: join(home, 'board-data'),
      ...env,
    },
    timeout: 60_000,
  })
  let out: UpdateOut | null = null
  try {
    out = JSON.parse(r.stdout) as UpdateOut
  } catch {
    /* not --json, or it failed */
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, out }
}

test('update (installed): marketplace refresh, then one claude call per out-of-date install, in its folder', () => {
  const f = marketplaceFixture()
  writeFileSync(join(f.home, 'bump.json'), JSON.stringify({ keel: '1.0.7' }))
  const r = runUpdate(f.home, f.bin, ['--json'])
  assert.equal(r.status, 0, r.stderr)
  // The leftover keel-board installs are left alone.
  assert.deepEqual(lines(join(f.home, 'claude-calls')), [
    `${f.proj}|plugin marketplace update keel`,
    `${f.proj}|plugin update keel@keel --scope local --json`,
    `${f.wt1}|plugin update keel@keel --scope local --json`,
  ])
  const out = r.out!
  assert.equal(out.state, 'updated')
  assert.equal(out.mode, 'marketplace')
  assert.equal(out.reason, null)
  assert.equal(out.by, 'manual')
  assert.equal(out.log, join(f.home, '.keel', 'config', 'update.log'))
  const keel = out.plugins.find((p) => p.plugin === 'keel')
  assert.deepEqual(
    { from: keel?.from, to: keel?.to },
    { from: '1.0.6', to: '1.0.7' },
  )
  assert.deepEqual(keel?.projects, [
    { path: f.proj, scope: 'local', from: '1.0.6', to: '1.0.7', ok: true },
    { path: f.wt1, scope: 'local', from: '1.0.6', to: '1.0.7', ok: true },
  ])
  // A project's own bundle (ks-suite, marketplace karmasuite) is not Keel's: left alone.
  assert.equal(out.plugins.find((p) => p.plugin === 'ks-suite'), undefined)
  assert.ok(!r.stdout.includes('plugin marketplace'), 'stdout holds only the JSON')
  // The NEW copy ran: keel 1.0.7's keel-setup shims, and its board's update --no-fetch (no browser).
  assert.deepEqual(lines(join(f.home, 'shims-calls')), [`${join(f.cache, 'keel', '1.0.7')}|shims`])
  // Last, the new copy applies the shared plugin lists, under this run's lock.
  assert.deepEqual(lines(join(f.home, 'sync-calls')), [`${join(f.cache, 'keel', '1.0.7')}|sync --auto|locked`])
  assert.deepEqual(lines(join(f.home, 'flow-calls')), [`${join(f.cache, 'keel', '1.0.7', 'board')}|${f.proj}|update --no-fetch|NB=1`])
  assert.equal(out.restarted, true)
  assert.ok(!existsSync(join(f.home, '.keel', 'config', 'update.lock')), 'the lock is released')
  assert.match(readFileSync(out.log, 'utf8'), /\[keel update\] done: updated: keel 1\.0\.6 → 1\.0\.7/)
})

test('update (installed): installs for the whole user beside a checkout\'s and a worktree\'s records, all brought level', () => {
  const f = marketplaceFixture()
  const file = join(f.pd, 'installed_plugins.json')
  const ip = JSON.parse(readFileSync(file, 'utf8'))
  for (const p of ['keel', 'keel-board']) {
    const e = ip.plugins[`${p}@keel`][0]
    ip.plugins[`${p}@keel`].push({ scope: 'user', installPath: e.installPath, version: e.version })
  }
  writeFileSync(file, JSON.stringify(ip))
  writeFileSync(join(f.home, 'bump.json'), JSON.stringify({ keel: '1.0.7' }))
  const r = runUpdate(f.home, f.bin, ['--json'])
  assert.equal(r.status, 0, r.stderr)
  const calls = lines(join(f.home, 'claude-calls'))
  assert.ok(calls.includes(`${f.home}|plugin update keel@keel --scope user --json`), calls.join('\n'))
  assert.ok(!calls.some((c) => c.includes('keel-board')), calls.join('\n'))
  const after = JSON.parse(readFileSync(file, 'utf8')).plugins
  for (const e of after['keel@keel']) if (e.projectPath !== f.wt2) assert.equal(e.version, '1.0.7', `keel ${e.scope} ${e.projectPath ?? ''}`)
  assert.equal(r.out!.state, 'updated')
})

test('update with nothing new installs the dependencies an update cut off half way left out; --check and a complete copy do not', () => {
  const f = marketplaceFixture()
  const keel = join(f.cache, 'keel', '1.0.6')
  // This copy's own keel-setup, with a deps step that links them, as the real one does.
  const stub = (extra: string) =>
    exe(
      join(keel, 'scripts', 'keel-setup'),
      `#!/bin/bash\nprintf '%s\\n' "$*" >> "${f.home}/deps-calls"\ncase "$1" in\n  deps) deps_cmd() { :; }; ${extra} ;;\nesac\n`,
    )
  stub(`mkdir -p "${keel}/scripts/node_modules/tsx"`)
  assert.equal(runUpdate(f.home, f.bin, ['--check', '--json']).status, 0)
  assert.deepEqual(lines(join(f.home, 'deps-calls')), [], '--check only looks')
  const r = runUpdate(f.home, f.bin, ['--json'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.out?.state, 'current')
  assert.ok(existsSync(join(keel, 'scripts', 'node_modules', 'tsx')))
  assert.match(readFileSync(r.out!.log, 'utf8'), /CLI dependencies missing \(keel\): installing them/)
  runUpdate(f.home, f.bin, ['--json'])
  assert.deepEqual(lines(join(f.home, 'deps-calls')).filter((l) => !l.startsWith('sync ')), ['deps'], 'once: nothing is missing the second time')
  assert.deepEqual(lines(join(f.home, 'deps-calls')).filter((l) => l.startsWith('sync ')), ['sync --auto', 'sync --auto'], 'each update ends with the shared plugin lists')
})

test('update --check: only the marketplace refresh; reports what is available, installs nothing', () => {
  const f = marketplaceFixture()
  writeFileSync(join(f.home, 'bump.json'), JSON.stringify({ keel: '1.0.7' }))
  const before = readFileSync(join(f.pd, 'installed_plugins.json'), 'utf8')
  const r = runUpdate(f.home, f.bin, ['--check', '--json', '--auto'])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(lines(join(f.home, 'claude-calls')), [`${f.proj}|plugin marketplace update keel`])
  assert.equal(readFileSync(join(f.pd, 'installed_plugins.json'), 'utf8'), before)
  assert.equal(r.out?.state, 'available')
  assert.equal(r.out?.by, 'auto')
  const keel = r.out?.plugins.find((p) => p.plugin === 'keel')
  assert.equal(keel?.to, '1.0.7')
  assert.deepEqual(keel?.projects.map((p) => p.ok), [false, false])
  assert.deepEqual(lines(join(f.home, 'flow-calls')), [])
})

test('update: nothing newer → current, no update calls, no restart', () => {
  const f = marketplaceFixture()
  const r = runUpdate(f.home, f.bin, ['--json'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.out?.state, 'current')
  assert.deepEqual(lines(join(f.home, 'claude-calls')), [`${f.proj}|plugin marketplace update keel`])
  assert.deepEqual(lines(join(f.home, 'flow-calls')), [])
  assert.deepEqual(lines(join(f.home, 'shims-calls')), [])
})

test("update: the Keel plugins' records for folders that are gone are removed; --check only says so", () => {
  const f = marketplaceFixture()
  const ip = join(f.pd, 'installed_plugins.json')
  const paths = (id: string) =>
    (JSON.parse(readFileSync(ip, 'utf8')) as { plugins: Record<string, { projectPath?: string }[]> }).plugins[id].map((e) => e.projectPath)
  // A folder whose parent is missing too (an unmounted disk, a moved tree) is not proof: it stays.
  const unmounted = join(f.home, 'unmounted-disk', 'kar-3')
  const data = JSON.parse(readFileSync(ip, 'utf8')) as { plugins: Record<string, Record<string, unknown>[]> }
  data.plugins['keel@keel'].push({ ...data.plugins['keel@keel'][0], projectPath: unmounted })
  writeFileSync(ip, JSON.stringify(data))
  // --check: named in the log, nothing written.
  const before = readFileSync(ip, 'utf8')
  const c = runUpdate(f.home, f.bin, ['--check', '--json'])
  assert.equal(c.status, 0, c.stderr)
  assert.equal(readFileSync(ip, 'utf8'), before)
  assert.match(readFileSync(join(f.home, '.keel', 'config', 'update.log'), 'utf8'), /keel: 1 record\(s\) for folders that are gone would be removed/)
  // An update: the gone worktree's record goes; the live ones and a project's own bundle stay.
  const r = runUpdate(f.home, f.bin, ['--json'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.out?.state, 'current', 'a removed record is not an update: no restart')
  assert.deepEqual(paths('keel@keel'), [f.proj, f.wt1, unmounted])
  assert.deepEqual(paths('keel-board@keel'), [f.proj, f.wt1])
  assert.deepEqual(paths('ks-suite@karmasuite'), [f.proj])
  assert.match(readFileSync(join(f.home, '.keel', 'config', 'update.log'), 'utf8'), new RegExp(`keel: removed 1 record\\(s\\) for folders that are gone \\(${f.wt2}\\)`))
})

test('update --no-restart: updates, refreshes the shims, leaves keel-board running', () => {
  const f = marketplaceFixture()
  writeFileSync(join(f.home, 'bump.json'), JSON.stringify({ keel: '1.0.7' }))
  const r = runUpdate(f.home, f.bin, ['--no-restart', '--json'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.out?.state, 'updated')
  assert.equal(r.out?.restarted, false)
  assert.deepEqual(lines(join(f.home, 'flow-calls')), [])
  assert.equal(lines(join(f.home, 'shims-calls')).length, 1)
})

test('update: a failed install → failed (exit 1), the others still updated', () => {
  const f = marketplaceFixture()
  // A second Keel plugin, installed in the checkout and its worktree.
  const mk = join(f.pd, 'marketplaces', 'keel')
  pluginDir(join(mk, 'plugins', 'keel-browser'), 'keel-browser', '0.1.0')
  const browser = pluginDir(join(f.cache, 'keel-browser', '0.1.0'), 'keel-browser', '0.1.0')
  const listing = JSON.parse(readFileSync(join(mk, '.claude-plugin', 'marketplace.json'), 'utf8')) as { plugins: object[] }
  listing.plugins.push({ name: 'keel-browser', source: './plugins/keel-browser', version: '0.1.0' })
  writeFileSync(join(mk, '.claude-plugin', 'marketplace.json'), JSON.stringify(listing))
  const file = join(f.pd, 'installed_plugins.json')
  const ip = JSON.parse(readFileSync(file, 'utf8'))
  ip.plugins['keel-browser@keel'] = [f.proj, f.wt1].map((projectPath) => ({ scope: 'local', projectPath, installPath: browser, version: '0.1.0' }))
  writeFileSync(file, JSON.stringify(ip))
  writeFileSync(join(f.home, 'bump.json'), JSON.stringify({ keel: '1.0.7', 'keel-browser': '0.2.0' }))
  writeFileSync(join(f.home, 'fail-keel-browser'), '')
  const r = runUpdate(f.home, f.bin, ['--no-restart', '--json'])
  assert.equal(r.status, 1)
  assert.equal(r.out?.state, 'failed')
  assert.match(r.out?.reason ?? '', /keel-browser in .*: claude plugin update failed \(exit 1\): boom: keel-browser/)
  assert.deepEqual(r.out?.plugins.find((p) => p.plugin === 'keel')?.projects.map((p) => p.ok), [true, true])
  assert.deepEqual(r.out?.plugins.find((p) => p.plugin === 'keel-browser')?.projects.map((p) => p.ok), [false, false])
})

test('update: another run holds the lock → busy, exit 3, nothing runs; a stale lock is taken', () => {
  const f = marketplaceFixture()
  const lock = join(f.home, '.config', 'keel', 'update.lock')
  mkdirSync(lock, { recursive: true })
  writeFileSync(join(lock, 'pid'), `${process.pid}\n`) // alive: this test runner
  writeFileSync(join(lock, 'startedAt'), '2026-11-16T10:00:00Z\n')
  const held = runUpdate(f.home, f.bin, ['--json'])
  assert.equal(held.status, 3)
  assert.equal(held.out?.state, 'busy')
  assert.match(held.out?.reason ?? '', /another update is running/)
  assert.deepEqual(lines(join(f.home, 'claude-calls')), [])
  assert.ok(existsSync(join(lock, 'pid')), "another run's lock is left alone")

  writeFileSync(join(lock, 'pid'), '999999\n') // gone
  const stale = runUpdate(f.home, f.bin, ['--json'])
  assert.equal(stale.status, 0, stale.stderr)
  assert.equal(stale.out?.state, 'current')
  assert.ok(!existsSync(lock))
  assert.match(readFileSync(join(f.home, '.config', 'keel', 'update.log'), 'utf8'), /stale update lock \(pid 999999/)
})

// A plugin that builds on Keel (marketplace karmasuite): installed in the
// checkout, switched on there, the checkout on the project list. `keelPlugin`
// is its installed copy's keel-plugin.json, `offered` the one its marketplace
// offers (what `requires` is read from).
function withDependent(
  f: ReturnType<typeof marketplaceFixture>,
  opts: { keelPlugin?: object; offered?: object; switchedOn?: boolean } = {},
) {
  const p = 'ks-karmasuite'
  const mk = join(f.pd, 'marketplaces', 'karmasuite')
  const installed = pluginDir(join(f.pd, 'cache', 'karmasuite', p, '0.11.1'), p, '0.11.1')
  writeFileSync(join(installed, 'keel-plugin.json'), JSON.stringify(opts.keelPlugin ?? { autoUpdate: true }))
  const offered = pluginDir(join(mk, 'plugins', p), p, '0.11.1')
  writeFileSync(join(offered, 'keel-plugin.json'), JSON.stringify(opts.offered ?? { autoUpdate: true }))
  const listing = JSON.parse(readFileSync(join(mk, '.claude-plugin', 'marketplace.json'), 'utf8')) as { plugins: object[] }
  listing.plugins.push({ name: p, source: `./plugins/${p}`, version: '0.11.1' })
  writeFileSync(join(mk, '.claude-plugin', 'marketplace.json'), JSON.stringify(listing))
  const ip = join(f.pd, 'installed_plugins.json')
  const data = JSON.parse(readFileSync(ip, 'utf8')) as { plugins: Record<string, object[]> }
  data.plugins[`${p}@karmasuite`] = [{ scope: 'local', projectPath: f.proj, installPath: installed, version: '0.11.1' }]
  writeFileSync(ip, JSON.stringify(data))
  execFileSync('git', ['init', '-q', f.proj])
  mkdirSync(join(f.home, '.config', 'keel'), { recursive: true })
  writeFileSync(
    join(f.home, '.config', 'keel', 'projects.json'),
    JSON.stringify({ v: 1, legacyImported: '2026-12-01T00:00:00.000Z', projects: { ks: { id: 'ks', name: 'karmasuite', roots: [f.proj], keelPluginsApplied: opts.switchedOn === false ? [] : [`${p}@karmasuite`] } } }),
  )
  return { ip }
}
const dep = (out: UpdateOut | null) => out?.plugins.find((p) => p.plugin === 'ks-karmasuite') as (UpdateOut['plugins'][number] & { dependent?: boolean; held?: string; offered?: string }) | undefined

test('update --check: a plugin that builds on Keel and opted in is checked through its own marketplace', () => {
  const f = marketplaceFixture()
  withDependent(f)
  writeFileSync(join(f.home, 'bump.json'), JSON.stringify({ 'ks-karmasuite': '0.11.2' }))
  const before = readFileSync(join(f.pd, 'installed_plugins.json'), 'utf8')
  const r = runUpdate(f.home, f.bin, ['--check', '--json'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.out?.state, 'available', 'only the dependent is newer: still available')
  assert.deepEqual(lines(join(f.home, 'claude-calls')), [`${f.proj}|plugin marketplace update keel`, `${f.proj}|plugin marketplace update karmasuite`])
  assert.equal(readFileSync(join(f.pd, 'installed_plugins.json'), 'utf8'), before)
  assert.deepEqual({ from: dep(r.out)?.from, to: dep(r.out)?.to, dependent: dep(r.out)?.dependent }, { from: '0.11.1', to: '0.11.2', dependent: true })
})

test("update: the board's part follows keel's own version: run where the board built here is another one, again after a failure", () => {
  // Never built on this Mac: left to keel setup apply / keel board start.
  const n = marketplaceFixture()
  rmSync(join(n.home, 'board-data'), { recursive: true })
  writeFileSync(join(n.home, 'bump.json'), JSON.stringify({ keel: '1.0.7' }))
  const never = runUpdate(n.home, n.bin, ['--json'])
  assert.equal(never.out?.state, 'updated', never.stderr)
  assert.deepEqual(lines(join(n.home, 'flow-calls')), [])
  assert.equal(never.out?.restarted, false)

  // --no-restart leaves it, the next run does it, though nothing is new then; after that, nothing.
  const f = marketplaceFixture()
  writeFileSync(join(f.home, 'bump.json'), JSON.stringify({ keel: '1.0.7' }))
  assert.equal(runUpdate(f.home, f.bin, ['--no-restart', '--json']).out?.state, 'updated')
  assert.deepEqual(lines(join(f.home, 'flow-calls')), [])
  writeFileSync(join(f.home, 'fail-board'), '')
  const failed = runUpdate(f.home, f.bin, ['--json'])
  assert.equal(failed.status, 1)
  assert.equal(failed.out?.state, 'failed')
  assert.match(failed.out?.reason ?? '', /keel board update --no-fetch failed \(exit 1\): npm exploded/)
  assert.equal(failed.out?.restarted, false)
  rmSync(join(f.home, 'fail-board'))
  const again = runUpdate(f.home, f.bin, ['--json'])
  assert.equal(again.out?.state, 'current', again.stderr)
  assert.equal(again.out?.restarted, true)
  assert.equal(lines(join(f.home, 'flow-calls')).at(-1), `${join(f.cache, 'keel', '1.0.7', 'board')}|${f.proj}|update --no-fetch|NB=1`)
  assert.equal(lines(join(f.home, 'flow-calls')).length, 2)
  assert.equal(runUpdate(f.home, f.bin, ['--json']).out?.restarted, false)
  assert.equal(lines(join(f.home, 'flow-calls')).length, 2, 'built at this version: nothing to do')
  // A check never touches it.
  builtBoard(f.home, '1.0.0')
  runUpdate(f.home, f.bin, ['--check', '--json'])
  assert.equal(lines(join(f.home, 'flow-calls')).length, 2)
})

test('update: a plugin that builds on Keel is updated after the Keel plugins; the board is left alone for it', () => {
  const f = marketplaceFixture()
  const { ip } = withDependent(f)
  writeFileSync(join(f.home, 'bump.json'), JSON.stringify({ keel: '1.0.7', 'ks-karmasuite': '0.11.2' }))
  const r = runUpdate(f.home, f.bin, ['--json'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.out?.state, 'updated')
  const calls = lines(join(f.home, 'claude-calls'))
  assert.deepEqual(calls.slice(-2), [`${f.proj}|plugin marketplace update karmasuite`, `${f.proj}|plugin update ks-karmasuite@karmasuite --scope local --json`])
  assert.ok(calls.indexOf(`${f.proj}|plugin update keel@keel --scope local --json`) < calls.length - 2, 'keel first')
  const rec = (JSON.parse(readFileSync(ip, 'utf8')) as { plugins: Record<string, { version: string }[]> }).plugins['ks-karmasuite@karmasuite']
  assert.equal(rec[0].version, '0.11.2')
  assert.equal(lines(join(f.home, 'flow-calls')).length, 1, "for keel's own new version")

  // Only the dependent newer: updated, and nothing for the board.
  const g = marketplaceFixture()
  withDependent(g)
  writeFileSync(join(g.home, 'bump.json'), JSON.stringify({ 'ks-karmasuite': '0.11.2' }))
  const only = runUpdate(g.home, g.bin, ['--json'])
  assert.equal(only.status, 0, only.stderr)
  assert.equal(only.out?.state, 'updated')
  assert.deepEqual(lines(join(g.home, 'flow-calls')), [])
  assert.deepEqual(lines(join(g.home, 'shims-calls')), [], 'no Keel plugin changed: no shims')
})

test("update: `requires` holds a dependent back until the Keel plugin it names is new enough, even in the same run", () => {
  // keel-board is part of keel: from 2.54.0 keel's version answers for it.
  const offered = { autoUpdate: true, requires: { 'keel-board': '>=2.55.0' } }
  // keel stays 2.54.0: held back, and a check does not call it available.
  const f = marketplaceFixture('2.54.0')
  withDependent(f, { offered })
  writeFileSync(join(f.home, 'bump.json'), JSON.stringify({ 'ks-karmasuite': '0.11.2' }))
  const c = runUpdate(f.home, f.bin, ['--check', '--json'])
  assert.equal(c.status, 0, c.stderr)
  assert.equal(c.out?.state, 'current')
  assert.deepEqual(
    { from: dep(c.out)?.from, to: dep(c.out)?.to, offered: dep(c.out)?.offered },
    { from: '0.11.1', to: '0.11.1', offered: '0.11.2' },
  )
  assert.match(dep(c.out)?.held ?? '', /requires keel-board >=2\.55\.0, and this Mac has 2\.54\.0/)
  const u = runUpdate(f.home, f.bin, ['--json'])
  assert.equal(u.out?.state, 'current')
  assert.ok(!lines(join(f.home, 'claude-calls')).some((l) => l.includes('plugin update ks-karmasuite')), 'not installed')
  assert.match(readFileSync(join(f.home, '.config', 'keel', 'update.log'), 'utf8'), /ks-karmasuite: 0\.11\.2 held back: it requires keel-board/)

  // keel 2.55.0 comes in the same run: both go.
  const g = marketplaceFixture('2.54.0')
  withDependent(g, { offered })
  writeFileSync(join(g.home, 'bump.json'), JSON.stringify({ keel: '2.55.0', 'ks-karmasuite': '0.11.2' }))
  const gc = runUpdate(g.home, g.bin, ['--check', '--json'])
  assert.equal(dep(gc.out)?.to, '0.11.2', 'a check counts the board it would install')
  const gu = runUpdate(g.home, g.bin, ['--no-restart', '--json'])
  assert.equal(gu.out?.state, 'updated')
  assert.deepEqual({ from: dep(gu.out)?.from, to: dep(gu.out)?.to, held: dep(gu.out)?.held }, { from: '0.11.1', to: '0.11.2', held: undefined })

  // A keel from before 2.54.0: the manifest of the folder the resolver gives answers.
  const e = marketplaceFixture()
  withDependent(e, { offered: { autoUpdate: true, requires: { 'keel-board': '>=0.3.0' } } })
  writeFileSync(join(e.home, 'bump.json'), JSON.stringify({ 'ks-karmasuite': '0.11.2' }))
  const old = runUpdate(e.home, e.bin, ['--check', '--json'], { KEEL_ROOT_KEEL_BOARD: join(e.cache, 'keel-board', '0.2.2') })
  assert.match(dep(old.out)?.held ?? '', /requires keel-board >=0\.3\.0, and this Mac has 0\.2\.2/)

  // A `requires` it can't read holds it back too.
  const h = marketplaceFixture()
  withDependent(h, { offered: { autoUpdate: true, requires: { 'keel-board': '^0.3.0' } } })
  writeFileSync(join(h.home, 'bump.json'), JSON.stringify({ 'ks-karmasuite': '0.11.2' }))
  const hc = runUpdate(h.home, h.bin, ['--check', '--json'])
  assert.match(dep(hc.out)?.held ?? '', /only ">=x\.y\.z" is understood/)
})

test("update: a dependent's failure never undoes a Keel update that went through; alone, it fails the run", () => {
  const f = marketplaceFixture()
  withDependent(f)
  writeFileSync(join(f.home, 'bump.json'), JSON.stringify({ keel: '1.0.7', 'ks-karmasuite': '0.11.2' }))
  writeFileSync(join(f.home, 'fail-ks-karmasuite'), '')
  const r = runUpdate(f.home, f.bin, ['--json'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.out?.state, 'updated')
  assert.match(r.out?.reason ?? '', /ks-karmasuite in .*: claude plugin update failed \(exit 1\): boom: ks-karmasuite/)
  assert.equal(lines(join(f.home, 'shims-calls')).length, 1, 'shims refreshed')
  assert.equal(lines(join(f.home, 'flow-calls')).length, 1, 'keel-board still rebuilt and restarted')
  assert.equal(r.out?.restarted, true)

  const g = marketplaceFixture()
  withDependent(g)
  writeFileSync(join(g.home, 'bump.json'), JSON.stringify({ 'ks-karmasuite': '0.11.2' }))
  writeFileSync(join(g.home, 'fail-ks-karmasuite'), '')
  const alone = runUpdate(g.home, g.bin, ['--json'])
  assert.equal(alone.status, 1)
  assert.equal(alone.out?.state, 'failed')
  // The next check still finds it behind.
  const c = runUpdate(g.home, g.bin, ['--check', '--json'])
  assert.equal(c.out?.state, 'available')
})

test('update: a dependent that did not opt in, or is not switched on in a listed project, is left alone', () => {
  for (const opts of [{ keelPlugin: {} }, { keelPlugin: { autoUpdate: false } }, { switchedOn: false }]) {
    const f = marketplaceFixture()
    withDependent(f, opts)
    writeFileSync(join(f.home, 'bump.json'), JSON.stringify({ 'ks-karmasuite': '0.11.2' }))
    const r = runUpdate(f.home, f.bin, ['--check', '--json'])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.out?.state, 'current', JSON.stringify(opts))
    assert.equal(dep(r.out), undefined)
    assert.deepEqual(lines(join(f.home, 'claude-calls')), [`${f.proj}|plugin marketplace update keel`], 'its marketplace is not refreshed')
  }
})

test('update: unknown option → usage, exit 2', () => {
  const f = marketplaceFixture()
  const r = runUpdate(f.home, f.bin, ['--bogus'])
  assert.equal(r.status, 2)
  assert.match(r.stderr, /unknown option --bogus/)
  assert.deepEqual(lines(join(f.home, 'claude-calls')), [])
})

// A clone: an "origin" bare repo, the clone the plugins run from (KEEL_ROOT_*), and
// a second clone that pushes a release.
function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } })
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
const GIT_ENV = {
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
}

function cloneFixture() {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-update-clone-')))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  mkdirSync(join(home, 'karmasuite'))
  const origin = join(home, 'origin.git')
  git(home, 'init', '--bare', '-b', 'main', origin)
  const seed = join(home, 'seed')
  git(home, 'clone', origin, seed)
  git(seed, 'checkout', '-b', 'main')
  pluginDir(join(seed, 'plugins', 'keel'), 'keel', '1.0.6')
  pluginDir(join(seed, 'plugins', 'keel', 'board'), 'keel-board', '1.0.6')
  stubCommands(home, join(seed, 'plugins', 'keel'), join(seed, 'plugins', 'keel', 'board'))
  // the stubs log the folder they run from, so give each clone its own
  git(seed, 'add', '-A')
  git(seed, 'commit', '-m', 'init')
  git(seed, 'push', '-u', 'origin', 'main')
  builtBoard(home, '1.0.6')
  const repo = join(home, 'ks')
  git(home, 'clone', origin, repo)
  const bin = join(home, 'stub-bin')
  exe(join(bin, 'claude'), CLAUDE_STUB.replace('__HOME__', home))
  const env = {
    KEEL_ROOT_KEEL: join(repo, 'plugins', 'keel'),
    KEEL_ROOT_KEEL_BOARD: join(repo, 'plugins', 'keel', 'board'),
    KEEL_ROOT_KEEL_MASTER: join(home, 'none'),
    KEEL_ROOT_KEEL_BROWSER: join(home, 'none'),
    ...GIT_ENV,
  }
  const release = (files: Record<string, string>) => {
    for (const [p, v] of Object.entries(files)) {
      pluginDir(join(seed, 'plugins', p), p, v)
      if (p === 'keel') pluginDir(join(seed, 'plugins', p, 'board'), 'keel-board', v)
    }
    git(seed, 'commit', '-am', 'release')
    git(seed, 'push')
  }
  return { home, repo, bin, env, release }
}

test('update (clone): refused off main and with uncommitted changes', () => {
  const c = cloneFixture()
  git(c.repo, 'checkout', '-b', 'feature')
  const off = runUpdate(c.home, c.bin, ['--json'], c.env)
  assert.equal(off.status, 1)
  assert.equal(off.out?.state, 'refused')
  assert.equal(off.out?.mode, 'clone')
  assert.match(off.out?.reason ?? '', /on branch feature, not main/)
  git(c.repo, 'checkout', 'main')
  writeFileSync(join(c.repo, 'plugins', 'keel', '.claude-plugin', 'plugin.json'), '{"name":"keel","version":"9"}')
  const dirty = runUpdate(c.home, c.bin, ['--json'], c.env)
  assert.equal(dirty.status, 1)
  assert.match(dirty.out?.reason ?? '', /uncommitted changes/)
  assert.deepEqual(lines(join(c.home, 'claude-calls')), [], 'a clone never calls claude plugin')
})

test('update (clone): --check fetches and compares; update pulls, refreshes shims, restarts keel-board', () => {
  const c = cloneFixture()
  const head = git(c.repo, 'rev-parse', 'HEAD')
  const none = runUpdate(c.home, c.bin, ['--check', '--json'], c.env)
  assert.equal(none.out?.state, 'current', none.stderr)

  c.release({ keel: '1.0.7' })
  const chk = runUpdate(c.home, c.bin, ['--check', '--json'], c.env)
  assert.equal(chk.status, 0, chk.stderr)
  assert.equal(chk.out?.state, 'available')
  assert.deepEqual(
    chk.out?.plugins.map((p) => [p.plugin, p.from, p.to]),
    [['keel', '1.0.6', '1.0.7']],
  )
  assert.equal(git(c.repo, 'rev-parse', 'HEAD'), head, '--check does not pull')

  const r = runUpdate(c.home, c.bin, ['--json'], c.env)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.out?.state, 'updated')
  assert.notEqual(git(c.repo, 'rev-parse', 'HEAD'), head)
  assert.deepEqual(lines(join(c.home, 'shims-calls')), [`${join(c.repo, 'plugins', 'keel')}|shims`])
  assert.deepEqual(lines(join(c.home, 'flow-calls')), [`${join(c.repo, 'plugins', 'keel', 'board')}|${join(c.home, 'karmasuite')}|update --no-fetch|NB=1`])
  assert.deepEqual(lines(join(c.home, 'claude-calls')), [])
})

test('shims: rewrites the shims from this copy, prunes gone and marketplace registry entries', () => {
  const f = marketplaceFixture()
  const cfg = join(f.home, '.config', 'keel')
  mkdirSync(cfg, { recursive: true })
  writeFileSync(
    join(cfg, 'plugins.json'),
    JSON.stringify({
      keel: { root: join(f.cache, 'keel', '1.0.6'), mode: 'marketplace' },
      'keel-master': { root: join(f.home, 'gone'), mode: 'local' },
    }),
  )
  const r = spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['shims'], {
    encoding: 'utf8',
    cwd: f.home,
    env: { PATH: `${f.bin}:${process.env.PATH ?? ''}`, HOME: f.home, KEEL_SECURITY_BIN: '/usr/bin/false', KSC_LEGACY_FILES: '', KEEL_CLAUDE_BIN: join(f.bin, 'claude') },
    timeout: 60_000,
  })
  assert.equal(r.status, 0, r.stderr)
  // (keel-master and keel-browser may be recorded again: here they resolve to this clone's siblings)
  const reg = JSON.parse(readFileSync(join(cfg, 'plugins.json'), 'utf8')) as Record<string, { root: string; mode: string }>
  assert.equal(reg.keel, undefined, 'the marketplace-mode entry is dropped')
  assert.notEqual(reg['keel-master']?.root, join(f.home, 'gone'), 'the gone root is dropped')
  const shim = readFileSync(join(f.home, '.local', 'bin', 'keel-board'), 'utf8')
  assert.match(shim, /^# keel-shim v4$/m)
  assert.deepEqual(lines(join(f.home, 'claude-calls')), [], 'never spawns claude')
})

// ── keel-board:schema, keel-board:datadir, keel-board:projects (several projects) ────

/** The doctor with a throwaway HOME, a fake `keel-board`, a per-Mac data folder and a project list. */
function multiDoctor(opts: {
  version?: object | null
  tracked?: Record<string, { id: string; name: string; root: string; backup: boolean }> | null
  /** Projects to list, as [folder (relative to HOME), board]. */
  projects?: [string, boolean][]
  oldFolders?: string[]
  /** Symlinks to the per-Mac folder at old per-repo paths (what a move leaves behind). */
  linkedFolders?: string[]
  /** Remove the per-Mac folder before the doctor runs (bootstrap refused to create it). */
  noMac?: boolean
  /** Write tracked.json listing every project in `projects` (their ids are not known beforehand). */
  trackAll?: boolean
  /** projects-sync.json: its body (a string is written as it is), made from the projects' ids. */
  sync?: object | string | ((ids: string[]) => object | string)
  /** How many hours old projects-sync.json is. */
  syncAgeHours?: number
  /** A fake `launchctl`: the daemon is loaded (true) or not (false). Without it the real one answers, which says nothing about this HOME. */
  daemon?: boolean
  /** Make the project list unreadable after it was written; `lastGood` first keeps keel-board's copy of it. */
  broken?: { lastGood?: boolean }
  /** A fake `codex` on PATH (it answers nothing, so Codex counts as not set up for Keel). */
  codex?: boolean
  /** Last changes before the doctor runs: the projects' folders (absolute) and the project list file. */
  prepare?: (ctx: { home: string; dirs: string[]; file: string }) => void
}) {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-setup-')))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  const bin = join(home, 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'keel-board'),
    `#!/bin/sh\n[ "$1 $2" = "device-id --json" ] && echo '{"deviceId":"0123456789abcdef","defaultName":"Test Mac"}' && exit 0\n` +
      'exit 2\n',
    { mode: 0o755 },
  )
  const data = join(home, '.claude', 'plugins', 'data', 'keel-board', 'mac')
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, '.env'), 'DB_PROVIDER=pocketbase\n')
  if (opts.version) writeFileSync(join(data, 'version-status.json'), JSON.stringify(opts.version))
  if (opts.tracked) writeFileSync(join(data, 'tracked.json'), JSON.stringify(opts.tracked))
  for (const old of opts.oldFolders ?? []) {
    mkdirSync(join(home, '.claude', 'plugins', 'data', 'keel-board', old), { recursive: true })
    writeFileSync(join(home, '.claude', 'plugins', 'data', 'keel-board', old, 'project.conf'), '{}')
  }
  for (const link of opts.linkedFolders ?? []) {
    writeFileSync(join(data, 'project.conf'), '{}') // visible through the link, as a moved folder's was
    symlinkSync(data, join(home, '.claude', 'plugins', 'data', 'keel-board', link))
  }
  const cfg = join(home, '.config', 'keel')
  const file = join(cfg, 'projects.json')
  const ids: string[] = []
  for (const [rel, board] of opts.projects ?? []) {
    const dir = join(home, rel)
    mkdirSync(dir, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main', dir])
    const r = planAdd(dir, { file, home, board })
    writeRegistry(r.registry, file)
    ids.push(r.project.id)
  }
  if (opts.trackAll) {
    const tracked: Record<string, object> = {}
    ;(opts.projects ?? []).forEach(([rel, board], i) => {
      if (board) tracked[join(home, rel, '.git')] = { id: ids[i], name: rel, root: join(home, rel), backup: true }
    })
    writeFileSync(join(data, 'tracked.json'), JSON.stringify(tracked))
  }
  if (opts.noMac) rmSync(data, { recursive: true })
  // The legacy import must not add anything on its own.
  const reg = JSON.parse(existsSync(file) ? readFileSync(file, 'utf8') : '{"v":1,"projects":{}}')
  reg.legacyImported = '2026-11-28T10:00:00.000Z'
  mkdirSync(cfg, { recursive: true })
  writeFileSync(file, JSON.stringify(reg))
  if (opts.sync !== undefined) {
    const body = typeof opts.sync === 'function' ? opts.sync(ids) : opts.sync
    const syncFile = join(data, 'projects-sync.json')
    writeFileSync(syncFile, typeof body === 'string' ? body : JSON.stringify(body))
    if (opts.syncAgeHours) {
      const t = new Date(Date.now() - opts.syncAgeHours * 3600_000)
      utimesSync(syncFile, t, t)
    }
  }
  if (opts.codex) writeFileSync(join(bin, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  opts.prepare?.({ home, dirs: (opts.projects ?? []).map(([rel]) => join(home, rel)), file })
  if (opts.daemon !== undefined) writeFileSync(join(bin, 'launchctl'), `#!/bin/sh\nexit ${opts.daemon ? 0 : 1}\n`, { mode: 0o755 })
  if (opts.broken) {
    if (opts.broken.lastGood) writeFileSync(join(data, 'projects.last-good.json'), readFileSync(file))
    writeFileSync(file, '{\n  "v": 1,\n  oops\n}\n')
  }
  const r = spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['doctor', '--json'], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HOME: home,
      KEEL_CONFIG_DIR: cfg,
      KEEL_SECURITY_BIN: '/usr/bin/false',
      KSC_LEGACY_FILES: '',
      KEEL_CLAUDE_BIN: '/usr/bin/false',
    },
    timeout: 90_000,
  })
  const out = JSON.parse(r.stdout) as { checks: { id: string; level: string; ok: boolean; message: string; fix: string | null }[] }
  const check = (id: string) => out.checks.find((c) => c.id === id)
  return { home, data, ids, check }
}

test('doctor: a project that runs Keel in Claude Code and Codex is told to switch keel-messaging on', () => {
  const codexOn = (dir: string, messaging = false) => {
    mkdirSync(join(dir, '.codex'), { recursive: true })
    writeFileSync(join(dir, '.codex', 'config.toml'), '[plugins."keel@keel"]\nenabled = true\n' + (messaging ? '\n[plugins."keel-messaging@keel"]\nenabled = true\n' : ''))
  }
  /** keel-messaging on every listed project's plugin list, applied here (the first project is the one looked at). */
  const switchOn = (file: string) => {
    const reg = JSON.parse(readFileSync(file, 'utf8')) as { projects: Record<string, object> }
    for (const e of Object.values(reg.projects)) Object.assign(e, { settings: { keelPlugins: ['keel-messaging@keel'] }, keelPluginsApplied: ['keel-messaging@keel'] })
    writeFileSync(file, JSON.stringify(reg))
  }
  const installed = (home: string, dir: string) => {
    mkdirSync(join(home, '.claude', 'plugins'), { recursive: true })
    writeFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'keel-messaging@keel': [{ scope: 'local', projectPath: dir + '/', installPath: '/x', version: '0.1.0' }] } }))
  }
  const projects: [string, boolean][] = [['both', false], ['claude-only', false]]

  // Keel on for Codex in a checkout, keel-messaging not installed: the user's install line.
  let d = multiDoctor({ codex: true, projects, prepare: ({ dirs }) => codexOn(dirs[0]) })
  const both = () => d.check(`messaging:${d.ids[0]}`), other = () => d.check(`messaging:${d.ids[1]}`)
  assert.equal(both()?.level, 'warn')
  assert.equal(both()?.ok, false)
  assert.match(both()?.fix ?? '', /^cd ".*", then keel project plugins seed \(when it has no list yet\), then keel project plugins add keel-messaging@keel, then keel setup sync/)
  assert.equal(other(), undefined, 'Claude Code alone: nothing to say')

  // Installed for that checkout and on for Claude Code alone: still not on in the project, the same line.
  d = multiDoctor({ codex: true, projects, prepare: ({ home, dirs }) => {
    codexOn(dirs[0]); installed(home, dirs[0])
    mkdirSync(join(dirs[0], '.claude'), { recursive: true })
    writeFileSync(join(dirs[0], '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'keel-messaging@keel': true } }))
  } })
  assert.match(both()?.fix ?? '', /keel project plugins add keel-messaging@keel, then keel setup sync/)

  // On in the project, but the Codex worktree's config is from before: restart that session.
  d = multiDoctor({ codex: true, projects, prepare: ({ dirs, file }) => { codexOn(dirs[0]); switchOn(file) } })
  assert.equal(both()?.ok, false)
  assert.match(both()?.message ?? '', /not yet for Codex in /)
  assert.match(both()?.fix ?? '', /restart the Codex session/)

  // Taken off by a person: said, not warned about.
  d = multiDoctor({ codex: true, projects, prepare: ({ dirs, file }) => {
    codexOn(dirs[0])
    const reg = JSON.parse(readFileSync(file, 'utf8')) as { projects: Record<string, object> }
    for (const e of Object.values(reg.projects)) Object.assign(e, { settings: { keelPlugins: [], keelPluginsOff: ['keel-messaging@keel'] }, keelPluginsApplied: [] })
    writeFileSync(file, JSON.stringify(reg))
  } })
  assert.equal(both()?.level, 'info')
  assert.match(both()?.message ?? '', /was taken off its plugin list/)

  // On in both: fine.
  d = multiDoctor({ codex: true, projects, prepare: ({ dirs, file }) => { codexOn(dirs[0], true); switchOn(file) } })
  assert.equal(both()?.ok, true)

  // A project whose default agent on this Mac is Codex counts too, with no Codex worktree yet;
  // this Mac's explicit Claude Code wins over a project default of Codex.
  d = multiDoctor({ codex: true, projects, prepare: ({ file }) => {
    const reg = JSON.parse(readFileSync(file, 'utf8'))
    for (const p of Object.values(reg.projects) as { name: string; overrides?: object; settings?: object }[]) {
      if (p.name === 'claude-only') p.overrides = { agent: 'codex' }
      if (p.name === 'both') { p.settings = { agent: 'codex' }; p.overrides = { agent: 'claude' } }
    }
    writeFileSync(file, JSON.stringify(reg))
  } })
  assert.match(other()?.message ?? '', /its default agent is Codex/)
  assert.equal(both(), undefined)
})

const V2 = { version: '0.11.0', schemaVersion: 2, dev: false, storeVersion: '0.11.0', storeSchemaVersion: 2, versionBehind: false, schemaBehind: false, needsProjectMove: false, readOnly: false, update: null }

test('keel-board:schema: the move is needed → an error that names the command', () => {
  const { check } = multiDoctor({ version: { ...V2, storeSchemaVersion: 1, needsProjectMove: true, readOnly: true, readOnlyWhy: 'needs-project-move' } })
  const c = check('keel-board:schema')
  assert.equal(c?.level, 'error')
  assert.equal(c?.ok, false)
  assert.match(c?.message ?? '', /the one-time project move is needed: run `keel board migrate-projects` in a terminal on one Mac/)
})

test('keel-board:schema: nothing to say once the store has moved, or with no status yet', () => {
  assert.equal(multiDoctor({ version: V2 }).check('keel-board:schema'), undefined)
  assert.equal(multiDoctor({}).check('keel-board:schema'), undefined, 'no status file yet: keel-board:version says so')
})

test('keel-board:datadir: per-project folders left from before are named, never deleted; the Mac\'s own is not one', () => {
  const none = multiDoctor({ version: V2 })
  assert.equal(none.check('keel-board:datadir'), undefined)
  const old = multiDoctor({ version: V2, oldFolders: ['-Users-me-karmasuite-.git', 'other-folder'] })
  const c = old.check('keel-board:datadir')
  assert.equal(c?.level, 'info')
  assert.equal(c?.ok, false)
  assert.match(c?.message ?? '', /left from before/)
  assert.match(c?.message ?? '', /safe to delete once the board works/)
  assert.ok(c?.message.includes('-Users-me-karmasuite-.git'))
  assert.ok(existsSync(join(old.home, '.claude', 'plugins', 'data', 'keel-board', '-Users-me-karmasuite-.git', 'project.conf')), 'nothing deleted')
  assert.ok(!c?.message.includes('/mac'), 'the in-use folder is not listed')
})

test('keel-board:datadir: a symlink to the per-Mac folder (the move leaves one) is not a leftover', () => {
  assert.equal(multiDoctor({ version: V2, linkedFolders: ['-Users-me-karmasuite-.git'] }).check('keel-board:datadir'), undefined)
  const mixed = multiDoctor({ version: V2, linkedFolders: ['-Users-me-karmasuite-.git'], oldFolders: ['recreated'] }).check('keel-board:datadir')
  assert.equal(mixed?.level, 'info')
  assert.ok(mixed?.message.includes('recreated'), 'a real folder next to the per-Mac one is named')
  assert.ok(!mixed?.message.includes('karmasuite'), 'the symlink is not')
})

test('keel-board:datadir: several per-repo folders and no per-Mac folder is an error naming the command', () => {
  const c = multiDoctor({ version: V2, oldFolders: ['repo-a', 'repo-b'], noMac: true }).check('keel-board:datadir')
  assert.equal(c?.level, 'error')
  assert.equal(c?.ok, false)
  assert.match(c?.message ?? '', /repo-a/)
  assert.match(c?.message ?? '', /repo-b/)
  assert.match(c?.fix ?? '', /^mkdir -p .*\/plugins\/keel\/data && mv <the folder in use> .*\/plugins\/keel\/data\/board$/)
  // One folder and no per-Mac one: bootstrap moves it by itself; only named.
  assert.equal(multiDoctor({ version: V2, oldFolders: ['repo-a'], noMac: true }).check('keel-board:datadir')?.level, 'info')
})

test('keel-board:projects: a listed project with its board on that the daemon does not follow is named, with why', () => {
  const r = multiDoctor({ version: V2, projects: [['gone', true], ['kept', true], ['quiet', false]] })
  // tracked.json is written after the ids exist: redo with it.
  const home = r.home
  const kept = join(home, 'kept')
  const gone = join(home, 'gone')
  writeFileSync(join(r.data, 'tracked.json'), JSON.stringify({ [join(kept, '.git')]: { id: r.ids[1], name: 'kept', root: kept, backup: true } }))
  // Remove one folder from disk: its project cannot be followed.
  execFileSync('rm', ['-rf', gone])
  const doctor = spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['doctor', '--json'], {
    encoding: 'utf8',
    env: {
      PATH: `${join(home, 'bin')}:${process.env.PATH ?? ''}`,
      HOME: home,
      KEEL_CONFIG_DIR: join(home, '.config', 'keel'),
      KEEL_SECURITY_BIN: '/usr/bin/false',
      KSC_LEGACY_FILES: '',
      KEEL_CLAUDE_BIN: '/usr/bin/false',
    },
    timeout: 90_000,
  })
  const checks = (JSON.parse(doctor.stdout) as { checks: { id: string; level: string; ok: boolean; message: string }[] }).checks
  const c = checks.find((x) => x.id === 'keel-board:projects')
  assert.equal(c?.ok, false)
  assert.equal(c?.level, 'warn')
  assert.match(c?.message ?? '', new RegExp(`gone \\(${r.ids[0]}\\): its folder is not on this Mac`))
  assert.ok(!c?.message.includes(r.ids[1]), 'a followed project is not named')
  assert.ok(!c?.message.includes(r.ids[2]), 'a project with its board off is not expected')
})

test('keel-board:projects: not followed yet, followed → ok, and an empty list', () => {
  const r = multiDoctor({ version: V2, projects: [['kept', true]] })
  // Not followed yet: named, with the daemon as the reason (not a missing folder).
  const c = r.check('keel-board:projects')
  assert.equal(c?.ok, false)
  assert.ok(c?.message.includes(r.ids[0]))
  assert.doesNotMatch(c?.message ?? '', /not on this Mac/)
  // Followed: ok, and a project with its board off is not expected to be.
  const ok = multiDoctor({ version: V2, projects: [['kept', true], ['quiet', false]], trackAll: true }).check('keel-board:projects')
  assert.equal(ok?.ok, true)
  assert.equal(ok?.level, 'info')
  // An empty list: nothing to follow.
  assert.equal(multiDoctor({ version: V2 }).check('keel-board:projects')?.ok, true)
})

// ── projects:sync (docs/project-layers-contract.md, section 8) ──────────────────

const synced = (problems: string[] = []) => (ids: string[]) => ({
  lastSyncAt: '2026-12-14T09:00:00Z',
  projects: Object.fromEntries(ids.map((id) => [id, { hasProfile: true, problems }])),
})

test('projects:sync: synced and recent → ok; nothing synced yet → a warning; a project with problems → an error naming it', () => {
  const ok = multiDoctor({ version: V2, projects: [['kept', true]], sync: synced(), daemon: true }).check('projects:sync')
  assert.equal(ok?.ok, true)
  assert.equal(ok?.level, 'info')
  assert.match(ok?.message ?? '', /last sync 2026-12-14T09:00:00Z/)

  const none = multiDoctor({ version: V2, projects: [['kept', true]], daemon: true }).check('projects:sync')
  assert.equal(none?.ok, false)
  assert.equal(none?.level, 'warn')
  assert.match(none?.message ?? '', /has not synced this Mac's project settings yet/)
  assert.equal(none?.fix, 'keel board start')
  assert.equal(multiDoctor({ version: V2, daemon: true }).check('projects:sync'), undefined, 'no project, nothing to sync: no line')

  const bad = multiDoctor({
    version: V2,
    projects: [['kept', true], ['other', true]],
    sync: (ids) => ({ lastSyncAt: 'x', projects: { [ids[0]]: { hasProfile: true, problems: [] }, [ids[1]]: { hasProfile: true, problems: ['rules[0]: plugin ks-x was not found on this Mac', 'worktree.copy[1]: no'] } } }),
    daemon: true,
  })
  const c = bad.check('projects:sync')
  assert.equal(c?.ok, false)
  assert.equal(c?.level, 'error')
  assert.ok(c?.message.includes(bad.ids[1]), 'the project with problems is named')
  assert.ok(!c?.message.includes(bad.ids[0]))
  assert.match(c?.message ?? '', /rules\[0\]: plugin ks-x was not found on this Mac; worktree\.copy\[1\]: no/)

  const garbage = multiDoctor({ version: V2, projects: [['kept', true]], sync: 'not json', daemon: true }).check('projects:sync')
  assert.equal(garbage?.level, 'warn')
  assert.match(garbage?.message ?? '', /is not readable/)
})

test('projects:sync: a sync file over an hour old is a warning only while the daemon is not running', () => {
  const stale = multiDoctor({ version: V2, projects: [['kept', true]], sync: synced(), syncAgeHours: 3, daemon: false }).check('projects:sync')
  assert.equal(stale?.ok, false)
  assert.equal(stale?.level, 'warn')
  assert.match(stale?.message ?? '', /last synced over an hour ago and keel-board's daemon is not running/)
  assert.equal(stale?.fix, 'keel board start')
  assert.equal(multiDoctor({ version: V2, projects: [['kept', true]], sync: synced(), syncAgeHours: 3, daemon: true }).check('projects:sync')?.ok, true, 'a running daemon: old is fine')
  assert.equal(multiDoctor({ version: V2, projects: [['kept', true]], sync: synced(), syncAgeHours: 0.5, daemon: false }).check('projects:sync')?.ok, true, 'recent: fine without it')
  // Problems are the louder finding, whatever the age.
  assert.equal(multiDoctor({ version: V2, projects: [['kept', true]], sync: synced(['rules[0]: x']), syncAgeHours: 3, daemon: false }).check('projects:sync')?.level, 'error')
})

test('projects:sync: a project list that does not parse is an error, with the copy that is read meanwhile', () => {
  const noCopy = multiDoctor({ version: V2, projects: [['kept', true]], sync: synced(), daemon: true, broken: {} })
  const a = noCopy.check('projects:sync')
  assert.equal(a?.level, 'error')
  assert.equal(a?.ok, false)
  assert.match(a?.message ?? '', /projects\.json is not valid JSON/)
  assert.match(a?.message ?? '', /no last good copy/)
  assert.match(noCopy.check('projects')?.message ?? '', /not readable, so the Keel hooks run nowhere/)

  const withCopy = multiDoctor({ version: V2, projects: [['kept', true]], sync: synced(), daemon: true, broken: { lastGood: true } })
  const b = withCopy.check('projects:sync')
  assert.equal(b?.level, 'error')
  assert.match(b?.message ?? '', /last good copy is read until it is fixed/)
  assert.match(withCopy.check('projects')?.message ?? '', /read keel-board's last good copy meanwhile/)
})

// ── keel-setup memory link: one folder name per project ───────────────────────

function memoryFixture() {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-memory-')))
  const cfg = join(home, '.config', 'keel')
  const file = join(cfg, 'projects.json')
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  // A clone with a bare remote, so the link's push works.
  const remote = join(home, 'remote.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
  const clone = join(home, 'claude-memory')
  execFileSync('git', ['clone', '-q', remote, clone], { stdio: 'ignore' })
  git(clone, 'checkout', '-q', '-b', 'main')
  writeFileSync(join(clone, 'README.md'), 'x\n')
  git(clone, 'add', '-A')
  git(clone, 'commit', '-q', '-m', 'init')
  git(clone, 'push', '-q', '-u', 'origin', 'main')
  const project = (rel: string) => {
    const dir = join(home, rel)
    mkdirSync(dir, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main', dir])
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'first')
    const r = planAdd(dir, { file, home })
    writeRegistry(r.registry, file)
    return dir
  }
  const link = (args: string[]) =>
    spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['memory', 'link', ...args, '--yes'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: home, KEEL_CONFIG_DIR: cfg, KEEL_MEMORY_DIR: clone, KEEL_SECURITY_BIN: '/usr/bin/false', KSC_LEGACY_FILES: '' },
      timeout: 90_000,
    })
  const auto = (dir: string): string | undefined => {
    try {
      return JSON.parse(readFileSync(join(dir, '.claude', 'settings.local.json'), 'utf8')).autoMemoryDirectory
    } catch {
      return undefined
    }
  }
  return { home, clone, project, link, auto }
}

test('memory link: refused when another linked project on this Mac already uses the folder name; --as names another; nothing is renamed', () => {
  const m = memoryFixture()
  const a = m.project('a/app')
  const b = m.project('b/app')
  const first = m.link([a])
  assert.equal(first.status, 0, first.stdout + first.stderr)
  assert.equal(m.auto(a), '~/claude-memory/app')
  assert.ok(existsSync(join(m.clone, 'app', 'MEMORY.md')))

  // The second project of the same folder name: refused, and it says which one and how to go on.
  const second = m.link([b])
  assert.equal(second.status, 1)
  assert.ok(second.stdout.includes(a), 'names the project that has the folder')
  assert.match(second.stdout, /--as <folder>/)
  assert.equal(m.auto(b), undefined, 'nothing written for it')

  // --as: another folder.
  const named = m.link([b, '--as', 'app-b'])
  assert.equal(named.status, 0, named.stdout + named.stderr)
  assert.equal(m.auto(b), '~/claude-memory/app-b')
  assert.ok(existsSync(join(m.clone, 'app-b', 'MEMORY.md')))
  // The first project's folder is untouched, and re-linking it keeps its name.
  assert.equal(m.auto(a), '~/claude-memory/app')
  assert.equal(m.link([a]).status, 0)
  assert.equal(m.auto(a), '~/claude-memory/app')
  // Re-linking the renamed one without --as keeps app-b (never renamed back to "app").
  assert.equal(m.link([b]).status, 0)
  assert.equal(m.auto(b), '~/claude-memory/app-b')
  // --as that is taken, or not a plain name, or with two projects: refused.
  const c = m.project('c/other')
  assert.equal(m.link([c, '--as', 'app']).status, 1)
  assert.equal(m.link([c, '--as', '../x']).status, 2)
  assert.equal(m.link([a, c, '--as', 'x']).status, 2)
})

test('memory link: two projects of one folder name in one call are refused before anything is written', () => {
  const m = memoryFixture()
  const a = m.project('a/app')
  const b = m.project('b/app')
  const r = m.link([a, b])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /another project in this call uses that folder name/)
  assert.equal(m.auto(a), undefined)
  assert.equal(existsSync(join(m.clone, 'app')), false)
})

// `keel-setup deps` and `apply` cover every copy the commands can run: the one the
// script was started from AND the live one (the shims' versioned install), which a
// full-path run from the marketplace copy used to leave without node_modules.
function depsEnv(live: string) {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-deps-')))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  const fakebin = join(home, 'fakebin')
  mkdirSync(fakebin, { recursive: true })
  writeFileSync(join(fakebin, 'npm'), '#!/bin/bash\nexit 1\n', { mode: 0o755 })
  return {
    home,
    env: {
      PATH: `${fakebin}:${process.env.PATH ?? ''}`,
      HOME: home,
      SHELL: '/bin/zsh',
      KEEL_ROOT_KEEL: live,
      KEEL_SECURITY_BIN: '/usr/bin/false',
      KEEL_LAUNCHCTL_BIN: '/usr/bin/false',
      KSC_LEGACY_FILES: '',
      KEEL_CLAUDE_BIN: '/usr/bin/false',
    },
  }
}

test('deps: reports both the running copy and the live copy', () => {
  const live = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-live-'))
  mkdirSync(join(live, 'scripts', 'node_modules', 'tsx'), { recursive: true })
  const { env } = depsEnv(live)
  const r = spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['deps'], { encoding: 'utf8', env, timeout: 60_000 })
  const out = `${r.stdout}${r.stderr}`
  assert.ok(out.includes(`(${live})`), out)
  assert.ok(out.includes(`(${SCRIPTS_DIR.replace(/\/scripts$/, '')})`), out)
})

test('apply: installs CLI dependencies into the live copy too, quiet when all are there', () => {
  const live = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-live-'))
  mkdirSync(join(live, 'scripts'), { recursive: true }) // no node_modules
  const { env } = depsEnv(live)
  const r = spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['apply'], { encoding: 'utf8', env, timeout: 120_000, input: '' })
  const out = `${r.stdout}${r.stderr}`
  assert.match(out, /== keel CLI dependencies/)
  assert.ok(out.includes(`not installed (${live};`), out)
  // with every copy installed, apply says nothing about it
  mkdirSync(join(live, 'scripts', 'node_modules', 'tsx'), { recursive: true })
  const q = spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['apply'], { encoding: 'utf8', env, timeout: 120_000, input: '' })
  assert.doesNotMatch(`${q.stdout}${q.stderr}`, /== keel CLI dependencies/)
})

// The names before `keel <subcommand>` are gone (keel 2.15.0): apply removes any shim
// left of them and moves the status line to `keel statusline`; claude-settings --yes
// prunes their sandbox entries.
test('old keel names: their shims go, the status line moves, their sandbox entries are pruned', () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-setup-'))
  const bin = join(home, '.local', 'bin')
  mkdirSync(bin, { recursive: true })
  mkdirSync(join(home, '.claude'), { recursive: true })
  const proj = join(home, 'proj')
  mkdirSync(join(proj, '.claude'), { recursive: true })
  const settings = join(home, '.claude', 'settings.json')
  const sandbox = (excluded: string[]) =>
    writeFileSync(settings, JSON.stringify({ sandbox: { enabled: true, excludedCommands: excluded } }))
  sandbox(['keel-setup', 'keel-setup *', 'claude-keel-restart', 'claude-keel-restart *'])
  const old = ['keel-setup', 'claude-keel', 'claude-keel-restart', 'statusline', 'keel-root']
  for (const c of old) writeFileSync(join(bin, c), `#!/bin/bash\n# keel-shim v3\nn=keel c=${c}\nexit 0\n`, { mode: 0o755 })
  const local = join(proj, '.claude', 'settings.local.json')
  writeFileSync(local, JSON.stringify({ statusLine: { type: 'command', command: '~/.local/bin/statusline' } }))
  const env = {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    SHELL: '/bin/zsh',
    KEEL_ROOT_KEEL: join(SCRIPTS_DIR, '..'),
    KEEL_SECURITY_BIN: '/usr/bin/false',
    KSC_LEGACY_FILES: '',
    KEEL_CLAUDE_BIN: '/usr/bin/false',
    KEEL_PROJECT_ROOT_PATH: proj,
  }
  const apply = () => spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['apply']  /* no --yes: apply would write Claude's settings too */, { encoding: 'utf8', env, timeout: 120_000, input: '' })
  const doctor = () => {
    const r = spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['doctor', '--json'], { encoding: 'utf8', env, timeout: 60_000 })
    return (JSON.parse(r.stdout) as { checks: { id: string; ok: boolean; message: string; fix: string | null }[] }).checks
  }

  // apply: the keel shim is written, every old one goes (they have no bin/ copy any
  // more), and the status line moves.
  apply()
  assert.ok(existsSync(join(bin, 'keel')), 'the keel shim is written')
  for (const c of old) assert.ok(!existsSync(join(bin, c)), `${c} is removed`)
  assert.equal(JSON.parse(readFileSync(local, 'utf8')).statusLine.command, '~/.local/bin/keel statusline')

  // Only the old names excluded: setup runs in the sandbox, so --self comes first.
  assert.match(doctor().find((c) => c.id === 'sandbox:keel-setup')?.fix ?? '', /^! keel setup claude-settings --self/)

  // claude-settings --yes adds the new entries and prunes the old.
  sandbox(['keel setup', 'keel setup *', 'keel-setup', 'keel-setup *', 'claude-keel-restart', 'claude-keel-restart *'])
  spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['claude-settings', '--yes'], { encoding: 'utf8', env, timeout: 60_000 })
  const ex = JSON.parse(readFileSync(settings, 'utf8')).sandbox.excludedCommands as string[]
  for (const e of ['keel setup', 'keel setup *', 'keel doctor', 'keel update *', 'keel session restart *', 'keel master stop *']) assert.ok(ex.includes(e), e)
  for (const e of ['keel-setup', 'keel-setup *', 'claude-keel-restart *']) assert.ok(!ex.includes(e), `${e} is removed`)
  assert.ok(!ex.includes('keel root *'), 'keel root stays sandboxed')
  assert.equal(doctor().find((c) => c.id === 'sandbox')?.ok, true)
})

// keel-messaging's command (keel-messaging 0.1.0): a shim and a sandbox exclude, only on a
// Mac where the plugin is found, as for keel-board and keel-linear.
test('keel-messaging: shim and sandbox exclude where the plugin is found, and the shim runs it', () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-setup-'))
  const bin = join(home, '.local', 'bin')
  mkdirSync(join(home, '.claude'), { recursive: true })
  const proj = join(home, 'proj')
  mkdirSync(join(proj, '.claude'), { recursive: true })
  const settings = join(home, '.claude', 'settings.json')
  writeFileSync(settings, JSON.stringify({ sandbox: { enabled: true, excludedCommands: ['keel setup', 'keel setup *'] } }))
  const plugin = join(SCRIPTS_DIR, '..', '..', 'keel-messaging')
  const env = (): Record<string, string> => ({
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    SHELL: '/bin/zsh',
    KEEL_ROOT_KEEL: join(SCRIPTS_DIR, '..'),
    KEEL_ROOT_KEEL_MESSAGING: plugin,
    KEEL_ROOT_KEEL_BOARD: join(home, 'none'),
    KEEL_ROOT_KEEL_LINEAR: join(home, 'none'),
    KEEL_ROOT_KEEL_SLACK: join(home, 'none'),
    KEEL_ROOT_KEEL_GRAIN: join(home, 'none'),
    KEEL_SECURITY_BIN: '/usr/bin/false',
    KSC_LEGACY_FILES: '',
    KEEL_CLAUDE_BIN: '/usr/bin/false',
    KEEL_PROJECT_ROOT_PATH: proj,
  })
  const setup = (...args: string[]) =>
    spawnSync(join(SCRIPTS_DIR, 'keel-setup'), args, { encoding: 'utf8', env: env(), timeout: 120_000, input: '' })
  const excluded = () => JSON.parse(readFileSync(settings, 'utf8')).sandbox.excludedCommands as string[]

  // The shim, both entries (a plugin that is not found gets neither: the same code as keel-board's), and the shim reaches the plugin's command.
  setup('apply', '--yes')
  setup('claude-settings', '--yes')
  assert.match(readFileSync(join(bin, 'keel-messaging'), 'utf8'), /^n=keel-messaging c=keel-messaging$/m)
  for (const e of ['keel-messaging', 'keel-messaging *']) assert.ok(excluded().includes(e), e)
  const r = spawnSync(join(bin, 'keel-messaging'), ['send'], { encoding: 'utf8', env: env(), timeout: 30_000 })
  assert.equal(r.status, 1, r.stderr)
  assert.match(r.stderr, /usage: keel-messaging send/)
})

// The knowledge base of each listed project (its profile's knowledge.path) is writable in Claude's sandbox: an
// allowWrite entry in the project's main checkout .claude/settings.local.json, merged in, never twice (docs/codex-sandbox-fixes-plan.md, section 3).
test('claude-settings: each listed project gets its knowledge base in its own settings.local.json, merge only, no duplicates; the doctor line follows', () => {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-setup-')))
  const cfg = join(home, '.keel', 'config')
  mkdirSync(cfg, { recursive: true })
  mkdirSync(join(home, '.claude'), { recursive: true })
  const user = join(home, '.claude', 'settings.json')
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const project = (name: string) => {
    const dir = join(home, 'work', name)
    mkdirSync(join(dir, '.claude'), { recursive: true })
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'one')
    return dir
  }
  const a = project('a'), b = project('b'), c = project('c')
  mkdirSync(join(home, 'git', 'kb-a'), { recursive: true })
  mkdirSync(join(home, 'git', 'kb-b'), { recursive: true })
  const entry = (id: string, root: string, kb?: string) => [id, { id, name: id, roots: [root], remotes: [], ...(kb ? { keelProfile: { knowledge: { path: kb } } } : {}) }]
  writeFileSync(join(cfg, 'projects.json'), JSON.stringify({ v: 1, projects: Object.fromEntries([entry('pa', a, '~/git/kb-a'), entry('pb', b, '~/git/kb-b'), entry('pc', c)]) }))
  // a: other keys and another entry already there; b: its folder is already in the user's file, in the absolute form.
  const local = join(a, '.claude', 'settings.local.json')
  const aBefore = { theme: 'dark', enabledPlugins: { 'x@y': true }, sandbox: { filesystem: { allowWrite: ['/elsewhere'] }, excludedCommands: ['q'] } }
  writeFileSync(local, JSON.stringify(aBefore))
  writeFileSync(user, JSON.stringify({ sandbox: { enabled: true, excludedCommands: ['keel setup', 'keel setup *'], filesystem: { allowWrite: [join(home, 'git', 'kb-b')] } } }))
  const env = { PATH: process.env.PATH ?? '', HOME: home, KEEL_CONFIG_DIR: cfg, KEEL_SECURITY_BIN: '/usr/bin/false', KSC_LEGACY_FILES: '', KEEL_CLAUDE_BIN: '/usr/bin/false' }
  const doctor = () =>
    (JSON.parse(spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['doctor', '--json'], { encoding: 'utf8', env, timeout: 60_000 }).stdout) as { checks: { id: string; ok: boolean; message: string; fix: string | null }[] }).checks.find((x) => x.id === 'claude:sandbox')
  const apply = () => spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['claude-settings', '--yes'], { encoding: 'utf8', env, timeout: 60_000 })

  const before = doctor()
  assert.equal(before?.ok, false)
  assert.ok(before?.message.includes('~/git/kb-a (pa)'), before?.message)
  assert.ok(!before?.message.includes('kb-b'), 'already in the user file')
  assert.match(before?.fix ?? '', /keel setup claude-settings --yes/)

  const r = apply()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const after = JSON.parse(readFileSync(local, 'utf8'))
  assert.deepEqual(after, { ...aBefore, sandbox: { ...aBefore.sandbox, filesystem: { allowWrite: ['/elsewhere', '~/git/kb-a'] } } }, 'only the entry is added')
  assert.equal(existsSync(join(b, '.claude', 'settings.local.json')), false, 'b: already allowed in the user file, nothing written')
  assert.equal(existsSync(join(c, '.claude', 'settings.local.json')), false, 'c: no knowledge base')
  assert.equal(doctor()?.ok, true)

  // A second run changes nothing.
  const again = readFileSync(local, 'utf8')
  const r2 = apply()
  assert.equal(r2.status, 0, r2.stdout + r2.stderr)
  assert.equal(readFileSync(local, 'utf8'), again)
  assert.match(r2.stdout, /already has everything/)
})

test('claude-settings: the sandbox off writes no knowledge base entry; a file that is not JSON is left alone', () => {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-setup-')))
  const cfg = join(home, '.keel', 'config')
  mkdirSync(cfg, { recursive: true })
  mkdirSync(join(home, '.claude'), { recursive: true })
  const dir = join(home, 'work', 'a')
  mkdirSync(join(dir, '.claude'), { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main', dir])
  mkdirSync(join(home, 'kb'), { recursive: true })
  writeFileSync(join(cfg, 'projects.json'), JSON.stringify({ v: 1, projects: { pa: { id: 'pa', name: 'pa', roots: [dir], remotes: [], keelProfile: { knowledge: { path: '~/kb' } } } } }))
  const env = { PATH: process.env.PATH ?? '', HOME: home, KEEL_CONFIG_DIR: cfg, KEEL_SECURITY_BIN: '/usr/bin/false', KSC_LEGACY_FILES: '', KEEL_CLAUDE_BIN: '/usr/bin/false' }
  const local = join(dir, '.claude', 'settings.local.json')
  const apply = () => spawnSync(join(SCRIPTS_DIR, 'keel-setup'), ['claude-settings', '--yes'], { encoding: 'utf8', env, timeout: 60_000 })
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(.env)'] } }))
  apply()
  assert.equal(existsSync(local), false, 'sandbox off: nothing written')
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ sandbox: { enabled: true, excludedCommands: ['keel setup', 'keel setup *'] } }))
  writeFileSync(local, '{ not json')
  const r = apply()
  assert.equal(readFileSync(local, 'utf8'), '{ not json')
  assert.match(r.stdout, /is not valid JSON, so it was left alone/)
})

// Keel's own copy (docs/app-neutral-setup-plan.md, "Step 3"): `shims` makes the first copies from
// Claude Code's clone of the marketplace; `update` then runs in keel mode.
function copyFixture() {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-update-copy-')))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  mkdirSync(join(home, 'karmasuite'))
  const origin = join(home, 'origin')
  git(home, 'init', '-b', 'main', origin)
  mkdirSync(join(origin, '.claude-plugin'), { recursive: true })
  writeFileSync(join(origin, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'keel', plugins: [{ name: 'keel', source: './plugins/keel' }] }))
  pluginDir(join(origin, 'plugins', 'keel'), 'keel', '2.54.0')
  pluginDir(join(origin, 'plugins', 'keel', 'board'), 'keel-board', '2.54.0')
  stubCommands(home, join(origin, 'plugins', 'keel'), join(origin, 'plugins', 'keel', 'board'))
  git(origin, 'add', '-A')
  git(origin, 'commit', '-m', 'init')
  builtBoard(home, '2.54.0')
  const pd = join(home, '.claude', 'plugins')
  const mk = join(pd, 'marketplaces', 'keel')
  git(home, 'clone', origin, mk)
  writeFileSync(join(pd, 'known_marketplaces.json'), JSON.stringify({ keel: { source: { source: 'git', url: origin }, installLocation: mk } }))
  // A leftover keel-board install for the user in Claude Code; keel itself has no record (no app update).
  const cacheBoard = pluginDir(join(pd, 'cache', 'keel', 'keel-board', '0.2.0'), 'keel-board', '0.2.0')
  writeFileSync(join(pd, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'keel-board@keel': [{ scope: 'user', installPath: cacheBoard, version: '0.2.0' }] } }))
  const bin = join(home, 'stub-bin')
  exe(join(bin, 'claude'), CLAUDE_STUB.replace('__HOME__', home))
  const env = { KEEL_COPIES_URL: origin, KEEL_ROOT_KEEL_MASTER: join(home, 'none'), KEEL_ROOT_KEEL_BROWSER: join(home, 'none'), ...GIT_ENV }
  const release = (files: Record<string, string>) => {
    for (const [p, v] of Object.entries(files)) {
      pluginDir(join(origin, 'plugins', p), p, v)
      if (p === 'keel') pluginDir(join(origin, 'plugins', p, 'board'), 'keel-board', v)
    }
    git(origin, 'commit', '-am', 'release')
  }
  const setup = (args: string[]) =>
    spawnSync(join(SCRIPTS_DIR, 'keel-setup'), args, {
      encoding: 'utf8',
      cwd: home,
      env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: home, KEEL_SECURITY_BIN: '/usr/bin/false', KSC_LEGACY_FILES: '', KEEL_CLAUDE_BIN: join(bin, 'claude'), KEEL_PROJECT_ROOT_PATH: join(home, 'karmasuite'), ...env },
      timeout: 60_000,
    })
  const code = (p: string, v: string) => join(home, '.keel', 'plugins', p, 'code', v)
  return { home, origin, bin, env, release, setup, code }
}

test('shims: the first copies come from Claude Code\'s clone; the shims run them; the registry entry for a copied plugin goes', () => {
  const c = copyFixture()
  mkdirSync(join(c.home, '.keel', 'config'), { recursive: true })
  writeFileSync(join(c.home, '.keel', 'config', 'plugins.json'), JSON.stringify({ keel: { root: c.origin, mode: 'local' }, 'keel-browser': { root: join(c.home, 'karmasuite'), mode: 'local' } }))
  const r = c.setup(['shims'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readlinkSync(join(c.home, '.keel', 'plugins', 'keel', 'code', 'current')), '2.54.0')
  // keel-board is keel's board/: its `current` is a link into keel's.
  assert.equal(readlinkSync(join(c.home, '.keel', 'plugins', 'keel-board', 'code', 'current')), '../../keel/code/current/board')
  const shim = readFileSync(join(c.home, '.local', 'bin', 'keel-board'), 'utf8')
  assert.match(shim, /^# keel-shim-rev 5$/m)
  assert.match(shim, /^n=keel-board c=keel-board$/m)
  const reg = JSON.parse(readFileSync(join(c.home, '.keel', 'config', 'plugins.json'), 'utf8'))
  assert.deepEqual(Object.keys(reg), ['keel-browser'], 'keel has a copy now; keel-browser has none and keeps its entry')
})

test('update (keel mode): --check compares; update moves the pointers, runs the new copy\'s shims and restarts keel-board from its copy', () => {
  const c = copyFixture()
  assert.equal(c.setup(['shims']).status, 0)
  c.release({ keel: '2.55.0' })
  const chk = runUpdate(c.home, c.bin, ['--check', '--json'], c.env)
  assert.equal(chk.status, 0, chk.stderr)
  assert.equal(chk.out?.mode, 'keel')
  assert.equal(chk.out?.state, 'available')
  assert.equal(readlinkSync(join(c.home, '.keel', 'plugins', 'keel', 'code', 'current')), '2.54.0')
  const up = runUpdate(c.home, c.bin, ['--json'], c.env)
  assert.equal(up.status, 0, up.stderr)
  assert.equal(up.out?.state, 'updated', up.out?.reason ?? '')
  assert.deepEqual(up.out?.plugins.map((p) => [p.plugin, p.from, p.to]), [['keel', '2.54.0', '2.55.0']])
  assert.equal(readlinkSync(join(c.home, '.keel', 'plugins', 'keel', 'code', 'current')), '2.55.0')
  assert.deepEqual(lines(join(c.home, 'shims-calls')), [`${c.code('keel', '2.55.0')}|shims`])
  assert.equal(lines(join(c.home, 'flow-calls'))[0]?.split('|')[0], join(c.code('keel', '2.55.0'), 'board'))
  const again = runUpdate(c.home, c.bin, ['--json'], c.env)
  assert.equal(again.out?.state, 'current')
})

test('dev on|off: the marker sends every command to the clone; off goes back to Keel\'s copy', () => {
  const c = copyFixture()
  assert.equal(c.setup(['shims']).status, 0)
  const on = c.setup(['dev', 'on', c.origin])
  assert.equal(on.status, 0, on.stderr)
  assert.equal(JSON.parse(readFileSync(join(c.home, '.keel', 'config', 'dev.json'), 'utf8')).root, c.origin)
  const root = spawnSync('bash', ['-c', `. "${join(SCRIPTS_DIR, 'lib', 'keel-root.sh')}"; ksr_live_root keel-board`], { encoding: 'utf8', cwd: c.home, env: { PATH: process.env.PATH, HOME: c.home } })
  assert.equal(root.stdout, join(c.origin, 'plugins', 'keel', 'board'))
  assert.match(c.setup(['dev', 'status']).stdout, /^on: /)
  const off = c.setup(['dev', 'off'])
  assert.equal(off.status, 0, off.stderr)
  assert.ok(!existsSync(join(c.home, '.keel', 'config', 'dev.json')))
  assert.match(c.setup(['dev', 'status']).stdout, /^off/)
})

test('update (keel mode) with Claude Code installs: one plugins entry per plugin; the app\'s records under apps.claudeCode', () => {
  const c = copyFixture()
  const pd = join(c.home, '.claude', 'plugins')
  const cacheKeel = pluginDir(join(pd, 'cache', 'keel', 'keel', '2.54.0'), 'keel', '2.54.0')
  const ip = JSON.parse(readFileSync(join(pd, 'installed_plugins.json'), 'utf8'))
  ip.plugins['keel@keel'] = [{ scope: 'local', projectPath: join(c.home, 'karmasuite'), installPath: cacheKeel, version: '2.54.0' }]
  writeFileSync(join(pd, 'installed_plugins.json'), JSON.stringify(ip))
  assert.equal(c.setup(['shims']).status, 0)
  c.release({ keel: '2.55.0' })
  const up = runUpdate(c.home, c.bin, ['--json'], c.env)
  assert.equal(up.status, 0, up.stderr)
  const names = up.out?.plugins.map((p) => p.plugin) ?? []
  assert.deepEqual([...new Set(names)].sort(), [...names].sort(), 'no plugin twice')
  assert.deepEqual(up.out?.plugins.find((p) => p.plugin === 'keel') && [up.out.plugins.find((p) => p.plugin === 'keel')!.from, up.out.plugins.find((p) => p.plugin === 'keel')!.to], ['2.54.0', '2.55.0'])
  const apps = (up.out as unknown as { apps: { claudeCode?: { plugin: string }[] } }).apps
  assert.ok(apps.claudeCode?.some((p) => p.plugin === 'keel'), JSON.stringify(apps))
  assert.ok(lines(join(c.home, 'claude-calls')).some((l) => l.includes('plugin marketplace update keel')), 'the app part ran')
})
