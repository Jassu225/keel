// Tests for lib/peers.ts (`keel-board peers`): what a device publishes, the rows, the tables.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PeerSession } from './db/types.js';
import type { LiveProcess } from './claude-sessions.js';
import { formatPeers, formatPeersMarkdown, masterAddress, peerAddress, peerRows, peerSessions, peerSessionsSig, type PeerSource } from './peers.js';

const NOW = Date.parse('2026-11-17T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const proc = (p: Partial<LiveProcess> & { pid: number; cwd: string }): LiveProcess => ({
  sessionId: `sid-${p.pid}`,
  procStart: 'x',
  startedAt: ago(3600_000),
  tmuxPane: null,
  name: null,
  bridgeSessionId: null,
  status: null,
  statusAt: null,
  ...p,
});
const sess = (p: Partial<PeerSession> & { sessionId: string }): PeerSession => ({
  name: null,
  bridgeSessionId: null,
  pid: 1,
  unitId: null,
  title: null,
  folder: 'f',
  tmuxPane: null,
  startedAt: ago(60_000),
  status: null,
  statusAt: null,
  waiting: null,
  ...p,
});

test('peerSessions: card by folder (deepest worktree wins), title, waiting, folder name only, oldest first', () => {
  const cards = [
    { unitId: 'karmasuite', title: 'KarmaSuite', worktreeDir: '/k' },
    { unitId: 'KAR-1', title: 'Fix export', worktreeDir: '/k/wt/KAR-1' },
  ];
  const out = peerSessions(
    [
      proc({ pid: 2, cwd: '/k/wt/KAR-1/src', startedAt: ago(60_000), name: ' A:KAR-1 ', bridgeSessionId: 'session_x', status: 'busy', tmuxPane: '%3' }),
      proc({ pid: 1, cwd: '/Users/me/git/ks', startedAt: ago(7200_000), name: 'ks-91', status: 'idle' }),
    ],
    cards,
    (id) => (id === 'sid-2' ? { waitingTool: 'AskUserQuestion', waitingSince: ago(30_000) } : { waitingTool: null, waitingSince: null }),
  );
  assert.deepEqual(out.map((s) => s.pid), [1, 2], 'oldest first');
  assert.deepEqual(out[1], {
    name: 'A:KAR-1',
    sessionId: 'sid-2',
    bridgeSessionId: 'session_x',
    pid: 2,
    unitId: 'KAR-1',
    projectId: null,
    title: 'Fix export',
    folder: 'src',
    tmuxPane: '%3',
    startedAt: ago(60_000),
    status: 'busy',
    statusAt: null,
    waiting: { tool: 'AskUserQuestion', since: ago(30_000) },
    app: 'claude',
    account: null,
  });
  assert.equal(out[0].unitId, null, 'off any card');
  assert.equal(out[0].folder, 'ks');
  assert.equal(out[0].waiting, null);
  assert.notEqual(peerSessionsSig(out), peerSessionsSig([out[0]]));
  assert.equal(peerSessionsSig(undefined), peerSessionsSig([]));
});

test('peerRows: this device first; state, address, you; a device with none still shows; forgotten left out', () => {
  const devices: PeerSource[] = [
    { deviceId: 'b', label: 'B', name: 'Mini', lastSeenAt: ago(30_000), sessions: [sess({ sessionId: 's3', name: 'B:KAR-2', status: 'idle' })] },
    {
      deviceId: 'a',
      label: 'A',
      defaultName: 'MacBook',
      lastSeenAt: ago(10_000),
      sessions: [
        sess({ sessionId: 's1', pid: 11, name: 'A:KAR-1', bridgeSessionId: 'session_1', status: 'busy' }),
        sess({ sessionId: 's2', pid: 12, name: 'ks-91', status: 'idle', waiting: { tool: 'ExitPlanMode', since: ago(5000) } }),
        sess({ sessionId: 's4', pid: 13, name: null }),
      ],
    },
    { deviceId: 'c', label: 'C', name: 'Old', lastSeenAt: ago(2 * 3600_000), sessions: [sess({ sessionId: 's5', status: 'busy' })] },
    { deviceId: 'd', label: 'D', name: 'Empty', lastSeenAt: ago(1000) },
    { deviceId: 'e', label: 'E', name: 'Gone', lastSeenAt: ago(1000), forgotten: true, sessions: [sess({ sessionId: 's6' })] },
  ];
  const rows = peerRows(devices, 'a', NOW, 12);
  assert.deepEqual(
    rows.map((r) => [r.device.deviceId, r.session?.sessionId ?? null, r.state, r.address, r.you]),
    [
      ['a', 's1', 'working', 'bridge:session_1', false],
      ['a', 's2', 'waiting on you', 'ks-91', true],
      ['a', 's4', 'running', null, false],
      ['b', 's3', 'idle', null, false],
      ['c', 's5', 'last seen 2h ago', null, false],
      ['d', null, 'no sessions', null, false],
    ],
  );
  assert.equal(rows[0].device.name, 'MacBook', 'default name without a user name');
  assert.equal(rows[0].device.self, true);
  assert.equal(rows[4].device.stale, true);
});

test('formatPeersMarkdown: one table, device named once per group, addresses in code', () => {
  const rows = peerRows(
    [
      {
        deviceId: 'a',
        label: 'A',
        name: 'MacBook',
        lastSeenAt: ago(1000),
        sessions: [
          sess({ sessionId: 's1', name: 'A:KAR-1', unitId: 'KAR-1', title: 'Fix | export', bridgeSessionId: 'session_1', status: 'busy', tmuxPane: '%3' }),
          sess({ sessionId: 's2', name: 'keel-master', status: 'idle' }),
        ],
      },
      { deviceId: 'b', label: 'B', name: 'Mini', lastSeenAt: ago(1000), sessions: [sess({ sessionId: 's3', name: 'B:KAR-2', folder: 'KAR-2' })] },
    ],
    'a',
    NOW,
  );
  const lines = formatPeersMarkdown(rows, NOW).split('\n');
  assert.equal(lines[0], '| Device | Peer | App | Ticket | Title | State | Address | Pane | Started |');
  assert.equal(lines[2], '| A · MacBook (this Mac) | `A:KAR-1` | Claude Code | KAR-1 | Fix \\| export | working | `bridge:session_1` | %3 | 1m ago |');
  assert.equal(lines[3], '|  | `keel-master` | Claude Code | — | master session | idle | `keel-master` | — | 1m ago |');
  assert.equal(lines[4], '| B · Mini | `B:KAR-2` | Claude Code | — | folder KAR-2 | running | — (no Remote Control) | — | 1m ago |');
  assert.equal(formatPeersMarkdown([], NOW), 'No device on the board yet.');
});

test('formatPeers: aligned text; "as of" only from the cache', () => {
  const rows = peerRows([{ deviceId: 'a', label: 'A', name: 'Mac', lastSeenAt: ago(1000), sessions: [sess({ sessionId: 's1', name: 'A:KAR-1' })] }], 'a', NOW);
  const lines = formatPeers(rows, NOW).split('\n');
  assert.match(lines[0], /^DEVICE\s+PEER\s+APP\s+TICKET\s+TITLE\s+STATE\s+ADDRESS\s+PANE\s+STARTED$/);
  assert.equal(lines[1].indexOf('A:KAR-1'), lines[0].indexOf('PEER'));
  assert.doesNotMatch(formatPeers(rows, NOW), /as of/);
  assert.match(formatPeers(rows, NOW, ago(120_000)), /as of 2m ago/);
});

test('peers: a Project column only when the rows hold two or more projects; named by the map', () => {
  const mk = (projectIds: Array<string | null>) =>
    peerRows(
      [{ deviceId: 'a', label: 'A', name: 'Mac', lastSeenAt: ago(1000), sessions: projectIds.map((projectId, i) => sess({ sessionId: `s${i}`, name: `A:X-${i}`, projectId })) }],
      'a',
      NOW,
    );
  const names = new Map([['karmasuite-k3f9x2', 'karmasuite']]);
  const one = mk(['karmasuite-k3f9x2', 'karmasuite-k3f9x2', null]);
  assert.doesNotMatch(formatPeers(one, NOW, null, names).split('\n')[0], /PROJECT/);
  assert.doesNotMatch(formatPeersMarkdown(one, NOW, names).split('\n')[0], /Project/);
  const two = mk(['karmasuite-k3f9x2', 'other-a1b2c3', null]);
  const text = formatPeers(two, NOW, null, names).split('\n');
  assert.match(text[0], /^DEVICE\s+PEER\s+APP\s+PROJECT\s+TICKET/);
  assert.match(text[1], /karmasuite/);
  assert.match(text[2], /other-a1b2c3/, 'an id with no name shows as itself');
  const md = formatPeersMarkdown(two, NOW, names).split('\n');
  assert.equal(md[0], '| Device | Peer | App | Project | Ticket | Title | State | Address | Pane | Started |');
  assert.match(md[2], /\| karmasuite \|/);
});

test('peerSessions: the project from the card, else from the folder', () => {
  const out = peerSessions(
    [proc({ pid: 1, cwd: '/k/wt/KAR-1' }), proc({ pid: 2, cwd: '/o/x', startedAt: ago(10) })],
    [{ unitId: 'KAR-1', title: 't', worktreeDir: '/k/wt/KAR-1', projectId: 'karmasuite-k3f9x2' }],
    () => undefined,
    (cwd) => (cwd.startsWith('/o') ? 'other-a1b2c3' : null),
  );
  assert.deepEqual(out.map((s) => s.projectId), ['karmasuite-k3f9x2', 'other-a1b2c3']);
});

// ── keel-board master-address ──
const KS = { id: 'karmasuite-k3f9x2', name: 'karmasuite' };
const dev = (deviceId: string, label: string, seenAgoMs: number, sessions: PeerSession[]): PeerSource => ({ deviceId, label, name: `Mac ${label}`, lastSeenAt: ago(seenAgoMs), sessions });

test('masterAddress: the <project name>-master row, with its address, state and freshness; self from the asking pid', () => {
  const rows = peerRows(
    [
      dev('dev-a', 'A', 10_000, [sess({ sessionId: 's1', pid: 11, name: 'A:KAR-7', bridgeSessionId: 'session_me' })]),
      dev('dev-b', 'B', 20_000, [sess({ sessionId: 's2', pid: 21, name: 'karmasuite-master', bridgeSessionId: 'session_m', status: 'idle' })]),
    ],
    'dev-a',
    NOW,
    11,
  );
  const r = masterAddress(rows, KS);
  assert.deepEqual(r.master, { peer: 'karmasuite-master', device: 'B · Mac B', address: 'bridge:session_m', state: 'idle', fresh: true });
  assert.deepEqual(r.self, { peer: 'A:KAR-7', address: 'bridge:session_me', app: 'claude' });
  assert.equal(r.reachable, true);
  assert.equal(r.restartHelps, false);
  assert.equal(r.why, null);
});

test('masterAddress: no master, no address, or a device not current: master as far as known, and one line of why', () => {
  const none = masterAddress(peerRows([dev('dev-a', 'A', 1000, [sess({ sessionId: 's1', pid: 1, name: 'A:KAR-7' })])], 'dev-a', NOW, null), KS);
  assert.equal(none.master, null);
  assert.deepEqual(none.self, { peer: null, address: null, app: null }, 'no caller pid: no self');
  assert.equal(none.reachable, false);
  assert.equal(none.restartHelps, false);
  assert.match(none.why!, /no master session is running for karmasuite \(looked for karmasuite-master\)/);

  const noAddr = masterAddress(peerRows([dev('dev-b', 'B', 1000, [sess({ sessionId: 's2', pid: 2, name: 'karmasuite-master' })])], 'dev-a', NOW, null), KS);
  assert.equal(noAddr.master?.address, null);
  assert.match(noAddr.why!, /has no Remote Control address/);

  const stale = masterAddress(
    peerRows([dev('dev-b', 'B', 20 * 60_000, [sess({ sessionId: 's2', pid: 2, name: 'karmasuite-master', bridgeSessionId: 'session_m' })])], 'dev-a', NOW, null),
    KS,
  );
  assert.equal(stale.master?.fresh, false);
  assert.match(stale.master!.state, /^last seen /);
  assert.match(stale.why!, /not current \(last seen /);
});

test('masterAddress: next says the route and the timer, for each way a session can or cannot reach the master', () => {
  const kmsg = { plugins: ['keel', 'keel-messaging'] };
  const next = (me: Partial<PeerSession> | null, master: Partial<PeerSession> | null, seenAgo = 1000) =>
    masterAddress(
      peerRows(
        [
          dev('dev-a', 'A', 1000, me ? [sess({ sessionId: 's1', pid: 11, name: 'A:KAR-7', ...me })] : []),
          dev('dev-b', 'B', seenAgo, master ? [sess({ sessionId: 's2', pid: 21, name: 'karmasuite-master', ...master })] : []),
        ],
        'dev-a',
        NOW,
        11,
      ),
      KS,
    ).next.join('\n');
  const rc = { bridgeSessionId: 'session_m' };

  const direct = next({ bridgeSessionId: 'session_me', ...kmsg }, { ...rc, ...kmsg });
  assert.match(direct, /master's address: bridge:session_m\n.*sleep 1200/);
  assert.doesNotMatch(direct, /Inbox|keel-messaging/);

  const board = next({ ...kmsg }, { ...rc, ...kmsg });
  assert.match(board, /send master --text-file <file> --wait-reply 20m\n.*start no other/);
  assert.match(board, /A restart of this session with Remote Control would reach the master/);
  assert.doesNotMatch(board, /Inbox/);

  assert.match(next(null, { ...rc, ...kmsg }), /If your instructions name keel-messaging.*\n.*Inbox/, 'an asker the board does not list');
  for (const [why, text] of [
    ['keel-messaging off for the asker', next({ plugins: ['keel'] }, { ...rc, ...kmsg })],
    ['off for the master', next({ ...kmsg }, { ...rc, plugins: ['keel'] })],
    ['an older daemon publishes no plugins', next({ ...kmsg }, rc)],
    ['the master’s Mac is not current', next({ ...kmsg }, { ...rc, ...kmsg }, 20 * 60_000)],
    ['no master', next({ ...kmsg }, null)],
  ]) {
    assert.match(text, /^Not reachable over Remote Control: .*\nAsk in the Plannotator Inbox/, why);
    assert.doesNotMatch(text, /send master|sleep/, why);
  }
});

test('masterAddress: names match ignoring case; the legacy keel-master counts unless it belongs to another project; a reachable one wins', () => {
  const dev2 = (sessions: PeerSession[]) => peerRows([dev('dev-b', 'B', 1000, sessions)], 'dev-a', NOW, null);
  assert.equal(masterAddress(dev2([sess({ sessionId: 's', pid: 2, name: 'KarmaSuite-Master', bridgeSessionId: 'session_m' })]), KS).master?.peer, 'KarmaSuite-Master');
  const legacy = dev2([sess({ sessionId: 's', pid: 2, name: 'keel-master', bridgeSessionId: 'session_l' })]);
  assert.equal(masterAddress(legacy, KS, { followedCount: 1 }).master?.peer, 'keel-master', 'no project on the row, one project followed');
  assert.equal(masterAddress(legacy, KS, { followedCount: 2, legacyProjectId: KS.id }).master?.peer, 'keel-master', 'the store’s legacy master project');
  assert.equal(masterAddress(legacy, KS, { followedCount: 2 }).master, null, 'two projects followed: it may be the other one’s');
  assert.equal(masterAddress(legacy, KS, { followedCount: 2, legacyProjectId: 'other-a1b2c3' }).master, null);
  assert.equal(masterAddress(legacy, KS).master, null, 'nothing known: not assumed');
  const own = dev2([sess({ sessionId: 's', pid: 2, name: 'keel-master', bridgeSessionId: 'session_l', projectId: KS.id })]);
  assert.equal(masterAddress(own, KS, { followedCount: 3 }).master?.peer, 'keel-master', 'the row names the project');
  assert.equal(masterAddress(dev2([sess({ sessionId: 's', pid: 2, name: 'keel-master', bridgeSessionId: 'session_l', projectId: 'other-a1b2c3' })]), KS, { followedCount: 1 }).master, null);
  assert.equal(masterAddress(dev2([sess({ sessionId: 's', pid: 2, name: 'agent-works-master', bridgeSessionId: 'session_w' })]), KS).master, null, 'another project’s master');
  const both = masterAddress(
    dev2([sess({ sessionId: 's1', pid: 2, name: 'karmasuite-master' }), sess({ sessionId: 's2', pid: 3, name: 'karmasuite-master', bridgeSessionId: 'session_ok' })]),
    KS,
  );
  assert.equal(both.master?.address, 'bridge:session_ok');
  assert.match(both.why!, /not among the board's running sessions/, 'the master is fine; the asker is not found, so it is not judged reachable');
});

test('masterAddress: a running <project>-master wins over a legacy keel-master left from before 0.15', () => {
  const rows = peerRows(
    [
      dev('dev-b', 'B', 1000, [
        sess({ sessionId: 'old', pid: 2, name: 'keel-master', bridgeSessionId: 'session_old' }),
        sess({ sessionId: 'new', pid: 3, name: 'karmasuite-master', bridgeSessionId: 'session_new' }),
      ]),
    ],
    'dev-a',
    NOW,
    null,
  );
  const r = masterAddress(rows, KS, { followedCount: 1 });
  assert.equal(r.master?.peer, 'karmasuite-master');
  assert.equal(r.master?.address, 'bridge:session_new');
  // Even one without Remote Control: the legacy one is not picked beside it.
  const noRc = peerRows(
    [dev('dev-b', 'B', 1000, [sess({ sessionId: 'old', pid: 2, name: 'keel-master', bridgeSessionId: 'session_old' }), sess({ sessionId: 'new', pid: 3, name: 'karmasuite-master' })])],
    'dev-a',
    NOW,
    null,
  );
  assert.equal(masterAddress(noRc, KS, { followedCount: 1 }).master?.peer, 'karmasuite-master');
});

test('masterAddress: self.address is the Remote Control id only, never the name', () => {
  // The asking session is on this device with a name but no Remote Control: its name would reach it here, but it has no address.
  const rows = peerRows([dev('dev-a', 'A', 1000, [sess({ sessionId: 's1', pid: 11, name: 'A:KAR-7' })])], 'dev-a', NOW, 11);
  assert.equal(rows[0].address, 'A:KAR-7', 'the peers table still shows the name on this device');
  assert.deepEqual(masterAddress(rows, KS).self, { peer: 'A:KAR-7', address: null, app: 'claude' });
  const rc = peerRows([dev('dev-a', 'A', 1000, [sess({ sessionId: 's1', pid: 11, name: 'A:KAR-7', bridgeSessionId: 'session_me' })])], 'dev-a', NOW, 11);
  assert.deepEqual(masterAddress(rc, KS).self, { peer: 'A:KAR-7', address: 'bridge:session_me', app: 'claude' });
});

// ── app and account ──
test('peerAddress: another Mac reaches a session only through Remote Control on the same account', () => {
  const other = { self: false };
  const s = (p: Partial<PeerSession>) => sess({ sessionId: 's', name: 'B:KAR-1', bridgeSessionId: 'session_b', ...p });
  assert.deepEqual(peerAddress(s({ account: 'acc1' }), other, 'acc1'), { address: 'bridge:session_b', unreachable: null });
  assert.deepEqual(peerAddress(s({ account: 'acc2' }), other, 'acc1'), { address: null, unreachable: 'other account' });
  // Unknown on either side (an older daemon, an API key): not compared.
  assert.deepEqual(peerAddress(s({}), other, 'acc1'), { address: 'bridge:session_b', unreachable: null });
  assert.deepEqual(peerAddress(s({ account: 'acc2' }), other, null), { address: 'bridge:session_b', unreachable: null });
  assert.deepEqual(peerAddress(s({ bridgeSessionId: null }), other, 'acc1'), { address: null, unreachable: 'no Remote Control' });
  // This Mac: the name works, whatever the account.
  assert.deepEqual(peerAddress(s({ bridgeSessionId: null, account: 'acc2' }), { self: true }, 'acc1'), { address: 'B:KAR-1', unreachable: null });
  assert.deepEqual(peerAddress(s({ app: 'codex' }), { self: true }, 'acc1'), { address: null, unreachable: 'other app' });
});

test('peers: the App column, and why a row has no address; masterAddress names another account', () => {
  const rows = peerRows(
    [dev('dev-a', 'A', 1000, [sess({ sessionId: 's1', pid: 1, name: 'A:KAR-1', account: 'acc1' })]), dev('dev-b', 'B', 1000, [sess({ sessionId: 's2', pid: 2, name: 'karmasuite-master', bridgeSessionId: 'session_m', account: 'acc2' })])],
    'dev-a',
    NOW,
    null,
    'acc1',
  );
  const md = formatPeersMarkdown(rows, NOW);
  assert.match(md, /\| Device \| Peer \| App \|/);
  assert.match(md, /`karmasuite-master` \| Claude Code \|.*— \(other account\)/);
  assert.match(formatPeers(rows, NOW), /- \(other account\)/);
  assert.match(masterAddress(rows, KS).why!, /another Claude account/);
});

test('peerSessions: each session says its app and this Mac\'s account', () => {
  const [s] = peerSessions([proc({ pid: 1, sessionId: 's1', cwd: '/w' })], [], () => undefined, () => null, 'acc1');
  assert.equal(s.app, 'claude');
  assert.equal(s.account, 'acc1');
});

// ── master-address: a verdict for the asking session ──
test('masterAddress: a Codex asker (found by $CODEX_THREAD_ID) is never reachable, and a restart never helps', () => {
  const devices = [
    dev('dev-a', 'A', 10_000, [sess({ sessionId: 'codex-thread-1', pid: 31, name: 'A:KAR-8', app: 'codex' })]),
    dev('dev-b', 'B', 20_000, [sess({ sessionId: 's2', pid: 21, name: 'karmasuite-master', bridgeSessionId: 'session_m' })]),
  ];
  const rows = peerRows(devices, 'dev-a', NOW, null, null, 'codex-thread-1');
  assert.equal(rows.find((r) => r.you)?.session?.sessionId, 'codex-thread-1');
  const r = masterAddress(rows, KS);
  assert.deepEqual(r.self, { peer: 'A:KAR-8', address: null, app: 'codex' });
  assert.equal(r.master?.address, 'bridge:session_m', 'the master as far as known is still reported');
  assert.equal(r.reachable, false);
  assert.equal(r.why, 'no Remote Control in this app');
  assert.equal(r.restartHelps, false);
  // Not found in the rows (not published yet): the environment says it is Codex.
  const unknown = masterAddress(peerRows(devices, 'dev-a', NOW, null, null, 'no-such-thread'), KS, { askerApp: 'codex' });
  assert.equal(unknown.self.app, 'codex');
  assert.equal(unknown.reachable, false);
  assert.equal(unknown.restartHelps, false);
  // A session id never marks a row on another device.
  assert.equal(peerRows(devices, 'dev-b', NOW, null, null, 'codex-thread-1').some((x) => x.you), false);
  // No master running: that is the reason, for any app.
  const none = masterAddress(peerRows([devices[0]], 'dev-a', NOW, null, null, 'codex-thread-1'), KS);
  assert.match(none.why!, /no master session is running/);
  assert.equal(none.restartHelps, false);
});

test('masterAddress: a Claude Code session with no Remote Control of its own, on any Mac: unreachable, a restart helps; an asker not found is no better', () => {
  const master = sess({ sessionId: 's2', pid: 21, name: 'karmasuite-master', bridgeSessionId: 'session_m' });
  const noRc = masterAddress(peerRows([dev('dev-a', 'A', 1000, [sess({ sessionId: 's1', pid: 11, name: 'A:KAR-7' })]), dev('dev-b', 'B', 1000, [master])], 'dev-a', NOW, 11), KS);
  assert.equal(noRc.self.app, 'claude');
  assert.equal(noRc.self.address, null);
  assert.equal(noRc.reachable, false);
  assert.match(noRc.why!, /no Remote Control address of its own/);
  assert.equal(noRc.restartHelps, true);
  // With its own address: reachable.
  const withRc = masterAddress(peerRows([dev('dev-a', 'A', 1000, [sess({ sessionId: 's1', pid: 11, name: 'A:KAR-7', bridgeSessionId: 'session_me' })]), dev('dev-b', 'B', 1000, [master])], 'dev-a', NOW, 11), KS);
  assert.equal(withRc.reachable, true);
  assert.equal(withRc.restartHelps, false);
  // Master on the same Mac: as before reachable existed, a session with no address of its own still goes to the Inbox
  // (the master answers to its Remote Control address), and a restart gives it one.
  const same = masterAddress(
    peerRows([dev('dev-a', 'A', 1000, [sess({ sessionId: 's1', pid: 11, name: 'A:KAR-7' }), sess({ sessionId: 's2', pid: 21, name: 'karmasuite-master' })])], 'dev-a', NOW, 11),
    KS,
  );
  assert.equal(same.reachable, false);
  assert.match(same.why!, /no Remote Control address of its own/);
  assert.equal(same.restartHelps, true);
  const sameRc = masterAddress(
    peerRows([dev('dev-a', 'A', 1000, [sess({ sessionId: 's1', pid: 11, name: 'A:KAR-7', bridgeSessionId: 'session_me' }), sess({ sessionId: 's2', pid: 21, name: 'karmasuite-master', bridgeSessionId: 'session_m' })])], 'dev-a', NOW, 11),
    KS,
  );
  assert.equal(sameRc.reachable, true);
  assert.equal(sameRc.restartHelps, false);
  // The master itself is the problem (no address, or its device not current): a restart of this session does not help.
  const stale = masterAddress(peerRows([dev('dev-a', 'A', 1000, [sess({ sessionId: 's1', pid: 11, name: 'A:KAR-7' })]), dev('dev-b', 'B', 20 * 60_000, [master])], 'dev-a', NOW, 11), KS);
  assert.equal(stale.reachable, false);
  assert.match(stale.why!, /not current/);
  assert.equal(stale.restartHelps, false);
  // The asker is not found (no pid, or its row is not published yet): its own address is not known, so it is not
  // reachable (the old rule sent a session with `self.address` null to the Inbox), and a restart is the way to get one.
  const unknown = masterAddress(peerRows([dev('dev-a', 'A', 1000, [sess({ sessionId: 's1', pid: 11, name: 'A:KAR-7' })]), dev('dev-b', 'B', 1000, [master])], 'dev-a', NOW, null), KS);
  assert.equal(unknown.reachable, false);
  assert.equal(unknown.self.app, null);
  assert.equal(unknown.self.address, null);
  assert.match(unknown.why!, /not among the board's running sessions/);
  assert.equal(unknown.restartHelps, true);
  assert.equal(unknown.master?.address, 'bridge:session_m', 'the master as far as known is still reported');
});
