// Tests for lib/auto-state.ts: the `auto` block written into state.yaml through the yaml Document API.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cleanBy, isGitAskRule, settingsLocalPath, statePathProblem, worktreeOfState, writeAuto } from './auto-state.js';

const NOW = new Date('2026-12-02T10:00:00.000Z');
const FILE = [
  '# yaml-language-server: $schema=../../../../plugins/keel/scripts/ticket-state.schema.json',
  'ticket:',
  '  identifier: KAR-9 # the ticket',
  '  title: Fix it',
  '# phases below',
  'phases:',
  '  - number: 1',
  '    name: Context',
  '    status: COMPLETED',
  '',
].join('\n');

function state(content = FILE, unit = 'kar-9'): string {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-auto-'));
  const path = join(root, 'workflow', 'x', 'tickets', unit, 'state.yaml');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

test('writeAuto: adds auto at the top level; comments and the schema line stay; no temp file is left', () => {
  const path = state();
  const r = writeAuto(path, { on: true, by: 'board', now: NOW });
  assert.equal(r.changed, true);
  assert.deepEqual(r.auto, { on: true, since: '2026-12-02T10:00:00.000Z', by: 'board' });
  assert.deepEqual(r.settings.lifted, [], 'no settings.local.json: nothing to lift, no error');
  assert.equal(existsSync(join(dirname(path), '..', '..', '..', '..', '.claude')), false, 'none is created on the way on');
  const text = readFileSync(path, 'utf8');
  assert.ok(text.startsWith('# yaml-language-server: $schema='), 'the schema line stays first');
  assert.match(text, /identifier: KAR-9 # the ticket/);
  assert.match(text, /# phases below/);
  assert.match(text, /since: "2026-12-02T10:00:00.000Z"/, 'a string, quoted');
  const doc = parse(text);
  assert.deepEqual(doc.auto, { on: true, since: '2026-12-02T10:00:00.000Z', by: 'board' });
  assert.equal(doc.phases[0].status, 'COMPLETED');
  assert.deepEqual(readdirSync(dirname(path)), ['state.yaml']);
});

test('writeAuto: turning it off keeps the block with on: false; the same value again changes nothing', () => {
  const path = state();
  writeAuto(path, { on: true, by: 'KAR-3', now: NOW });
  const later = new Date('2026-12-02T11:00:00.000Z');
  const off = writeAuto(path, { on: false, by: 'board', now: later });
  assert.deepEqual(off.auto, { on: false, since: later.toISOString(), by: 'board' });
  assert.deepEqual(parse(readFileSync(path, 'utf8')).auto, { on: false, since: later.toISOString(), by: 'board' });
  const before = readFileSync(path, 'utf8');
  const again = writeAuto(path, { on: false, by: 'someone', now: new Date('2026-12-03T00:00:00Z') });
  assert.equal(again.changed, false);
  assert.equal(readFileSync(path, 'utf8'), before, 'nothing rewritten');
});

test('writeAuto: an existing auto block is replaced in place, not added twice', () => {
  const path = state(`${FILE}auto:\n  on: false\n  since: "2026-12-01T00:00:00.000Z"\n  by: you\n`);
  writeAuto(path, { on: true, by: 'karmasuite-master', now: NOW });
  const text = readFileSync(path, 'utf8');
  assert.equal(text.match(/^auto:/gm)?.length, 1);
  assert.deepEqual(parse(text).auto, { on: true, since: NOW.toISOString(), by: 'karmasuite-master' });
});

test('writeAuto: refuses a file that does not parse, is not a mapping, or a missing by; never leaves a partial file', () => {
  const bad = state('ticket: [unclosed\n');
  assert.throws(() => writeAuto(bad, { on: true, by: 'board' }), /does not parse/);
  assert.equal(readFileSync(bad, 'utf8'), 'ticket: [unclosed\n');
  assert.throws(() => writeAuto(state('- a\n- b\n'), { on: true, by: 'board' }), /not a YAML mapping/);
  assert.throws(() => writeAuto(state(), { on: true, by: '  ' }), /by is required/);
});

test('statePathProblem: only a state.yaml in workflow/…/<unit>/', () => {
  const path = state();
  assert.equal(statePathProblem(path, 'KAR-9'), null, 'folder names are lower case');
  assert.equal(statePathProblem(path, 'kar-9'), null);
  assert.match(statePathProblem(path, 'KAR-10')!, /folder is not KAR-10/);
  assert.match(statePathProblem('state.yaml', 'KAR-9')!, /absolute/);
  assert.match(statePathProblem(undefined, 'KAR-9')!, /absolute/);
  assert.match(statePathProblem('/etc/passwd', 'KAR-9')!, /not a state.yaml/);
  assert.match(statePathProblem('/tmp/x/kar-9/state.yaml', 'KAR-9')!, /workflow folder/);
  assert.match(statePathProblem(join(dirname(dirname(path)), 'kar-8', 'state.yaml'), 'KAR-8')!, /no such file/);
});

test('cleanBy: plain text, at most 64 characters', () => {
  assert.equal(cleanBy('  B:KAR-3 '), 'B:KAR-3');
  assert.equal(cleanBy('a\nb'), 'ab');
  assert.equal(cleanBy(5), '');
  assert.equal(cleanBy('x'.repeat(100)).length, 64);
});

test('auto-cli: the board’s writer — on, off, already so, and refusals, as the real script', () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '..');
  const tsx = pathToFileURL(createRequire(join(src, 'package.json')).resolve('tsx')).href;
  const run = (...a: string[]) =>
    spawnSync(process.execPath, ['--import', tsx, join(src, 'auto-cli.ts'), ...a], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) },
    });
  const path = state();
  const on = run('--path', path, '--unit', 'KAR-9', '--by', 'board', 'on');
  assert.equal(on.status, 0, on.stderr);
  assert.match(on.stdout, /auto-mode on for KAR-9/);
  assert.equal(parse(readFileSync(path, 'utf8')).auto.by, 'board');
  assert.match(run('--path', path, '--unit', 'KAR-9', '--by', 'board', 'on').stdout, /already on/);
  assert.match(run('--path', path, '--unit', 'KAR-9', '--by', 'board', 'off').stdout, /auto-mode off/);
  assert.equal(parse(readFileSync(path, 'utf8')).auto.on, false);
  const wrongUnit = run('--path', path, '--unit', 'KAR-1', '--by', 'board', 'on');
  assert.equal(wrongUnit.status, 1);
  assert.match(wrongUnit.stderr, /folder is not KAR-1/);
  assert.equal(run('--path', path, '--unit', 'KAR-9', '--by', 'board', 'maybe').status, 1);
  assert.equal(run('--path', '/etc/passwd', '--unit', 'KAR-9', '--by', 'board', 'on').status, 1);
  assert.equal(run('--path', path, '--unit', 'KAR-9', 'on').status, 1, '--by is required');
});

// ── commit and push without a prompt: the settings.local.json ask rules ──
const SETTINGS = {
  permissions: {
    allow: ['Bash(npm test:*)'],
    ask: ['Bash(git commit:*)', 'Bash(git push *)', 'Bash(git push)', 'Bash(git commit)', 'Bash(git push --force *)', 'Bash(rm *)', 'Edit(docs/**)'],
    deny: ['Bash(sudo *)'],
  },
  env: { CLAUDE_CODE_TASK_LIST_ID: 'KAR-9' },
  sandbox: { filesystem: { allowWrite: ['~/git/ks-docs'] } },
};

/** A worktree (the folder above workflow/) with a unit state.yaml and, with `settings`, its .claude/settings.local.json. */
function worktree(settings?: unknown, indent = 2): { root: string; state: string; settings: string } {
  const state = stateFile();
  const root = join(dirname(state), '..', '..', '..', '..');
  const file = settingsLocalPath(root);
  if (settings !== undefined) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(settings, null, indent)}\n`);
  }
  return { root, state, settings: file };
}
const stateFile = (): string => state();
const readJson = (p: string): any => JSON.parse(readFileSync(p, 'utf8'));

test('isGitAskRule: git commit and git push Bash rules in both forms and bare; nothing narrower or else', () => {
  for (const r of ['Bash(git commit:*)', 'Bash(git commit *)', 'Bash(git push:*)', 'Bash(git push *)', 'Bash(git commit)', 'Bash(git push)']) assert.equal(isGitAskRule(r), true, r);
  for (const r of ['Bash(git push --force *)', 'Bash(git push origin main)', 'Bash(git commit -m *)', 'Bash(git status *)', 'Bash(git pull *)', 'Bash(git committed *)', 'Edit(git commit)', 'git push', 5, null]) assert.equal(isGitAskRule(r), false, String(r));
});

test('auto on lifts the git commit / push ask rules (both forms, bare) and records them; every other key stays', () => {
  const w = worktree(SETTINGS);
  const r = writeAuto(w.state, { on: true, by: 'you', now: NOW });
  const lifted = ['Bash(git commit:*)', 'Bash(git push *)', 'Bash(git push)', 'Bash(git commit)'];
  assert.deepEqual(r.settings.lifted, lifted);
  assert.deepEqual(r.auto.lifted_ask, lifted);
  const after = readJson(w.settings);
  assert.deepEqual(after.permissions.ask, ['Bash(git push --force *)', 'Bash(rm *)', 'Edit(docs/**)'], 'narrower and other rules stay, in order');
  assert.deepEqual(after.permissions.allow, SETTINGS.permissions.allow);
  assert.deepEqual(after.permissions.deny, SETTINGS.permissions.deny);
  assert.deepEqual(after.env, SETTINGS.env);
  assert.deepEqual(after.sandbox, SETTINGS.sandbox);
  assert.deepEqual(Object.keys(after), Object.keys(SETTINGS), 'key order kept');
  assert.deepEqual(parse(readFileSync(w.state, 'utf8')).auto, { on: true, since: NOW.toISOString(), by: 'you', lifted_ask: lifted });
  assert.deepEqual(readdirSync(dirname(w.settings)).filter((f) => f.endsWith('.tmp')), [], 'no temp file left');
});

test('auto off puts the lifted rules back (once each, after any the person re-added) and drops lifted_ask', () => {
  const w = worktree(SETTINGS);
  writeAuto(w.state, { on: true, by: 'you', now: NOW });
  // The person added one of them back by hand meanwhile, plus a new rule.
  const mid = readJson(w.settings);
  mid.permissions.ask.push('Bash(git push)', 'Bash(curl *)');
  writeFileSync(w.settings, JSON.stringify(mid, null, 2));
  const off = writeAuto(w.state, { on: false, by: 'board', now: new Date('2026-12-02T12:00:00.000Z') });
  assert.deepEqual(off.settings.restored, ['Bash(git commit:*)', 'Bash(git push *)', 'Bash(git commit)']);
  const ask = readJson(w.settings).permissions.ask;
  assert.deepEqual(ask, ['Bash(git push --force *)', 'Bash(rm *)', 'Edit(docs/**)', 'Bash(git push)', 'Bash(curl *)', 'Bash(git commit:*)', 'Bash(git push *)', 'Bash(git commit)']);
  assert.equal(new Set(ask).size, ask.length, 'deduplicated');
  const block = parse(readFileSync(w.state, 'utf8')).auto;
  assert.deepEqual(block, { on: false, since: '2026-12-02T12:00:00.000Z', by: 'board' });
  assert.equal('lifted_ask' in block, false);
});

test('auto on then off with nothing to lift leaves the settings file alone', () => {
  const plain = { permissions: { ask: ['Bash(rm *)'] }, env: { A: '1' } };
  const w = worktree(plain);
  const before = readFileSync(w.settings, 'utf8');
  const on = writeAuto(w.state, { on: true, by: 'you', now: NOW });
  assert.equal(on.auto.lifted_ask, undefined);
  assert.equal(readFileSync(w.settings, 'utf8'), before, 'byte for byte');
  writeAuto(w.state, { on: false, by: 'you' });
  assert.equal(readFileSync(w.settings, 'utf8'), before);
  assert.equal('lifted_ask' in parse(readFileSync(w.state, 'utf8')).auto, false);
});

test('the settings file’s indent and trailing newline are kept', () => {
  const w = worktree({ permissions: { ask: ['Bash(git push)'] } }, 4);
  writeAuto(w.state, { on: true, by: 'you' });
  assert.equal(readFileSync(w.settings, 'utf8'), '{\n    "permissions": {\n        "ask": []\n    }\n}\n');
});

test('a missing settings file is not an error; off with rules to restore creates it', () => {
  const w = worktree();
  assert.equal(writeAuto(w.state, { on: true, by: 'you' }).changed, true);
  assert.equal(existsSync(w.settings), false);
  // The block says rules were lifted (the file has since been deleted): off recreates the file with them.
  const w2 = worktree();
  writeFileSync(w2.state, `${readFileSync(w2.state, 'utf8')}auto:\n  on: true\n  since: "2026-12-02T10:00:00.000Z"\n  by: you\n  lifted_ask:\n    - Bash(git push:*)\n`);
  writeAuto(w2.state, { on: false, by: 'you' });
  assert.deepEqual(readJson(w2.settings), { permissions: { ask: ['Bash(git push:*)'] } });
});

test('a settings file that is not JSON stops auto turning on, and nothing changes', () => {
  const w = worktree();
  mkdirSync(dirname(w.settings), { recursive: true });
  writeFileSync(w.settings, '{ "permissions": ');
  const stateBefore = readFileSync(w.state, 'utf8');
  assert.throws(() => writeAuto(w.state, { on: true, by: 'you' }), /settings.local.json does not parse/);
  assert.equal(readFileSync(w.state, 'utf8'), stateBefore);
  assert.equal(readFileSync(w.settings, 'utf8'), '{ "permissions": ');
});

test('worktreeOfState: worktree_dir (with ~ expanded) when it is a folder, else the folder above /workflow/', () => {
  const w = worktree(SETTINGS);
  const other = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-wt-'));
  assert.equal(worktreeOfState(w.state, other), other);
  assert.equal(worktreeOfState(w.state, '/does/not/exist'), w.state.slice(0, w.state.lastIndexOf('/workflow/')), 'a folder that is gone: the one above workflow/');
  assert.equal(worktreeOfState(w.state, null), w.state.slice(0, w.state.lastIndexOf('/workflow/')));
  const oldHome = process.env.HOME;
  process.env.HOME = other;
  try {
    mkdirSync(join(other, 'wt'));
    assert.equal(worktreeOfState(w.state, '~/wt'), join(other, 'wt'));
  } finally {
    process.env.HOME = oldHome;
  }
  assert.equal(worktreeOfState('/x/state.yaml', null), null);
  // The state.yaml says another worktree: its settings are the ones changed.
  const w2 = worktree(SETTINGS);
  const yaml = readFileSync(w2.state, 'utf8');
  writeFileSync(w2.state, `${yaml}worktree_dir: ${other}\n`);
  writeAuto(w2.state, { on: true, by: 'you' });
  assert.deepEqual(readJson(w2.settings).permissions.ask.length, SETTINGS.permissions.ask.length, 'the folder above workflow/ is untouched');
  assert.equal(existsSync(settingsLocalPath(other)), false, 'worktree_dir has no settings file: nothing created');
});
