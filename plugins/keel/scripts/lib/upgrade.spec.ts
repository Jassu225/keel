// The upgrade from the layout before Keel had its own copies (docs/app-neutral-setup-plan.md, "Steps" 6):
// a fake Mac set up by the real code of keel 2.28.1 / keel-board 0.39.0 (from this repository's history):
// Claude Code's marketplace clone, cache and install records, the shims, the plugin registry and the built
// daemon. Its own old updater, started as its daemon does, then brings it to this working tree.
// Stubs: `claude` (its marketplace pull and plugin update), `npm` (links this clone's dependencies),
// and launchctl, lsof, pkill, open and osascript, so nothing of this Mac's own keel-board is touched.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GIT_ID, hasCommit, releaseCommit, releaseWorkingTree, REPO } from './spec-remote.js';

const OLD = '9571a46'; // keel 2.28.1, keel-board 0.39.0: the last release before Keel's own copies
const OLD_KEEL = '2.28.1';
const OLD_BOARD = '0.39.0';
const PLUGINS = ['keel', 'keel-board', 'keel-linear'];
/** What Keel has a copy of afterwards: keel-master too, never installed, copied where keel-board is. */
const COPIED = [...PLUGINS, 'keel-master'];

const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-upgrade-')));
after(() => rmSync(T, { recursive: true, force: true }));
const home = join(T, 'home');
const remote = join(T, 'remote');
const bin = join(T, 'bin');
const proj = join(home, 'work/proj');
const wt = join(home, 'work/proj-wt');
const claudePlugins = join(home, '.claude/plugins');
const clone = join(claudePlugins, 'marketplaces/keel');
const cache = (p: string, v: string) => join(claudePlugins, 'cache/keel', p, v);
const copy = (p: string, v: string) => join(home, '.keel/plugins', p, 'code', v);
const data = join(home, '.keel/plugins/keel-board/data');
const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const now = (p: string): string => json(join(REPO, 'plugins', p, '.claude-plugin/plugin.json')).version;

const CLAUDE = String.raw`#!/bin/bash
printf '%s|%s\n' "$PWD" "$*" >>"$HOME/claude-calls"
pd="$HOME/.claude/plugins"
case "$1 $2" in
  "plugin marketplace") [ "$3" != update ] || git -C "$pd/marketplaces/$4" pull -q --ff-only ;;
  "plugin update")
    p="${"$"}{3%%@*}"; from="$pd/marketplaces/keel/plugins/$p"; f="$pd/installed_plugins.json"
    v="$(jq -r .version "$from/.claude-plugin/plugin.json")"; to="$pd/cache/keel/$p/$v"
    [ -d "$to" ] || { mkdir -p "$pd/cache/keel/$p" && cp -R "$from" "$to"; }
    jq --arg id "$3" --arg pp "$PWD" --arg v "$v" --arg to "$to" \
      '.plugins[$id] |= map(if .projectPath == $pp then .version = $v | .installPath = $to else . end)' "$f" >"$f.t" && mv "$f.t" "$f"
    echo '{"ok":true}' ;;
  "plugin install")
    p="${"$"}{3%%@*}"; f="$pd/installed_plugins.json"; s="$HOME/.claude/settings.json"
    v="$(jq -r .version "$pd/marketplaces/keel/plugins/$p/.claude-plugin/plugin.json")"; to="$pd/cache/keel/$p/$v"
    jq --arg id "$3" --arg v "$v" --arg to "$to" \
      '.plugins[$id] = ((.plugins[$id] // []) | map(select(.scope != "user"))) + [{scope: "user", installPath: $to, version: $v}]' "$f" >"$f.t" && mv "$f.t" "$f"
    jq --arg id "$3" '.enabledPlugins[$id] = true' "$s" >"$s.t" && mv "$s.t" "$s" ;;
  "plugin list") echo '[]' ;;
esac
`;
// npm ci / install: the same dependencies, already in this clone. npm run build: its real tsc.
const NPM = `#!/bin/bash
case "$*" in *"run build"*) exec node_modules/.bin/tsc ;; esac
case "$(jq -r .name package.json)" in
  keel-board-daemon) d=keel-board/src ;; keel-scripts) d=keel/scripts ;;
  keel-linear-scripts) d=keel-linear/scripts ;; *) echo "npm stub: unknown package" >&2; exit 1 ;;
esac
rm -rf node_modules; ln -s "${REPO}/plugins/$d/node_modules" node_modules
`;
// The daemon's job: loaded or not, nothing more.
const LAUNCHCTL = `#!/bin/bash
printf '%s\\n' "$*" >>"$HOME/launchctl-calls"
case "$1" in
  print) [ -f "$HOME/job-loaded" ] ;;
  bootstrap) touch "$HOME/job-loaded" ;;
  bootout) rm -f "$HOME/job-loaded" ;;
esac
`;

let env: Record<string, string>;
let skip: string | false = false;
const run = (cmd: string, args: string[], opts: { cwd?: string; input?: string; extra?: Record<string, string> } = {}) => {
  const r = spawnSync(cmd, args, { cwd: opts.cwd ?? proj, env: { ...env, ...opts.extra }, encoding: 'utf8', input: opts.input ?? '', timeout: 600_000 });
  return { ...r, all: `${r.stdout}\n${r.stderr}` };
};
const shim = (cmd: string) => join(home, '.local/bin', cmd);
const lastJson = (out: string) => JSON.parse(out.trim().split('\n').pop() ?? '{}');
const build = () => json(join(data, 'daemon/build.json')) as { version: string; pluginRoot: string };

before(() => {
  if (!hasCommit(OLD)) { skip = `this clone has no ${OLD} (a shallow clone)`; return; }
  for (const p of ['keel', 'keel-linear']) if (!existsSync(join(REPO, 'plugins', p, 'scripts/node_modules/tsx'))) skip = `no dependencies in plugins/${p}/scripts (npm ci)`;
  if (!existsSync(join(REPO, 'plugins/keel-board/src/node_modules/.bin/tsc'))) skip = 'no dependencies in plugins/keel-board/src (npm ci)';
  if (skip) return;
  mkdirSync(bin, { recursive: true });
  // node beside the stubs: keel-board's updater puts node's own folder first on PATH, and the real npm is there.
  try { linkSync(process.execPath, join(bin, 'node')); } catch { copyFileSync(process.execPath, join(bin, 'node')); }
  if (spawnSync(join(bin, 'node'), ['-e', '0']).status !== 0) { skip = 'this node does not run from another folder'; return; }
  const stubs: Record<string, string> = { claude: CLAUDE, npm: NPM, launchctl: LAUNCHCTL, lsof: '#!/bin/bash\nexit 1\n' };
  for (const c of ['pkill', 'open', 'osascript']) stubs[c] = `#!/bin/bash\necho "${c} $*" >>"$HOME/must-not-run"\nexit 1\n`;
  for (const [n, text] of Object.entries(stubs)) writeFileSync(join(bin, n), text, { mode: 0o755 });
  env = {
    HOME: home,
    PATH: [bin, join(home, '.local/bin'), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    SHELL: '/bin/zsh',
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    KEEL_APPS: 'claude',
    KEEL_CLAUDE_BIN: join(bin, 'claude'),
    KEEL_CODEX_BIN: join(T, 'no-codex'),
    KEEL_SECURITY_BIN: '/usr/bin/false',
    KEEL_COPIES_URL: remote,
    KSC_LEGACY_FILES: '',
    // Firestore, never reached: no PocketBase is downloaded.
    CLAUDE_PLUGIN_OPTION_db_provider: 'firestore',
    CLAUDE_PLUGIN_OPTION_firestore_mode: 'emulator',
    ...GIT_ID,
  };

  // The old release, as Claude Code has it: clone, cache, a record for the checkout and one for a worktree.
  releaseCommit(remote, OLD);
  mkdirSync(proj, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: proj });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: proj, env: { ...process.env, ...GIT_ID } });
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt', wt], { cwd: proj });
  mkdirSync(join(proj, '.claude'));
  writeFileSync(join(home, 'work/proj/.claude/settings.local.json'), JSON.stringify({ enabledPlugins: Object.fromEntries(PLUGINS.map((p) => [`${p}@keel`, true])) }));
  mkdirSync(join(claudePlugins, 'marketplaces'), { recursive: true });
  writeFileSync(join(home, '.claude/settings.json'), '{}');
  execFileSync('git', ['clone', '-q', remote, clone]);
  writeFileSync(join(claudePlugins, 'known_marketplaces.json'), JSON.stringify({ keel: { source: { source: 'git', url: remote }, installLocation: clone } }));
  const records: Record<string, unknown[]> = {};
  for (const p of PLUGINS) {
    const version = json(join(clone, 'plugins', p, '.claude-plugin/plugin.json')).version as string;
    cpSync(join(clone, 'plugins', p), cache(p, version), { recursive: true });
    if (p !== 'keel-board') symlinkSync(join(REPO, 'plugins', p, 'scripts/node_modules'), join(cache(p, version), 'scripts/node_modules'));
    records[`${p}@keel`] = [proj, ...(p === 'keel' ? [wt] : [])].map((projectPath) => ({ scope: 'local', projectPath, installPath: cache(p, version), version }));
  }
  writeFileSync(join(claudePlugins, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: records }));
  // The registry entry the old SessionStart hook wrote by itself for a clone opened once.
  mkdirSync(join(home, '.keel/config'), { recursive: true });
  writeFileSync(join(home, '.keel/config/plugins.json'), JSON.stringify({ 'keel-linear': { root: join(remote, 'plugins/keel-linear'), mode: 'local' } }));

  // Its shims, its project list and its daemon, made by its own code.
  const shims = run(join(cache('keel', OLD_KEEL), 'scripts/keel-setup'), ['shims']);
  assert.equal(shims.status, 0, shims.all);
  const add = run(shim('keel'), ['project', 'add', '--yes', '--no-board']);
  assert.equal(add.status, 0, add.all);
  const boot = run(join(cache('keel-board', OLD_BOARD), 'scripts/bootstrap.sh'), []);
  assert.equal(boot.status, 0, boot.all);
  // What the daemon writes about the projects it follows.
  const id = Object.keys(json(join(home, '.keel/config/projects.json')).projects)[0];
  writeFileSync(join(data, 'tracked.json'), JSON.stringify({ [join(proj, '.git')]: { id, name: 'proj', root: proj, backup: false } }));
}, { timeout: 900_000 });

test('the Mac before: the old release runs from Claude Code\'s cache, no copy of Keel\'s own', { timeout: 300_000 }, (t) => {
  if (skip) return t.skip(skip);
  assert.ok(!existsSync(join(home, '.keel/plugins/keel/code')));
  assert.ok(!existsSync(join(home, '.keel/marketplaces')));
  assert.doesNotMatch(readFileSync(shim('keel'), 'utf8'), /keel-shim-rev/);
  assert.equal(run(shim('keel'), ['root', 'keel']).stdout.trim(), cache('keel', OLD_KEEL));
  assert.deepEqual([build().version, build().pluginRoot], [OLD_BOARD, cache('keel-board', OLD_BOARD)]);
  assert.ok(existsSync(join(home, 'job-loaded')), 'the daemon\'s job is loaded');
});

test('its daemon\'s own update takes it to Keel\'s copies: plugins, shims, registry, daemon', { timeout: 900_000 }, (t) => {
  if (skip) return t.skip(skip);
  releaseWorkingTree(remote);
  rmSync(join(home, 'launchctl-calls'), { force: true });
  const up = run(shim('keel-board'), ['update', '--auto']);
  if (process.env.KEEL_PEEK) console.log(up.all);
  assert.equal(up.status, 0, up.all);
  const state = json(join(data, 'update-state.json'));
  assert.deepEqual([state.state, state.from, state.to, state.reason], ['ok', OLD_BOARD, now('keel-board'), null]);
  // A copy of each plugin Claude Code has here, and no other's.
  for (const p of PLUGINS) assert.equal(readlinkSync(join(home, '.keel/plugins', p, 'code/current')), now(p), p);
  assert.deepEqual(readdirSync(join(home, '.keel/plugins')).filter((p) => existsSync(join(home, '.keel/plugins', p, 'code'))).sort(), [...COPIED].sort());
  // Claude Code's installs moved too, the worktree's record with them.
  const records = json(join(claudePlugins, 'installed_plugins.json')).plugins as Record<string, { version: string; projectPath: string }[]>;
  for (const p of PLUGINS) assert.deepEqual([...new Set(records[`${p}@keel`].map((r) => r.version))], [now(p)], p);
  assert.equal(records['keel@keel'].length, 2);
  // Every command runs the copy, from any folder.
  for (const c of ['keel', 'keel-board', 'linear']) assert.match(readFileSync(shim(c), 'utf8'), /^# keel-shim-rev \d+$/m, c);
  for (const p of PLUGINS) for (const cwd of [proj, wt, home]) assert.equal(run(shim('keel'), ['root', p], { cwd }).stdout.trim(), copy(p, now(p)), `${p} from ${cwd}`);
  const linear = run(shim('linear'), ['--help']);
  assert.equal(linear.status, 0, linear.all);
  // The clone's leftover registry entry is gone, so no command can run it.
  assert.deepEqual(Object.keys(json(join(home, '.keel/config/plugins.json'))), []);
  // The daemon: built from Keel's copy by the old updater, and restarted.
  assert.deepEqual([build().version, build().pluginRoot], [now('keel-board'), copy('keel-board', now('keel-board'))]);
  assert.match(readFileSync(join(home, 'launchctl-calls'), 'utf8'), /^kickstart -k gui\/\d+\/com\.keel\.board$/m);
  assert.ok(existsSync(join(home, 'job-loaded')));
  // Nothing of the person's changed: the project and its switches.
  assert.equal(Object.keys(json(join(home, '.keel/config/projects.json')).projects).length, 1);
  assert.deepEqual(json(join(proj, '.claude/settings.local.json')).enabledPlugins, Object.fromEntries(PLUGINS.map((p) => [`${p}@keel`, true])));
  assert.ok(!existsSync(join(home, 'must-not-run')), 'no window, no pkill');
});

test('a session still on the old release starts again: its hooks undo nothing', { timeout: 300_000 }, (t) => {
  if (skip) return t.skip(skip);
  const shims = readFileSync(shim('keel'), 'utf8');
  const input = JSON.stringify({ hook_event_name: 'SessionStart', source: 'clear', cwd: proj, session_id: 'old' });
  const old = (p: string, v: string) => ({ CLAUDE_PLUGIN_ROOT: cache(p, v), CLAUDE_PROJECT_DIR: proj });
  const setup = run(join(cache('keel', OLD_KEEL), 'scripts/ensure-setup.sh'), [], { input, extra: old('keel', OLD_KEEL) });
  assert.equal(setup.status, 0, setup.all);
  const boot = run(join(cache('keel-board', OLD_BOARD), 'scripts/bootstrap.sh'), [], { input, extra: { ...old('keel-board', OLD_BOARD), KEEL_BOARD_HOOK: '1' } });
  assert.equal(boot.status, 0, boot.all);
  assert.equal(readFileSync(shim('keel'), 'utf8'), shims);
  assert.equal(run(shim('keel'), ['root', 'keel']).stdout.trim(), copy('keel', now('keel')));
  assert.equal(build().pluginRoot, copy('keel-board', now('keel-board')));
});

test('from then on it updates its copies: nothing new is current; a new release moves both, and the doctor agrees', { timeout: 900_000 }, (t) => {
  if (skip) return t.skip(skip);
  const update = () => {
    const r = run(shim('keel'), ['setup', 'update', '--json', '--no-restart']);
    return { ...lastJson(r.stdout), err: r.stderr } as { mode: string; state: string; reason: string | null; plugins: { plugin: string; from: string; to: string }[]; err: string };
  };
  const same = update();
  assert.deepEqual([same.mode, same.state, same.reason], ['keel', 'current', null], same.err);
  // The next release of keel-linear alone.
  const next = now('keel-linear').replace(/\d+$/, (n) => String(Number(n) + 1));
  for (const f of ['plugins/keel-linear/.claude-plugin/plugin.json', '.claude-plugin/marketplace.json']) {
    const j = json(join(remote, f));
    if (f.startsWith('.')) j.plugins.find((p: { name: string }) => p.name === 'keel-linear').version = next;
    else j.version = next;
    writeFileSync(join(remote, f), JSON.stringify(j, null, 2));
  }
  execFileSync('git', ['commit', '-qam', 'next'], { cwd: remote, env: { ...process.env, ...GIT_ID } });
  const up = update();
  assert.deepEqual([up.mode, up.state], ['keel', 'updated'], `${up.reason}\n${up.err}`);
  assert.deepEqual(up.plugins.filter((p) => p.from !== p.to).map((p) => [p.plugin, p.from, p.to]), [['keel-linear', now('keel-linear'), next]]);
  assert.equal(readlinkSync(join(home, '.keel/plugins/keel-linear/code/current')), next);
  const doc = JSON.parse(run(shim('keel'), ['setup', 'doctor', '--json']).stdout) as { checks: { id: string; ok: boolean; message: string }[] };
  const copies = doc.checks.filter((c) => c.id.startsWith('keel:copy'));
  assert.deepEqual(copies.map((c) => [c.id, c.ok]).sort(), COPIED.map((p) => [`keel:copy:${p}`, true]).sort(), JSON.stringify(copies));
  assert.ok(!doc.checks.some((c) => c.id.startsWith('codex')), 'no Codex check without Codex');
});

test('then the move to installs for the whole user: only adds, and every command still runs the copy', { timeout: 900_000 }, (t) => {
  if (skip) return t.skip(skip);
  const seed = run(shim('keel'), ['project', 'plugins', 'seed']);
  assert.equal(seed.status, 0, seed.all);
  const local = () => (json(join(claudePlugins, 'installed_plugins.json')).plugins as Record<string, { scope: string }[]>);
  const before = Object.fromEntries(Object.entries(local()).map(([k, v]) => [k, v.length]));
  const r = run(shim('keel'), ['setup', 'claude-installs', '--yes']);
  assert.equal(r.status, 0, r.all);
  assert.equal(json(join(home, '.keel/config/apps.json')).claude.installs, 'user');
  for (const p of PLUGINS) {
    const records = local()[`${p}@keel`];
    assert.equal(records.filter((x) => x.scope === 'user').length, 1, p);
    assert.equal(records.filter((x) => x.scope === 'local').length, before[`${p}@keel`], `${p}: no record removed`);
    assert.equal(json(join(home, '.claude/settings.json')).enabledPlugins[`${p}@keel`], false, p);
    assert.equal(json(join(proj, '.claude/settings.local.json')).enabledPlugins[`${p}@keel`], true, p);
  }
  assert.equal(run(shim('keel'), ['root', 'keel']).stdout.trim(), copy('keel', now('keel')));
  const up = run(shim('keel'), ['setup', 'update', '--json', '--no-restart']);
  assert.ok(['current', 'updated'].includes(lastJson(up.stdout).state), up.all);
  assert.ok(!existsSync(join(home, 'must-not-run')), 'no window, no pkill');
});
