import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parsePluginStatus, safeLine, statusFilesSig } from './plugin-status.js';

test('safeLine: one short line, no sign-in details, the home folder as ~', () => {
  assert.equal(safeLine('git clone\n  https://me:s3cret@github.com/a/b.git failed', '/Users/x'), 'git clone https://github.com/a/b.git failed');
  assert.equal(safeLine('token ghp_abcdefghijklmnop refused', '/Users/x'), 'token … refused');
  assert.equal(safeLine('GITHUB_TOKEN=abc123 npm_config_api-key: zzz', '/Users/x'), 'GITHUB_TOKEN=… npm_config_api-key: …');
  assert.equal(safeLine('Authorization: Bearer abc.def', '/Users/x'), 'Authorization: Bearer …');
  assert.equal(safeLine('no folder /Users/x/git/a', '/Users/x'), 'no folder ~/git/a');
  assert.equal(safeLine('cd "/Users/x/my repo" && codex', '/Users/x'), 'cd "$HOME/my repo" && codex');
  assert.equal(safeLine('claude plugin install ks-karmasuite@karmasuite (--scope user): boom', '/Users/x'), 'claude plugin install ks-karmasuite@karmasuite (--scope user): boom');
  assert.equal(safeLine('x'.repeat(500))!.length, 240);
  assert.equal(safeLine('  '), undefined);
  assert.equal(safeLine(3), undefined);
});

test('parsePluginStatus: the last JSON line, unknown shapes dropped, texts made safe', () => {
  const answer = {
    state: 'ok',
    apps: ['claude', 'codex'],
    projects: [
      {
        id: 'p1', name: 'P', applied: false,
        problem: { why: 'clone https://u:p@h/x failed', fix: 'keel setup sync', nextTryAt: 7 },
        plugins: [{ key: 'keel@keel', claude: { state: 'ok', version: '1.0.0', extra: 1 }, codex: { state: 'hooks', version: '1.0.0', why: 'w', fix: 'f' } }, { nope: true }],
      },
      { id: '', plugins: [] },
    ],
  };
  assert.deepEqual(parsePluginStatus(`a line\n${JSON.stringify(answer)}\n`), {
    apps: ['claude', 'codex'],
    projects: {
      p1: {
        applied: false,
        problem: { why: 'clone https://h/x failed', fix: 'keel setup sync', nextTryAt: 7 },
        plugins: [{ key: 'keel@keel', claude: { state: 'ok', version: '1.0.0' }, codex: { state: 'hooks', version: '1.0.0', why: 'w', fix: 'f' } }],
      },
    },
  });
  assert.equal(parsePluginStatus('usage: keel setup sync …'), null);
  assert.equal(parsePluginStatus('{"state":"ok","projects":[]}'), null, "an older keel's sync answer is not a status");
});

test('statusFilesSig: changes with a file it reads and with a new version in Codex’s cache', () => {
  const t = mkdtempSync(join(tmpdir(), 'kb-pstatus-'));
  const o = { claudeDir: join(t, 'claude'), codexDir: join(t, 'codex'), configDir: join(t, 'config'), attempts: join(t, 'a.json'), roots: [join(t, 'r')], bins: [join(t, 'bin')] };
  const a = statusFilesSig(o);
  assert.equal(statusFilesSig(o), a);
  mkdirSync(join(t, 'r', '.claude'), { recursive: true });
  writeFileSync(join(t, 'r', '.claude', 'settings.local.json'), '{}');
  const b = statusFilesSig(o);
  assert.notEqual(b, a);
  mkdirSync(join(t, 'codex', 'plugins', 'cache', 'keel', 'keel', '1.0.0'), { recursive: true });
  assert.notEqual(statusFilesSig(o), b);
});

test('parsePluginStatus: what isn’t Keel’s is kept with its title and marks; absent from an older keel', () => {
  const external = [{ key: 'plannotator', title: 'Plannotator', required: true, claude: { state: 'ask', why: 'w' } }, { key: 'a@mk', updates: false, codex: { state: 'ok', version: '1.0.0' }, extra: 1 }, { title: 'no key' }];
  const read = (p: object) => parsePluginStatus(JSON.stringify({ apps: ['claude'], projects: [{ id: 'p', applied: true, plugins: [], ...p }] }))!.projects.p.external;
  assert.deepEqual(read({ external }), [{ key: 'plannotator', title: 'Plannotator', required: true, claude: { state: 'ask', why: 'w' } }, { key: 'a@mk', updates: false, codex: { state: 'ok', version: '1.0.0' } }]);
  assert.equal(read({}), undefined);
});

test('parsePluginStatus: setup steps are yes or no, nothing else', () => {
  const read = (setup?: unknown) => parsePluginStatus(JSON.stringify({ apps: ['claude'], projects: [], setup }))!.setup;
  assert.deepEqual(read({ 'tool:ffmpeg': true, 'token:linear.LINEAR_API_KEY': false, 'token:x': 'secret' }), { 'tool:ffmpeg': true, 'token:linear.LINEAR_API_KEY': false });
  assert.equal(read(), undefined);
});
