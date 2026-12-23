// Tests for lib/codex-sessions.ts (keel's live records) and lib/session-plugins.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexResumed, codexStopDoc, readCodexProcesses } from './codex-sessions.js';
import { sessionMatchesUnit } from './join.js';
import type { WorkUnitDoc } from './db/types.js';
import { SessionPlugins, codexEnabledKeys, pluginNames } from './session-plugins.js';
import { peerSessions, peerAddress, peerState, type PeerDevice } from './peers.js';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'keel-codex-'));
const live = (dir: string, id: string, extra: Record<string, unknown> = {}): void => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${id}.live.json`),
    JSON.stringify({ sessionId: id, pid: 100, procStart: 'Thu Dec 18 04:58:06 2026', cwd: '/w/a', startedAt: '2026-12-18T04:58:06.000Z', status: 'busy', statusAt: '2026-12-18T05:00:00.000Z', name: 'A:agent-works/AGW-5', ...extra }),
  );
};

test('readCodexProcesses: alive and started at procStart counts; dead, pid reused and junk files do not', () => {
  const dir = join(tmp(), 'codex-sessions');
  live(dir, 's-ok', { pid: 1, procStart: 'Thu  Dec 18 04:58:06 2026' }); // whitespace squeezed on both sides
  live(dir, 's-dead', { pid: 2 });
  live(dir, 's-reused', { pid: 3 });
  live(dir, 's-late', { pid: 4, startedAt: '2026-12-18T06:00:00.000Z', status: 'idle', name: null });
  writeFileSync(join(dir, 'bad.live.json'), '{nope');
  writeFileSync(join(dir, 's-ok.json'), '{}'); // not a live record
  const starts = new Map([
    [1, 'Thu Dec 18 04:58:06 2026'],
    [3, 'Fri Dec 19 01:00:00 2026'],
    [4, 'Thu Dec 18 04:58:06 2026'],
  ]);
  const out = readCodexProcesses({ dir, startOf: () => starts, isAlive: (pid) => pid !== 2 });
  assert.deepEqual(out.map((p) => p.sessionId), ['s-late', 's-ok'], 'newest first');
  assert.equal(out[1].procStart, 'Thu Dec 18 04:58:06 2026');
  assert.equal(out[1].status, 'busy');
  assert.equal(out[0].name, null);
  assert.equal(out[0].bridgeSessionId, null);
  assert.equal(out[0].tmuxPane, null);
});

test('readCodexProcesses: no folder, and ps unavailable (trust the pid)', () => {
  assert.deepEqual(readCodexProcesses({ dir: join(tmp(), 'none') }), []);
  const dir = join(tmp(), 'codex-sessions');
  live(dir, 's1');
  assert.equal(readCodexProcesses({ dir, startOf: () => null, isAlive: () => true }).length, 1);
});

test('peerSessions: Codex sessions are app codex, no account or Remote Control, matched to a card by folder, busy shows as working', () => {
  const dir = join(tmp(), 'codex-sessions');
  live(dir, 'cx', { pid: 7, cwd: '/w/a/sub', startedAt: '2026-12-18T04:00:00.000Z' });
  const codex = readCodexProcesses({ dir, startOf: () => null, isAlive: () => true });
  const out = peerSessions([], [{ unitId: 'AGW-5', title: 'Fix', worktreeDir: '/w/a', projectId: 'p1' }], () => undefined, () => null, 'acct', codex, (_cwd, app) => (app === 'codex' ? ['keel'] : []));
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], {
    name: 'A:agent-works/AGW-5',
    sessionId: 'cx',
    bridgeSessionId: null,
    pid: 7,
    unitId: 'AGW-5',
    projectId: 'p1',
    title: 'Fix',
    folder: 'sub',
    tmuxPane: null,
    startedAt: '2026-12-18T04:00:00.000Z',
    status: 'busy',
    statusAt: '2026-12-18T05:00:00.000Z',
    waiting: null,
    app: 'codex',
    account: null,
    plugins: ['keel'],
  });
  const dev: PeerDevice = { deviceId: 'd', label: null, name: 'n', self: true, stale: false, lastSeenAt: null };
  assert.equal(peerState(out[0], dev, Date.now()), 'working');
  assert.deepEqual(peerAddress(out[0], dev, 'acct'), { address: null, unreachable: 'other app' }, 'no Claude name address on this Mac');
});

test('peerSessions: Claude and Codex together, oldest first; plugins only when asked for', () => {
  const claude = { pid: 1, sessionId: 'c', cwd: '/x', procStart: 'p', startedAt: '2026-12-18T05:00:00.000Z', tmuxPane: null, name: 'c', bridgeSessionId: null, status: 'idle', statusAt: null };
  const dir = join(tmp(), 'codex-sessions');
  live(dir, 'cx', { startedAt: '2026-12-18T04:00:00.000Z' });
  const codex = readCodexProcesses({ dir, startOf: () => null, isAlive: () => true });
  const out = peerSessions([claude], [], () => undefined, () => null, null, codex);
  assert.deepEqual(out.map((s) => [s.sessionId, s.app]), [['cx', 'codex'], ['c', 'claude']]);
  assert.ok(out.every((s) => !('plugins' in s)));
});

test('codexEnabledKeys / pluginNames: only enabled = true tables, names without the marketplace', () => {
  const toml = [
    '[plugins."keel@keel"]',
    'enabled = true # on',
    '',
    '[plugins."keel-linear@keel"]',
    'enabled = false',
    '[plugins."keel-messaging@keel"]',
    'enabled = true',
    '[other."x@y"]',
    'enabled = true',
  ].join('\n');
  assert.deepEqual(codexEnabledKeys(toml), ['keel@keel', 'keel-messaging@keel']);
  assert.deepEqual(pluginNames(['b@m', 'a@m', 'a@other', 'plain']), ['a', 'b', 'plain']);
});

function setup(): { home: string; root: string; wt: string; loc: { home: string; claudeDir: string; configDir: string } } {
  const home = tmp();
  const root = join(home, 'proj');
  const wt = join(home, 'wt', 'KAR-1');
  for (const d of [join(root, '.claude'), join(wt, '.claude'), join(wt, '.codex'), join(home, '.claude'), join(wt, 'src')]) mkdirSync(d, { recursive: true });
  return { home, root, wt, loc: { home, claudeDir: join(home, '.claude'), configDir: join(home, 'cfg') } };
}

test('SessionPlugins.claude: the checkout\'s and the worktree\'s own settings, user settings; none outside a project', () => {
  const { root, wt, loc, home } = setup();
  writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'keel@keel': true, 'off@keel': false } }));
  writeFileSync(join(wt, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'keel-browser@keel': true } }));
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'plannotator@plannotator': true } }));
  const sp = new SessionPlugins(loc);
  assert.deepEqual(sp.claude(join(wt, 'src'), root), ['keel', 'keel-browser', 'plannotator']);
  assert.deepEqual(sp.claude(root, root), ['keel', 'plannotator']);
  assert.deepEqual(sp.claude(wt, null), []);
});

test('SessionPlugins.codex: nearest .codex/config.toml; none without one', () => {
  const { wt, loc, home } = setup();
  writeFileSync(join(wt, '.codex', 'config.toml'), '[plugins."keel@keel"]\nenabled = true\n[plugins."keel-linear@keel"]\nenabled = false\n');
  const sp = new SessionPlugins(loc);
  assert.deepEqual(sp.codex(join(wt, 'src')), ['keel']);
  assert.deepEqual(sp.codex(join(home, 'elsewhere')), []);
});

test('SessionPlugins: answers are cached by size and mtime (a changed file is read again, an unchanged one is not)', () => {
  const { root, loc } = setup();
  const file = join(root, '.claude', 'settings.local.json');
  writeFileSync(file, JSON.stringify({ enabledPlugins: { 'a@m': true } }));
  let reads = 0;
  const fs = {
    read: (p: string) => {
      reads++;
      return realRead(p);
    },
    isDir: () => true,
  };
  const sp = new SessionPlugins(loc, { fs });
  assert.deepEqual(sp.claude(root, root), ['a']);
  const first = reads;
  assert.ok(first > 0);
  sp.claude(root, root);
  sp.claude(root, root);
  assert.equal(reads, first, 'no further reads');
  writeFileSync(file, JSON.stringify({ enabledPlugins: { 'a@m': true, 'b@m': true } }));
  utimesSync(file, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  assert.deepEqual(sp.claude(root, root), ['a', 'b']);
  assert.ok(reads > first);
});

import { readFileSync } from 'node:fs';
const realRead = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};

test('stop reminders: a Codex session matches its card by its folder, and only a turn begun after the stop is a resume', () => {
  const p = { pid: 1, sessionId: 's', cwd: '/wt/KAR-1/src', procStart: 'x', startedAt: '2026-12-23T09:00:00.000Z', tmuxPane: null, name: 'A:KAR-1', bridgeSessionId: null, status: 'busy', statusAt: '2026-12-23T10:00:00.000Z' };
  assert.equal(sessionMatchesUnit(codexStopDoc(p), { worktreeDir: '/wt/KAR-1' } as WorkUnitDoc), true);
  assert.equal(sessionMatchesUnit(codexStopDoc(p), { worktreeDir: '/wt/KAR-2' } as WorkUnitDoc), false);
  const stop = Date.parse('2026-12-23T10:05:00.000Z');
  assert.equal(codexResumed(p, stop), false, 'the turn that just stopped: a record read before the stop');
  assert.equal(codexResumed({ ...p, statusAt: '2026-12-23T10:05:02.000Z' }, stop), true);
  assert.equal(codexResumed({ ...p, status: 'idle', statusAt: '2026-12-23T10:05:02.000Z' }, stop), false);
});
