// What /api/profile does with keel-project (lib/profileServer.ts): reads, edits, restore, and the runner.
import { strict as assert } from 'node:assert';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyEdit, applyRestore, legacyPluginName, loadProfileView, spawnRunner, type KeelProjectResult, type Runner } from '@/lib/profileServer';

const ok = (stdout: string): KeelProjectResult => ({ code: 0, stdout, stderr: '' });

/** A fake keel-project over one in-memory entry: show, profile show|check, profile set|unset|replace, override set|unset. */
function fakeKeel(entry: Record<string, unknown>, opts: { refuse?: (path: string) => string[] | null } = {}) {
  const calls: string[][] = [];
  const inputs: string[] = [];
  const run: Runner = async (args, input) => {
    calls.push(args);
    if (input !== undefined) inputs.push(input);
    const [cmd, sub] = args;
    if (cmd === 'show') return ok(JSON.stringify({ ...entry, root: '/r', commonDir: '/r/.git' }));
    if (cmd === 'profile' && sub === 'show') {
      return entry.keelProfile
        ? ok(JSON.stringify({ kind: 'new', profile: entry.keelProfile }))
        : entry.legacy
          ? ok(JSON.stringify({ kind: 'legacy', dir: '/plugins/legacy-plugin', file: '/plugins/legacy-plugin/profile.json', profile: entry.legacy }))
          : ok('{}');
    }
    if (cmd === 'profile' && sub === 'check') return { code: 1, stdout: JSON.stringify({ ok: false, problems: ['rules[0]: gone'] }), stderr: '' };
    if (cmd === 'profile' && sub === 'replace') {
      const next = JSON.parse(input ?? 'null') as Record<string, unknown>;
      const bad = opts.refuse?.('*');
      if (bad) return { code: 1, stdout: '', stderr: `keel-project: the profile would fail its checks; nothing was written:\n${bad.map((p) => `  - ${p}`).join('\n')}\n` };
      entry.keelProfile = next;
      return ok('replaced');
    }
    if (cmd === 'profile' && (sub === 'set' || sub === 'unset')) {
      const path = args[args.indexOf('--') + 1];
      const bad = opts.refuse?.(path);
      if (bad) return { code: 1, stdout: '', stderr: `keel-project: ${path}: the profile would fail its checks; nothing was written:\n${bad.map((p) => `  - ${p}`).join('\n')}\n` };
      const prof = { ...((entry.keelProfile as Record<string, unknown>) ?? {}) };
      if (sub === 'set') prof[path] = JSON.parse(args[args.indexOf('--') + 2]);
      else delete prof[path];
      entry.keelProfile = prof;
      return ok(`${path} done`);
    }
    return { code: 2, stdout: '', stderr: 'keel-project: unexpected\n' };
  };
  return { run, calls, inputs };
}

test('loadProfileView: the entry as stored (overrides not applied), its shape and its problems', async () => {
  const f = fakeKeel({
    id: 'p-abc123',
    keelProfile: { worktree: { dir: '../x' } },
    overrides: { 'worktree.dir': '~/wt', bad: 5 },
    roots: ['~/p'],
    settings: { plugins: { a: { b: 1 } } },
    keelProfileUpdatedAt: '2026-12-14T09:00:00Z',
    keelProfileUpdatedBy: 'dev1',
  });
  const r = await loadProfileView(f.run, 'p-abc123');
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.view.kind, 'new');
  assert.deepEqual(r.view.profile, { worktree: { dir: '../x' } });
  assert.deepEqual(r.view.overrides, { 'worktree.dir': '~/wt' });
  assert.deepEqual(r.view.roots, ['~/p']);
  assert.deepEqual(r.view.problems, ['rules[0]: gone']);
  assert.equal(r.view.updatedBy, 'dev1');
  assert.deepEqual(r.view.settings, { plugins: { a: { b: 1 } } });
  // every call names the project or runs in its folder
  assert.ok(f.calls.some((a) => a[0] === 'profile' && a.includes('--project') && a.includes('p-abc123')));
});

test('loadProfileView: a legacy profile is read as it is and named; no profile at all is kind none; another project is an error', async () => {
  const legacy = await loadProfileView(fakeKeel({ id: 'p-abc123', legacy: { worktree: { dir: 'd' } } }).run, 'p-abc123');
  assert.ok(legacy.ok);
  if (legacy.ok) {
    assert.equal(legacy.view.kind, 'legacy');
    assert.deepEqual(legacy.view.profile, { worktree: { dir: 'd' } });
    assert.deepEqual(legacy.view.legacy, { plugin: 'legacy-plugin', file: '/plugins/legacy-plugin/profile.json' });
  }
  const none = await loadProfileView(fakeKeel({ id: 'p-abc123' }).run, 'p-abc123');
  assert.ok(none.ok && none.view.kind === 'none' && none.view.profile === null);
  const other = await loadProfileView(fakeKeel({ id: 'other-aaa111' }).run, 'p-abc123');
  assert.ok(!other.ok);
  const failing = await loadProfileView(async () => ({ code: 1, stdout: '', stderr: 'keel-project: this folder is not a project on this Mac.\n' }), 'p-abc123');
  assert.ok(!failing.ok && /not a project/.test(failing.error));
});

test('legacyPluginName: the plugin.json name, else the folder name', () => {
  const d = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-legacy-'));
  assert.equal(legacyPluginName(join(d, 'some-folder')), 'some-folder');
  mkdirSync(join(d, 'p', '.claude-plugin'), { recursive: true });
  writeFileSync(join(d, 'p', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'named-plugin' }));
  assert.equal(legacyPluginName(join(d, 'p')), 'named-plugin');
});

test('applyEdit: done, refused with its problems, or an error', async () => {
  const f = fakeKeel({ id: 'p', keelProfile: {} }, { refuse: (p) => (p === 'rules' ? ['rules[0]: plugin x is not switched on in this project'] : null) });
  assert.deepEqual(await applyEdit(f.run, 'p', { action: 'set', path: 'review', value: { loop: 'l' } }), { ok: true, output: 'review done' });
  const refused = await applyEdit(f.run, 'p', { action: 'set', path: 'rules', value: ['x:a.md'] });
  assert.ok(!refused.ok);
  if (!refused.ok) {
    assert.equal(refused.kind, 'refused');
    assert.deepEqual(refused.problems, ['rules[0]: plugin x is not switched on in this project']);
  }
  const err = await applyEdit(f.run, 'p', { action: 'override-set', key: 'worktree.dir', value: 'x' });
  assert.ok(!err.ok && err.kind === 'error');
});

test('applyRestore: one profile replace with the whole version on stdin; a refusal changes nothing', async () => {
  const entry = { id: 'p', keelProfile: { a: 1, gone: true, rules: ['x:a.md'] } };
  const f = fakeKeel(entry);
  const version = { a: 2, b: { c: 1 }, rules: ['x:a.md'] };
  const out = await applyRestore(f.run, 'p', version);
  assert.deepEqual(out, { ok: true });
  assert.deepEqual(entry.keelProfile, version, 'the old keys are gone');
  assert.deepEqual(f.calls, [['profile', 'replace', '--project', 'p']], 'one call, no per-key sequence, the profile not in the arguments');
  assert.deepEqual(f.inputs.map((i) => JSON.parse(i)), [version]);

  const g = fakeKeel({ id: 'p', keelProfile: { a: 1 } }, { refuse: () => ['rules[0]: plugin x is not switched on in this project'] });
  const refused = await applyRestore(g.run, 'p', { rules: ['x:a.md'] });
  assert.ok(!refused.ok);
  if (!refused.ok) {
    assert.equal(refused.kind, 'refused');
    assert.deepEqual(refused.problems, ['rules[0]: plugin x is not switched on in this project']);
  }
  assert.equal(g.calls.length, 1);
});

test('spawnRunner: arguments reach keel-project whole through the login shell, never as part of a command line', async () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-home-'));
  // A stub keel plugin (KEEL_ROOT_KEEL: the resolver's first source) whose keel-project prints each
  // argument on its own line, and its folder.
  const bin = join(home, 'keel', 'scripts');
  mkdirSync(bin, { recursive: true });
  const proof = join(home, 'PROOF');
  writeFileSync(join(bin, 'keel-project'), '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\npwd\n');
  chmodSync(join(bin, 'keel-project'), 0o755);
  const prev = process.env.HOME;
  const prevRoot = process.env.KEEL_ROOT_KEEL;
  process.env.HOME = home;
  process.env.KEEL_ROOT_KEEL = join(home, 'keel');
  try {
    const cwd = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-cwd-'));
    const nasty = `"; touch ${proof}; echo "  $(touch ${proof}) \`touch ${proof}\``;
    const r = await spawnRunner(cwd)(['override', 'set', '--project', 'p', '--', 'worktree.dir', nasty, '-weird']);
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.split('\n');
    assert.deepEqual(lines.slice(0, 6), ['override', 'set', '--project', 'p', '--', 'worktree.dir']);
    assert.equal(lines[6], nasty);
    assert.equal(lines[7], '-weird');
    assert.ok(!existsSync(proof), 'a value was run as shell');
    assert.equal(lines[8], realpathSync(cwd));
    // data goes on stdin, never into the arguments; a child that never reads it is not an error here
    writeFileSync(join(bin, 'keel-project'), '#!/bin/sh\nprintf "args=%s\\n" "$*"; cat\n');
    const big = JSON.stringify({ rules: [nasty, 'é'.repeat(1000)] });
    const withInput = await spawnRunner(cwd)(['profile', 'replace', '--project', 'p'], big);
    assert.equal(withInput.code, 0, withInput.stderr);
    assert.equal(withInput.stdout, `args=profile replace --project p\n${big}`);
    assert.ok(!existsSync(proof));
    writeFileSync(join(bin, 'keel-project'), '#!/bin/sh\nexit 3\n');
    const unread = await spawnRunner(cwd)(['profile', 'replace'], 'x'.repeat(2_000_000));
    assert.equal(unread.code, 3);
    // a command that is not found is a failure, not a hang
    writeFileSync(join(bin, 'keel-project'), '#!/bin/sh\necho "keel-project: boom" >&2\nexit 2\n');
    const bad = await spawnRunner(cwd)(['show']);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /boom/);
  } finally {
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
    if (prevRoot === undefined) delete process.env.KEEL_ROOT_KEEL;
    else process.env.KEEL_ROOT_KEEL = prevRoot;
  }
});
