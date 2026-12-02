// The toolbar's "Check for updates": parsing `keel-setup update --check --json` (lib/updateCheck.ts).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { newerPlugins, parseUpdateCheck } from '@/lib/updateCheck';

const LOG = 'start (manual, check only)\nrefreshing the keel marketplace\n';
const json = (o: unknown): string => JSON.stringify(o);

test('up to date: state current, every plugin at its newest', () => {
  const out =
    LOG +
    json({ state: 'current', mode: 'marketplace', plugins: [{ plugin: 'keel', from: '2.0.1', to: '2.0.1', projects: [] }, { plugin: 'keel-board', from: '0.14.0', to: '0.14.0', projects: [] }], reason: null });
  const r = parseUpdateCheck(out, '', 0);
  assert.equal(r.ok, true);
  assert.equal(r.upToDate, true);
  assert.deepEqual(r.plugins, [
    { name: 'keel', installed: '2.0.1', latest: '2.0.1' },
    { name: 'keel-board', installed: '0.14.0', latest: '0.14.0' },
  ]);
  assert.deepEqual(newerPlugins(r.plugins), []);
  assert.match(r.raw, /refreshing the keel marketplace/);
});

test('a new release: state available, the newer plugins are those whose latest differs', () => {
  const out =
    LOG +
    json({
      state: 'available',
      plugins: [
        { plugin: 'keel', from: '2.0.1', to: '2.1.0' },
        { plugin: 'keel-board', from: '0.14.0', to: '0.15.0' },
        { plugin: 'ks-suite', from: '1.2.0', to: '1.2.0' },
      ],
    });
  const r = parseUpdateCheck(out, '', 0);
  assert.equal(r.ok, true);
  assert.equal(r.upToDate, false);
  assert.deepEqual(newerPlugins(r.plugins).map((p) => `${p.name} ${p.installed} → ${p.latest}`), ['keel 2.0.1 → 2.1.0', 'keel-board 0.14.0 → 0.15.0']);
});

test('the JSON line is found among stderr log lines too (the last one that parses with a state)', () => {
  const r = parseUpdateCheck(json({ state: 'current', plugins: [] }) + '\n', 'done: every Keel plugin is the newest release\n', 0);
  assert.equal(r.ok, true);
  assert.equal(r.upToDate, true);
  const noise = parseUpdateCheck('{"not":"it"}\n' + json({ state: 'available', plugins: [{ plugin: 'keel', from: '1', to: '2' }] }), '', 0);
  assert.equal(noise.upToDate, false);
  assert.equal(noise.plugins.length, 1);
});

test('busy, refused and failed are not a successful check, with the reason', () => {
  const busy = parseUpdateCheck(json({ state: 'busy', plugins: [], reason: 'another update is running (pid 12)' }), '', 3);
  assert.equal(busy.ok, false);
  assert.equal(busy.upToDate, false);
  assert.match(busy.reason ?? '', /another update is running/);
  const failed = parseUpdateCheck(json({ state: 'failed', plugins: [], reason: 'claude plugin marketplace update keel failed (exit 1)' }), '', 1);
  assert.equal(failed.ok, false);
  assert.match(failed.reason ?? '', /marketplace update keel failed/);
  // A state with no reason still says what it was.
  assert.match(parseUpdateCheck(json({ state: 'refused', plugins: [] }), '', 1).reason ?? '', /refused/);
});

test('a non-zero exit is a failed check even when the state says current', () => {
  assert.equal(parseUpdateCheck(json({ state: 'current', plugins: [] }), '', 1).ok, false);
});

test('an older keel without --json: the log’s last line', () => {
  const avail = parseUpdateCheck('', 'start\ndone: a new release: keel-board 0.14.0 → 0.15.0, keel 2.0.1 → 2.1.0 (install: keel-setup update)\n', 0);
  assert.equal(avail.ok, true);
  assert.equal(avail.upToDate, false);
  assert.deepEqual(avail.plugins, [
    { name: 'keel-board', installed: '0.14.0', latest: '0.15.0' },
    { name: 'keel', installed: '2.0.1', latest: '2.1.0' },
  ]);
  const current = parseUpdateCheck('', 'done: every Keel plugin is the newest release\n', 0);
  assert.deepEqual([current.ok, current.upToDate], [true, true]);
});

test('no output, or output nobody understands, is a failed check that carries the raw text', () => {
  const none = parseUpdateCheck('', '', 127);
  assert.equal(none.ok, false);
  assert.match(none.reason ?? '', /exited 127/);
  const odd = parseUpdateCheck('', 'zsh: command not found: keel-setup\n', 127);
  assert.equal(odd.ok, false);
  assert.match(odd.reason ?? '', /command not found/);
  assert.match(odd.raw, /command not found/);
  const killed = parseUpdateCheck('', '[keel-board] timed out after 120 s', null);
  assert.equal(killed.ok, false);
});

// ── after an update: is this the board that was restarted? ─────────────────────

import { boardCameBack, type BoardIdentity } from '@/lib/updateCheck';
import { refuseReason } from '@/lib/localguard';
import { runShell, updateEnv } from '@/lib/shellrun';

const id = (instance: string | null, build: string | null = 'b1'): BoardIdentity => ({ instance, build });

test('boardCameBack: a new process, a new build, or a board seen down and back reloads; the same process does not', () => {
  assert.equal(boardCameBack(id('1-100'), undefined, false), false, 'not answering yet');
  assert.equal(boardCameBack(id('1-100'), id('1-100'), false), false, 'still the old process');
  assert.equal(boardCameBack(id('1-100'), id('2-200'), false), true, 'restarted between two polls, nothing rebuilt');
  assert.equal(boardCameBack(id('1-100', 'b1'), id('1-100', 'b2'), false), true, 'a new build');
  assert.equal(boardCameBack(id('1-100'), id('1-100'), true), true, 'was down, is back');
  assert.equal(boardCameBack(undefined, id('2-200'), false), false, 'no before to compare');
  assert.equal(boardCameBack(undefined, id('2-200'), true), true);
  assert.equal(boardCameBack(id(null, null), id('2-200'), false), false, 'an old board with no instance');
});

test('the update check is a POST: a cross-site request is refused by the board’s guard, the board’s own page passes', async () => {
  const route = await import('@/app/api/update/check/route');
  assert.equal(typeof route.POST, 'function');
  assert.equal((route as Record<string, unknown>).GET, undefined, 'no GET: a cross-site <img> sends no Origin and would pass the guard');
  const base = { method: 'POST', pathname: '/api/update/check', host: '127.0.0.1:4317', secFetchSite: null };
  assert.match(refuseReason({ ...base, origin: 'http://evil.example' }) ?? '', /cross-origin/);
  assert.match(refuseReason({ ...base, origin: null, secFetchSite: 'cross-site' }) ?? '', /cross-site/);
  assert.equal(refuseReason({ ...base, origin: 'http://127.0.0.1:4317' }), null);
});

test('updateEnv: the board’s NODE_ENV, PORT, old plugin root and Next / npm runtime are not handed to `keel-board update`', () => {
  const env = updateEnv({
    NODE_ENV: 'production',
    PORT: '4317',
    KEEL_BOARD_PLUGIN_ROOT: '/old/copy',
    NEXT_RUNTIME: 'nodejs',
    __NEXT_PRIVATE_ORIGIN: 'http://127.0.0.1:4317',
    npm_lifecycle_event: 'start',
    npm_config_cache: '/x',
    INIT_CWD: '/old/copy/web',
    NODE: '/usr/bin/node',
    PATH: '/usr/bin',
    HOME: '/Users/x',
    KEEL_BOARD_DATA: '/data',
    CLAUDE_PLUGIN_DATA: '/data',
    KEEL_TRY: '1',
  });
  assert.deepEqual(Object.keys(env).sort(), ['CLAUDE_PLUGIN_DATA', 'HOME', 'KEEL_BOARD_DATA', 'KEEL_TRY', 'PATH']);
});

test('runShell: a timeout resolves at once even when a grandchild keeps the pipes open, and kills the whole group', async () => {
  const t0 = Date.now();
  // The background sleep inherits stdout/stderr: waiting for 'close' would take 30 s.
  const r = await runShell('sleep 30 & sleep 30', 400);
  assert.equal(r.code, null);
  assert.match(r.stderr, /timed out/);
  assert.ok(Date.now() - t0 < 5_000, `took ${Date.now() - t0} ms`);
});

test('runShell: output and exit code of a command that ends by itself', async () => {
  const r = await runShell('echo hi; echo oops >&2; exit 3', 10_000);
  assert.equal(r.code, 3);
  assert.match(r.stdout, /hi/);
  assert.match(r.stderr, /oops/);
});
