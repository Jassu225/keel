// Tests for lib/master.ts — schedule slots, the schedule and supervision
// decisions, and the request files. Dates from local parts (any timezone).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  beatState,
  decideManualStart,
  decideSchedule,
  decideStop,
  decideSupervision,
  emptyDaemonState,
  endMasterSession,
  latestSlot,
  masterDir,
  masterStarting,
  masterStartCmd,
  masterTmuxSession,
  pendingRequests,
  readDaemonState,
  readNotices,
  removePendingRequests,
  safeMasterName,
  schedulePrompt,
  stateOnTakeover,
  STOP_GRACE_MS,
  STOP_MAX_MS,
  takeStartRequest,
  writeDaemonState,
  writeNotices,
  writeRequest,
  type MasterSession,
} from './master.js';

const L = (month: number, day: number, h = 0, m = 0) => new Date(2026, month, day, h, m);
const OCT = 9;
const SCHEDULE = ['00:00', '06:00', '12:00', '18:00'];
const MIN = 60_000;

test('latestSlot: newest slot at or before now, yesterday’s when none today yet', () => {
  assert.deepEqual(latestSlot(L(OCT, 26, 7, 30), SCHEDULE), { slot: '06:00', at: L(OCT, 26, 6) });
  assert.deepEqual(latestSlot(L(OCT, 26, 6), SCHEDULE), { slot: '06:00', at: L(OCT, 26, 6) });
  assert.deepEqual(latestSlot(L(OCT, 26, 5, 59), ['06:00', '18:00']), { slot: '18:00', at: L(OCT, 25, 18) });
  assert.equal(latestSlot(L(OCT, 26, 5), []), null);
});

test('decideSchedule: writes each slot once, when on', () => {
  const base = { schedule: SCHEDULE, enabled: true };
  const d = decideSchedule({ ...base, now: L(OCT, 26, 6, 0), slotAt: L(OCT, 26, 0).toISOString() });
  assert.deepEqual(d.write, { slot: '06:00', at: L(OCT, 26, 6) });
  assert.deepEqual(d.advanceTo, L(OCT, 26, 6));
  // Same slot again: nothing.
  const again = decideSchedule({ ...base, now: L(OCT, 26, 6, 1), slotAt: L(OCT, 26, 6).toISOString() });
  assert.equal(again.write, null);
  assert.equal(again.advanceTo, null);
});

test('decideSchedule: off, or first run → marks the slot handled without writing', () => {
  const now = L(OCT, 26, 12, 3);
  const off = decideSchedule({ now, schedule: SCHEDULE, enabled: false, slotAt: L(OCT, 26, 6).toISOString() });
  assert.equal(off.write, null);
  assert.deepEqual(off.advanceTo, L(OCT, 26, 12));
  const first = decideSchedule({ now, schedule: SCHEDULE, enabled: true, slotAt: null });
  assert.equal(first.write, null);
  assert.deepEqual(first.advanceTo, L(OCT, 26, 12));
});

test('decideSchedule: a slot missed while down is written within 6 h, skipped after', () => {
  // Down from 05:00 to 09:30: the 06:00 slot is 3.5 h old → written once.
  const late = decideSchedule({ now: L(OCT, 26, 9, 30), schedule: ['06:00'], enabled: true, slotAt: L(OCT, 25, 6).toISOString() });
  assert.deepEqual(late.write?.slot, '06:00');
  // Down until 12:30: 6.5 h old → handled, not written.
  const tooLate = decideSchedule({ now: L(OCT, 26, 12, 30), schedule: ['06:00'], enabled: true, slotAt: L(OCT, 25, 6).toISOString() });
  assert.equal(tooLate.write, null);
  assert.deepEqual(tooLate.advanceTo, L(OCT, 26, 6));
});

const SESSION: MasterSession = {
  v: 1,
  sessionId: 's1',
  pid: 4242,
  tmuxPane: '%3',
  cwd: '/p',
  startedAt: L(OCT, 26, 6).toISOString(),
  handoff: null,
};

test('decideSupervision: a gone master (no session, no live process) is marked stopped, never started', () => {
  const now = L(OCT, 26, 12).getTime();
  const base = { now, heartbeat: null, oldestRequestAt: null, lastActionAt: null };
  assert.equal(decideSupervision({ ...base, session: null, alive: false }).action, 'markStopped');
  assert.equal(decideSupervision({ ...base, session: SESSION, alive: false }).action, 'markStopped');
  assert.equal(decideSupervision({ ...base, session: SESSION, alive: true }).action, null);
  // Stopped: nothing at all.
  assert.equal(decideSupervision({ ...base, stopped: true, session: null, alive: false }).action, null);
  // Launched a minute ago, pid not filled in yet: still starting, leave it.
  const starting = { ...SESSION, pid: null, startedAt: new Date(now - 60_000).toISOString() };
  assert.equal(decideSupervision({ ...base, session: starting, alive: false }).action, null);
  // Still no pid after the grace: gone.
  const stuck = { ...starting, startedAt: new Date(now - 5 * MIN).toISOString() };
  assert.equal(decideSupervision({ ...base, session: stuck, alive: false }).action, 'markStopped');
  // The daemon's own start command under its grace (session.json still the old one): starting.
  assert.equal(decideSupervision({ ...base, session: SESSION, alive: false, lastActionAt: now - 60_000 }).action, null);
  // A start that failed: past the grace, gone.
  assert.equal(decideSupervision({ ...base, session: SESSION, alive: false, lastActionAt: now - 4 * MIN }).action, 'markStopped');
});

test('decideSupervision: no pid but a fresh heartbeat of the same session → starting, not gone', () => {
  const now = L(OCT, 26, 12).getTime();
  const base = { now, alive: false, oldestRequestAt: null, lastActionAt: null };
  // Past the 3-min startedAt grace, pid still null.
  const session = { ...SESSION, pid: null, startedAt: new Date(now - 10 * MIN).toISOString() };
  const beat = (sessionId: string, ageMs: number) => ({ sessionId, at: new Date(now - ageMs).toISOString(), busy: false });
  assert.equal(decideSupervision({ ...base, session, heartbeat: beat(session.sessionId, 30_000) }).action, null);
  // Stale (≥ 2 min), another session's beat, or no beat: gone.
  assert.equal(decideSupervision({ ...base, session, heartbeat: beat(session.sessionId, 2 * MIN) }).action, 'markStopped');
  assert.equal(decideSupervision({ ...base, session, heartbeat: beat('someone-else', 30_000) }).action, 'markStopped');
  assert.equal(decideSupervision({ ...base, session, heartbeat: null }).action, 'markStopped');
  // A recorded pid that is gone is gone, fresh heartbeat or not.
  assert.equal(
    decideSupervision({ ...base, session: { ...session, pid: 4242 }, heartbeat: beat(session.sessionId, 30_000) }).action,
    'markStopped',
  );
});

test('decideSupervision: stuck request + stale heartbeat is reported, never restarted', () => {
  const now = L(OCT, 26, 12).getTime();
  const stale = { sessionId: 's1', at: new Date(now - 6 * MIN).toISOString(), busy: false };
  const fresh = { sessionId: 's1', at: new Date(now - 30_000).toISOString(), busy: true };
  const base = { now, session: SESSION, alive: true, lastActionAt: null };
  const stuck = decideSupervision({ ...base, heartbeat: stale, oldestRequestAt: now - 16 * MIN });
  assert.equal(stuck.action, null);
  assert.match(stuck.why, /stuck: a request pending 16 min, heartbeat 6 min old \(Restart it on the board\)/);
  assert.match(decideSupervision({ ...base, heartbeat: null, oldestRequestAt: now - 16 * MIN }).why, /heartbeat missing/);
  // A busy master (fresh heartbeat) on a long turn, or a request only 10 min old: fine.
  assert.equal(decideSupervision({ ...base, heartbeat: fresh, oldestRequestAt: now - 40 * MIN }).why, 'ok');
  assert.equal(decideSupervision({ ...base, heartbeat: stale, oldestRequestAt: now - 10 * MIN }).why, 'ok');
});

test('decideSchedule: Briefing not applying (off, or no source) marks the slot without writing', () => {
  const d = decideSchedule({ now: L(OCT, 26, 6, 1), schedule: SCHEDULE, enabled: false, slotAt: L(OCT, 26, 0).toISOString() });
  assert.equal(d.write, null);
  assert.equal(d.missed, false, 'a run that was never going to happen is not missed');
  assert.deepEqual(d.advanceTo, L(OCT, 26, 6));
});

test('decideSchedule: while stopped a due slot is counted as missed, not written; the clock moves on', () => {
  const base = { schedule: SCHEDULE, enabled: true, stopped: true };
  const d = decideSchedule({ ...base, now: L(OCT, 26, 6, 1), slotAt: L(OCT, 26, 0).toISOString() });
  assert.equal(d.write, null);
  assert.equal(d.missed, true);
  assert.deepEqual(d.advanceTo, L(OCT, 26, 6));
  // Handled once: the same slot again is nothing.
  const again = decideSchedule({ ...base, now: L(OCT, 26, 6, 2), slotAt: L(OCT, 26, 6).toISOString() });
  assert.equal(again.advanceTo, null);
  assert.equal(again.missed, false);
  // The first run arms the clock, stopped or not; a slot too old is dropped, not counted.
  assert.equal(decideSchedule({ ...base, now: L(OCT, 26, 6, 1), slotAt: null }).missed, false);
  assert.equal(decideSchedule({ ...base, schedule: ['06:00'], now: L(OCT, 26, 13), slotAt: L(OCT, 25, 6).toISOString() }).missed, false);
  // Not stopped: written as before.
  assert.ok(decideSchedule({ ...base, stopped: false, now: L(OCT, 26, 6, 1), slotAt: L(OCT, 26, 0).toISOString() }).write);
});

test('decideSupervision and decideManualStart: a stopped master is never started or restarted', () => {
  const now = L(OCT, 26, 12).getTime();
  const base = { now, heartbeat: null, oldestRequestAt: now - 40 * MIN, lastActionAt: null, stopped: true };
  assert.deepEqual(decideSupervision({ ...base, session: null, alive: false }), { action: null, why: 'stopped' });
  assert.equal(decideSupervision({ ...base, session: SESSION, alive: true }).action, null, 'no restart of a stuck one either');
  assert.equal(decideManualStart({ now, stopped: true, session: null, alive: false, heartbeat: null }).start, false);
  assert.equal(decideManualStart({ now, stopped: false, session: null, alive: false, heartbeat: null }).start, true);
});

const STOP_BASE = { now: L(OCT, 26, 12).getTime(), alive: true, stopRequestedAt: null, missedWhileStopped: false, briefingApplies: true };

test('decideStop: the flag turning on writes one stop request for a live master, none for a dead one', () => {
  const on = decideStop({ ...STOP_BASE, stopped: true, wasStopped: false });
  assert.equal(on.writeStop, true);
  assert.equal(on.next.stopRequestedAt, STOP_BASE.now);
  assert.equal(on.next.wasStopped, true);
  assert.equal(on.start, false);
  const dead = decideStop({ ...STOP_BASE, alive: false, stopped: true, wasStopped: false });
  assert.equal(dead.writeStop, false);
  assert.equal(dead.next.stopRequestedAt, null);
  assert.equal(dead.next.wasStopped, true, 'remembered, so Start later is a change');
  // Already stopped and remembered, nothing pending: nothing more (a master launched by hand is left alone).
  const quiet = decideStop({ ...STOP_BASE, stopped: true, wasStopped: true });
  assert.deepEqual([quiet.writeStop, quiet.kill, quiet.start], [false, false, false]);
});

test('decideStop: a session still alive 3 min after the stop request is ended, again every 3 min', () => {
  const at = STOP_BASE.now - STOP_GRACE_MS + 1;
  const waiting = decideStop({ ...STOP_BASE, stopped: true, wasStopped: true, stopRequestedAt: at });
  assert.equal(waiting.kill, false);
  assert.equal(waiting.next.stopRequestedAt, at);
  const due = decideStop({ ...STOP_BASE, stopped: true, wasStopped: true, stopRequestedAt: STOP_BASE.now - STOP_GRACE_MS });
  assert.equal(due.kill, true);
  assert.equal(due.next.stopRequestedAt, STOP_BASE.now, 'asked again 3 min later if it lives');
  // It ended by itself: the pending stop is forgotten, nothing is killed.
  const ended = decideStop({ ...STOP_BASE, alive: false, stopped: true, wasStopped: true, stopRequestedAt: STOP_BASE.now - 10 * MIN });
  assert.equal(ended.kill, false);
  assert.equal(ended.next.stopRequestedAt, null);
});

test('decideStop: the flag turning off starts the master; one catch-up only if a run was missed and Briefing applies', () => {
  const off = { ...STOP_BASE, stopped: false, wasStopped: true };
  const plain = decideStop(off);
  assert.deepEqual([plain.start, plain.catchup, plain.dropStop], [true, false, true]);
  assert.deepEqual(plain.next, { wasStopped: false, stopRequestedAt: null, stopTakenAt: null, missedWhileStopped: false });
  const missed = decideStop({ ...off, missedWhileStopped: true });
  assert.deepEqual([missed.start, missed.catchup], [true, true]);
  assert.equal(missed.next.missedWhileStopped, false, 'the flag is cleared');
  const noBriefing = decideStop({ ...off, missedWhileStopped: true, briefingApplies: false });
  assert.deepEqual([noBriefing.start, noBriefing.catchup], [true, false]);
  assert.equal(noBriefing.next.missedWhileStopped, false);
  // Not stopped before either: no start. Nothing missed: nothing at all.
  const idle = decideStop({ ...STOP_BASE, stopped: false, wasStopped: false, missedWhileStopped: false });
  assert.deepEqual([idle.start, idle.catchup, idle.writeStop], [false, false, false]);
  // A missed run still on record with Briefing applying (a Start that waited for it): the catch-up, once.
  const owed = decideStop({ ...STOP_BASE, stopped: false, wasStopped: false, missedWhileStopped: true });
  assert.deepEqual([owed.start, owed.catchup, owed.next.missedWhileStopped], [false, true, false]);
});

test('removePendingRequests: drops one trigger’s files only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'keel-master-'));
  assert.ok(writeRequest(dir, { trigger: 'stop', slot: null, prompt: '/keel-master:stop requested from the board' }));
  assert.ok(writeRequest(dir, { trigger: 'button', slot: null, prompt: 'b' }));
  assert.equal(removePendingRequests(dir, 'stop'), 1);
  assert.deepEqual(pendingRequests(dir).map((p) => p.trigger), ['button']);
  assert.equal(removePendingRequests(dir, 'stop'), 0);
});

test('per-project master dir and commands; the stop fallback with nothing to end', () => {
  assert.equal(masterDir('/data', 'karma-a1'), '/data/master/karma-a1');
  assert.deepEqual(masterStartCmd('karma-a1'), ['claude-keel-master', '--project', 'karma-a1', '--detached']);
  assert.equal(endMasterSession(null, null), 'nothing to end');
});

test('safeMasterName and masterTmuxSession: the launcher\'s tr -c rule, per byte', () => {
  assert.equal(masterTmuxSession('agent-works'), 'agent-works-master');
  assert.equal(masterTmuxSession('my.proj: one'), 'my-proj--one-master');
  assert.equal(safeMasterName('Ka_1-x'), 'Ka_1-x');
  assert.equal(safeMasterName('é'), '--', 'a two-byte character is two dashes, as tr does');
});

// ── the stop: starting, taken, busy (docs/master-per-project-plan.md, review fixes) ──

const START_SESSION: MasterSession = { v: 1, sessionId: 's1', pid: null, tmuxPane: '%3', cwd: '/r', startedAt: new Date(STOP_BASE.now - MIN).toISOString(), handoff: null };

test('masterStarting: a young session.json with no pid, a beating mod, or a start command in flight', () => {
  const now = STOP_BASE.now;
  assert.equal(masterStarting({ now, session: START_SESSION, alive: false, heartbeat: null }), true);
  assert.equal(masterStarting({ now, session: START_SESSION, alive: true, heartbeat: null }), false, 'alive is not starting');
  const old = { ...START_SESSION, startedAt: new Date(now - 10 * MIN).toISOString() };
  assert.equal(masterStarting({ now, session: old, alive: false, heartbeat: null }), false);
  assert.equal(masterStarting({ now, session: old, alive: false, heartbeat: { sessionId: 's1', at: new Date(now - MIN).toISOString(), busy: false } }), true);
  assert.equal(masterStarting({ now, session: old, alive: false, heartbeat: { sessionId: 'other', at: new Date(now - MIN).toISOString(), busy: false } }), false);
  assert.equal(masterStarting({ now, session: null, alive: false, heartbeat: null, lastActionAt: now - MIN }), true, 'a start the daemon just ran');
  assert.equal(masterStarting({ now, session: null, alive: false, heartbeat: null, lastActionAt: now - 5 * MIN }), false);
});

test('beatState: busy or idle while fresh; none when missing, stale or another session\'s', () => {
  const now = STOP_BASE.now;
  const beat = (agoMs: number, busy: boolean, sid = 's1') => ({ sessionId: sid, at: new Date(now - agoMs).toISOString(), busy });
  assert.equal(beatState(now, START_SESSION, beat(MIN, true)), 'busy');
  assert.equal(beatState(now, START_SESSION, beat(MIN, false)), 'idle');
  assert.equal(beatState(now, START_SESSION, beat(10 * MIN, true)), 'none');
  assert.equal(beatState(now, START_SESSION, beat(MIN, true, 'x')), 'none');
  assert.equal(beatState(now, START_SESSION, null), 'none');
});

test('decideStop: Stop while the master is still starting still writes the request (the mod takes it once loaded)', () => {
  const on = decideStop({ ...STOP_BASE, alive: false, starting: true, stopped: true, wasStopped: false });
  assert.equal(on.writeStop, true);
  assert.equal(on.next.stopRequestedAt, STOP_BASE.now);
  // Next tick: still starting, request still pending: waiting, nothing killed (no process to kill yet).
  const wait = decideStop({ ...STOP_BASE, alive: false, starting: true, stopped: true, wasStopped: true, stopRequestedAt: STOP_BASE.now - MIN });
  assert.deepEqual([wait.kill, wait.writeStop], [false, false]);
  assert.equal(wait.next.stopRequestedAt, STOP_BASE.now - MIN, 'the pending stop is kept');
  // It never started (not alive, not starting any more): forgotten.
  const gone = decideStop({ ...STOP_BASE, alive: false, starting: false, stopped: true, wasStopped: true, stopRequestedAt: STOP_BASE.now - 4 * MIN });
  assert.equal(gone.next.stopRequestedAt, null);
  // Without a master at all, no request.
  assert.equal(decideStop({ ...STOP_BASE, alive: false, starting: false, stopped: true, wasStopped: false }).writeStop, false);
});

test('decideStop: the 3 min count from when the request was taken, never while the heartbeat says busy, capped at 20 min', () => {
  const now = STOP_BASE.now;
  const base = { ...STOP_BASE, stopped: true, wasStopped: true, stopRequestedAt: now - 30 * MIN };
  // Written long ago but only just seen taken: the clock starts now.
  const justTaken = decideStop({ ...base, stopPending: false, beat: 'busy' });
  assert.equal(justTaken.kill, false);
  assert.equal(justTaken.next.stopTakenAt, now);
  // Taken 3 min ago and the stop skill is not busy any more (or the mod does not beat): ended.
  assert.equal(decideStop({ ...base, stopPending: false, stopTakenAt: now - STOP_GRACE_MS, beat: 'idle' }).kill, true);
  assert.equal(decideStop({ ...base, stopPending: false, stopTakenAt: now - STOP_GRACE_MS, beat: 'none' }).kill, true);
  // Taken 5 min ago, still busy writing the handoff: left alone.
  const busy = decideStop({ ...base, stopPending: false, stopTakenAt: now - 5 * MIN, beat: 'busy' });
  assert.equal(busy.kill, false);
  assert.equal(busy.next.stopTakenAt, now - 5 * MIN);
  // …but a session busy 20 min after taking it is wedged: ended, and asked again 20 min later.
  const wedged = decideStop({ ...base, stopPending: false, stopTakenAt: now - STOP_MAX_MS, beat: 'busy' });
  assert.equal(wedged.kill, true);
  assert.equal(wedged.next.stopTakenAt, now);
  // Not taken yet: a beating master (busy or idle) is given time; a silent one is ended after 3 min.
  const pending = { ...base, stopPending: true, stopRequestedAt: now - 10 * MIN };
  assert.equal(decideStop({ ...pending, beat: 'busy' }).kill, false);
  assert.equal(decideStop({ ...pending, beat: 'idle' }).kill, false);
  assert.equal(decideStop({ ...pending, beat: 'none' }).kill, true);
  assert.equal(decideStop({ ...pending, beat: 'none', stopRequestedAt: now - MIN }).kill, false);
});

test('decideStop: Start while Briefing\'s applicability is unknown keeps the missed flag, and the catch-up comes once it is known', () => {
  const off = { ...STOP_BASE, stopped: false, wasStopped: true, missedWhileStopped: true, briefingApplies: null };
  const started = decideStop(off);
  assert.equal(started.start, true);
  assert.equal(started.catchup, false);
  assert.equal(started.next.missedWhileStopped, true, 'kept while unknown');
  // Still unknown on later ticks: nothing, kept.
  const wait = decideStop({ ...STOP_BASE, stopped: false, wasStopped: false, missedWhileStopped: true, briefingApplies: null });
  assert.deepEqual([wait.catchup, wait.next.missedWhileStopped], [false, true]);
  // Known and applying: one catch-up, cleared. Known and not applying: cleared, none.
  const yes = decideStop({ ...STOP_BASE, stopped: false, wasStopped: false, missedWhileStopped: true, briefingApplies: true });
  assert.deepEqual([yes.catchup, yes.start, yes.next.missedWhileStopped], [true, false, false]);
  const no = decideStop({ ...STOP_BASE, stopped: false, wasStopped: false, missedWhileStopped: true, briefingApplies: false });
  assert.deepEqual([no.catchup, no.next.missedWhileStopped], [false, false]);
});

test('stateOnTakeover: nothing of an earlier stint carries over; wasStopped follows the flag now', () => {
  const prev = {
    v: 1 as const,
    slotAt: L(OCT, 26, 6).toISOString(),
    lastActionAt: L(OCT, 26, 7).toISOString(),
    lastAction: 'start' as const,
    wasStopped: true,
    stopRequestedAt: L(OCT, 26, 8).toISOString(),
    stopTakenAt: L(OCT, 26, 8, 1).toISOString(),
    missedWhileStopped: true,
  };
  assert.deepEqual(stateOnTakeover(prev, false), { ...prev, wasStopped: false, stopRequestedAt: null, stopTakenAt: null, missedWhileStopped: false });
  assert.equal(stateOnTakeover(emptyDaemonState(), true).wasStopped, true);
  // With the flag seeded, nothing fires for a project that is already stopped / running.
  const st = stateOnTakeover(prev, true);
  const d = decideStop({ ...STOP_BASE, stopped: true, wasStopped: st.wasStopped, stopRequestedAt: null, stopTakenAt: null, missedWhileStopped: false });
  assert.deepEqual([d.writeStop, d.kill, d.start], [false, false, false]);
});

test('endMasterSession: the tmux pane only when it is in the project\'s own master session; the pid is always signalled', () => {
  const session = { ...START_SESSION, pid: 4242, tmuxPane: '%7' };
  const calls: string[] = [];
  const deps = (paneSession: string | null) => ({
    paneSession: () => paneSession,
    killPane: (p: string) => void calls.push(`pane ${p}`),
    kill: (pid: number) => void calls.push(`pid ${pid}`),
  });
  assert.equal(endMasterSession(session, null, 'karma-master', deps('karma-master')), 'killed tmux pane %7, SIGTERM to 4242');
  assert.deepEqual(calls.splice(0), ['pane %7', 'pid 4242']);
  // A terminal the master was run from by hand (another tmux session): left, only the process is ended.
  assert.equal(endMasterSession(session, null, 'karma-master', deps('main')), 'tmux pane %7 left (not in karma-master), SIGTERM to 4242');
  assert.deepEqual(calls.splice(0), ['pid 4242']);
  // The pane's session can't be told, or no session name is known: left.
  assert.match(endMasterSession(session, 99, 'karma-master', deps(null)), /left.*SIGTERM to 99/);
  assert.match(endMasterSession(session, null, null, deps('karma-master')), /left/);
  assert.deepEqual(calls.splice(0), ['pid 99', 'pid 4242']);
});

test('writeRequest: one pending request per trigger; files read back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'keel-master-'));
  const now = L(OCT, 26, 6);
  const req = writeRequest(dir, { trigger: 'schedule', slot: '06:00', prompt: schedulePrompt('06:00'), now });
  assert.ok(req);
  assert.equal(req.prompt, '/keel-master:briefing schedule 06:00');
  const names = readdirSync(join(dir, 'requests'));
  assert.deepEqual(names, [`${now.toISOString()}-schedule.json`]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'requests', names[0]!), 'utf8')), req);
  // A second schedule request is dropped; another trigger is not.
  assert.equal(writeRequest(dir, { trigger: 'schedule', slot: '12:00', prompt: 'x' }), null);
  assert.ok(writeRequest(dir, { trigger: 'button', slot: null, prompt: '/keel-master:briefing button' }));
  const pending = pendingRequests(dir);
  assert.deepEqual(pending.map((p) => p.trigger).sort(), ['button', 'schedule']);
  assert.equal(pending.find((p) => p.trigger === 'schedule')!.createdAt, now.getTime());
  // Dot-files (a write in progress) are ignored; a garbled file keeps its name's trigger.
  writeFileSync(join(dir, 'requests', '.half.json'), '{');
  writeFileSync(join(dir, 'requests', '2026-10-26T07:00:00.000Z-restart.json'), 'not json');
  assert.deepEqual(pendingRequests(dir).map((p) => p.trigger).sort(), ['button', 'restart', 'schedule']);
});

test('daemon state round-trips; missing file reads as empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'keel-master-'));
  assert.deepEqual(readDaemonState(dir), { v: 1, slotAt: null, lastActionAt: null, lastAction: null, wasStopped: false, stopRequestedAt: null, stopTakenAt: null, missedWhileStopped: false });
  mkdirSync(dir, { recursive: true });
  const state = {
    v: 1 as const,
    slotAt: L(OCT, 26, 6).toISOString(),
    lastActionAt: null,
    lastAction: 'start' as const,
    wasStopped: true,
    stopRequestedAt: L(OCT, 26, 7).toISOString(),
    stopTakenAt: L(OCT, 26, 7, 1).toISOString(),
    missedWhileStopped: true,
  };
  writeDaemonState(dir, state);
  assert.deepEqual(readDaemonState(dir), state);
});

test('notices.json round-trips; missing or malformed reads as empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'keel-master-'));
  assert.deepEqual(readNotices(dir), {});
  const items = { a: { hot: L(OCT, 26, 13).toISOString() }, b: { hot: 'h', overdue: 'o', lastNag: 'n' } };
  writeNotices(dir, items);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'notices.json'), 'utf8')), { v: 1, items });
  assert.deepEqual(readNotices(dir), items);
  assert.deepEqual(readdirSync(dir), ['notices.json']); // no temp file left behind
  writeFileSync(join(dir, 'notices.json'), '{"v":1,"items":{"a":{"hot":1,"overdue":"o"},"b":"x"}}');
  assert.deepEqual(readNotices(dir), { a: { overdue: 'o' } });
});

test('takeStartRequest: read once, then gone; an unreadable file still counts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'keel-master-'));
  assert.equal(takeStartRequest(dir), null);
  writeFileSync(join(dir, 'start-request.json'), '{"v":1,"at":"2026-10-31T14:30:00.000Z","by":"board"}');
  assert.deepEqual(takeStartRequest(dir), { at: '2026-10-31T14:30:00.000Z', by: 'board', from: null });
  assert.equal(takeStartRequest(dir), null);
  writeFileSync(join(dir, 'start-request.json'), 'not json');
  assert.deepEqual(takeStartRequest(dir), { at: null, by: 'board', from: null });
});

test('decideManualStart: starts unless a master runs or is starting; ignores the 10-minute gap', () => {
  const now = L(OCT, 31, 14, 30).getTime();
  assert.equal(decideManualStart({ now, session: null, alive: false, heartbeat: null }).start, true);
  const dead = { ...SESSION, startedAt: new Date(now - 60 * MIN).toISOString() };
  assert.equal(decideManualStart({ now, session: dead, alive: false, heartbeat: null }).start, true);
  const live = decideManualStart({ now, session: SESSION, alive: true, heartbeat: null });
  assert.deepEqual(live, { start: false, why: 'the master is already running' });
  const booting = { ...SESSION, pid: null, startedAt: new Date(now - 1 * MIN).toISOString() };
  assert.deepEqual(decideManualStart({ now, session: booting, alive: false, heartbeat: null }), {
    start: false,
    why: 'the master is still starting',
  });
});
