// Run: node --import tsx --test lib/ks-setup.spec.ts
// `ks-setup doctor --json` is what /ks:setup reads: pin its shape, and that it
// reports missing config without touching anything (throwaway HOME).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { SCRIPTS_DIR } from './env.js'

test('doctor --json: mode, error count and well-formed checks', () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-setup-'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  const r = spawnSync(join(SCRIPTS_DIR, 'ks-setup'), ['doctor', '--json'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      KS_SECURITY_BIN: '/usr/bin/false',
      KSC_LEGACY_FILES: '',
      KS_CLAUDE_BIN: '/usr/bin/false',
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
  assert.match(linear?.fix ?? '', /ks-config secret linear\.LINEAR_API_KEY/)
  // The sandbox is off in these settings: nothing needs excluding.
  const sandbox = out.checks.find((c) => c.id === 'sandbox')
  assert.equal(sandbox?.ok, true)
  assert.equal(sandbox?.level, 'info')
  assert.equal(out.checks.find((c) => c.id === 'sandbox:ks-setup'), undefined)
})

test('doctor --json: sandbox on → ks-setup first, then the KS commands', () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-setup-'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ sandbox: { enabled: true } }))
  const r = spawnSync(join(SCRIPTS_DIR, 'ks-setup'), ['doctor', '--json'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: home, KS_SECURITY_BIN: '/usr/bin/false', KSC_LEGACY_FILES: '', KS_CLAUDE_BIN: '/usr/bin/false' },
    timeout: 60_000,
  })
  const out = JSON.parse(r.stdout) as { checks: { id: string; level: string; ok: boolean; fix: string | null }[] }
  const self = out.checks.find((c) => c.id === 'sandbox:ks-setup')
  assert.equal(self?.ok, false)
  assert.equal(self?.level, 'error')
  assert.equal(self?.fix, '! ks-setup claude-settings --self')
  const sandbox = out.checks.find((c) => c.id === 'sandbox')
  assert.equal(sandbox?.ok, false)
  assert.equal(sandbox?.level, 'warn')
})

test('doctor: a Keychain entry with an EMPTY value counts as unset', () => {
  // `security find-generic-password -w` exits 0 and prints only a newline for
  // an item stored with an empty password; the CLIs treat that as no token.
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-setup-'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  const sec = join(home, 'security')
  writeFileSync(sec, '#!/bin/sh\necho ""\nexit 0\n', { mode: 0o755 })
  const r = spawnSync(join(SCRIPTS_DIR, 'ks-setup'), ['doctor', '--json'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      KS_SECURITY_BIN: sec,
      KSC_LEGACY_FILES: '',
      KS_CLAUDE_BIN: '/usr/bin/false',
    },
    timeout: 60_000,
  })
  const out = JSON.parse(r.stdout) as { checks: { id: string; ok: boolean; fix: string | null }[] }
  const linear = out.checks.find((c) => c.id === 'config:LINEAR_API_KEY')
  assert.equal(linear?.ok, false)
  assert.match(linear?.fix ?? '', /ks-config secret linear\.LINEAR_API_KEY/)
})

test('claude-settings --yes adds the Keychain deny rules; doctor then passes secrets:deny', () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-setup-'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  const settings = join(home, '.claude', 'settings.json')
  writeFileSync(settings, JSON.stringify({ permissions: { deny: ['Read(.env)'] } }))
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    KS_SECURITY_BIN: '/usr/bin/false',
    KSC_LEGACY_FILES: '',
    KS_CLAUDE_BIN: '/usr/bin/false',
  }
  const before = JSON.parse(
    spawnSync(join(SCRIPTS_DIR, 'ks-setup'), ['doctor', '--json'], { encoding: 'utf8', env, timeout: 60_000 }).stdout,
  ) as { checks: { id: string; ok: boolean }[] }
  assert.equal(before.checks.find((c) => c.id === 'secrets:deny')?.ok, false)

  const r = spawnSync(join(SCRIPTS_DIR, 'ks-setup'), ['claude-settings', '--yes'], { encoding: 'utf8', env, timeout: 60_000 })
  assert.equal(r.status, 0, r.stderr)
  const s = JSON.parse(readFileSync(settings, 'utf8')) as { permissions: { deny: string[] } }
  assert.deepEqual(s.permissions.deny, ['Read(.env)', 'Bash(security *)', 'Bash(/usr/bin/security *)'])

  const after = JSON.parse(
    spawnSync(join(SCRIPTS_DIR, 'ks-setup'), ['doctor', '--json'], { encoding: 'utf8', env, timeout: 60_000 }).stdout,
  ) as { checks: { id: string; ok: boolean }[] }
  assert.equal(after.checks.find((c) => c.id === 'secrets:deny')?.ok, true)
})

// ks-flow:device — this device on the shared board. A fake `ks-flow` on PATH
// answers `device-id --json`; a fake daemon store-check (in the data dir, where
// bootstrap builds the real one) answers whether meta/settings exists.
function deviceDoctor(
  store: 'firestore' | 'pocketbase',
  check: object | null,
  version: object | null = null,
  files: Record<string, object> = {},
  envText: string | null = null,
) {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-setup-'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  const bin = join(home, 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'ks-flow'),
    '#!/bin/sh\n[ "$1 $2" = "device-id --json" ] && echo \'{"deviceId":"0123456789abcdef","defaultName":"Test Mac"}\' && exit 0\nexit 2\n',
    { mode: 0o755 },
  )
  const proj = join(home, 'karmasuite')
  mkdirSync(proj)
  const data = join(home, 'ks-flow-data')
  mkdirSync(join(data, 'daemon', 'dist'), { recursive: true })
  writeFileSync(join(data, 'project.conf'), '{}')
  writeFileSync(
    join(data, '.env'),
    envText ??
      (store === 'firestore'
        ? 'DB_PROVIDER=firestore\nFIRESTORE_MODE=cloud\nFIREBASE_PROJECT_ID=test-project\n'
        : 'DB_PROVIDER=pocketbase\n'),
  )
  if (version) writeFileSync(join(data, 'version-status.json'), JSON.stringify(version))
  // Extra files of ks-flow's data folder (door.json, links.json, peers/<id>/state.json, device.json…).
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(data, rel, '..'), { recursive: true })
    writeFileSync(join(data, rel), JSON.stringify(body))
  }
  // A Tailscale that is running and a Plannotator that knows no links: the doctor must never reach the real ones.
  writeFileSync(join(bin, 'plannotator'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  writeFileSync(join(bin, 'tailscale'), '#!/bin/sh\necho \'{"BackendState":"Running"}\'\n', { mode: 0o755 })
  if (check) {
    // Answers only when the doctor hands it this data dir.
    writeFileSync(
      join(data, 'daemon', 'dist', 'store-check.js'),
      `if (process.env.KS_FLOW_DATA === ${JSON.stringify(data)}) console.log(${JSON.stringify(JSON.stringify(check))})\n`,
    )
  }
  const env = {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    HOME: home,
    KS_SECURITY_BIN: '/usr/bin/false',
    KSC_LEGACY_FILES: '',
    KS_CLAUDE_BIN: '/usr/bin/false',
    KS_PROJECT_ROOT_PATH: proj,
    KS_FLOW_DATA: data,
  }
  const r = spawnSync(join(SCRIPTS_DIR, 'ks-setup'), ['doctor', '--json'], { encoding: 'utf8', env, timeout: 60_000 })
  const out = JSON.parse(r.stdout) as {
    checks: { id: string; level: string; ok: boolean; message: string; fix: string | null }[]
  }
  return {
    data,
    device: out.checks.find((c) => c.id === 'ks-flow:device'),
    version: out.checks.find((c) => c.id === 'ks-flow:version'),
    release: out.checks.find((c) => c.id === 'ks-flow:release'),
    door: out.checks.find((c) => c.id === 'ks-flow:door'),
    links: out.checks.find((c) => c.id === 'ks-flow:links'),
    master: out.checks.find((c) => c.id === 'ks-flow:master'),
    firestoreKey: out.checks.find((c) => c.id === 'ks-flow:firestore-key'),
    store: out.checks.find((c) => c.id === 'ks-flow:store'),
    versionOf: () => spawnSync(join(SCRIPTS_DIR, 'ks-setup'), ['version', '--json'], { encoding: 'utf8', env, timeout: 60_000 }),
    versionText: () => spawnSync(join(SCRIPTS_DIR, 'ks-setup'), ['version'], { encoding: 'utf8', env, timeout: 60_000 }),
    tailscale: out.checks.find((c) => c.id === 'tailscale'),
    remote: out.checks.find((c) => c.id === 'remote-control'),
    raw: r.stdout,
  }
}

test('ks-flow:device: Firestore part not copied yet → start the daemon, no backfill', () => {
  const { device } = deviceDoctor('firestore', { ok: true, devicesSetUp: false })
  assert.equal(device?.level, 'info')
  assert.equal(device?.ok, false)
  assert.match(device?.message ?? '', /this device: Test Mac \(0123456789abcdef\)/)
  assert.match(device?.message ?? '', /not copied yet/)
  assert.match(device?.fix ?? '', /^ks-flow start/)
  assert.doesNotMatch(`${device?.message} ${device?.fix}`, /backfill/)
})

test('ks-flow:device: set up → ok, names the master device', () => {
  const { device } = deviceDoctor('firestore', { ok: true, devicesSetUp: true, masterDeviceId: '0123456789abcdef' })
  assert.equal(device?.ok, true)
  assert.match(device?.message ?? '', /master device 0123456789abcdef \(this one\)/)
})

test('ks-flow:device: the store does not answer → unknown, not the backfill', () => {
  const { device } = deviceDoctor('firestore', { ok: false, error: 'no answer in 8s' })
  assert.equal(device?.ok, false)
  assert.match(device?.message ?? '', /unknown/)
  assert.doesNotMatch(device?.fix ?? '', /backfill/)
})

test('ks-flow:device: PocketBase → just the id and name', () => {
  const { device } = deviceDoctor('pocketbase', null)
  assert.equal(device?.ok, true)
  assert.equal(device?.message, 'this device: Test Mac (0123456789abcdef)')
})

// ks-flow:version — this device's ks-flow against the store's, from the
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

test('ks-flow:version: no status file yet → unknown, start the daemon', () => {
  const { version } = deviceDoctor('pocketbase', null)
  assert.equal(version?.ok, false)
  assert.equal(version?.level, 'info')
  assert.match(version?.message ?? '', /unknown/)
  assert.equal(version?.fix, 'ks-flow start')
})

test('ks-flow:version: up to date → ok with the version; a dev build says so', () => {
  const { version } = deviceDoctor('pocketbase', null, VERSION_BASE)
  assert.equal(version?.ok, true)
  assert.equal(version?.message, 'ks-flow 1.4.2 (data format 1), up to date with the linked Macs')
  const dev = deviceDoctor('pocketbase', null, { ...VERSION_BASE, dev: true, devReason: 'uncommitted changes' }).version
  assert.equal(dev?.ok, true)
  assert.match(dev?.message ?? '', /; dev build: uncommitted changes$/)
})

test('ks-flow:version: behind on the release → a warning naming both versions', () => {
  const { version } = deviceDoctor('pocketbase', null, { ...VERSION_BASE, storeVersion: '1.5.0', versionBehind: true })
  assert.equal(version?.level, 'warn')
  assert.equal(version?.ok, false)
  assert.equal(version?.message, "ks-flow 1.4.2 on this device is behind the linked Macs' 1.5.0; it updates itself")
  assert.equal(version?.fix, 'ks-flow update')
})

test('ks-flow:version: behind on the data format → an error: read-only, with the failed update', () => {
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
  assert.match(version?.message ?? '', /behind the linked Macs' data format \(schema 1 < 2\): they refuse its changes until it updates/)
  assert.match(version?.message ?? '', /the last update failed: the clone has uncommitted changes$/)
})

// ks-flow:release — the daemon's hourly `ks-setup update --check` (version-status.json .release).
test('ks-flow:release: absent → no line; available → a warning naming the versions; current → ok', () => {
  assert.equal(deviceDoctor('pocketbase', null, VERSION_BASE).release, undefined)
  const plugins = [
    { plugin: 'ks', installed: '1.0.6', latest: '1.0.7' },
    { plugin: 'ks-flow', installed: '0.3.0', latest: '0.3.0' },
  ]
  const avail = deviceDoctor('pocketbase', null, {
    ...VERSION_BASE,
    release: { checkedAt: '2026-11-16T10:00:00Z', state: 'available', plugins, reason: null },
  }).release
  assert.equal(avail?.level, 'warn')
  assert.equal(avail?.ok, false)
  assert.equal(avail?.message, 'a new KS release: ks 1.0.6 → 1.0.7 (checked 2026-11-16 10:00)')
  assert.match(avail?.fix ?? '', /^ks-setup update/)
  const cur = deviceDoctor('pocketbase', null, {
    ...VERSION_BASE,
    release: { checkedAt: '2026-11-16T10:00:00Z', state: 'current', plugins: [], reason: null },
  }).release
  assert.equal(cur?.ok, true)
})

// ks-flow:door and ks-flow:links — read only from the data folder (door.json,
// links.json, peers/<id>/state.json, device.json), never a token, never the network.
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const SECRET_OUT = 'tok-out-SECRET-1'
const SECRET_IN = 'tok-in-SECRET-2'
const LINK_B = {
  v: 1,
  links: [{ deviceId: 'devbbbbbbbb', name: 'Work Mac', address: 'https://work.tail.ts.net:8460', tokenOut: SECRET_OUT, tokenIn: SECRET_IN, linkedAt: ago(86_400_000) }],
}
const doorFile = (over: object = {}) => ({
  v: 1,
  port: 4327,
  tailnetPort: 8460,
  address: 'https://mac.tail.ts.net:8460',
  published: true,
  error: null,
  updatedAt: ago(60_000),
  ...over,
})
const peerState = (over: object = {}) => ({
  v: 1,
  deviceId: 'devbbbbbbbb',
  name: 'Work Mac',
  address: 'https://work.tail.ts.net:8460',
  online: true,
  error: null,
  unlinked: false,
  seenAt: ago(10_000),
  hello: { protocol: 1, deviceId: 'devbbbbbbbb', name: 'Work Mac', version: '1.4.2', schemaVersion: 1 },
  ...over,
})
const peerDevice = (doc: object = {}) => ({ v: 1, updatedAt: ago(10_000), docs: { devbbbbbbbb: { deviceId: 'devbbbbbbbb', label: 'B', name: 'Work Mac', daemonVersion: '1.4.2', schemaVersion: 1, ...doc } } })

test('ks-flow:door and ks-flow:links: no link at all → a quiet ok "none", never a warning (one Mac is normal)', () => {
  const none = deviceDoctor('pocketbase', null, VERSION_BASE)
  assert.deepEqual([none.door?.level, none.door?.ok], ['info', true])
  assert.match(none.door?.message ?? '', /none open now; no Mac is linked/)
  assert.deepEqual([none.links?.level, none.links?.ok], ['info', true])
  assert.match(none.links?.message ?? '', /^ks-flow links: none/)
  const open = deviceDoctor('pocketbase', null, VERSION_BASE, { 'door.json': doorFile({ address: null, published: false, error: 'no device is linked yet' }) })
  assert.deepEqual([open.door?.level, open.door?.ok], ['info', true])
  assert.equal(open.door?.message, 'ks-flow door: listens on 127.0.0.1:4327; no Mac is linked, so nothing is published (one Mac needs no link)')
})

test('ks-flow:door and ks-flow:links: a link that is online → ok, one line, no token anywhere', () => {
  const r = deviceDoctor('pocketbase', null, VERSION_BASE, {
    'door.json': doorFile(),
    'links.json': LINK_B,
    'peers/devbbbbbbbb/state.json': peerState(),
    'peers/devbbbbbbbb/device.json': peerDevice(),
  })
  assert.deepEqual([r.door?.level, r.door?.ok], ['info', true])
  assert.equal(r.door?.message, 'ks-flow door: published at https://mac.tail.ts.net:8460 (local port 4327)')
  assert.deepEqual([r.links?.level, r.links?.ok], ['info', true])
  assert.equal(r.links?.message, 'ks-flow links: 1 linked Mac(s)\n    B · Work Mac: online')
  assert.ok(!r.raw.includes(SECRET_OUT) && !r.raw.includes(SECRET_IN), 'the doctor never prints a link token')
})

test('ks-flow:links: a link that is away is information (a Mac that sleeps is normal), with since when', () => {
  const seenAt = '2026-11-28T14:05:30.000Z'
  const r = deviceDoctor('pocketbase', null, VERSION_BASE, {
    'door.json': doorFile(),
    'links.json': LINK_B,
    'peers/devbbbbbbbb/state.json': peerState({ online: false, seenAt, error: 'fetch failed' }),
    'peers/devbbbbbbbb/device.json': peerDevice(),
  })
  assert.deepEqual([r.links?.level, r.links?.ok], ['info', true])
  assert.equal(r.links?.message, 'ks-flow links: 1 linked Mac(s)\n    B · Work Mac: away since 2026-11-28 14:05 UTC (fetch failed)')
  // "online" in a file nobody keeps (the daemon stopped) is away, too.
  const stale = deviceDoctor('pocketbase', null, VERSION_BASE, {
    'door.json': doorFile(),
    'links.json': LINK_B,
    'peers/devbbbbbbbb/state.json': peerState({ online: true, seenAt: ago(3_600_000) }),
  })
  assert.match(stale.links?.message ?? '', /Work Mac: away since /)
})

test('ks-flow:links: unlinked there → a warning that says to run ks-flow unlink here too', () => {
  const r = deviceDoctor('pocketbase', null, VERSION_BASE, {
    'door.json': doorFile(),
    'links.json': LINK_B,
    'peers/devbbbbbbbb/state.json': peerState({ online: false, unlinked: true }),
    'peers/devbbbbbbbb/device.json': peerDevice(),
  })
  assert.deepEqual([r.links?.level, r.links?.ok], ['warn', false])
  assert.match(r.links?.message ?? '', /B · Work Mac: unlinked there \(it removed the link\): run ks-flow unlink here too/)
  assert.match(r.links?.fix ?? '', /^ks-flow unlink B /)
})

test('ks-flow:links: a Mac on an older data format needs update (warning); an older release only is named, not a warning', () => {
  const old = deviceDoctor('pocketbase', null, { ...VERSION_BASE, version: '1.5.0', schemaVersion: 2 }, {
    'door.json': doorFile(),
    'links.json': LINK_B,
    'peers/devbbbbbbbb/state.json': peerState(),
    'peers/devbbbbbbbb/device.json': peerDevice(),
  })
  assert.deepEqual([old.links?.level, old.links?.ok], ['warn', false])
  assert.match(old.links?.message ?? '', /Work Mac: online, needs update \(ks-flow 1\.4\.2, data format 1; this Mac has 1\.5\.0, 2\)/)
  assert.equal(old.links?.fix, 'on B · Work Mac: ks-flow update')
  const minor = deviceDoctor('pocketbase', null, { ...VERSION_BASE, version: '1.5.0', schemaVersion: 1 }, {
    'door.json': doorFile(),
    'links.json': LINK_B,
    'peers/devbbbbbbbb/state.json': peerState(),
    'peers/devbbbbbbbb/device.json': peerDevice(),
  })
  assert.deepEqual([minor.links?.level, minor.links?.ok], ['info', true])
  assert.match(minor.links?.message ?? '', /online, needs update/)
})

test('ks-flow:door: with a link, a door that is not open, has no address or is not published is a warning with the reason', () => {
  const base = { 'links.json': LINK_B, 'peers/devbbbbbbbb/state.json': peerState() }
  const none = deviceDoctor('pocketbase', null, VERSION_BASE, base)
  assert.deepEqual([none.door?.level, none.door?.ok], ['warn', false])
  assert.match(none.door?.message ?? '', /door is not open \(no door\.json\): the 1 linked Mac\(s\) cannot reach this one/)
  assert.match(none.door?.fix ?? '', /^ks-flow start/)
  const stale = deviceDoctor('pocketbase', null, VERSION_BASE, { ...base, 'door.json': doorFile({ updatedAt: ago(3_600_000) }) })
  assert.match(stale.door?.message ?? '', /door\.json is older than 15 minutes/)
  const noAddr = deviceDoctor('pocketbase', null, VERSION_BASE, { ...base, 'door.json': doorFile({ address: null, published: false, error: 'Tailscale is not installed' }) })
  assert.equal(noAddr.door?.ok, false)
  assert.match(noAddr.door?.message ?? '', /listens on 127\.0\.0\.1:4327 but has no address on the tailnet: Tailscale is not installed/)
  const unpub = deviceDoctor('pocketbase', null, VERSION_BASE, { ...base, 'door.json': doorFile({ published: false, error: 'port 8460 is in use' }) })
  assert.equal(unpub.door?.ok, false)
  assert.match(unpub.door?.message ?? '', /has the address https:\/\/mac\.tail\.ts\.net:8460 but is not published on the tailnet: port 8460 is in use/)
})

test('2+ Macs on the board (device.json deviceCount, filled from the links) decides tailscale and Remote Control, on PocketBase too', () => {
  const one = deviceDoctor('pocketbase', null, VERSION_BASE, { 'device.json': { deviceId: 'x', defaultName: 'x', deviceCount: 1 } })
  assert.equal(one.tailscale, undefined, 'one Mac: no Tailscale check')
  assert.doesNotMatch(one.remote?.message ?? '', /linked on the ks-flow board/)
  const two = deviceDoctor('pocketbase', null, VERSION_BASE, { 'device.json': { deviceId: 'x', defaultName: 'x', deviceCount: 2 }, 'links.json': LINK_B })
  assert.equal(two.tailscale?.ok, true)
  assert.match(two.remote?.message ?? '', /^2 Macs are linked on the ks-flow board/)
})

// ── ks-setup update ─────────────────────────────────────────────────────────
// A throwaway HOME with Claude's plugin files, the karmasuite marketplace and
// its cache, and a stub `claude` that logs "<cwd>|<argv>" and acts like the
// real one on these files: `plugin marketplace update` applies $HOME/bump.json
// to the marketplace's plugin.json versions; `plugin update <p>@karmasuite
// --scope <s>` copies the entry's folder to cache/<p>/<new version> and points
// the entry (scope + cwd) at it. The cached ks has a stub scripts/ks-setup and
// ks-flow a stub bin/ks-flow, each logging where it ran from.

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
pd="$H/.claude/plugins"; mk="$pd/marketplaces/karmasuite"
case "$1 $2" in
  "plugin marketplace")
    [ -f "$H/bump.json" ] || exit 0
    for p in $(jq -r 'keys[]' "$H/bump.json"); do
      f="$mk/plugins/$p/.claude-plugin/plugin.json"
      jq --arg v "$(jq -r --arg p "$p" '.[$p]' "$H/bump.json")" '.version = $v' "$f" >"$f.t" && mv "$f.t" "$f"
    done ;;
  "plugin update")
    id="$3"; p="$(printf %s "$id" | cut -d@ -f1)"; s="$5"; pp="$PWD"; [ "$s" = user ] && pp=""
    [ -f "$H/fail-$p" ] && { echo "boom: $p"; exit 1; }
    v="$(jq -r .version "$mk/plugins/$p/.claude-plugin/plugin.json")"
    old="$(jq -r --arg id "$id" --arg s "$s" --arg pp "$pp" '.plugins[$id][] | select(.scope == $s and (.projectPath // "") == $pp) | .installPath' "$pd/installed_plugins.json" | head -1)"
    new="$pd/cache/karmasuite/$p/$v"
    if [ ! -d "$new" ]; then
      cp -R "$old" "$new"
      jq --arg v "$v" '.version = $v' "$new/.claude-plugin/plugin.json" >"$new/t" && mv "$new/t" "$new/.claude-plugin/plugin.json"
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
/** Stubs for the copy's own ks-setup (shims) and ks-flow (restart): they log their folder. */
function stubCommands(home: string, ks: string | null, flow: string | null) {
  if (ks) exe(join(ks, 'scripts', 'ks-setup'), `#!/bin/bash\nprintf '%s|%s\\n' "$(cd "$(dirname "$0")/.." && pwd)" "$*" >> "${home}/shims-calls"\n`)
  if (flow) {
    exe(
      join(flow, 'bin', 'ks-flow'),
      `#!/bin/bash\nprintf '%s|%s|%s|NB=%s\\n' "$(cd "$(dirname "$0")/.." && pwd)" "$PWD" "$*" "$KS_FLOW_NO_BROWSER" >> "${home}/flow-calls"\n`,
    )
  }
}

function marketplaceFixture() {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-update-')))
  const pd = join(home, '.claude', 'plugins')
  const mk = join(pd, 'marketplaces', 'karmasuite')
  const cache = join(pd, 'cache', 'karmasuite')
  const proj = join(home, 'karmasuite')
  const wt1 = join(home, 'worktrees', 'kar-1')
  const wt2 = join(home, 'worktrees', 'kar-2-removed') // never created: the worktree is gone
  mkdirSync(proj, { recursive: true })
  mkdirSync(wt1, { recursive: true })
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  const versions: Record<string, string> = { 'ks-suite': '1.0.0', ks: '1.0.6', 'ks-flow': '0.2.2' }
  for (const [p, v] of Object.entries(versions)) {
    pluginDir(join(mk, 'plugins', p), p, v)
    pluginDir(join(cache, p, v), p, v)
  }
  stubCommands(home, join(cache, 'ks', '1.0.6'), join(cache, 'ks-flow', '0.2.2'))
  mkdirSync(join(mk, '.claude-plugin'), { recursive: true })
  writeFileSync(
    join(mk, '.claude-plugin', 'marketplace.json'),
    JSON.stringify({ name: 'karmasuite', plugins: Object.entries(versions).map(([name, version]) => ({ name, source: `./plugins/${name}`, version })) }),
  )
  writeFileSync(
    join(pd, 'known_marketplaces.json'),
    JSON.stringify({ karmasuite: { source: { source: 'github', repo: 'example/ks' }, installLocation: mk } }),
  )
  const entry = (p: string, projectPath: string) => ({
    scope: 'local',
    projectPath,
    installPath: join(cache, p, versions[p]),
    version: versions[p],
  })
  writeFileSync(
    join(pd, 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'ks-suite@karmasuite': [entry('ks-suite', proj)],
        'ks@karmasuite': [entry('ks', proj), entry('ks', wt1), entry('ks', wt2)],
        'ks-flow@karmasuite': [entry('ks-flow', proj), entry('ks-flow', wt1)],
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
  const r = spawnSync(join(SCRIPTS_DIR, 'ks-setup'), ['update', ...args], {
    encoding: 'utf8',
    cwd: home,
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HOME: home,
      KS_SECURITY_BIN: '/usr/bin/false',
      KSC_LEGACY_FILES: '',
      KS_CLAUDE_BIN: join(bin, 'claude'),
      KS_PROJECT_ROOT_PATH: join(home, 'karmasuite'),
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
  writeFileSync(join(f.home, 'bump.json'), JSON.stringify({ ks: '1.0.7', 'ks-flow': '0.3.0' }))
  const r = runUpdate(f.home, f.bin, ['--json'])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(lines(join(f.home, 'claude-calls')), [
    `${f.proj}|plugin marketplace update karmasuite`,
    `${f.proj}|plugin update ks@karmasuite --scope local --json`,
    `${f.wt1}|plugin update ks@karmasuite --scope local --json`,
    `${f.proj}|plugin update ks-flow@karmasuite --scope local --json`,
    `${f.wt1}|plugin update ks-flow@karmasuite --scope local --json`,
  ])
  const out = r.out!
  assert.equal(out.state, 'updated')
  assert.equal(out.mode, 'marketplace')
  assert.equal(out.reason, null)
  assert.equal(out.by, 'manual')
  assert.equal(out.log, join(f.home, '.config', 'ks', 'update.log'))
  const ks = out.plugins.find((p) => p.plugin === 'ks')
  assert.deepEqual(
    { from: ks?.from, to: ks?.to },
    { from: '1.0.6', to: '1.0.7' },
  )
  assert.deepEqual(ks?.projects, [
    { path: f.proj, scope: 'local', from: '1.0.6', to: '1.0.7', ok: true },
    { path: f.wt1, scope: 'local', from: '1.0.6', to: '1.0.7', ok: true },
  ])
  const suite = out.plugins.find((p) => p.plugin === 'ks-suite')
  assert.deepEqual(suite?.projects, [{ path: f.proj, scope: 'local', from: '1.0.0', to: '1.0.0', ok: true }])
  assert.ok(!r.stdout.includes('plugin marketplace'), 'stdout holds only the JSON')
  // The NEW copies ran: ks 1.0.7's ks-setup shims, ks-flow 0.3.0's update --no-fetch (no browser).
  assert.deepEqual(lines(join(f.home, 'shims-calls')), [`${join(f.cache, 'ks', '1.0.7')}|shims`])
  assert.deepEqual(lines(join(f.home, 'flow-calls')), [`${join(f.cache, 'ks-flow', '0.3.0')}|${f.proj}|update --no-fetch|NB=1`])
  assert.equal(out.restarted, true)
  assert.ok(!existsSync(join(f.home, '.config', 'ks', 'update.lock')), 'the lock is released')
  assert.match(readFileSync(out.log, 'utf8'), /\[ks-setup update\] done: updated: ks 1\.0\.6 → 1\.0\.7, ks-flow 0\.2\.2 → 0\.3\.0/)
})

test('update --check: only the marketplace refresh; reports what is available, installs nothing', () => {
  const f = marketplaceFixture()
  writeFileSync(join(f.home, 'bump.json'), JSON.stringify({ ks: '1.0.7' }))
  const before = readFileSync(join(f.pd, 'installed_plugins.json'), 'utf8')
  const r = runUpdate(f.home, f.bin, ['--check', '--json', '--auto'])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(lines(join(f.home, 'claude-calls')), [`${f.proj}|plugin marketplace update karmasuite`])
  assert.equal(readFileSync(join(f.pd, 'installed_plugins.json'), 'utf8'), before)
  assert.equal(r.out?.state, 'available')
  assert.equal(r.out?.by, 'auto')
  const ks = r.out?.plugins.find((p) => p.plugin === 'ks')
  assert.equal(ks?.to, '1.0.7')
  assert.deepEqual(ks?.projects.map((p) => p.ok), [false, false])
  assert.deepEqual(lines(join(f.home, 'flow-calls')), [])
})

test('update: nothing newer → current, no update calls, no restart', () => {
  const f = marketplaceFixture()
  const r = runUpdate(f.home, f.bin, ['--json'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.out?.state, 'current')
  assert.deepEqual(lines(join(f.home, 'claude-calls')), [`${f.proj}|plugin marketplace update karmasuite`])
  assert.deepEqual(lines(join(f.home, 'flow-calls')), [])
  assert.deepEqual(lines(join(f.home, 'shims-calls')), [])
})

test('update --no-restart: updates, refreshes the shims, leaves ks-flow running', () => {
  const f = marketplaceFixture()
  writeFileSync(join(f.home, 'bump.json'), JSON.stringify({ 'ks-flow': '0.3.0' }))
  const r = runUpdate(f.home, f.bin, ['--no-restart', '--json'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.out?.state, 'updated')
  assert.equal(r.out?.restarted, false)
  assert.deepEqual(lines(join(f.home, 'flow-calls')), [])
  assert.equal(lines(join(f.home, 'shims-calls')).length, 1)
})

test('update: a failed install → failed (exit 1), the others still updated', () => {
  const f = marketplaceFixture()
  writeFileSync(join(f.home, 'bump.json'), JSON.stringify({ ks: '1.0.7', 'ks-flow': '0.3.0' }))
  writeFileSync(join(f.home, 'fail-ks-flow'), '')
  const r = runUpdate(f.home, f.bin, ['--no-restart', '--json'])
  assert.equal(r.status, 1)
  assert.equal(r.out?.state, 'failed')
  assert.match(r.out?.reason ?? '', /ks-flow in .*: claude plugin update failed \(exit 1\): boom: ks-flow/)
  assert.deepEqual(r.out?.plugins.find((p) => p.plugin === 'ks')?.projects.map((p) => p.ok), [true, true])
  assert.deepEqual(r.out?.plugins.find((p) => p.plugin === 'ks-flow')?.projects.map((p) => p.ok), [false, false])
})

test('update: another run holds the lock → busy, exit 3, nothing runs; a stale lock is taken', () => {
  const f = marketplaceFixture()
  const lock = join(f.home, '.config', 'ks', 'update.lock')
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
  assert.match(readFileSync(join(f.home, '.config', 'ks', 'update.log'), 'utf8'), /stale update lock \(pid 999999/)
})

test('update: unknown option → usage, exit 2', () => {
  const f = marketplaceFixture()
  const r = runUpdate(f.home, f.bin, ['--bogus'])
  assert.equal(r.status, 2)
  assert.match(r.stderr, /unknown option --bogus/)
  assert.deepEqual(lines(join(f.home, 'claude-calls')), [])
})

// A clone: an "origin" bare repo, the clone the plugins run from (KS_ROOT_*), and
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
  pluginDir(join(seed, 'plugins', 'ks'), 'ks', '1.0.6')
  pluginDir(join(seed, 'plugins', 'ks-flow'), 'ks-flow', '0.2.2')
  stubCommands(home, join(seed, 'plugins', 'ks'), join(seed, 'plugins', 'ks-flow'))
  // the stubs log the folder they run from, so give each clone its own
  git(seed, 'add', '-A')
  git(seed, 'commit', '-m', 'init')
  git(seed, 'push', '-u', 'origin', 'main')
  const repo = join(home, 'ks')
  git(home, 'clone', origin, repo)
  const bin = join(home, 'stub-bin')
  exe(join(bin, 'claude'), CLAUDE_STUB.replace('__HOME__', home))
  const env = {
    KS_ROOT_KS: join(repo, 'plugins', 'ks'),
    KS_ROOT_KS_FLOW: join(repo, 'plugins', 'ks-flow'),
    KS_ROOT_KS_MASTER: join(home, 'none'),
    KS_ROOT_KS_BROWSER: join(home, 'none'),
    ...GIT_ENV,
  }
  const release = (files: Record<string, string>) => {
    for (const [p, v] of Object.entries(files)) pluginDir(join(seed, 'plugins', p), p, v)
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
  writeFileSync(join(c.repo, 'plugins', 'ks', '.claude-plugin', 'plugin.json'), '{"name":"ks","version":"9"}')
  const dirty = runUpdate(c.home, c.bin, ['--json'], c.env)
  assert.equal(dirty.status, 1)
  assert.match(dirty.out?.reason ?? '', /uncommitted changes/)
  assert.deepEqual(lines(join(c.home, 'claude-calls')), [], 'a clone never calls claude plugin')
})

test('update (clone): --check fetches and compares; update pulls, refreshes shims, restarts ks-flow', () => {
  const c = cloneFixture()
  const head = git(c.repo, 'rev-parse', 'HEAD')
  const none = runUpdate(c.home, c.bin, ['--check', '--json'], c.env)
  assert.equal(none.out?.state, 'current', none.stderr)

  c.release({ ks: '1.0.7', 'ks-flow': '0.3.0' })
  const chk = runUpdate(c.home, c.bin, ['--check', '--json'], c.env)
  assert.equal(chk.status, 0, chk.stderr)
  assert.equal(chk.out?.state, 'available')
  assert.deepEqual(
    chk.out?.plugins.map((p) => [p.plugin, p.from, p.to]),
    [
      ['ks', '1.0.6', '1.0.7'],
      ['ks-flow', '0.2.2', '0.3.0'],
    ],
  )
  assert.equal(git(c.repo, 'rev-parse', 'HEAD'), head, '--check does not pull')

  const r = runUpdate(c.home, c.bin, ['--json'], c.env)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.out?.state, 'updated')
  assert.notEqual(git(c.repo, 'rev-parse', 'HEAD'), head)
  assert.deepEqual(lines(join(c.home, 'shims-calls')), [`${join(c.repo, 'plugins', 'ks')}|shims`])
  assert.deepEqual(lines(join(c.home, 'flow-calls')), [`${join(c.repo, 'plugins', 'ks-flow')}|${join(c.home, 'karmasuite')}|update --no-fetch|NB=1`])
  assert.deepEqual(lines(join(c.home, 'claude-calls')), [])
})

test('shims: rewrites the v2 shims from this copy, prunes gone and marketplace registry entries', () => {
  const f = marketplaceFixture()
  const cfg = join(f.home, '.config', 'ks')
  mkdirSync(cfg, { recursive: true })
  writeFileSync(
    join(cfg, 'plugins.json'),
    JSON.stringify({
      ks: { root: join(f.cache, 'ks', '1.0.6'), mode: 'marketplace' },
      'ks-master': { root: join(f.home, 'gone'), mode: 'local' },
    }),
  )
  const r = spawnSync(join(SCRIPTS_DIR, 'ks-setup'), ['shims'], {
    encoding: 'utf8',
    cwd: f.home,
    env: { PATH: `${f.bin}:${process.env.PATH ?? ''}`, HOME: f.home, KS_SECURITY_BIN: '/usr/bin/false', KSC_LEGACY_FILES: '', KS_CLAUDE_BIN: join(f.bin, 'claude') },
    timeout: 60_000,
  })
  assert.equal(r.status, 0, r.stderr)
  // (ks-master and ks-browser may be recorded again: here they resolve to this clone's siblings)
  const reg = JSON.parse(readFileSync(join(cfg, 'plugins.json'), 'utf8')) as Record<string, { root: string; mode: string }>
  assert.equal(reg.ks, undefined, 'the marketplace-mode entry is dropped')
  assert.notEqual(reg['ks-master']?.root, join(f.home, 'gone'), 'the gone root is dropped')
  const shim = readFileSync(join(f.home, '.local', 'bin', 'ks-flow'), 'utf8')
  assert.match(shim, /^# ks-shim v2$/m)
  assert.deepEqual(lines(join(f.home, 'claude-calls')), [], 'never spawns claude')
})

test('ks-flow:master: a master that is neither this Mac nor linked (not even forgotten) → a warning ending with what to do; quiet otherwise', () => {
  const sentence = 'Choose this Mac as the master in Settings → Devices, or link the two Macs (ks-flow link --offer).'
  const files = (master: string | null, more: Record<string, object> = {}) => ({
    'device.json': { deviceId: 'devselfselfself', defaultName: 'Test Mac' },
    ...(master ? { 'board-settings.json': { masterDeviceId: master } } : {}),
    ...more,
  })
  const lost = deviceDoctor('pocketbase', null, VERSION_BASE, files('devgone'))
  assert.deepEqual([lost.master?.level, lost.master?.ok], ['warn', false])
  assert.match(lost.master?.message ?? '', /the master device \(devgone\) is not linked with this Mac, so reminders do not fire/)
  assert.equal(lost.master?.fix, sentence)
  // Quiet: no master named, this Mac, a linked Mac, a forgotten one.
  assert.equal(deviceDoctor('pocketbase', null, VERSION_BASE, files(null)).master, undefined)
  assert.equal(deviceDoctor('pocketbase', null, VERSION_BASE, files('devselfselfself')).master, undefined)
  assert.equal(deviceDoctor('pocketbase', null, VERSION_BASE, files('devbbbbbbbb', { 'links.json': LINK_B, 'peers/devbbbbbbbb/state.json': peerState() })).master, undefined)
  assert.equal(deviceDoctor('pocketbase', null, VERSION_BASE, files('devbbbbbbbb', { 'peers/devbbbbbbbb/state.json': peerState({ forgotten: true }) })).master, undefined)
})

test('ks-flow:door: a door that could not open (port 0 in door.json) is a warning with the reason, even though door.json is fresh', () => {
  const r = deviceDoctor('pocketbase', null, VERSION_BASE, {
    'links.json': LINK_B,
    'peers/devbbbbbbbb/state.json': peerState(),
    'door.json': doorFile({ port: 0, address: null, published: false, error: 'the door could not open on port 4327: the port is taken by another program' }),
  })
  assert.deepEqual([r.door?.level, r.door?.ok], ['warn', false])
  assert.match(r.door?.message ?? '', /the ks-flow door could not open: the door could not open on port 4327/)
  assert.match(r.door?.fix ?? '', /free the port/)
  // With no link it is information, as it always was.
  const none = deviceDoctor('pocketbase', null, VERSION_BASE, { 'door.json': doorFile({ port: 0, address: null, published: false, error: 'the door could not open on port 4327: the port is taken by another program' }) })
  assert.equal(none.door?.level, 'info')
})

test('ks-setup version: says what the store is (the provider; on Firestore the project and this Mac’s part), never "store ?" and never a credential', () => {
  const lines = (r: ReturnType<typeof deviceDoctor>): string => r.versionText().stdout
  const pb = deviceDoctor('pocketbase', null, VERSION_BASE, {})
  assert.match(lines(pb), /ks-flow daemon .*store: pocketbase/)
  assert.doesNotMatch(lines(pb), /store \?/)
  const fs = deviceDoctor('firestore', { ok: true, devicesSetUp: true }, VERSION_BASE, { 'device.json': { deviceId: 'devselfselfself' } })
  assert.match(lines(fs), /store: firestore \(project test-project, part ksFlowDevices\/devselfselfself\)/)
  const j = JSON.parse(fs.versionOf().stdout) as { ksFlow: { storeLabel: string } }
  assert.equal(j.ksFlow.storeLabel, 'firestore (project test-project, part ksFlowDevices/devselfselfself)')
  // A different root, set by a line in the data folder's .env, is the part's path.
  const root = deviceDoctor('firestore', { ok: true, devicesSetUp: true }, VERSION_BASE, { 'device.json': { deviceId: 'devselfselfself' } })
  writeFileSync(join(root.data, '.env'), 'DB_PROVIDER=firestore\nFIRESTORE_MODE=cloud\nFIREBASE_PROJECT_ID=test-project\nFIRESTORE_CREDENTIALS=/secret/key.json\nCLAUDE_PLUGIN_OPTION_firestore_root=myRoot\n')
  const out = root.versionText().stdout
  assert.match(out, /part myRoot\/devselfselfself/)
  assert.ok(!out.includes('/secret/key.json'), 'no credential path in the output')
})

// ks-flow:store — the store this Mac runs on against the one chosen for all Macs (files only). A Mac
// never moves by itself, so the fix is the command a person runs on it.
test('ks-flow:store: on the choice → ok; not on it → a warning with the command; a move half done → --back; a store it left → an error with both ways out', () => {
  const FS = { kind: 'firestore', project: 'test-project', at: '2026-11-30T09:00:00.000Z' }
  const PB = { kind: 'pocketbase', at: '2026-11-30T09:00:00.000Z' }
  // No choice yet: what it runs on, quietly.
  const alone = deviceDoctor('pocketbase', null, VERSION_BASE, {}).store
  assert.deepEqual([alone?.level, alone?.ok, alone?.message], ['info', true, 'ks-flow store: pocketbase [DB_PROVIDER]'])
  // On the choice; the daemon's own word (device.json) is what it runs on.
  const on = deviceDoctor('pocketbase', null, VERSION_BASE, { 'board-settings.json': { store: PB }, 'device.json': { deviceId: 'd1', store: { kind: 'pocketbase', project: null } } }).store
  assert.deepEqual([on?.level, on?.ok, on?.message], ['info', true, 'ks-flow store: pocketbase [daemon], the store chosen for all Macs'])
  // Not on the choice: a warning naming both, the fix is the command for this Mac.
  const off = deviceDoctor('pocketbase', null, VERSION_BASE, { 'board-settings.json': { store: FS } }).store
  assert.deepEqual([off?.level, off?.ok], ['warn', false])
  assert.equal(off?.message, 'ks-flow store: pocketbase [DB_PROVIDER]; the store chosen for all Macs is firestore (project test-project)')
  assert.equal(off?.fix, 'ks-flow store-switch --go   (in a terminal on this Mac)')
  // Another Firestore project is another store; a failed last move is named.
  const proj = deviceDoctor('firestore', { ok: true, devicesSetUp: true }, VERSION_BASE, {
    'board-settings.json': { store: { ...FS, project: 'other-project' } },
    'store-switch.json': { v: 1, state: 'failed', error: 'the store does not answer' },
  }).store
  assert.equal(proj?.ok, false)
  assert.match(proj?.message ?? '', /the store chosen for all Macs is firestore \(project other-project\) \(the last move failed: the store does not answer\)$/)
  // A move that stopped half way.
  const half = deviceDoctor('pocketbase', null, VERSION_BASE, { 'board-settings.json': { store: FS }, 'store-switch.json': { v: 1, state: 'moving' } }).store
  assert.deepEqual([half?.level, half?.ok, half?.fix], ['warn', false, 'ks-flow store-switch --back (in a terminal on this Mac)'])
  // The daemon is held on a store this Mac left: loud, with both ways out.
  const left = deviceDoctor('pocketbase', null, VERSION_BASE, {
    'board-settings.json': { store: FS },
    'store-copy.json': { v: 1, state: 'copying', reason: 'this Mac left this store', sentence: 'x', left: { at: '2026-11-23T09:00:00.000Z', to: 'Firestore (project test-project)' }, updatedAt: '2026-11-30T09:00:00.000Z' },
  })
  assert.deepEqual([left.store?.level, left.store?.ok], ['error', false])
  assert.equal(left.store?.message, 'ks-flow on this Mac started on pocketbase, a store it left on 2026-11-23 (for Firestore (project test-project)): it writes nothing there, and the board and the KS commands are held')
  assert.equal(left.store?.fix, `put the store lines of the store it moved to back in ${left.data}/.env and run ks-flow restart, or run: ks-flow store-switch --go --carry-this-store`)
  // Moved to Firestore, then .env put back: device.json still says Firestore from before (an older daemon), so the
  // store it started on is what .env names; a held daemon's own device.json (held: left) says the same.
  const copyLeft = { v: 1, state: 'copying', reason: 'this Mac left this store', sentence: 'x', left: { at: '2026-11-23T09:00:00.000Z', to: 'Firestore (project test-project)' }, updatedAt: '2026-11-30T09:00:00.000Z' }
  for (const store of [{ kind: 'firestore', project: 'test-project' }, { kind: 'pocketbase', project: null, held: 'left' }]) {
    const stale = deviceDoctor('pocketbase', null, VERSION_BASE, { 'board-settings.json': { store: FS }, 'store-copy.json': copyLeft, 'device.json': { deviceId: 'd1', store } }).store
    assert.equal(stale?.level, 'error')
    assert.match(stale?.message ?? '', /^ks-flow on this Mac started on pocketbase, a store it left on 2026-11-23 \(for Firestore \(project test-project\)\)/, JSON.stringify(store))
  }
  // The daemon is held because this Mac ran 0.9 after its first-start copy: loud, with the command.
  const recopy = deviceDoctor('firestore', { ok: true, devicesSetUp: true }, VERSION_BASE, {
    'store-copy.json': { v: 1, state: 'copying', reason: 'this Mac ran ks-flow 0.9 after its copy', sentence: 'x', recopy: { copiedAt: '2026-11-20T09:00:00.000Z', lastSeenAt: '2026-11-28T09:00:00.000Z' }, updatedAt: '2026-11-30T09:00:00.000Z' },
  }).store
  assert.deepEqual([recopy?.level, recopy?.ok], ['error', false])
  assert.equal(recopy?.message, "ks-flow on this Mac ran 0.9 after its data was copied on 2026-11-20: what 0.9 wrote since is not in this Mac's part of the store, so it writes nothing, and the board and the KS commands are held")
  assert.equal(recopy?.fix, 'ks-flow stop, then: ks-flow port-store recopy   (in a terminal on this Mac)')
})

// ks-setup store — with a shared store choice in ks-flow's board-settings.json the store is chosen on the board and
// each Mac is moved with ks-flow store-switch --go: the command says so and changes nothing.
function storeCommand(settings: object | null, envBefore: string | null, args: string[] = ['pocketbase']) {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-setup-'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  const proj = join(home, 'karmasuite')
  mkdirSync(proj)
  const data = join(home, 'ks-flow-data')
  mkdirSync(data)
  if (settings) writeFileSync(join(data, 'board-settings.json'), JSON.stringify(settings))
  if (envBefore !== null) writeFileSync(join(data, '.env'), envBefore)
  const r = spawnSync(join(SCRIPTS_DIR, 'ks-setup'), ['store', ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      KS_SECURITY_BIN: '/usr/bin/false',
      KSC_LEGACY_FILES: '',
      KS_CLAUDE_BIN: '/usr/bin/false',
      KS_PROJECT_ROOT_PATH: proj,
      KS_FLOW_DATA: data,
    },
    timeout: 60_000,
  })
  const envPath = join(data, '.env')
  return { r, env: existsSync(envPath) ? readFileSync(envPath, 'utf8') : null }
}

test('ks-setup store: a shared store choice exists → it changes nothing and says, in two sentences, that it is changed on the board', () => {
  for (const choice of [{ kind: 'pocketbase', at: '2026-11-30T09:00:00.000Z' }, { kind: 'firestore', project: 'ks-flow', at: '2026-11-30T09:00:00.000Z' }]) {
    const before = 'DB_PROVIDER=firestore\nFIREBASE_PROJECT_ID=ks-flow\n'
    for (const args of [['pocketbase'], ['firestore', '--project', 'other', '--credentials', '/nope/key.json'], []]) {
      const { r, env } = storeCommand({ masterDeviceId: 'x', store: choice }, before, args)
      assert.equal(r.status, 1, r.stderr)
      const lines = r.stdout.trim().split('\n')
      assert.equal(lines.length, 2)
      assert.match(lines[0], /^One store is chosen for every linked Mac, so this command changes nothing\.$/)
      assert.match(lines[1], /^Change it on the board, Settings → Store, then run ks-flow store-switch --go on each Mac\.$/)
      assert.doesNotMatch(r.stdout, /--back/)
      assert.equal(env, before, '.env is byte for byte as it was')
    }
  }
  // No .env at all: none is made.
  const none = storeCommand({ store: { kind: 'pocketbase', at: '2026-11-30T09:00:00.000Z' } }, null)
  assert.equal(none.r.status, 1)
  assert.equal(none.env, null)
})

test('ks-setup store: without a shared choice (no file, no `store`, or one that is not a choice) it writes .env as before', () => {
  for (const settings of [null, { masterDeviceId: 'x' }, { store: 'pocketbase' }, { store: { kind: 'sqlite', at: 'now' } }, { store: null }]) {
    const { r, env } = storeCommand(settings, 'GCS_BUCKET=b\n')
    assert.equal(r.status, 0, `${JSON.stringify(settings)}: ${r.stdout}${r.stderr}`)
    assert.match(r.stdout, /ks-flow store for .* → pocketbase \(.*\.env\)\. Restart:/)
    assert.equal(env, 'GCS_BUCKET=b\nDB_PROVIDER=pocketbase\n')
  }
})

// ks-flow:firestore-key — the fix names the way that works: `ks-setup store …` before a shared store choice
// exists, the .env line and Settings → Store after it (there `ks-setup store` changes nothing).
test('ks-flow:firestore-key: an unreadable key → the fix is `ks-setup store firestore …` without a shared choice, Settings → Store with one', () => {
  const env = 'DB_PROVIDER=firestore\nFIRESTORE_MODE=cloud\nFIREBASE_PROJECT_ID=test-project\nFIRESTORE_CREDENTIALS=/nope/key.json\n'
  const alone = deviceDoctor('firestore', { ok: true, devicesSetUp: true }, null, {}, env)
  assert.equal(alone.firestoreKey?.level, 'error')
  assert.equal(alone.firestoreKey?.ok, false)
  assert.match(alone.firestoreKey?.message ?? '', /Firestore key \/nope\/key\.json is not readable/)
  assert.equal(alone.firestoreKey?.fix, 'ks-setup store firestore --project <id> --credentials <key.json>')

  const shared = deviceDoctor('firestore', { ok: true, devicesSetUp: true }, null, { 'board-settings.json': { store: { kind: 'firestore', project: 'test-project', at: '2026-11-30T09:00:00.000Z' } } }, env)
  assert.equal(shared.firestoreKey?.ok, false)
  assert.match(shared.firestoreKey?.fix ?? '', /FIRESTORE_CREDENTIALS in .*\.env/)
  assert.match(shared.firestoreKey?.fix ?? '', /Settings → Store/)
  assert.doesNotMatch(shared.firestoreKey?.fix ?? '', /ks-setup store/, 'it changes nothing once a choice exists, so the fix does not send the person there')
})

// A store move's lock (ks-flow src/lib/move-lock.ts): an error with the way out; and a provider line
// that names no store ks-flow knows: an error naming the file and the line.
test('ks-flow:store: a store move\'s lock is an error whose fix is --back in a terminal; a bad provider line is an error with its line', () => {
  const FS = { kind: 'firestore', project: 'test-project', at: '2026-11-30T09:00:00.000Z' }
  const lock = { v: 1, pid: 4242, at: '2026-11-30T09:00:00.000Z', from: { kind: 'pocketbase', project: null }, to: { kind: 'firestore', project: 'test-project' } }
  const moving = deviceDoctor('pocketbase', null, VERSION_BASE, { 'board-settings.json': { store: FS }, 'store-move.lock': lock }).store
  assert.deepEqual([moving?.level, moving?.ok], ['error', false])
  assert.equal(moving?.message, 'A store move is running, or stopped half way, on this Mac (from pocketbase to firestore, started 2026-11-30T09:00:00.000Z): ks-flow writes nothing until it ends')
  assert.equal(moving?.fix, 'ks-flow store-switch --back (in a terminal on this Mac)')
  const bad = deviceDoctor('pocketbase', null, VERSION_BASE, {}, '# ks-flow\nDB_PROVIDER=Mongo\n')
  assert.deepEqual([bad.store?.level, bad.store?.ok], ['error', false])
  assert.equal(bad.store?.message, `Line 2 of ${bad.data}/.env (DB_PROVIDER=Mongo) names no store ks-flow knows: write DB_PROVIDER=pocketbase or DB_PROVIDER=firestore there, then run ks-flow restart.`)
  // Upper case and an option-form line are read the way ks-flow reads them.
  const upper = deviceDoctor('pocketbase', null, VERSION_BASE, {}, 'CLAUDE_PLUGIN_OPTION_db_provider=Firestore\nDB_PROVIDER=pocketbase\nFIREBASE_PROJECT_ID=test-project # the project\nFIRESTORE_MODE=cloud\n').store
  assert.equal(upper?.message, 'ks-flow store: firestore (project test-project) [DB_PROVIDER]')
  // No ks-setup text offers --yes for a move.
  assert.ok(!/store-switch[^\n]*--yes/.test(readFileSync(join(SCRIPTS_DIR, 'ks-setup'), 'utf8')))
})

// One rule for reading ks-flow's .env, in every reader: the shared table of cases (ks-flow src/lib/env-cases.json,
// read here from this clone of the repository) through lib/ks-config.sh, run alone under /bin/bash with a bare environment.
test('ks-config.sh reads ks-flow\'s .env by the one rule: every case of the shared table', () => {
  const table = JSON.parse(readFileSync(join(SCRIPTS_DIR, '..', '..', 'ks-flow', 'src', 'lib', 'env-cases.json'), 'utf8')) as {
    cases: { name: string; text: string; want: Record<string, string | null>; refused: { key: string; line: number } | null }[]
  }
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-config-'))
  for (const c of table.cases) {
    const file = join(home, '.env')
    writeFileSync(file, c.text)
    for (const [key, want] of Object.entries(c.want)) {
      const r = spawnSync('/bin/bash', ['-c', `. "$1"; ksc_env_first "$2" "$3"`, 'bash', join(SCRIPTS_DIR, 'lib', 'ks-config.sh'), key, file], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', HOME: home, KS_CONFIG_DIR: join(home, 'cfg') },
      })
      if (want === null) assert.equal(r.status, 1, `${c.name}: ${key} has no line`)
      else {
        assert.equal(r.status, 0, `${c.name}: ${key}`)
        const isProvider = key === 'DB_PROVIDER' || key === 'CLAUDE_PLUGIN_OPTION_db_provider'
        assert.equal(isProvider ? r.stdout.toLowerCase() : r.stdout, want, `${c.name}: ${key}`)
      }
    }
    const p = spawnSync('/bin/bash', ['-c', `. "$1"; ksc_flow_provider_problem "$2"; ksc_flow_provider "$2"; echo "rc=$?"`, 'bash', join(SCRIPTS_DIR, 'lib', 'ks-config.sh'), file], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: home, KS_CONFIG_DIR: join(home, 'cfg') },
    })
    if (c.refused) {
      assert.match(p.stdout, new RegExp(`^Line ${c.refused.line} of ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(${c.refused.key}=`), c.name)
      assert.match(p.stdout, /rc=2\n$/, c.name)
    } else assert.match(p.stdout, /^(pocketbase|firestore)?rc=0\n$/, `${c.name}: ${p.stdout}`)
  }
  assert.equal(spawnSync('/bin/bash', ['-n', join(SCRIPTS_DIR, 'lib', 'ks-config.sh')]).status, 0)
})

// An empty provider line is no line (the provider's two names only); every other store name keeps an empty value.
test('ks-config.sh: ksc_flow_provider on a file with only an empty DB_PROVIDER= prints nothing and exits 0; ksc_flow_env still reads an empty root as a line', () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-config-'))
  const file = join(home, '.env')
  const run = (text: string, call: string) => {
    writeFileSync(file, text)
    return spawnSync('/bin/bash', ['-c', `. "$1"; ${call}; echo "rc=$?"`, 'bash', join(SCRIPTS_DIR, 'lib', 'ks-config.sh'), file], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: home, KS_CONFIG_DIR: join(home, 'cfg') },
    })
  }
  for (const text of ['DB_PROVIDER=\n', 'DB_PROVIDER=  # none\n', 'DB_PROVIDER=""\nDB_PROVIDER=firestore\n']) {
    const r = run(text, 'ksc_flow_provider "$2"')
    assert.equal(r.stdout, 'rc=0\n', JSON.stringify(text))
    assert.equal(run(text, 'ksc_flow_provider_problem "$2"').stdout, 'rc=0\n')
  }
  // An empty plain line beside a filled option line: the option line reads.
  assert.equal(run('DB_PROVIDER=\nCLAUDE_PLUGIN_OPTION_db_provider=Firestore\n', 'ksc_flow_provider "$2"').stdout, 'firestorerc=0\n')
  // Another store name: an empty value is a value (the line exists).
  const root = run('FIRESTORE_ROOT=\n', 'ksc_env_first FIRESTORE_ROOT "$2"')
  assert.equal(root.stdout, 'rc=0\n')
})

// `ks-setup store` writes both forms of a store line: the plain one, and the CLAUDE_PLUGIN_OPTION_ one when the file has it.
test('ks-setup store rewrites both forms of a store line; every other line stays', () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-setup-store-'))
  const proj = join(home, 'karmasuite')
  mkdirSync(proj)
  const data = join(home, 'ks-flow-data')
  mkdirSync(data)
  writeFileSync(join(data, '.env'), 'GCS_BUCKET=b\nCLAUDE_PLUGIN_OPTION_db_provider=firestore\nDB_PROVIDER=firestore\nCLAUDE_PLUGIN_OPTION_gcp_project_id=old-project')
  const r = spawnSync(join(SCRIPTS_DIR, 'ks-setup'), ['store', 'pocketbase'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, KS_SECURITY_BIN: '/usr/bin/false', KSC_LEGACY_FILES: '', KS_CLAUDE_BIN: '/usr/bin/false', KS_PROJECT_ROOT_PATH: proj, KS_FLOW_DATA: data },
    timeout: 60_000,
  })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const text = readFileSync(join(data, '.env'), 'utf8')
  assert.match(text, /^CLAUDE_PLUGIN_OPTION_db_provider=pocketbase$/m)
  assert.match(text, /^DB_PROVIDER=pocketbase$/m)
  assert.ok(!/=firestore/.test(text), text)
  assert.match(text, /^GCS_BUCKET=b$/m)
  assert.match(text, /^CLAUDE_PLUGIN_OPTION_gcp_project_id=old-project$/m, 'a line of another name stays')
})
