// A Codex session backed up, lost and restored with keel-board's own commands, then continued by
// the real Codex, without an account (npm run test:codex): fake-model.mjs for the model, a stand-in
// bucket, a throwaway home. It is here to notice a Codex that no longer takes a session file that is
// only put back in its place. The backup's own rules are in keel-board's lib/codex-backup.test.ts.
// Skipped without `codex` or without keel-board's dependencies in this clone.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

// Node's test runner sets this in a terminal, and what the tests read (Codex's output too) would come coloured.
delete process.env.FORCE_COLOR

const HERE = dirname(fileURLToPath(import.meta.url))
const BOARD = join(HERE, '../../board/src'), TSX = join(BOARD, 'node_modules/tsx/dist/loader.mjs')
const skip = spawnSync('codex', ['--version']).status !== 0 ? 'codex is not installed' : !existsSync(TSX) ? "keel-board's dependencies are not installed" : false
const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-codex-backup-')))
after(() => rmSync(T, { recursive: true, force: true }))
const home = join(T, 'home'), codexHome = join(home, '.codex'), main = join(T, 'demo'), wt = join(T, 'dem-1'), data = join(home, 'data')
const P = 'demo-aaaaaa'
const env = { HOME: home, CODEX_HOME: codexHome, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR ?? tmpdir() }
const put = (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text) }
const sessions = () => { try { return readdirSync(join(codexHome, 'sessions'), { recursive: true }).map(String).filter(f => f.endsWith('.jsonl')).sort() } catch { return [] } }

/** One `codex exec` against the fake model → what it asked the model with. */
async function codex(args, more = {}) {
  const out = mkdtempSync(join(T, 'run-'))
  const model = spawn(process.execPath, [join(HERE, 'fake-model.mjs'), out], { env: { ...env, ...more }, stdio: ['ignore', 'pipe', 'inherit'] })
  const port = await new Promise(r => model.stdout.once('data', d => r(String(d).trim())))
  put(join(codexHome, 'config.toml'), `model = "fake"\nmodel_provider = "fake"\n\n[model_providers.fake]\nname = "fake"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\n`)
  const p = spawn('codex', ['exec', ...args], { env, cwd: wt, stdio: ['ignore', 'pipe', 'pipe'] })
  let text = ''
  p.stdout.on('data', d => { text += d }); p.stderr.on('data', d => { text += d })
  const timer = setTimeout(() => p.kill(), 60_000)
  const status = await new Promise(r => p.on('close', r))
  clearTimeout(timer); model.kill()
  return { status, text, requests: readdirSync(out).filter(f => f.startsWith('req-')).sort().map(f => readFileSync(join(out, f), 'utf8')) }
}

test('a Codex session and its subagent: backed up, deleted, restored, and Codex goes on with it', { skip }, async () => {
  const { fakeGcs } = await import(join(BOARD, 'lib/fixtures/fake-gcs.mjs'))
  const cloud = await fakeGcs()
  try {
    mkdirSync(main, { recursive: true })
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', main, ...args], { env, stdio: 'ignore' })
    git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'x'); git('worktree', 'add', '-q', wt)
    put(join(wt, 'workflow/me/units/dem-1/state.yaml'), `version: 2\napp: codex\nunit:\n  identifier: DEM-1\n  name: "Demo"\n  url: null\nworktree_dir: "${wt}"\nphases: []\n`)
    put(join(home, '.keel/config/projects.json'), JSON.stringify({ v: 1, projects: { [P]: { id: P, name: 'demo', roots: [main], remotes: [] } } }))
    put(join(data, 'tracked.json'), JSON.stringify({ [join(main, '.git')]: { id: P, name: 'demo', root: main, backup: true } }))
    const settings = JSON.stringify({ gcsArchive: { enabled: true, bucket: 'b', prefix: 'kb' } })
    for (const f of [join(data, 'board-settings.json'), join(home, 'board-config/board-settings.json'), join(home, '.keel/plugins/keel-board/config/board-settings.json')]) put(f, settings)
    // Not spawnSync: the bucket answers from this process.
    const board = async (script, ...args) => {
      const p = spawn(process.execPath, ['--import', TSX, join(BOARD, `${script}.ts`), '--project', P, '--unit', 'DEM-1', '--json', ...args], {
        cwd: main, env: { ...env, KEEL_BOARD_DATA: data, KEEL_CONFIG_DIR: join(home, '.keel/config'), KEEL_DEVICE_ID: 'test-dev', KEEL_BOARD_DRYRUN: '1', KEEL_MEMORY_DIR: '', STORAGE_EMULATOR_HOST: cloud.url, GCS_CLIENT_EMAIL: 'x@example.com', GCS_PRIVATE_KEY: 'x' } })
      let out = '', err = ''
      p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
      const status = await new Promise(r => p.on('close', r))
      assert.equal(status, 0, out + err)
      return JSON.parse(out.trim().split('\n').at(-1))
    }

    const first = await codex(['--skip-git-repo-check', 'THE WORD IS LARCH'], { FAKE_ASK_TOOL: 'multi_agent_v1.spawn_agent', FAKE_ASK: JSON.stringify({ message: 'look around' }) })
    assert.equal(first.status, 0, first.text)
    const made = sessions()
    const heads = made.map(f => JSON.parse(readFileSync(join(codexHome, 'sessions', f), 'utf8').split('\n')[0]).payload)
    const own = heads.find(h => !h.source?.subagent)
    assert.ok(heads.some(h => h.source?.subagent), `a subagent's file too: ${made.length} file(s)\n${first.text}`)
    const texts = made.map(f => readFileSync(join(codexHome, 'sessions', f), 'utf8'))

    const up = await board('transcript-backup')
    assert.equal(up.ok, true, JSON.stringify(up))
    assert.deepEqual([...cloud.objects.keys()].filter(n => n.includes('/codex/')).map(n => basename(n)).sort(), made.map(f => `${basename(f)}.zst`).sort())

    rmSync(join(codexHome, 'sessions'), { recursive: true })
    const lost = await codex(['resume', '--skip-git-repo-check', own.id, 'go on'])
    assert.notEqual(lost.status, 0, 'without the file Codex has nothing to go on with')

    const back = await board('transcript-restore')
    assert.equal(back.ok, true, JSON.stringify(back))
    assert.deepEqual(sessions(), made)
    assert.deepEqual(made.map(f => readFileSync(join(codexHome, 'sessions', f), 'utf8')), texts)

    const again = await codex(['resume', '--skip-git-repo-check', own.id, 'go on'])
    assert.equal(again.status, 0, again.text)
    assert.ok(again.requests[0].includes('THE WORD IS LARCH'), 'the model gets the old conversation')
    assert.deepEqual(sessions(), made, 'it goes on in the same file')
    assert.equal((await board('transcript-backup')).ok, true)
  } finally { await cloud.close() }
})
