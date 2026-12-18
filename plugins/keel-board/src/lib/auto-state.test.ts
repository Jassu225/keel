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
import { autoRefusal, cleanBy, statePathProblem, writeAuto } from './auto-state.js';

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

test('writeAuto: never touches settings.local.json; an old lifted_ask is dropped at the next change', () => {
  const path = state(`${FILE}auto:\n  on: true\n  since: "2026-12-01T10:00:00.000Z"\n  by: you\n  lifted_ask:\n    - Bash(git push:*)\n`);
  const root = join(dirname(path), '..', '..', '..', '..');
  mkdirSync(join(root, '.claude'), { recursive: true });
  const settings = join(root, '.claude', 'settings.local.json');
  const before = '{\n  "permissions": { "ask": ["Bash(git push:*)"] }\n}\n';
  writeFileSync(settings, before);
  writeAuto(path, { on: false, by: 'you', now: NOW });
  writeAuto(path, { on: true, by: 'you', now: NOW });
  assert.equal(readFileSync(settings, 'utf8'), before, 'byte for byte');
  assert.deepEqual(parse(readFileSync(path, 'utf8')).auto, { on: true, since: NOW.toISOString(), by: 'you' });
});

test('writeAuto: refuses to turn auto-mode on for a Codex ticket (app: codex), nothing written; off always works', () => {
  const REFUSAL = "Auto-mode isn't available for a Codex ticket yet.";
  const codex = `app: codex\n${FILE}`;
  const path = state(codex);
  assert.throws(() => writeAuto(path, { on: true, by: 'you', now: NOW }), { message: REFUSAL });
  assert.equal(readFileSync(path, 'utf8'), codex, 'the file is untouched');
  assert.equal(autoRefusal('codex'), REFUSAL);
  // Off works, also on a Codex ticket that somehow has auto on (a file edited by hand).
  const on = state(`app: codex\nauto:\n  on: true\n  since: "2026-12-01T10:00:00.000Z"\n  by: you\n${FILE}`);
  assert.equal(writeAuto(on, { on: false, by: 'board', now: NOW }).auto.on, false);
  assert.equal(parse(readFileSync(on, 'utf8')).auto.on, false);
  // Claude Code, no app, an unknown app: allowed as before.
  for (const head of ['app: claude\n', '', 'app: gemini\n']) {
    assert.equal(writeAuto(state(`${head}${FILE}`), { on: true, by: 'you', now: NOW }).auto.on, true, head);
  }
  assert.equal(autoRefusal(undefined), null);
});

test('auto-cli: a Codex ticket is refused with the reason (exit 1) and turning it off works', () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '..');
  const tsx = pathToFileURL(createRequire(join(src, 'package.json')).resolve('tsx')).href;
  const run = (...a: string[]) =>
    spawnSync(process.execPath, ['--import', tsx, join(src, 'auto-cli.ts'), ...a], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) },
    });
  const path = state(`app: codex\n${FILE}`);
  const on = run('--path', path, '--unit', 'KAR-9', '--by', 'board', 'on');
  assert.equal(on.status, 1);
  assert.match(on.stderr, /Auto-mode isn't available for a Codex ticket yet\./);
  assert.equal(parse(readFileSync(path, 'utf8')).auto, undefined);
  assert.equal(run('--path', path, '--unit', 'KAR-9', '--by', 'board', 'off').status, 0);
});
