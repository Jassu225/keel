// keel-board joining keel (docs/keel-board-merge-plan.md), from the last release with two plugins: a fake Mac
// set up by the real code of keel 2.53.3 / keel-board 0.53.1 (from this repository's history), with Keel's own
// copies and a built daemon; then that daemon's own old updater brings it to this working tree (the merged
// release, then one patch later). Stubs as upgrade.spec.ts: nothing of this Mac's own is touched.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GIT_ID, hasCommit, releaseCommit, releaseWorkingTree, REPO } from './spec-remote.js';

const OLD = '53e00fd'; // keel 2.53.3, keel-board 0.53.1: the last release with keel-board a plugin of its own
const OLD_KEEL = '2.53.3';
const OLD_BOARD = '0.53.1';
/** This tree's version, and the patch after it. */
const NEW: string = JSON.parse(readFileSync(join(REPO, 'plugins/keel/.claude-plugin/plugin.json'), 'utf8')).version;
const NEXT = NEW.replace(/\d+$/, (n) => String(Number(n) + 1));
const PLUGINS = ['keel', 'keel-board', 'keel-linear'];

const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-merge-')));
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
// The board's data folder: where it was, or where this release moves it.
const oldData = join(home, '.keel/plugins/keel-board/data');
const dataDir = () => (existsSync(join(home, '.keel/plugins/keel/data/board/daemon')) ? join(home, '.keel/plugins/keel/data/board') : oldData);
const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));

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
  keel-board-daemon) d=keel/board/src ;; keel-scripts) d=keel/scripts ;;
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
const build = () => json(join(dataDir(), 'daemon/build.json')) as { version: string; pluginRoot: string; boardHash?: string };
const board = (v: string) => join(copy('keel', v), 'board');
const launchctl = () => (existsSync(join(home, 'launchctl-calls')) ? readFileSync(join(home, 'launchctl-calls'), 'utf8') : '');

/** A later release `v` of the same tree: keel's version raised in the fake remote only. */
function release(v: string): void {
  for (const f of ['plugins/keel/.claude-plugin/plugin.json', 'plugins/keel/plugin.json', 'plugins/keel/board/.claude-plugin/plugin.json', '.claude-plugin/marketplace.json']) {
    const j = json(join(remote, f));
    if (f === '.claude-plugin/marketplace.json') j.plugins.find((p: { name: string }) => p.name === 'keel').version = v;
    else j.version = v;
    writeFileSync(join(remote, f), JSON.stringify(j, null, 2));
  }
  execFileSync('git', ['commit', '-qam', v], { cwd: remote, env: { ...process.env, ...GIT_ID } });
}

before(() => {
  if (!hasCommit(OLD)) { skip = `this clone has no ${OLD} (a shallow clone)`; return; }
  for (const p of ['keel', 'keel-linear']) if (!existsSync(join(REPO, 'plugins', p, 'scripts/node_modules/tsx'))) skip = `no dependencies in plugins/${p}/scripts (npm ci)`;
  if (!existsSync(join(REPO, 'plugins/keel/board/src/node_modules/.bin/tsc'))) skip = 'no dependencies in plugins/keel/board/src (npm ci)';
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
  writeFileSync(join(oldData, 'tracked.json'), JSON.stringify({ [join(proj, '.git')]: { id, name: 'proj', root: proj, backup: false } }));
}, { timeout: 900_000 });

test('the Mac before: two plugins, each with a copy, the daemon built from keel-board\'s', { timeout: 300_000 }, (t) => {
  if (skip) return t.skip(skip);
  assert.deepEqual([build().version, build().pluginRoot], [OLD_BOARD, copy('keel-board', OLD_BOARD)]);
  assert.ok(existsSync(join(home, 'job-loaded')), 'the daemon\'s job is loaded');
});

test('the old daemon\'s own update takes the same way over: the board comes from keel\'s copy', { timeout: 900_000 }, (t) => {
  if (skip) return t.skip(skip);
  releaseWorkingTree(remote);
  rmSync(join(home, 'launchctl-calls'), { force: true });
  const up = run(shim('keel-board'), ['update', '--auto']);
  if (process.env.KEEL_PEEK) console.log(up.all);
  assert.equal(up.status, 0, up.all);
  const state = json(join(dataDir(), 'update-state.json'));
  assert.deepEqual([state.state, state.from, state.to, state.reason], ['ok', OLD_BOARD, NEW, null], up.all);
  assert.equal(readlinkSync(join(home, '.keel/plugins/keel/code/current')), NEW);
  assert.equal(readlinkSync(join(home, '.keel/plugins/keel-board/code/current')), '../../keel/code/current/board');
  assert.deepEqual([build().version, build().pluginRoot], [NEW, board(NEW)]);
  assert.match(build().boardHash ?? '', /^[0-9a-f]{40}$/);
  assert.match(launchctl(), /^(kickstart -k|bootstrap) gui\/\d+/m);
  assert.ok(existsSync(join(home, 'job-loaded')));
  for (const cwd of [proj, wt, home]) assert.equal(run(shim('keel'), ['root', 'keel-board'], { cwd }).stdout.trim(), board(NEW), cwd);
  assert.ok(!existsSync(join(home, 'must-not-run')), 'no window, no pkill');
});

test('from then on `keel update` does all of it; a release that leaves board/ alone restarts nothing', { timeout: 900_000 }, (t) => {
  if (skip) return t.skip(skip);
  // The daemon as it would say it runs: started from the build of now.
  writeFileSync(join(dataDir(), 'daemon-status.json'), JSON.stringify({ updatedAt: 'x', pid: process.pid, boardHash: build().boardHash, listeners: [] }));
  const hash = build().boardHash;
  release(NEXT);
  rmSync(join(home, 'launchctl-calls'), { force: true });
  const r = run(shim('keel'), ['update', '--json']);
  assert.equal(r.status, 0, r.all);
  const out = lastJson(r.stdout);
  assert.deepEqual([out.state, out.restarted, out.reason], ['updated', true, null], r.all);
  assert.deepEqual([build().version, build().pluginRoot, build().boardHash], [NEXT, board(NEXT), hash], r.all);
  assert.doesNotMatch(launchctl(), /kickstart|bootout|bootstrap/, r.all);
  assert.equal(json(join(dataDir(), 'update-state.json')).to, NEXT);
  // Nothing new: nothing is built again.
  const again = lastJson(run(shim('keel'), ['update', '--json']).stdout);
  assert.deepEqual([again.state, again.restarted], ['current', false]);
  assert.ok(!existsSync(join(home, 'must-not-run')), 'no window, no pkill');
});

test('gone back to the release before: the next update leaves the hold alone', { timeout: 900_000 }, (t) => {
  if (skip) return t.skip(skip);
  const back = run(shim('keel'), ['setup', 'copies', 'use', 'keel', NEW]);
  assert.equal(back.status, 0, back.all);
  for (let i = 0; i < 2; i++) {
    const r = run(shim('keel'), ['update', '--json']);
    assert.equal(r.status, 0, r.all);
    assert.equal(readlinkSync(join(home, '.keel/plugins/keel/code/current')), NEW, r.all);
    assert.deepEqual([build().version, build().pluginRoot], [NEW, board(NEW)], r.all);
  }
});
