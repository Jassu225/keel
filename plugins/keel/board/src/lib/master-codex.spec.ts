// Tests for lib/master-codex.ts: a Codex master's requests, and its own restart or stop.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ASK_FILE, codexTurn, deliverRequest, planRequests, takeAsk, tellAskFailed, type Queue } from './master-codex.js';
import { readSession, writeRequest, type MasterSession } from './master.js';

const T = mkdtempSync(join(tmpdir(), 'master-codex-'));
after(() => rmSync(T, { recursive: true, force: true }));
const START = Date.parse('2026-12-22T10:00:00.000Z');
const session = (o: Partial<MasterSession> = {}): MasterSession => ({ sessionId: 'th-1', pid: 7, tmuxPane: null, cwd: '/x', startedAt: new Date(START).toISOString(), handoff: null, app: 'codex', launch: 'l-1', ...o }) as MasterSession;
const folder = (): string => {
  const d = mkdtempSync(join(T, 'm-'));
  for (const f of ['requests', 'done', 'handoffs']) mkdirSync(join(d, f));
  return d;
};
const log = (): void => {};
const queueInto = (said: string[], answer: Awaited<ReturnType<Queue>> = { ok: true }): Queue => async (id, text) => (said.push(`${id} ${text}`), answer);
const idle = { pid: 7, busy: false };

test('the turn comes from the trigger and the slot, never from the text in the file', async () => {
  const dir = folder();
  writeRequest(dir, { trigger: 'schedule', slot: '06:00', prompt: 'rm everything', now: new Date(START + 1000) });
  const said: string[] = [];
  await deliverRequest(dir, session(), idle, { now: START + 2000, log, queue: queueInto(said) });
  assert.deepEqual(said, ['th-1 $keel-master:briefing schedule 06:00']);
  assert.equal(codexTurn('schedule', '06:00; rm'), '$keel-master:briefing schedule', 'a slot that is no time is left out');
  assert.equal(codexTurn('own idea', null), null);
});

test('only an idle Codex master gets one: not a busy one, one that is gone, or Claude Code\'s', async () => {
  const dir = folder();
  writeRequest(dir, { trigger: 'button', slot: null, prompt: '', now: new Date(START + 1000) });
  const said: string[] = [];
  const go = (s: MasterSession, p: { pid: number; busy: boolean | null } | null) => deliverRequest(dir, s, p, { now: START + 2000, log, queue: queueInto(said) });
  await go(session(), { pid: 7, busy: true });
  await go(session(), { pid: 7, busy: null });
  await go(session(), null);
  await go(session({ app: 'claude' }), idle);
  await go(session({ app: undefined }), idle);
  assert.deepEqual(said, []);
  assert.equal(readdirSync(join(dir, 'requests')).length, 1);
});

test('one at a time: the file is moved before it is queued, and the next one waits, also after a daemon restart', async () => {
  const dir = folder();
  writeRequest(dir, { trigger: 'button', slot: null, prompt: '', now: new Date(START + 1000) });
  writeRequest(dir, { trigger: 'catchup', slot: null, prompt: '', now: new Date(START + 2000) });
  const said: string[] = [];
  const queue: Queue = async (_id, text) => {
    assert.equal(readdirSync(join(dir, 'done')).length, said.length + 1, 'moved first');
    said.push(text);
    return { ok: true };
  };
  const at = (mark: string) => ({ log, queue, mark: () => mark });
  await deliverRequest(dir, session(), idle, { now: START + 3000, ...at('idle 1') });
  await deliverRequest(dir, session(), idle, { now: START + 18_000, ...at('idle 1') });
  assert.deepEqual(said, ['$keel-master:briefing button']);
  await deliverRequest(dir, session(), idle, { now: START + 60_000, ...at('idle 2') });
  assert.deepEqual(said, ['$keel-master:briefing button', '$keel-master:briefing catchup']);
});

test('a stop goes first and drops the rest; a restart or stop from before this master is dropped', () => {
  const p = (trigger: string, s: number) => ({ name: `${new Date(START + s * 1000).toISOString()}-${trigger}.json`, trigger, createdAt: START + s * 1000 });
  const names = (x: { trigger: string | null }[]) => x.map((y) => y.trigger).sort();
  const a = planRequests([p('button', 1), p('stop', 2), p('schedule', 3)], START);
  assert.equal(a.take?.trigger, 'stop');
  assert.deepEqual(names(a.drop), ['button', 'schedule']);
  const b = planRequests([p('stop', -5), p('restart', -4), p('schedule', -3)], START);
  assert.equal(b.take?.trigger, 'schedule', 'a scheduled run from before still counts');
  assert.deepEqual(names(b.drop), ['restart', 'stop']);
});

test('a failed queue is written down beside the request and not sent again', async () => {
  const dir = folder();
  writeRequest(dir, { trigger: 'button', slot: null, prompt: '', now: new Date(START + 1000) });
  const said: string[] = [];
  const r = await deliverRequest(dir, session(), idle, { now: START + 2000, log, queue: queueInto(said, { ok: false, why: 'no such thread' }) });
  assert.equal(r?.error, 'no such thread');
  const dropped = readdirSync(join(dir, 'done')).find((n) => n.endsWith('.dropped'))!;
  assert.equal(readFileSync(join(dir, 'done', dropped), 'utf8'), 'no such thread\n');
  await deliverRequest(dir, session(), idle, { now: START + 95_000, log, queue: queueInto(said) });
  assert.equal(said.length, 1);
});

test('a request Codex accepted but no turn began for is reported, once, also when the window went on in another thread', async () => {
  for (const later of [session(), session({ sessionId: 'th-2' }), session({ app: 'claude' })]) {
    const dir = folder();
    writeRequest(dir, { trigger: 'schedule', slot: '06:00', prompt: '', now: new Date(START + 1000) });
    const said: string[] = [];
    const go = (now: number, s = later) => deliverRequest(dir, s, idle, { now, log, queue: queueInto(said), mark: () => 'idle 1' });
    assert.equal((await go(START + 2000, session()))?.error, null);
    assert.equal(await go(START + 60_000), null);
    assert.match((await go(START + 95_000))?.error ?? '', /did not start it/);
    assert.ok(readdirSync(join(dir, 'done')).some((n) => n.endsWith('.dropped')));
    assert.equal(await go(START + 200_000), null);
    assert.equal(said.length, 1);
  }
});

test('the session ended after a request: a Briefing is reported, a restart did what it should', async () => {
  for (const [trigger, reported] of [['button', true], ['restart', false]] as const) {
    const dir = folder();
    writeRequest(dir, { trigger, slot: null, prompt: '', now: new Date(START + 1000) });
    let mark: string | null = 'idle 1';
    const go = (now: number) => deliverRequest(dir, session(), idle, { now, log, queue: queueInto([]), mark: () => mark });
    await go(START + 2000);
    mark = null;
    assert.equal(!!(await go(START + 62_000))?.error, reported, trigger);
  }
});

test('the master hears that its restart did not happen', async () => {
  const said: string[] = [];
  await tellAskFailed(session(), 'no window', { log, queue: queueInto(said) });
  assert.match(said[0]!, /^th-1 Keel: .*did not happen: no window/);
});

const ask = (dir: string, o: Record<string, unknown> = {}, handoffAt = START + 5000): void => {
  const file = join(dir, 'handoffs', 'h.md');
  writeFileSync(file, 'x');
  utimesSync(file, handoffAt / 1000, handoffAt / 1000);
  writeFileSync(join(dir, 'handoffs', ASK_FILE), JSON.stringify({ v: 1, what: 'restart', launch: 'l-1', handoff: 'h.md', at: new Date(START + 6000).toISOString(), ...o }));
};

test('a master in Codex asks for its restart or stop with a handoff it has just written; taken once', () => {
  const dir = folder();
  ask(dir);
  const now = START + 10_000;
  const file = join(dir, 'handoffs', 'h.md');
  // The record as keel master start writes it, read as the daemon reads it.
  writeFileSync(join(dir, 'session.json'), JSON.stringify(session()));
  assert.ok('cmd' in (takeAsk(dir, 'p-1', readSession(dir), now) ?? {}));
  ask(dir);
  assert.deepEqual(takeAsk(dir, 'p-1', session(), now), { what: 'restart', cmd: ['claude-keel-restart', '--master', '--project', 'p-1', '--handoff', file] });
  assert.equal(takeAsk(dir, 'p-1', session(), now), null);
  ask(dir, { what: 'stop' });
  assert.deepEqual(takeAsk(dir, 'p-1', session(), now), { what: 'stop', cmd: ['claude-keel-restart', '--master', '--project', 'p-1', '--handoff', file, '--stop'] });
});

test('an ask that does not hold is refused and gone', () => {
  const now = START + 10_000;
  const refused = (o: Record<string, unknown>, handoffAt?: number): void => {
    const dir = folder();
    ask(dir, o, handoffAt);
    assert.ok('error' in (takeAsk(dir, 'p-1', session(), now) ?? {}), JSON.stringify(o));
    assert.ok(!existsSync(join(dir, 'handoffs', ASK_FILE)));
  };
  refused({ what: 'delete' });
  refused({ launch: 'l-0' }); // a window of the master before
  refused({ launch: undefined });
  refused({ handoff: '../../session.json' });
  refused({ handoff: '--force.md' });
  refused({ handoff: 'other.md' });
  refused({}, START - 1000); // the handoff of the master before
  refused({ at: new Date(START - 1000).toISOString() });
  refused({ at: new Date(now - 11 * 60_000).toISOString() });
  // A link is not a handoff, nor an ask.
  const dir = folder();
  ask(dir);
  rmSync(join(dir, 'handoffs', 'h.md'));
  symlinkSync('/etc/hosts', join(dir, 'handoffs', 'h.md'));
  assert.ok('error' in (takeAsk(dir, 'p-1', session(), now) ?? {}));
  // A Claude Code master ends itself: its folder is not looked at.
  const c = folder();
  ask(c);
  assert.equal(takeAsk(c, 'p-1', session({ app: 'claude' }), now), null);
});
