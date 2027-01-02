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
import { cleanBy, statePathProblem, writeAuto, writeAutoAsync } from './auto-state.js';
import { AUTO_READY_TOO_OLD, dirOfState, keelAutoReady, keelAutoReadyAsync, type AutoReadyCheck, type AutoReadyCheckAsync } from './auto-ready.js';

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
  assert.equal(Object.keys(doc).at(-1), 'phases', 'what an agent appends to the file is a phase');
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

test('writeAuto: a Codex ticket needs keel auto-ready (asked with its folder and app); refused with keel’s reason, nothing written; off always works', () => {
  const codex = `app: codex\n${FILE}`;
  const path = state(codex);
  const calls: [string, string][] = [];
  const no: AutoReadyCheck = (dir, app) => (calls.push([dir, app]), { ok: false, reason: 'no route to the master from Codex here. Fix: ask for keel-messaging on both Macs' });
  assert.throws(() => writeAuto(path, { on: true, by: 'you', now: NOW, ready: no }), { message: 'no route to the master from Codex here. Fix: ask for keel-messaging on both Macs' });
  assert.equal(readFileSync(path, 'utf8'), codex, 'the file is untouched');
  assert.deepEqual(calls, [[dirname(dirname(dirname(dirname(dirname(path))))), 'codex']], 'the checkout holding workflow/');
  // Ready: written.
  const yes: AutoReadyCheck = () => ({ ok: true });
  assert.equal(writeAuto(path, { on: true, by: 'you', now: NOW, ready: yes }).auto.on, true);
  // Off works, also on a Codex ticket that has auto on, and never asks keel.
  const never: AutoReadyCheck = () => assert.fail('off must not ask keel');
  assert.equal(writeAuto(path, { on: false, by: 'board', now: NOW, ready: never }).auto.on, false);
  assert.equal(parse(readFileSync(path, 'utf8')).auto.on, false);
  // Already on: no write, no question.
  const on = state(`app: codex\nauto:\n  on: true\n  since: "2026-12-01T10:00:00.000Z"\n  by: you\n${FILE}`);
  assert.equal(writeAuto(on, { on: true, by: 'board', now: NOW, ready: never }).changed, false);
});

test('writeAuto: a Claude Code ticket (app claude or none) never runs the check, so it works beside an older keel without the command', () => {
  const never: AutoReadyCheck = () => assert.fail('a Claude ticket must not ask keel');
  for (const head of ['app: claude\n', '']) {
    assert.equal(writeAuto(state(`${head}${FILE}`), { on: true, by: 'you', now: NOW, ready: never }).auto.on, true, head);
  }
  // Any other app is asked about, one this version doesn't know too.
  for (const app of ['grok', 'gemini']) {
    const asked: string[] = [];
    const no: AutoReadyCheck = (_dir, a) => (asked.push(a), { ok: false, reason: 'not in this app' });
    assert.throws(() => writeAuto(state(`app: ${app}\n${FILE}`), { on: true, by: 'you', now: NOW, ready: no }), /not in this app|find the checkout/);
  }
});

test('keelAutoReady and keelAutoReadyAsync: keel’s verdict (too old, refused, ready); the async one leaves the event loop running; dirOfState finds the checkout', async () => {
  const was = process.env.KEEL_SCRIPTS_DIR;
  try {
    // A scripts folder with a `keel` that does not know the command (exit 2) and one that refuses (exit 1) or is ready.
    const scripts = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-scripts-'));
    writeFileSync(join(scripts, 'claude-keel-master'), '#!/bin/sh\n', { mode: 0o755 });
    const fake = (body: string): void => writeFileSync(join(scripts, 'keel'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    process.env.KEEL_SCRIPTS_DIR = scripts;
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-ready-'));
    fake('echo "keel: unknown command: $1" >&2; exit 2');
    const old = keelAutoReady(dir, 'codex');
    assert.equal(old.ok, false);
    assert.match((old as { reason: string }).reason, new RegExp(`^${AUTO_READY_TOO_OLD}`));
    fake('echo "reason and fix" >&2; exit 1');
    assert.deepEqual(keelAutoReady(dir, 'codex'), { ok: false, reason: 'reason and fix' });
    fake('echo "warning only" >&2; [ "$1" = auto-ready ] && [ "$3" = --app ] && [ "$4" = codex ] && exit 0; exit 1');
    assert.deepEqual(keelAutoReady(dir, 'codex'), { ok: true });
    // The same through the async one (the daemon's), against the same scripts folder (the folder is found once and kept).
    assert.deepEqual(await keelAutoReadyAsync(dir, 'codex'), { ok: true });
    fake('echo "keel: unknown command: $1" >&2; exit 2');
    const oldAsync = await keelAutoReadyAsync(dir, 'codex');
    assert.equal(oldAsync.ok, false);
    assert.match((oldAsync as { reason: string }).reason, new RegExp(`^${AUTO_READY_TOO_OLD}`));
    fake('echo "reason and fix" >&2; exit 1');
    assert.deepEqual(await keelAutoReadyAsync(dir, 'codex'), { ok: false, reason: 'reason and fix' });
    // A slow check: timers keep firing while it runs (a spawnSync would hold them all until it ended).
    fake('sleep 1; [ "$1" = auto-ready ] && [ "$4" = codex ] && exit 0; exit 1');
    let ticks = 0;
    const timer = setInterval(() => ticks++, 50);
    const slow = await keelAutoReadyAsync(dir, 'codex');
    clearInterval(timer);
    assert.deepEqual(slow, { ok: true });
    assert.ok(ticks >= 8, `the event loop kept running during the check (${ticks} ticks)`);
  } finally {
    if (was === undefined) delete process.env.KEEL_SCRIPTS_DIR;
    else process.env.KEEL_SCRIPTS_DIR = was;
  }
  assert.equal(dirOfState('/w/tree/workflow/jassu/tickets/KAR-9/state.yaml'), '/w/tree');
  assert.equal(dirOfState('/w/tree/state.yaml'), null);
});

test('auto-cli: a Codex ticket is refused with keel’s reason (exit 1); turning it off works', () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '..');
  const tsx = pathToFileURL(createRequire(join(src, 'package.json')).resolve('tsx')).href;
  // A fake keel scripts folder whose `keel auto-ready` refuses.
  const scripts = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-scripts-'));
  writeFileSync(join(scripts, 'claude-keel-master'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(scripts, 'keel'), '#!/bin/sh\necho "no route to the master. Fix: x" >&2\nexit 1\n', { mode: 0o755 });
  const run = (...a: string[]) =>
    spawnSync(process.execPath, ['--import', tsx, join(src, 'auto-cli.ts'), ...a], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, KEEL_SCRIPTS_DIR: scripts, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) },
    });
  const path = state(`app: codex\n${FILE}`);
  const on = run('--path', path, '--unit', 'KAR-9', '--by', 'board', 'on');
  assert.equal(on.status, 1);
  assert.match(on.stderr, /no route to the master\. Fix: x/);
  assert.equal(parse(readFileSync(path, 'utf8')).auto, undefined);
  assert.equal(run('--path', path, '--unit', 'KAR-9', '--by', 'board', 'off').status, 0);
});

test('writeAutoAsync (the daemon\'s): the same refusals and writes as writeAuto, the check awaited, and none for a Claude ticket, off or already on', async () => {
  const codex = `app: codex\n${FILE}`;
  const path = state(codex);
  const calls: [string, string][] = [];
  const no: AutoReadyCheckAsync = async (dir, app) => (calls.push([dir, app]), { ok: false, reason: 'no route to the master from Codex here' });
  await assert.rejects(writeAutoAsync(path, { on: true, by: 'you', now: NOW, ready: no }), { message: 'no route to the master from Codex here' });
  assert.equal(readFileSync(path, 'utf8'), codex, 'the file is untouched');
  assert.deepEqual(calls, [[dirname(dirname(dirname(dirname(dirname(path))))), 'codex']]);
  const yes: AutoReadyCheckAsync = async () => ({ ok: true });
  assert.equal((await writeAutoAsync(path, { on: true, by: 'you', now: NOW, ready: yes })).auto.on, true);
  const never: AutoReadyCheckAsync = async () => assert.fail('no check here');
  assert.equal((await writeAutoAsync(path, { on: false, by: 'board', now: NOW, ready: never })).auto.on, false);
  assert.equal((await writeAutoAsync(state(`app: claude\n${FILE}`), { on: true, by: 'you', now: NOW, ready: never })).auto.on, true);
  assert.equal((await writeAutoAsync(state(FILE), { on: true, by: 'you', now: NOW, ready: never })).auto.on, true);
  const on = state(`app: codex\nauto:\n  on: true\n  since: "2026-12-01T10:00:00.000Z"\n  by: you\n${FILE}`);
  assert.equal((await writeAutoAsync(on, { on: true, by: 'board', now: NOW, ready: never })).changed, false);
  // A state.yaml outside workflow/<user>/<kind>/<unit>/: no checkout to check, refused.
  const loose = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-auto-')), 'state.yaml');
  writeFileSync(loose, codex);
  await assert.rejects(writeAutoAsync(loose, { on: true, by: 'you', now: NOW, ready: yes }), /can't find the checkout/);
});
