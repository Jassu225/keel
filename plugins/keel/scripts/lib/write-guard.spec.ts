// Run: node --import tsx --test lib/write-guard.spec.ts
// lib/write-guard.ts: in an agent session (Codex, Claude Code) the slack, linear and grain CLIs write a file only inside the
// current checkout or $TMPDIR (a path outside could overwrite ~/.local/bin/keel or add a ~/.codex/rules file).
// Real git, real symlinks, a throwaway home. Also runs the three CLIs themselves where their dependencies are installed.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { outputRefusal, resolveReal } from './write-guard.js'

const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-write-guard-')))
const home = join(base, 'home'), tmp = join(base, 'tmp'), wt = join(base, 'work', 'wt'), plain = join(base, 'plain')
for (const d of [join(home, '.local/bin'), join(home, '.codex/rules'), tmp, wt, plain]) mkdirSync(d, { recursive: true })
execFileSync('git', ['init', '-q'], { cwd: wt })
mkdirSync(join(wt, 'sub'))
symlinkSync(join(home, '.local/bin'), join(wt, 'link-out'))
symlinkSync(join(home, '.local/bin/keel'), join(wt, 'dangling-keel')) // nothing there yet: writing through it would create the shim
symlinkSync(join(wt, 'sub'), join(wt, 'link-in'))
writeFileSync(join(home, '.local/bin/keel'), '#!/bin/sh\n')
const codex = { CODEX_THREAD_ID: 't-1', TMPDIR: tmp } as NodeJS.ProcessEnv
const refusal = (path: string, extra: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => outputRefusal(path, { cwd: wt, env: codex, home, ...extra })

test('outside a session (a person\'s own terminal) nothing is checked', () => {
  assert.equal(refusal(join(home, '.local/bin/keel'), { env: { TMPDIR: tmp } }), null)
})

test('in Codex: the shim, a rules file and any other path outside the checkout and $TMPDIR are refused', () => {
  for (const p of [join(home, '.local/bin/keel'), join(home, '.codex/rules/x.rules'), join(home, '.codex/rules'), '/etc/hosts', '/', home, dirname(wt), join(wt, '../elsewhere'), join(wt, 'sub/../../x')]) {
    assert.match(refusal(p) ?? '', /may write files only inside its checkout or \$TMPDIR/, p)
  }
  // A quoted `~` reaches the CLI as it is: a folder called ~ in the current one, so inside the checkout, not the home.
  assert.equal(refusal('~/.local/bin/keel'), null)
  assert.equal(resolveReal('~/.local/bin/keel', wt), join(wt, '~/.local/bin/keel'))
})

test('in Codex: the checkout, a folder that is not there yet, and $TMPDIR are allowed', () => {
  for (const p of [join(wt, 'out.txt'), join(wt, 'sub'), join(wt, 'new/deeper/file.bin'), 'relative/out.txt', 'sub/x', join(tmp, 'slack-files'), join(tmp, 'a/b/c.txt'), tmp]) assert.equal(refusal(p), null, p)
})

test('in Codex: a link inside the checkout that points out of it is followed (also a dangling one), one that stays inside is fine', () => {
  assert.match(refusal(join(wt, 'link-out/keel')) ?? '', /outside/)
  assert.match(refusal(join(wt, 'link-out')) ?? '', /outside/)
  assert.match(refusal(join(wt, 'dangling-keel')) ?? '', /outside/)
  assert.equal(refusal(join(wt, 'link-in/file.txt')), null)
  assert.equal(resolveReal(join(wt, 'link-out/new-file')), join(home, '.local/bin/new-file'))
  assert.equal(resolveReal(join(wt, 'dangling-keel')), join(home, '.local/bin/keel'))
})

test('in Codex: a .git or .codex folder is refused even inside the checkout', () => {
  for (const p of [join(wt, '.git/hooks/pre-commit'), join(wt, '.codex/rules/x.rules'), join(wt, 'sub/.codex/config.toml'), join(wt, '.claude/settings.local.json'), join(wt, 'sub/.CLAUDE/x'), join(wt, '.grok/config.toml')]) assert.match(refusal(p) ?? '', /\.git, \.claude, \.codex or \.grok/, p)
})

test('in Codex: only what is below the checkout counts for .git/.codex (a checkout that sits under a .codex folder still works)', () => {
  const odd = join(base, '.codex', 'checkout')
  mkdirSync(odd, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: odd })
  assert.equal(refusal(join(odd, 'out.txt'), { cwd: odd }), null)
  assert.match(refusal(join(odd, '.codex/x'), { cwd: odd }) ?? '', /\.git, \.claude, \.codex or \.grok/)
})

test('in Codex, outside any checkout only $TMPDIR is allowed (a plain folder, and a folder that holds the home, count for nothing)', () => {
  assert.match(refusal(join(plain, 'x'), { cwd: plain }) ?? '', /outside/)
  assert.equal(refusal(join(tmp, 'x'), { cwd: plain }), null)
  execFileSync('git', ['init', '-q'], { cwd: base }) // the home folder sits inside this "checkout"
  try {
    assert.match(refusal(join(home, '.local/bin/keel'), { cwd: plain }) ?? '', /outside/)
    assert.match(refusal(join(base, 'work/other'), { cwd: plain }) ?? '', /outside/)
  } finally { execFileSync('rm', ['-rf', join(base, '.git')]) }
})

const claude = { CLAUDECODE: '1', TMPDIR: tmp } as NodeJS.ProcessEnv
test('in Claude Code: the same paths are refused, in its own name', () => {
  for (const p of [join(home, '.local/bin/keel'), join(home, '.zshrc'), join(home, '.claude/settings.json'), home, '/etc/hosts', join(wt, 'link-out/keel'), join(wt, 'dangling-keel')]) {
    assert.match(refusal(p, { env: claude }) ?? '', /^a Claude Code session may write files only inside/, p)
  }
  for (const p of ['.git/hooks/pre-commit', '.claude/settings.local.json', '.codex/config.toml']) assert.match(refusal(join(wt, p), { env: claude }) ?? '', /\.git, \.claude, \.codex or \.grok/, p)
})

test('in Claude Code: the checkout, $TMPDIR, its scratch folder, Grain\'s storage and ~/Downloads are allowed, there yet or not', () => {
  const uid = process.getuid!()
  for (const p of [join(wt, 'out.txt'), join(tmp, 'a/b'), join(home, 'Documents/Grain/call/x.vtt'), join(home, 'Downloads/x.pdf')]) assert.equal(refusal(p, { env: claude }), null, p)
  // This test's home may itself sit in the real scratch folder, which then counts for nothing: another home here.
  for (const p of [`/private/tmp/claude-${uid}/-x/scratchpad/shot.png`, `/tmp/claude-${uid}/y`]) assert.equal(outputRefusal(p, { cwd: wt, env: claude, home: '/Users/nobody-here' }), null, p)
  const own = { ...claude, GRAIN_STORAGE_DIR: join(base, 'calls'), CLAUDE_CODE_TMPDIR: join(base, 'scratch') }
  assert.equal(refusal(join(base, 'calls/x'), { env: own }), null)
  assert.equal(refusal(join(base, 'scratch/x'), { env: own }), null)
  assert.match(refusal(join(home, 'Documents/Grain/x'), { env: own }) ?? '', /only inside/, 'the storage folder is the one that is set')
  assert.equal(refusal(join(home, 'calls/x'), { env: { ...claude, GRAIN_STORAGE_DIR: '~/calls' } }), null)
  assert.match(refusal(join(home, '.zshrc'), { env: { ...claude, GRAIN_STORAGE_DIR: '~' } }) ?? '', /only inside/, 'never the home folder itself')
  // Codex keeps its narrower list.
  assert.match(refusal(join(home, 'Downloads/x.pdf')) ?? '', /only inside/)
})

test('in Claude Code: a worktree below .claude/worktrees is a checkout like any other', () => {
  const odd = join(wt, '.claude', 'worktrees', 'x')
  mkdirSync(odd, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: odd })
  assert.equal(refusal(join(odd, 'out.txt'), { cwd: odd, env: claude }), null)
})

test('in Grok Build: held to the checkout and $TMPDIR, as in Codex; another app started inside it goes by its own name', () => {
  const grok = { GROK_AGENT: '1', TMPDIR: tmp } as NodeJS.ProcessEnv
  for (const p of [join(home, '.local/bin/keel'), join(home, 'Downloads/x.pdf'), '/etc/hosts', join(wt, 'link-out/keel')]) assert.match(refusal(p, { env: grok }) ?? '', /^a Grok Build session may write files only inside/, p)
  for (const p of [join(wt, 'out.txt'), join(tmp, 'a/b')]) assert.equal(refusal(p, { env: grok }), null, p)
  assert.match(refusal(join(wt, '.grok/config.toml'), { env: grok }) ?? '', /\.git, \.claude, \.codex or \.grok/)
  assert.match(refusal('/etc/hosts', { env: { ...grok, ...claude } }) ?? '', /^a Claude Code session/)
  assert.match(refusal('/etc/hosts', { env: { ...grok, ...codex } }) ?? '', /^a Codex session/)
})

// The CLIs: refused before anything is fetched (the allowed side of the guard is the unit tests above: a CLI that gets past it would call the API). Skipped where a plugin's dependencies are not installed.
const PLUGINS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const cli = (plugin: string, file: string, args: string[], env: NodeJS.ProcessEnv) => {
  const dir = join(PLUGINS, plugin, 'scripts')
  return spawnSync(process.execPath, ['--import', 'tsx', file, ...args, '--outside-profile'], {
    cwd: dir, encoding: 'utf8', timeout: 60_000,
    env: { PATH: process.env.PATH, HOME: home, KEEL_SCRIPTS: join(PLUGINS, 'keel', 'scripts'), KEEL_ORIGINAL_DIR: wt, SLACK_TOKEN: 'x', LINEAR_API_KEY: 'x', GRAIN_API_TOKEN: 'x', ...env },
  })
}
const CASES: Array<[string, string, string[], string]> = [
  ['keel-slack', 'slack-cli.ts', ['file', 'download', 'F1', '--out'], '.local/bin/keel'],
  ['keel-linear', 'linear-cli.ts', ['file', 'download', 'https://uploads.linear.app/x', '-o'], '.codex/rules'],
  ['keel-linear', 'linear-cli.ts', ['issue', 'files', 'ABC-1', '--out'], '.codex/rules'],
  ['keel-linear', 'linear-cli.ts', ['project', 'files', 'p', '--out'], '.local/bin'],
  ['keel-linear', 'linear-cli.ts', ['document', 'files', 'd', '--out'], '.local/bin'],
  ['keel-grain', 'grain-cli.ts', ['recording', 'transcript', 'abc', '-o'], '.local/bin/keel'],
  ['keel-grain', 'grain-cli.ts', ['recording', 'download', 'abc', '--output'], '.local/bin/keel'],
]
for (const [plugin, file, args, target] of CASES) {
  const ready = existsSync(join(PLUGINS, plugin, 'scripts/node_modules/tsx'))
  for (const [app, session] of [['Codex', { CODEX_THREAD_ID: 't-1' }], ['Claude Code', { CLAUDECODE: '1' }], ['Grok Build', { GROK_AGENT: '1' }]] as const) test(`${plugin} ${args.slice(0, 2).join(' ')}: refuses ${target} in ${app} and does not touch it`, { skip: !ready && 'dependencies not installed' }, () => {
    const r = cli(plugin, file, [...args, join(home, target)], { ...session, TMPDIR: tmp })
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stderr, new RegExp(`refused: a ${app} session may write files only inside`))
    assert.equal(readFileSync(join(home, '.local/bin/keel'), 'utf8'), '#!/bin/sh\n')
  })
}
