import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryDocDb } from './db/docdb.js';
import { docDeviceStore } from './db/devicestore.js';
import type { DeviceCommandDoc } from './db/types.js';
import { askedBy, COMMANDS, DeviceCommandQueue, EXPIRE_MS, KEEP_MS, pickProject, printed, refusal, runCommand, SESSION_RESTART_MAX_MS, tryCarry, type CommandContext, type Step } from './device-commands.js';

// These tests choose try mode through the `env` they pass; a try session running them must not change the rest.
delete process.env.KEEL_TRY;

const root = mkdtempSync(join(tmpdir(), 'ksf-cmd-'));
const ctx: CommandContext = { projects: () => [{ id: 'karmasuite-k3f9x2', name: 'karmasuite', roots: [root], worktrees: [join(root, 'wt')] }] };
const root2 = mkdtempSync(join(tmpdir(), 'ksf-cmd2-'));
const two: CommandContext = {
  projects: () => [
    { id: 'karmasuite-k3f9x2', name: 'karmasuite', roots: [root], worktrees: [join(root, 'wt')] },
    { id: 'other-a1b2c3', name: 'other', roots: [root2], worktrees: [join(root2, 'wt')] },
  ],
};
const none: CommandContext = { projects: () => [] };
const NOW = Date.parse('2026-11-17T12:00:00Z');

function cmd(over: Partial<DeviceCommandDoc>): DeviceCommandDoc {
  return {
    uid: 'c1',
    to: 'dev-b',
    from: { deviceId: 'dev-a', by: 'keel-master' },
    command: 'ping',
    args: {},
    createdAt: new Date(NOW - 1000).toISOString(),
    status: 'queued',
    ...over,
  };
}

test('refusal: only known commands with checked arguments', () => {
  assert.equal(refusal({ command: 'ping', args: {} }, ctx), null);
  assert.match(refusal({ command: 'rm -rf' as never, args: {} }, ctx)!, /unknown command/);
  assert.equal(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1' } }, ctx), null);
  assert.equal(refusal({ command: 'start-ticket', args: { ticket: 'https://linear.app/karmasuite/issue/KAR-1/x' } }, ctx), null);
  assert.match(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1; rm -rf ~' } }, ctx)!, /needs a ticket/);
  assert.equal(refusal({ command: 'new-session', args: { dir: root } }, ctx), null);
  assert.match(refusal({ command: 'new-session', args: { dir: '/etc' } }, ctx)!, /not a followed project's checkout/);
  assert.match(refusal({ command: 'new-session', args: { dir: 'wt' } }, ctx)!, /absolute/);
  assert.match(refusal({ command: 'restart-session', args: { ticket: '../x' } }, ctx)!, /needs a ticket/);
  assert.match(refusal({ command: 'backup', args: { unit: 'a b' } }, ctx)!, /unit/);
  assert.match(refusal({ command: 'new-session', args: { dir: root, prompt: 'run rm -rf ~' } as never }, ctx)!, /no free text/);
});

test('restart-session: a unit id (slug) passes, an option or a path does not; `session` only here and checked', () => {
  const r = (args: Record<string, string>) => refusal({ command: 'restart-session', args }, ctx);
  assert.equal(r({ ticket: 'fix-login-page' }), null);
  assert.equal(r({ ticket: 'my_unit.2' }), null);
  for (const bad of ['--help', '-x', '.hidden', '../x', 'a b', '']) assert.match(r({ ticket: bad })!, /needs a ticket or unit id/, bad);
  assert.equal(r({ ticket: 'fix-login-page', session: '019e1c2a-bc_D' }), null);
  for (const bad of ['a b', 'x;y', '../x', '--rm', '']) assert.match(r({ ticket: 'KAR-1', session: bad })!, /session must be a Codex session id/, bad);
  assert.match(r({ ticket: 'KAR-1', session: 5 as never })!, /session must be/);
  assert.match(refusal({ command: 'backup', args: { unit: 'KAR-1', session: 'abc' } }, ctx)!, /takes no session/);
  assert.match(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1', session: 'abc' } }, ctx)!, /takes no session/);
});

test('restart-session: a unit id keeps its case; with `session` the script gets --codex-session <id>', async () => {
  const steps: Step[] = [];
  const exec = async (s: Step) => {
    steps.push(s);
    return { code: 0, output: 'Restart scheduled.' };
  };
  const about = { version: '0.11.0', device: 'B' };
  await runCommand({ command: 'restart-session', args: { ticket: 'fix-login-page' } }, ctx, exec, about);
  await runCommand({ command: 'restart-session', args: { ticket: 'kar-7', session: '019e1c2a-bc' } }, ctx, exec, about);
  assert.deepEqual(steps[0], { kind: 'keel', name: 'claude-keel-restart', args: ['fix-login-page'], cwd: root });
  assert.deepEqual(steps[1], { kind: 'keel', name: 'claude-keel-restart', args: ['KAR-7', '--codex-session', '019e1c2a-bc'], cwd: root });
});

test('start-ticket: prepares, then opens the worktree printed by keel-start-ticket', async () => {
  const steps: Step[] = [];
  const out = await runCommand(
    { command: 'start-ticket', args: { ticket: 'KAR-9' } },
    ctx,
    async (s) => {
      steps.push(s);
      return s.name === 'keel-start-ticket'
        ? { code: 0, output: 'fetching…\nKEEL_WORKTREE=/wt/kar-9\nKEEL_PROMPT=/keel:project-manager go\n' }
        : { code: 0, output: 'claude-keel-start: opened' };
    },
    { version: '0.7.0', device: 'B' },
  );
  assert.deepEqual(
    steps.map((s) => [s.name, ...s.args]),
    [
      ['keel-start-ticket', 'KAR-9', '--no-launch'],
      ['claude-keel-start', '/wt/kar-9', '/keel:project-manager go'],
    ],
  );
  assert.equal(steps[0].cwd, root);
  assert.equal(out.status, 'ok');
  assert.match(out.message, /KAR-9: a new session in its worktree \/wt\/kar-9/);
});

test('pickProject: args.project, else the only project; several or none refused', () => {
  assert.equal((pickProject(undefined, ctx) as { id: string }).id, 'karmasuite-k3f9x2');
  assert.equal((pickProject('other-a1b2c3', two) as { id: string }).id, 'other-a1b2c3');
  assert.match((pickProject(undefined, two) as { error: string }).error, /several projects: name one with --project/);
  assert.match((pickProject(undefined, none) as { error: string }).error, /follows no project/);
  assert.match((pickProject('nope-x', two) as { error: string }).error, /does not follow project nope-x/);
  assert.match((pickProject('Not An Id', two) as { error: string }).error, /project id/);
});

test('refusal with projects: a command about a project needs one when several are followed (D13)', () => {
  // One project: no --project needed.
  assert.equal(refusal({ command: 'restart-session', args: { ticket: 'KAR-1' } }, ctx), null);
  // Several: start-ticket, restart-session and backup name one.
  for (const c of [
    { command: 'start-ticket' as const, args: { ticket: 'KAR-1' } },
    { command: 'restart-session' as const, args: { ticket: 'KAR-1' } },
    { command: 'backup' as const, args: {} },
  ]) {
    assert.match(refusal(c, two)!, /several projects: name one with --project/, c.command);
    assert.equal(refusal({ ...c, args: { ...c.args, project: 'other-a1b2c3' } }, two), null, c.command);
    assert.match(refusal({ ...c, args: { ...c.args, project: 'missing-x' } }, two)!, /does not follow project missing-x/);
  }
  // new-session needs no project: any followed project's root or worktree.
  assert.equal(refusal({ command: 'new-session', args: { dir: root2 } }, two), null);
  assert.equal(refusal({ command: 'new-session', args: { dir: join(root, 'wt') } }, two), null);
  // ...unless one is named: then that project's only.
  assert.match(refusal({ command: 'new-session', args: { dir: root2, project: 'karmasuite-k3f9x2' } }, two)!, /not a followed project's checkout/);
  // ping takes none; a project must be an id.
  assert.match(refusal({ command: 'ping', args: { project: 'other-a1b2c3' } }, two)!, /takes no project/);
  assert.match(refusal({ command: 'backup', args: { project: '../x' } }, two)!, /project id/);
  // No project followed: start-ticket is refused.
  assert.match(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1' } }, none)!, /follows no project/);
});

test('start-ticket / restart-session / backup run in the chosen project', async () => {
  const steps: Step[] = [];
  const exec = async (s: Step) => {
    steps.push(s);
    return s.name === 'keel-start-ticket' ? { code: 0, output: 'KEEL_WORKTREE=/wt/x\nKEEL_PROMPT=p\n' } : { code: 0, output: 'done' };
  };
  const about = { version: '0.11.0', device: 'B' };
  await runCommand({ command: 'start-ticket', args: { ticket: 'OTH-1', project: 'other-a1b2c3' } }, two, exec, about);
  await runCommand({ command: 'restart-session', args: { ticket: 'oth-1', project: 'other-a1b2c3' } }, two, exec, about);
  await runCommand({ command: 'backup', args: { unit: 'OTH-1', project: 'other-a1b2c3' } }, two, exec, about);
  assert.equal(steps[0].cwd, root2, 'keel-start-ticket in that project root');
  assert.deepEqual(steps[2], { kind: 'keel', name: 'claude-keel-restart', args: ['OTH-1'], cwd: root2 });
  assert.deepEqual(steps[3], { kind: 'backup', name: 'transcript-backup', args: ['--unit', 'OTH-1', '--project', 'other-a1b2c3'], cwd: root2 });
});

test('start-ticket: no worktree printed → failed with the last line, nothing opened', async () => {
  const steps: string[] = [];
  const out = await runCommand(
    { command: 'start-ticket', args: { ticket: 'KAR-9' } },
    ctx,
    async (s) => {
      steps.push(s.name);
      return { code: 1, output: 'pnpm: command not found' };
    },
    { version: '0.7.0', device: 'B' },
  );
  assert.deepEqual(steps, ['keel-start-ticket']);
  assert.equal(out.status, 'failed');
  assert.match(out.message, /pnpm: command not found/);
});

test('printed: the last KEY= line', () => {
  assert.equal(printed('KEEL_WORKTREE=/a\nx\nKEEL_WORKTREE=/b\n', 'KEEL_WORKTREE'), '/b');
  assert.equal(printed('nothing', 'KEEL_WORKTREE'), null);
});

test('queue: runs a queued command once, writes the outcome; expires, refuses, interrupts, prunes', async () => {
  const db = new MemoryDocDb();
  const store = docDeviceStore(db);
  const ran: string[] = [];
  const logs: string[] = [];
  const q = new DeviceCommandQueue(
    store,
    async (d) => {
      ran.push(d.uid);
      return { status: 'ok', message: 'pong', output: '', exitCode: 0 };
    },
    (d) => refusal(d, ctx),
    (m) => logs.push(m),
    () => NOW,
  );
  const docs = [
    cmd({ uid: 'ok' }),
    cmd({ uid: 'old', createdAt: new Date(NOW - EXPIRE_MS - 1).toISOString() }),
    cmd({ uid: 'bad', command: 'restart-session', args: { ticket: '../nope' } }),
    cmd({ uid: 'stuck', status: 'running' }),
    cmd({ uid: 'gone', status: 'ok', endedAt: new Date(NOW - KEEP_MS - 1).toISOString() }),
  ];
  for (const d of docs) await store.addDeviceCommand!(d);
  await q.take(docs);
  await q.take(docs.map((d) => (d.uid === 'ok' ? { ...d, status: 'queued' as const } : d))); // a repeat delivery
  assert.deepEqual(ran, ['ok'], 'run once');
  const get = async (uid: string) => (await db.get(`deviceCommands/${uid}`)) as DeviceCommandDoc | null;
  assert.equal((await get('ok'))!.status, 'ok');
  assert.equal((await get('ok'))!.message, 'pong');
  assert.equal((await get('old'))!.status, 'expired');
  assert.equal((await get('bad'))!.status, 'refused');
  assert.equal((await get('stuck'))!.status, 'failed');
  assert.match((await get('stuck'))!.message!, /interrupted/);
  assert.equal(await get('gone'), null, 'pruned after 30 days');
});

test('queue: a restart of a Codex session older than 90 s when taken is refused, never run; the same restart in time, and one without a session, run', async () => {
  const db = new MemoryDocDb();
  const store = docDeviceStore(db);
  const ran: string[] = [];
  const q = new DeviceCommandQueue(
    store,
    async (d) => {
      ran.push(d.uid);
      return { status: 'ok', message: 'restarted', output: '', exitCode: 0 };
    },
    () => null,
    () => {},
    () => NOW,
  );
  const ago = (ms: number) => new Date(NOW - ms).toISOString();
  const docs = [
    cmd({ uid: 'late', command: 'restart-session', args: { ticket: 'KAR-1', session: 'thr-1' }, createdAt: ago(SESSION_RESTART_MAX_MS + 1000) }),
    cmd({ uid: 'in-time', command: 'restart-session', args: { ticket: 'KAR-1', session: 'thr-1' }, createdAt: ago(SESSION_RESTART_MAX_MS - 1000) }),
    cmd({ uid: 'claude-late', command: 'restart-session', args: { ticket: 'KAR-1' }, createdAt: ago(SESSION_RESTART_MAX_MS + 60_000) }),
  ];
  for (const d of docs) await store.addDeviceCommand!(d);
  await q.take(docs);
  assert.deepEqual(ran.sort(), ['claude-late', 'in-time']);
  const late = (await db.get('deviceCommands/late')) as DeviceCommandDoc;
  assert.equal(late.status, 'refused');
  assert.match(late.message!, /not run: asked 91 s ago.*not taken after 90 s/);
});

test('queue: a command another run already took is not run again', async () => {
  const db = new MemoryDocDb();
  const store = docDeviceStore(db);
  const d = cmd({ uid: 'x' });
  await store.addDeviceCommand!(d);
  assert.equal(await store.claimDeviceCommand!('x', new Date(NOW).toISOString()), true);
  assert.equal(await store.claimDeviceCommand!('x', new Date(NOW).toISOString()), false);
});

test('the listener sees only this device\'s commands', () => {
  const db = new MemoryDocDb({
    'deviceCommands/a': { to: 'dev-a', command: 'ping', createdAt: 'T', status: 'queued' },
    'deviceCommands/b': { to: 'dev-b', command: 'ping', createdAt: 'T', status: 'queued' },
  });
  const seen: string[][] = [];
  const stop = docDeviceStore(db).watchDeviceCommands!('dev-b', (l) => seen.push(l.map((c) => c.uid)));
  stop();
  assert.deepEqual(seen, [['b']]);
});

// ── try mode: a session opened in a new window must carry the try variables (spec 8.14 M3) ──
const TRY_ENV: NodeJS.ProcessEnv = {
  KEEL_TRY: '1',
  KEEL_BOARD_DATA: `/tmp/it's a "data" dir/try`,
  KEEL_CONFIG_DIR: '/home/u/.config/keel-try',
  KEEL_ROOT_KEEL: '/clone/plugins/keel',
  KEEL_ROOT_KEEL_BOARD: '/clone/plugins/keel-board',
  KEEL_TRY_BOARD_PORT: '4318',
  KEEL_TRY_PB_PORT: '8091',
};

test('tryCarry: nothing outside try mode; in it, the list with quoting that survives spaces and quotes', () => {
  assert.equal(tryCarry({}), null);
  assert.equal(tryCarry({ KEEL_TRY: '0', KEEL_BOARD_DATA: '/x' }), null);
  const c = tryCarry(TRY_ENV);
  assert.ok(c && !('error' in c));
  assert.match(c.prefix, /^env KEEL_TRY='1' /);
  assert.deepEqual(Object.keys(c.env), [
    'KEEL_TRY', 'KEEL_BOARD_DATA', 'KEEL_CONFIG_DIR', 'KEEL_ROOT_KEEL', 'KEEL_ROOT_KEEL_BOARD', 'KEEL_TRY_BOARD_PORT', 'KEEL_TRY_PB_PORT',
    'CLAUDE_PLUGIN_OPTION_board_port', 'CLAUDE_PLUGIN_OPTION_pocketbase_port', 'CLAUDE_PLUGIN_OPTION_db_provider', 'KEEL_PROJECT_ROOT_PATH', 'KEEL_MEMORY_DIR',
  ]);
  assert.equal(c.env.CLAUDE_PLUGIN_OPTION_db_provider, 'pocketbase');
  assert.equal(c.env.KEEL_PROJECT_ROOT_PATH, '');
  // Round trip through a real shell: the words `env` would receive.
  const out = execFileSync('/bin/sh', ['-c', `set -- ${c.prefix.replace(/^env /, '')}; printf '%s\\n' "$@"`], { encoding: 'utf8' }).split('\n');
  assert.ok(out.includes(`KEEL_BOARD_DATA=${TRY_ENV.KEEL_BOARD_DATA}`));
  assert.ok(out.includes('KEEL_MEMORY_DIR='));
  const lacking = tryCarry({ KEEL_TRY: '1', KEEL_BOARD_DATA: '/x' });
  assert.ok(lacking && 'error' in lacking);
  assert.match(lacking.error, /lacks KEEL_CONFIG_DIR, KEEL_ROOT_KEEL, KEEL_ROOT_KEEL_BOARD/);
});

test('try mode: start-ticket, new-session and restart-session are refused unless the try variables can be carried', () => {
  const lacking = { KEEL_TRY: '1', KEEL_BOARD_DATA: '/x' };
  assert.match(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1' } }, ctx, lacking)!, /try mode \(KEEL_TRY=1\) but this daemon lacks/);
  assert.match(refusal({ command: 'new-session', args: { dir: root } }, ctx, lacking)!, /lacks/);
  assert.match(refusal({ command: 'restart-session', args: { ticket: 'KAR-1' } }, ctx, lacking)!, /lacks/);
  // The commands that open no session, and the carried case, are not refused.
  assert.equal(refusal({ command: 'ping', args: {} }, ctx, lacking), null);
  assert.equal(refusal({ command: 'backup', args: {} }, ctx, lacking), null);
  for (const doc of [
    { command: 'start-ticket' as const, args: { ticket: 'KAR-1' } },
    { command: 'new-session' as const, args: { dir: root } },
    { command: 'restart-session' as const, args: { ticket: 'KAR-1' } },
  ]) {
    assert.equal(refusal(doc, ctx, TRY_ENV), null, doc.command);
    assert.equal(refusal(doc, ctx, {}), null, `${doc.command} outside try mode`);
  }
});

test('try mode: the steps that open a session carry the try env (and the built prefix has KEEL_TRY=1); outside it nothing extra', async () => {
  const run = async (command: 'start-ticket' | 'new-session' | 'restart-session', args: Record<string, string>, env: NodeJS.ProcessEnv) => {
    const steps: Step[] = [];
    const out = await runCommand(
      { command, args },
      ctx,
      async (s) => {
        steps.push(s);
        return s.name === 'keel-start-ticket' ? { code: 0, output: 'KEEL_WORKTREE=/wt/kar-9\nKEEL_PROMPT=go\n' } : { code: 0, output: 'ok' };
      },
      { version: '0.7.0', device: 'B' },
      env,
    );
    return { steps, out };
  };
  const carry = tryCarry(TRY_ENV);
  assert.ok(carry && !('error' in carry));
  assert.match(carry.prefix, /env KEEL_TRY='1'/);
  for (const [command, args, opener] of [
    ['start-ticket', { ticket: 'KAR-9' }, 'claude-keel-start'],
    ['new-session', { dir: root }, 'claude-keel-start'],
    ['restart-session', { ticket: 'KAR-9' }, 'claude-keel-restart'],
  ] as const) {
    const t = await run(command, { ...args }, TRY_ENV);
    const open = t.steps.find((s) => s.name === opener)!;
    assert.deepEqual(open.env, carry.env, `${command}: ${opener} carries the try env`);
    assert.equal(open.env!.KEEL_TRY, '1');
    assert.equal(t.steps.find((s) => s.name === 'keel-start-ticket')?.env, undefined, 'the prepare step opens nothing');
    const plain = await run(command, { ...args }, {});
    assert.equal(plain.steps.find((s) => s.name === opener)!.env, undefined, `${command} outside try mode: nothing extra`);
  }
  // Defence in depth: runCommand itself refuses a try daemon that cannot carry them, and runs nothing.
  const t = await run('new-session', { dir: root }, { KEEL_TRY: '1' });
  assert.equal(t.out.status, 'failed');
  assert.match(t.out.message, /lacks KEEL_BOARD_DATA/);
  assert.equal(t.steps.length, 0);
});

// ── auto-mode: start-ticket --auto and the `auto` command ──
test('refusal: auto is a boolean on start-ticket only; unknown arguments still refused', () => {
  assert.equal(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1', auto: true } }, ctx), null);
  assert.equal(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1', auto: false } }, ctx), null);
  assert.match(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1', auto: 'true' as never } }, ctx)!, /auto must be true or false/);
  assert.match(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1', auto: 1 as never } }, ctx)!, /auto must be true or false/);
  assert.match(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1', auto: null as never } }, ctx)!, /auto must be true or false/);
  // Refused on every other command.
  assert.match(refusal({ command: 'ping', args: { auto: true } }, ctx)!, /ping takes no auto flag/);
  for (const [command, args] of [
    ['new-session', { dir: root }],
    ['restart-session', { ticket: 'KAR-1' }],
    ['backup', {}],
    ['auto', { unit: 'KAR-1', on: true }],
  ] as const) {
    assert.match(refusal({ command, args: { ...args, auto: true } }, ctx)!, /takes no auto flag/, command);
  }
  // Still no free text: an unknown argument is refused, auto or not.
  assert.match(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1', auto: true, prompt: 'x' } as never }, ctx)!, /unknown argument prompt/);
  assert.match(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1', auto: true, by: 'me' } as never }, ctx)!, /unknown argument by/);
});

test('refusal: the auto command needs a unit and a boolean on', () => {
  assert.equal(refusal({ command: 'auto', args: { unit: 'KAR-1', on: true } }, ctx), null);
  assert.equal(refusal({ command: 'auto', args: { unit: 'my-unit.2', on: false } }, ctx), null);
  assert.match(refusal({ command: 'auto', args: { on: true } }, ctx)!, /needs a unit/);
  assert.match(refusal({ command: 'auto', args: { unit: 'a b', on: true } }, ctx)!, /needs a unit/);
  assert.match(refusal({ command: 'auto', args: { unit: 'KAR-1; rm -rf ~', on: true } }, ctx)!, /needs a unit/);
  assert.match(refusal({ command: 'auto', args: { unit: 'KAR-1' } }, ctx)!, /needs on/);
  assert.match(refusal({ command: 'auto', args: { unit: 'KAR-1', on: 'true' as never } }, ctx)!, /needs on/);
  assert.match(refusal({ command: 'auto', args: { unit: 'KAR-1', on: 1 as never } }, ctx)!, /needs on/);
  // on belongs to the auto command only.
  assert.match(refusal({ command: 'ping', args: { on: true } }, ctx)!, /ping takes no on flag/);
  assert.match(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1', on: true } }, ctx)!, /start-ticket takes no on flag/);
  // The project rules of the other commands: several projects need one named.
  assert.match(refusal({ command: 'auto', args: { unit: 'KAR-1', on: true } }, two)!, /several projects: name one with --project/);
  assert.equal(refusal({ command: 'auto', args: { unit: 'KAR-1', on: true, project: 'other-a1b2c3' } }, two), null);
  assert.ok(COMMANDS.auto);
});

test('start-ticket --auto: keel-start-ticket gets --auto and KEEL_AUTO_BY, the session opens with Remote Control', async () => {
  const steps: Step[] = [];
  const out = await runCommand(
    { command: 'start-ticket', args: { ticket: 'KAR-9', auto: true }, from: { deviceId: 'dev-a', by: 'karmasuite-master' } },
    ctx,
    async (s) => {
      steps.push(s);
      return s.name === 'keel-start-ticket' ? { code: 0, output: 'KEEL_WORKTREE=/wt/kar-9\nKEEL_PROMPT=/keel:project-manager go\n' } : { code: 0, output: 'opened' };
    },
    { version: '0.16.0', device: 'B' },
    {},
  );
  assert.deepEqual(steps[0], { kind: 'keel', name: 'keel-start-ticket', args: ['KAR-9', '--no-launch', '--auto'], cwd: root, env: { KEEL_AUTO_BY: 'karmasuite-master' } });
  assert.deepEqual(steps[1], { kind: 'keel', name: 'claude-keel-start', args: ['/wt/kar-9', '--rc', '/keel:project-manager go'] });
  assert.equal(out.status, 'ok');
  assert.match(out.message, /auto-mode/);
  // auto: false behaves as no flag at all.
  const plain: Step[] = [];
  await runCommand(
    { command: 'start-ticket', args: { ticket: 'KAR-9', auto: false }, from: { deviceId: 'dev-a', by: 'x' } },
    ctx,
    async (s) => {
      plain.push(s);
      return s.name === 'keel-start-ticket' ? { code: 0, output: 'KEEL_WORKTREE=/wt/kar-9\nKEEL_PROMPT=go\n' } : { code: 0, output: 'opened' };
    },
    { version: '0.16.0', device: 'B' },
    {},
  );
  assert.deepEqual(plain.map((s) => s.args), [['KAR-9', '--no-launch'], ['/wt/kar-9', 'go']]);
  assert.equal(plain[0].env, undefined);
});

test('the auto command writes through the context: project, unit, on/off and who asked; a failure is a failed command', async () => {
  const calls: unknown[][] = [];
  const withAuto = (c: CommandContext, fail?: string): CommandContext => ({
    ...c,
    setAuto: async (...args) => {
      calls.push(args);
      if (fail) throw new Error(fail);
      return { message: `auto-mode ${args[2] ? 'on' : 'off'} for ${args[1]}` };
    },
  });
  const noExec = async (): Promise<never> => {
    throw new Error('no script runs for auto');
  };
  const about = { version: '0.16.0', device: 'B' };
  const a = await runCommand({ command: 'auto', args: { unit: 'KAR-9', on: true }, from: { deviceId: 'dev-a', by: 'A:KAR-3' } }, withAuto(ctx), noExec, about, {});
  assert.deepEqual(a, { status: 'ok', message: 'auto-mode on for KAR-9', output: '', exitCode: 0 });
  const b = await runCommand({ command: 'auto', args: { unit: 'KAR-9', on: false, project: 'other-a1b2c3' }, from: { deviceId: 'dev-a', by: 'board' } }, withAuto(two), noExec, about, {});
  assert.equal(b.status, 'ok');
  assert.deepEqual(calls, [
    ['karmasuite-k3f9x2', 'KAR-9', true, 'A:KAR-3'],
    ['other-a1b2c3', 'KAR-9', false, 'board'],
  ]);
  const f = await runCommand({ command: 'auto', args: { unit: 'KAR-404', on: true }, from: { deviceId: 'dev-a', by: 'cli' } }, withAuto(ctx, 'no card KAR-404 on this device'), noExec, about, {});
  assert.equal(f.status, 'failed');
  assert.match(f.message, /no card KAR-404 on this device/);
  const none = await runCommand({ command: 'auto', args: { unit: 'KAR-9', on: true } }, ctx, noExec, about, {});
  assert.equal(none.status, 'failed');
});

test('askedBy: plain characters only, never a leading dash, a default when nothing is left', () => {
  assert.equal(askedBy({ by: 'B:KAR-123' }), 'B:KAR-123');
  assert.equal(askedBy({ by: 'karmasuite-master' }), 'karmasuite-master');
  assert.equal(askedBy({ by: '--unit; rm -rf ~ $(x)' }), 'unit rm -rf  x');
  assert.equal(askedBy({ by: '---' }), 'device-run');
  assert.equal(askedBy({ by: '' }), 'device-run');
  assert.equal(askedBy(undefined), 'device-run');
  assert.equal(askedBy({ by: 42 }), 'device-run');
  assert.equal(askedBy({ by: 'x'.repeat(200) }).length, 64);
});

// ── start-ticket --app ──
test('refusal: app is a known agent on start-ticket only', () => {
  for (const app of ['claude', 'codex']) assert.equal(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1', app } }, ctx), null, app);
  assert.equal(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1', app: 'codex', auto: true } }, ctx), null);
  for (const app of ['gemini', 'CODEX', '', 1, true, null] as never[]) {
    assert.match(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1', app } }, ctx)!, /app must be one of: claude, codex/, String(app));
  }
  for (const [command, args] of [
    ['ping', {}],
    ['new-session', { dir: root }],
    ['restart-session', { ticket: 'KAR-1' }],
    ['backup', {}],
    ['auto', { unit: 'KAR-1', on: true }],
  ] as const) {
    assert.match(refusal({ command, args: { ...args, app: 'codex' } }, ctx)!, /takes no app/, command);
  }
  // Still no free text, with app or without.
  assert.match(refusal({ command: 'start-ticket', args: { ticket: 'KAR-1', app: 'codex', prompt: 'x' } as never }, ctx)!, /unknown argument prompt/);
});

test('start-ticket --app: keel-start-ticket gets --app (with or without --auto); no app, no flag', async () => {
  const run = async (args: Record<string, unknown>): Promise<Step[]> => {
    const steps: Step[] = [];
    await runCommand(
      { command: 'start-ticket', args: { ticket: 'KAR-9', ...args } as never, from: { deviceId: 'dev-a', by: 'karmasuite-master' } },
      ctx,
      async (s) => {
        steps.push(s);
        return s.name === 'keel-start-ticket' ? { code: 0, output: 'KEEL_WORKTREE=/wt/kar-9\nKEEL_PROMPT=go\n' } : { code: 0, output: 'opened' };
      },
      { version: '0.36.0', device: 'B' },
      {},
    );
    return steps;
  };
  assert.deepEqual((await run({ app: 'codex' }))[0].args, ['KAR-9', '--no-launch', '--app', 'codex']);
  const auto = await run({ app: 'codex', auto: true });
  assert.deepEqual(auto[0].args, ['KAR-9', '--no-launch', '--auto', '--app', 'codex']);
  // The open step is unchanged: keel drops --rc for a Codex session itself.
  assert.deepEqual(auto[1].args, ['/wt/kar-9', '--rc', 'go']);
  assert.deepEqual((await run({}))[0].args, ['KAR-9', '--no-launch']);
});

test('sync-plugins: every list, or one followed project\'s; nothing else', async () => {
  assert.equal(refusal({ command: 'sync-plugins', args: {} }, ctx), null);
  assert.match(refusal({ command: 'sync-plugins', args: { project: 'nope-000000' } }, ctx)!, /does not follow project/);
  assert.match(refusal({ command: 'sync-plugins', args: { unit: 'KAR-1', prompt: 'x' } as never }, ctx)!, /unknown argument prompt/);
  const steps: Step[] = [];
  const exec = async (s: Step) => {
    steps.push(s);
    return steps.length === 1 ? { code: 0, output: 'applied' } : { code: 1, output: 'P\n  failed: boom' };
  };
  const about = { version: '0', device: 'd' };
  const p = ctx.projects()[0];
  assert.equal((await runCommand({ command: 'sync-plugins', args: { project: p.id } }, ctx, exec, about)).status, 'ok');
  assert.deepEqual(steps[0], { kind: 'keel', name: 'keel-setup', args: ['sync', '--project', p.id], cwd: p.roots[0] });
  const failed = await runCommand({ command: 'sync-plugins', args: {} }, ctx, exec, about);
  assert.deepEqual([failed.status, steps[1].args], ['failed', ['sync']]);
  assert.match(failed.message, /boom/);
});
