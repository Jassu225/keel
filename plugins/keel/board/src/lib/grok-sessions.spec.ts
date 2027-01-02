// Tests for lib/grok-sessions.ts, and how a Grok Build session reaches a card and the peers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexSessionDoc, readCodexProcesses } from './codex-sessions.js';
import type { PeerSession, WorkUnitDoc } from './db/types.js';
import { listDevices } from './device-list.js';
import { GrokHistory, parseGrokMeta } from './grok-sessions.js';
import { joinUnit } from './join.js';
import { masterAddress, peerRows, peerSessions, splitSessions } from './peers.js';

const AT = { app: 'grok' as const, projectId: 'p1', deviceId: 'd', worktreePath: '/w/a', nowIso: '2027-01-02T12:00:00.000Z' };
const T = Date.parse('2027-01-02T10:00:00Z');

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'keel-grok-'));
  const records = join(home, 'records');
  mkdirSync(join(records, 'parents'), { recursive: true });
  return {
    home,
    records,
    // As grok 2.0.31 writes it (docs/grok-support.md).
    meta(id: string, more: object = {}) {
      const dir = join(home, 'agent-host', 'sessions', id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'meta.json'), JSON.stringify({ schemaVersion: 1, sessionId: id, origin: 'host-native', createdAtMs: T, updatedAtMs: T + 60_000, title: 'Fix it', isArchived: false, workspacePaths: ['/w/a'], ...more }));
    },
    live(id: string, more: object = {}) {
      writeFileSync(join(records, `${id}.live.json`), JSON.stringify({ sessionId: id, pid: 7, procStart: 'Sat Jan 2 10:00:00 2027', cwd: '/w/a', log: '', startedAt: '2027-01-02T10:00:00Z', status: 'busy', statusAt: '2027-01-02T10:00:30Z', name: 'A:KAR-1', ...more }));
    },
    procs: () => readCodexProcesses({ dir: records, startOf: () => null, isAlive: () => true }),
  };
}

test("GrokHistory: the person's sessions of the wanted folders; a subagent counts for its session; junk and other formats are left out", () => {
  const s = setup();
  s.meta('main');
  s.meta('sub', { title: undefined, updatedAtMs: T + 90_000 });
  writeFileSync(join(s.records, 'parents', 'sub'), 'main\n');
  s.meta('untitled', { title: undefined });
  s.meta('elsewhere', { workspacePaths: ['/other'] });
  s.meta('junk', { workspacePaths: 'x' });
  mkdirSync(join(s.home, 'agent-host', 'sessions', 'empty'));
  const h = new GrokHistory(s.home, s.records);
  const got = h.scan([], (c) => c === '/w/a');
  assert.deepEqual(got.map((x) => [x.sessionId, x.title, x.startedAt, x.lastWriteMs, x.subagentWriteMs]), [['main', 'Fix it', '2027-01-02T10:00:00.000Z', T + 60_000, T + 90_000]]);
  s.meta('main', { title: 'Renamed it' });
  assert.equal(h.scan([], () => true).find((x) => x.sessionId === 'main')!.title, 'Renamed it', 'read again when it changed');
  assert.deepEqual(new GrokHistory(join(s.home, 'none'), s.records).scan([], () => true), []);
  for (const bad of ['', '{', 'null', '[]', '{"sessionId":1}']) assert.equal(parseGrokMeta(bad), null, bad);
});

test('a Grok Build session on its card: running, busy, waiting; ended, it stays there and is quiet', () => {
  const s = setup();
  const h = new GrokHistory(s.home, s.records);
  const card = { unitId: 'KAR-1', worktreeDir: '/w/a', lastActivity: null, waiting: null, sessionIds: [] } as unknown as WorkUnitDoc;
  const show = () => {
    const procs = s.procs();
    const docs = h.scan(procs, () => true).map((x) => codexSessionDoc(x, procs.find((p) => p.sessionId === x.sessionId), AT));
    return { docs, unit: joinUnit(card, docs, [], [], procs.map((p) => ({ ...p, app: 'grok' as const }))) };
  };
  s.live('g');
  writeFileSync(join(s.records, 'g.wait.json'), JSON.stringify({ tool: 'AskUserQuestion', since: '2027-01-02T10:01:00Z' }));
  const a = show();
  assert.deepEqual([a.docs[0].app, a.docs[0].activity, a.docs[0].title, a.docs[0].filePath], ['grok', 'active', 'A:KAR-1', '']);
  assert.deepEqual(a.unit.agentSessions?.map((x) => [x.app, x.pid]), [['grok', 7]]);
  assert.deepEqual([a.unit.liveSessions, a.unit.codexSessions, a.unit.activeSession], [[], [], null], "never among another app's: scripts end those");
  assert.equal(a.unit.waiting?.tool, 'AskUserQuestion');
  // Its window was closed in the middle of a turn, before Grok gave it a title.
  s.meta('g', { title: undefined });
  rmSync(join(s.records, 'g.live.json'));
  const b = show();
  assert.deepEqual(b.unit.sessionIds, ['g']);
  assert.deepEqual([b.docs[0].activity, b.unit.waiting, b.unit.agentSessions], ['idle', null, []]);
});

test('peers: a Grok Build session has its name and no route, and is published where an older Keel does not look', () => {
  const s = setup();
  s.live('g');
  const all = peerSessions([], [{ unitId: 'KAR-1', title: 'Fix', worktreeDir: '/w/a', projectId: 'p1' }], () => undefined, () => null, 'acct', [], () => [], s.procs());
  const doc = { deviceId: 'd', label: 'A', lastSeenAt: new Date(T).toISOString(), ...splitSessions(all) };
  assert.deepEqual([doc.sessions.length, doc.agentSessions.map((x: PeerSession) => [x.app, x.account, x.unitId])], [0, [['grok', null, 'KAR-1']]]);
  const rows = peerRows([doc], 'd', T, null, 'acct', 'g');
  assert.deepEqual([rows[0].state, rows[0].address, rows[0].unreachable, rows[0].you], ['working', null, 'other app', true]);
  assert.deepEqual(masterAddress(rows, { id: 'p1', name: 'P' }).self, { peer: 'A:KAR-1', address: null, app: 'grok' });
  const cached = listDevices([doc as never], 'd', undefined, T)[0];
  assert.deepEqual([cached.sessions.length, cached.agentSessions?.length], [0, 1]);
});

test('the notices name Grok Build', () => {
  const name = (app: string): string => execFileSync('/bin/bash', ['-c', `. "${join(import.meta.dirname, '../../scripts/_common.sh')}"; printf %s "$AGENT_NAME"`], { env: { PATH: process.env.PATH, HOME: mkdtempSync(join(tmpdir(), 'keel-grok-')), KEEL_APP: app }, encoding: 'utf8' });
  assert.equal(name('grok'), 'Grok Build');
});
