// Which Claude Code processes are listed (lib/claude-sessions.ts), from made-up session records of live pids.
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readLiveProcesses, startTimes } from './claude-sessions.js';

const PIDS = [process.pid, process.ppid, 1];
const starts = startTimes(PIDS); // null where ps is blocked: nothing is filtered by start time then

function read(records: Record<string, unknown>[]) {
  const dir = mkdtempSync(join(tmpdir(), 'keel-sessions-'));
  try {
    records.forEach((r, i) => {
      const pid = PIDS[i];
      writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ pid, cwd: '/w', procStart: starts?.get(pid) ?? 'x', startedAt: 1000 * (i + 1), kind: 'interactive', ...r }));
    });
    const { terminals, peers } = readLiveProcesses(dir);
    return { terminals: terminals.map((s) => s.sessionId), peers: peers.map((s) => s.sessionId), raw: peers };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a session in a terminal is on both lists, with its Remote Control address and nothing of the record beyond', () => {
  const r = read([{ sessionId: 'a', name: 'n', bridgeSessionId: 'session_1', status: 'idle', statusUpdatedAt: 5 }]);
  assert.deepEqual([r.terminals, r.peers], [['a'], ['a']]);
  assert.equal(r.raw[0].bridgeSessionId, 'session_1');
  assert.deepEqual(Object.keys(r.raw[0]).sort(), ['bridgeSessionId', 'cwd', 'name', 'pid', 'procStart', 'sessionId', 'startedAt', 'status', 'statusAt', 'tmuxPane']);
});

test('moved to the background: peers get the background process, the cards keep the terminal', () => {
  const r = read([
    { sessionId: 'old', parkedJobId: 'j1', bridgeSessionId: null, status: 'busy' },
    { sessionId: 'now', kind: 'bg', jobId: 'j1', bridgeSessionId: 'session_2' },
  ]);
  assert.deepEqual([r.terminals, r.peers], [['old'], ['now']]);
  assert.equal(r.raw[0].bridgeSessionId, 'session_2');
});

test('its background process without Remote Control still stands in for the terminal', () => {
  assert.deepEqual(read([{ sessionId: 'old', parkedJobId: 'j1' }, { sessionId: 'now', kind: 'bg', jobId: 'j1' }]).peers, ['now']);
});

test('the job is over, or the terminal is closed', () => {
  assert.deepEqual(read([{ sessionId: 'old', parkedJobId: 'gone' }]).peers, ['old']);
  assert.deepEqual(read([{ sessionId: 'now', kind: 'bg', jobId: 'j1', bridgeSessionId: 'session_2' }]).peers, ['now']);
});

test('another background process, without an address, is on no list; nor is an unknown kind', () => {
  const r = read([{ sessionId: 'worker', kind: 'bg', jobId: 'j9' }, { sessionId: 'x', kind: 'other', bridgeSessionId: 'session_3' }]);
  assert.deepEqual([r.terminals, r.peers], [[], []]);
});
