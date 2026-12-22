// Run: node --import tsx --test lib/master-live.spec.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { masterBeat, masterProcess } from './master-live.mjs';

const LIB = dirname(fileURLToPath(import.meta.url));
const BOARD = join(LIB, '..', '..', '..', 'keel-board');
const put = (p: string, v: unknown) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v));
};
const tmp = () => realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-master-live-')));
const START = 'Mon Dec 1 10:00:00 2026';

test('the copies in keel-board are the same file', () => {
  for (const d of ['src/lib', 'web/lib']) assert.equal(readFileSync(join(BOARD, d, 'master-live.mjs'), 'utf8'), readFileSync(join(LIB, 'master-live.mjs'), 'utf8'), d);
});

test('Claude Code: the recorded pid, else the process with its session id; a file without `app` is Claude Code', () => {
  const claudeSessions = join(tmp(), 'sessions');
  put(join(claudeSessions, '77.json'), { kind: 'interactive', sessionId: 's1', pid: 77 });
  put(join(claudeSessions, '78.json'), { kind: 'print', sessionId: 's2', pid: 78 });
  const deps = { claudeSessions, isClaude: (p: number) => p === 42 || p === 77 || p === 78 };
  assert.deepEqual(masterProcess({ sessionId: 'x', pid: 42 }, deps), { pid: 42, busy: null });
  assert.deepEqual(masterProcess({ app: 'claude', sessionId: 's1', pid: null }, deps), { pid: 77, busy: null }, 'no pid yet');
  assert.deepEqual(masterProcess({ sessionId: 's1', pid: 9 }, deps), { pid: 77, busy: null }, 'resumed in another process');
  assert.equal(masterProcess({ sessionId: 's2', pid: null }, deps), null, 'not an interactive session');
  assert.equal(masterProcess({ sessionId: 'x', pid: 9 }, deps), null);
  assert.equal(masterProcess(null, deps), null);
});

test('Codex: its live record, the same process, in the master\'s folder; never judged by `claude` in its command', () => {
  const base = tmp();
  const cwd = join(base, 'proj');
  mkdirSync(join(base, 'other'), { recursive: true });
  mkdirSync(cwd);
  const codexSessions = join(base, 'codex-sessions');
  const rec = (over: object = {}) => put(join(codexSessions, 't1.live.json'), { sessionId: 't1', pid: 42, procStart: START, cwd, status: 'busy', ...over });
  const session = { app: 'codex', sessionId: 't1', pid: null, cwd };
  const deps = { codexSessions, isClaude: () => false, startOf: (): string | null | undefined => 'Mon Dec  1 10:00:00 2026' };
  assert.equal(masterProcess(session, deps), null, 'no record');
  rec();
  assert.deepEqual(masterProcess(session, deps), { pid: 42, busy: true });
  rec({ status: 'idle' });
  assert.deepEqual(masterProcess(session, deps), { pid: 42, busy: false });
  // A turn that failed runs no Stop hook: the end of the session's log says it is over.
  const log = join(base, 'rollout.jsonl');
  const at = Date.parse('2026-12-22T10:00:00Z');
  const line = (type: string) => `{"timestamp":"x","ordinal":1,"type":"event_msg","payload":{"type":"${type}","turn_id":"1"}}\n`;
  const busy = (now: number) => masterProcess(session, { ...deps, now })?.busy;
  rec({ statusAt: '2026-12-22T10:00:00Z', log });
  assert.equal(busy(at + 60_000), true, 'no log');
  put(log, line('task_started') + line('task_complete'));
  assert.equal(busy(at + 5_000), true, 'a turn that has just begun may not be in the log yet');
  assert.equal(busy(at + 60_000), false);
  put(log, line('task_complete') + line('task_started') + line('token_count'));
  assert.equal(busy(at + 3_600_000), true, 'a long turn');
  rec({ status: 'idle' });
  assert.deepEqual(masterProcess(session, { ...deps, startOf: () => undefined }), { pid: 42, busy: false }, 'ps could not say');
  assert.equal(masterProcess(session, { ...deps, startOf: () => null }), null, 'gone');
  assert.equal(masterProcess(session, { ...deps, startOf: () => 'Mon Dec 1 11:00:00 2026' }), null, 'a reused pid');
  assert.equal(masterProcess({ ...session, sessionId: '../t1' }, deps), null);
  assert.equal(masterProcess({ ...session, app: 'claude', pid: 42 }, { ...deps, claudeSessions: join(base, 'none') }), null, 'asked as Claude Code it is not found');
  rec({ cwd: join(base, 'other') });
  assert.equal(masterProcess(session, deps), null, 'another folder');
  assert.equal(masterProcess({ ...session, app: 'some-later-app' }, deps), null);
});

test('the beat: Claude Code\'s file as it is; Codex\'s from its live process, in steps of 30 s', () => {
  const now = Date.parse('2026-12-22T10:00:44.000Z');
  const file = { sessionId: 'old', at: '2026-12-22T09:00:00.000Z', busy: true };
  assert.equal(masterBeat({ sessionId: 's1' }, file, { pid: 1, busy: null }, now), file);
  assert.equal(masterBeat(null, file, null, now), file);
  const codex = { app: 'codex', sessionId: 't1' };
  assert.deepEqual(masterBeat(codex, file, { pid: 1, busy: true }, now), { sessionId: 't1', at: '2026-12-22T10:00:30.000Z', busy: true });
  assert.equal(masterBeat(codex, file, null, now), null, 'an old heartbeat file says nothing of a Codex master');
});

test('master-pid.mjs: the pid, with ps from PATH; nothing for a missing or dead one, always exit 0', () => {
  const home = tmp();
  const cwd = join(home, 'proj');
  mkdirSync(cwd);
  const bin = join(home, 'bin');
  put(join(bin, 'ps'), `#!/bin/bash\ncase "$*" in '-p 42 -o command=') echo /x/claude ;; '-p 43 -o lstart=') echo 'Mon Dec  1 10:00:00 2026' ;; *) exit 1 ;; esac\n`);
  chmodSync(join(bin, 'ps'), 0o755);
  const file = join(home, 'session.json');
  const pid = (v?: unknown) => {
    if (v !== undefined) put(file, v);
    const r = spawnSync('node', [join(LIB, '..', 'master-pid.mjs'), v === undefined ? join(home, 'none') : file], { encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, HOME: home } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  assert.equal(pid(), '');
  assert.equal(pid('not json'), '');
  assert.equal(pid({ v: 1, sessionId: 's1', pid: 42 }), '42');
  assert.equal(pid({ v: 1, sessionId: 's1', pid: 41 }), '');
  put(join(home, '.keel/plugins/keel/data/codex-sessions/t1.live.json'), { sessionId: 't1', pid: 43, procStart: START, cwd, status: 'idle' });
  assert.equal(pid({ v: 1, app: 'codex', sessionId: 't1', pid: null, cwd }), '43');
});
