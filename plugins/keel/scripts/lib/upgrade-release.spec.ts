// The keel-board merge's release, on the Macs it can meet (docs/keel-board-merge-plan.md, "The release" and
// step 6): each a fake one set up by the real code of keel 2.53.3 / keel-board 0.53.1 (from this repository's
// history), then brought to this working tree. Stubs as upgrade.spec.ts, with launchd's job kept (loaded,
// disabled) and `claude` installing where it is asked to: nothing of this Mac's own is touched.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GIT_ID, hasCommit, releaseCommit, releaseWorkingTree, REPO } from './spec-remote.js';

const OLD = '53e00fd'; // keel 2.53.3, keel-board 0.53.1: the last release with keel-board a plugin of its own
const OLD_BOARD = '0.53.1';
const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const NEW: string = json(join(REPO, 'plugins/keel/.claude-plugin/plugin.json')).version;

const CLAUDE = String.raw`#!/bin/bash
printf '%s|%s\n' "$PWD" "$*" >>"$HOME/claude-calls"
pd="$HOME/.claude/plugins"
edit() { local f="$1"; shift; [ -f "$f" ] || { mkdir -p "$(dirname "$f")"; echo '{}' >"$f"; }; jq "$@" "$f" >"$f.t" && mv "$f.t" "$f"; }
p="${"$"}{3%%@*}"; from="$pd/marketplaces/keel/plugins/$p"
case "$1 $2" in
  "plugin marketplace") [ "$3" != update ] || git -C "$pd/marketplaces/$4" pull -q --ff-only ;;
  "plugin update" | "plugin install")
    v="$(jq -r .version "$from/.claude-plugin/plugin.json" 2>/dev/null)" || { echo "Plugin \"$p\" not found" >&2; exit 1; }
    to="$pd/cache/keel/$p/$v"
    [ -d "$to" ] || { mkdir -p "$pd/cache/keel/$p" && cp -R "$from" "$to"; }
    scope=user; prev=""; for a in "$@"; do [ "$prev" != --scope ] || scope="$a"; prev="$a"; done
    pp=""; [ "$scope" = user ] || pp="$PWD"
    if [ "$2" = update ]; then
      edit "$pd/installed_plugins.json" --arg id "$3" --arg pp "$pp" --arg v "$v" --arg to "$to" \
        '.plugins[$id] |= map(if (.projectPath // "") == $pp then .version = $v | .installPath = $to else . end)'
    else
      edit "$pd/installed_plugins.json" --arg id "$3" --arg s "$scope" --arg pp "$pp" --arg v "$v" --arg to "$to" \
        '.plugins[$id] = ((.plugins[$id] // []) | map(select(.scope != $s or (.projectPath // "") != $pp)))
          + [{scope: $s, installPath: $to, version: $v} + (if $pp == "" then {} else {projectPath: $pp} end)]'
      s="$HOME/.claude/settings.json"; [ -z "$pp" ] || s="$pp/.claude/settings.local.json"
      edit "$s" --arg id "$3" '.enabledPlugins[$id] = true'
    fi
    echo '{"ok":true}' ;;
  "plugin list") echo '[]' ;;
esac
`;
// npm: the dependencies this clone has, linked; the daemon really built; the web app only said to be built.
// <home>/fail-deps: keel's own dependencies don't install.
const NPM = `#!/bin/bash
name="$(jq -r .name package.json)"
printf '%s %s\\n' "$name" "$*" >>"$HOME/npm-calls"
case "$*" in
  *"run build"*)
    [ "$name" = keel-board-web ] || exec node_modules/.bin/tsc
    mkdir -p .next && echo x >.next/BUILD_ID; exit 0 ;;
  *"run start"*) exit 0 ;;
esac
case "$name" in
  keel-board-daemon) d=keel/board/src ;; keel-board-web) d=keel/board/web ;;
  keel-scripts) [ ! -f "$HOME/fail-deps" ] || { echo "npm error: network" >&2; exit 1; }; d=keel/scripts ;;
  keel-linear-scripts) d=keel-linear/scripts ;; *) echo "npm stub: unknown package $name" >&2; exit 1 ;;
esac
rm -rf node_modules; ln -s "${REPO}/plugins/$d/node_modules" node_modules
`;
// launchd's one job: loaded or not, disabled or not.
const LAUNCHCTL = `#!/bin/bash
printf '%s\\n' "$*" >>"$HOME/launchctl-calls"
case "$1" in
  print) [ -f "$HOME/job-loaded" ] && echo "state = running" ;;
  bootstrap) [ ! -f "$HOME/job-disabled" ] || exit 5; [ ! -f "$HOME/job-loaded" ] || exit 37; touch "$HOME/job-loaded" ;;
  bootout) [ -f "$HOME/job-loaded" ] || exit 3; rm -f "$HOME/job-loaded" ;;
  kickstart) [ -f "$HOME/job-loaded" ] || exit 3 ;;
  disable) touch "$HOME/job-disabled" ;;
  enable) rm -f "$HOME/job-disabled" ;;
esac
`;

let skip: string | false = false;
if (!hasCommit(OLD)) skip = `this clone has no ${OLD} (a shallow clone)`;
for (const d of ['keel/scripts/node_modules/tsx', 'keel-linear/scripts/node_modules/tsx', 'keel/board/src/node_modules/.bin/tsc', 'keel/board/web/node_modules']) {
  if (!existsSync(join(REPO, 'plugins', d))) skip = `no dependencies: plugins/${d} (npm ci)`;
}

const TOPS: string[] = [];
after(() => { for (const t of TOPS) rmSync(t, { recursive: true, force: true }); });

/** A fake Mac on keel 2.53.3 with the board's daemon built and its job loaded, in one project with the board on. */
function oldMac(app: 'claude' | 'codex', plugins = ['keel', 'keel-board', 'keel-linear']) {
  const T = realpathSync(mkdtempSync(join(tmpdir(), `keel-release-`)));
  TOPS.push(T);
  const home = join(T, 'home');
  const remote = join(T, 'remote');
  const bin = join(T, 'bin');
  const proj = join(home, 'work/proj');
  const claudePlugins = join(home, '.claude/plugins');
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  // node beside the stubs: the updater puts node's own folder first on PATH, and the real npm is there.
  try { linkSync(process.execPath, join(bin, 'node')); } catch { copyFileSync(process.execPath, join(bin, 'node')); }
  const stubs: Record<string, string> = {
    claude: CLAUDE, npm: NPM, launchctl: LAUNCHCTL, lsof: '#!/bin/bash\nexit 1\n', pgrep: '#!/bin/bash\nexit 1\n',
    pkill: '#!/bin/bash\nexit 1\n', curl: '#!/bin/bash\nexit 0\n',
    codex: '#!/bin/bash\necho "$*" >>"$HOME/codex-calls"\ncase "$*" in *--version*) echo "codex-cli 0.200.0" ;; *) echo "{}" ;; esac\n',
  };
  for (const c of ['open', 'osascript']) stubs[c] = `#!/bin/bash\necho "${c} $*" >>"$HOME/must-not-run"\nexit 1\n`;
  if (app === 'codex') stubs.claude = '#!/bin/bash\necho "claude $*" >>"$HOME/must-not-run"\nexit 1\n';
  for (const [n, text] of Object.entries(stubs)) writeFileSync(join(bin, n), text, { mode: 0o755 });
  const env: Record<string, string> = {
    HOME: home,
    PATH: [bin, join(home, '.local/bin'), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    SHELL: '/bin/zsh',
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    KEEL_APPS: app,
    KEEL_CLAUDE_BIN: join(bin, 'claude'),
    KEEL_CODEX_BIN: app === 'codex' ? join(bin, 'codex') : join(T, 'no-codex'),
    KEEL_SECURITY_BIN: '/usr/bin/false',
    KEEL_NPM_BIN: join(bin, 'npm'),
    KEEL_COPIES_URL: remote,
    KSC_LEGACY_FILES: '',
    // Firestore, never reached: no PocketBase is downloaded.
    CLAUDE_PLUGIN_OPTION_db_provider: 'firestore',
    CLAUDE_PLUGIN_OPTION_firestore_mode: 'emulator',
    ...GIT_ID,
  };
  const run = (cmd: string, args: string[], extra: Record<string, string> = {}, cwd = proj) => {
    const r = spawnSync(cmd, args, { cwd, env: { ...env, ...extra }, encoding: 'utf8', input: '', timeout: 600_000 });
    if (process.env.KEEL_PEEK) console.log(`$ ${cmd} ${args.join(' ')} -> ${r.status}\n${r.stdout}\n${r.stderr}`);
    return { ...r, all: `${r.stdout}\n${r.stderr}` };
  };
  const ok = (cmd: string, args: string[], extra: Record<string, string> = {}, cwd = proj) => {
    const r = run(cmd, args, extra, cwd);
    assert.equal(r.status, 0, `${cmd} ${args.join(' ')}\n${r.all}`);
    return r;
  };
  const shim = (c: string) => join(home, '.local/bin', c);
  const copy = (p: string, v: string) => join(home, '.keel/plugins', p, 'code', v);
  const cache = (p: string, v: string) => join(claudePlugins, 'cache/keel', p, v);
  const oldData = join(home, '.keel/plugins/keel-board/data');
  const newData = join(home, '.keel/plugins/keel/data/board');
  const data = () => (existsSync(join(newData, 'daemon')) ? newData : oldData);
  const build = () => json(join(data(), 'daemon/build.json')) as { version: string; pluginRoot: string };
  const read = (f: string) => (existsSync(join(home, f)) ? readFileSync(join(home, f), 'utf8') : '');
  const forget = () => { for (const n of ['launchctl', 'npm', 'claude']) rmSync(join(home, `${n}-calls`), { force: true }); };
  /** Nothing any command or link points at is missing. */
  const nothingDangles = () => {
    for (const p of readdirSync(join(home, '.keel/plugins'))) {
      const link = join(home, '.keel/plugins', p, 'code/current');
      try { lstatSync(link); } catch { continue; }
      assert.ok(existsSync(link), `${link} -> ${readlinkSync(link)}`);
      const root = run(shim('keel'), ['root', p]).stdout.trim();
      assert.ok(root && existsSync(root), `keel root ${p}: ${root}`);
    }
    assert.ok(existsSync(join(build().pluginRoot, 'scripts/bootstrap.sh')), build().pluginRoot);
    assert.ok(existsSync(join(data(), 'daemon/dist/daemon.js')), 'the daemon is built');
  };

  releaseCommit(remote, OLD);
  mkdirSync(proj, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: proj });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: proj, env: { ...process.env, ...GIT_ID } });
  if (app === 'claude') {
    mkdirSync(join(proj, '.claude'));
    writeFileSync(join(proj, '.claude/settings.local.json'), JSON.stringify({ enabledPlugins: Object.fromEntries(plugins.map((p) => [`${p}@keel`, true])) }));
    mkdirSync(join(claudePlugins, 'marketplaces'), { recursive: true });
    writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({ sandbox: { enabled: true } }));
    const clone = join(claudePlugins, 'marketplaces/keel');
    execFileSync('git', ['clone', '-q', remote, clone]);
    writeFileSync(join(claudePlugins, 'known_marketplaces.json'), JSON.stringify({ keel: { source: { source: 'git', url: remote }, installLocation: clone } }));
    const records: Record<string, unknown[]> = {};
    for (const p of plugins) {
      const version = json(join(clone, 'plugins', p, '.claude-plugin/plugin.json')).version as string;
      cpSync(join(clone, 'plugins', p), cache(p, version), { recursive: true });
      if (existsSync(join(REPO, 'plugins', p, 'scripts/node_modules'))) symlinkSync(join(REPO, 'plugins', p, 'scripts/node_modules'), join(cache(p, version), 'scripts/node_modules'));
      records[`${p}@keel`] = [{ scope: 'local', projectPath: proj, installPath: cache(p, version), version }];
    }
    writeFileSync(join(claudePlugins, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: records }));
    ok(join(cache('keel', '2.53.3'), 'scripts/keel-setup'), ['shims']);
  } else {
    // As a person with only Codex installed it: the starter clone's init.
    const starter = join(T, 'starter');
    execFileSync('git', ['clone', '-q', remote, starter]);
    ok(join(starter, 'plugins/keel/init'), [], {}, home);
  }
  ok(shim('keel'), ['project', 'add', '--yes']);
  ok(join(copy('keel-board', OLD_BOARD), 'scripts/bootstrap.sh'), []);
  const id = Object.keys(json(join(home, '.keel/config/projects.json')).projects)[0];
  writeFileSync(join(oldData, 'tracked.json'), JSON.stringify({ [join(proj, '.git')]: { id, name: 'proj', root: proj, backup: false } }));
  assert.deepEqual([build().version, build().pluginRoot], [OLD_BOARD, copy('keel-board', OLD_BOARD)]);
  assert.ok(existsSync(join(home, 'job-loaded')), 'the daemon’s job is loaded');
  forget();

  const boardCopy = join(copy('keel', NEW), 'board');
  const onTheNewBoard = (why = '') => {
    assert.deepEqual([build().version, build().pluginRoot], [NEW, boardCopy], why);
    assert.equal(readlinkSync(join(home, '.keel/plugins/keel/code/current')), NEW);
    assert.equal(readlinkSync(join(home, '.keel/plugins/keel-board/code/current')), '../../keel/code/current/board');
    assert.ok(existsSync(join(home, 'job-loaded')), `${why}: the daemon’s job is loaded`);
    nothingDangles();
  };
  const update = (...args: string[]) => {
    const r = run(shim('keel'), ['update', '--json', ...args]);
    return { ...(JSON.parse(r.stdout.trim().split('\n').pop() || '{}') as { state: string; reason: string | null; restarted: boolean }), all: r.all, status: r.status };
  };
  return { T, home, remote, bin, proj, claudePlugins, oldData, newData, data, build, read, forget, run, ok, shim, copy, cache, boardCopy, onTheNewBoard, nothingDangles, update };
}

describe('the merged release', { skip }, () => {
  test('a Mac with only Codex: its daemon’s old updater gets over, then `keel update` finds nothing to do; no claude', { timeout: 900_000 }, () => {
    const m = oldMac('codex');
    releaseWorkingTree(m.remote);
    m.ok(m.shim('keel-board'), ['update', '--auto']);
    const state = json(join(m.data(), 'update-state.json'));
    assert.deepEqual([state.state, state.from, state.to, state.reason], ['ok', OLD_BOARD, NEW, null]);
    m.onTheNewBoard('after the old updater');
    assert.match(m.read('launchctl-calls'), /^kickstart -k /m);
    m.forget();
    const u = m.update();
    assert.deepEqual([u.state, u.restarted, u.reason], ['current', false, null], u.all);
    assert.doesNotMatch(m.read('launchctl-calls'), /kickstart|bootout|bootstrap/);
    m.onTheNewBoard('after keel update');
    assert.ok(!existsSync(join(m.home, '.claude')), 'nothing of Claude Code written');
    assert.equal(m.read('must-not-run'), '', 'no claude, no window');
  });

  test('keel’s new copy can’t be made: the old daemon stays on its build, nothing dangles, the next good run gets over', { timeout: 900_000 }, () => {
    const m = oldMac('claude');
    releaseWorkingTree(m.remote);
    // Other dependencies than the copy before: they have to be installed, and that fails.
    const lock = join(m.remote, 'plugins/keel/scripts/package-lock.json');
    writeFileSync(lock, `${readFileSync(lock, 'utf8')}\n`);
    execFileSync('git', ['commit', '-qam', 'lock'], { cwd: m.remote, env: { ...process.env, ...GIT_ID } });
    writeFileSync(join(m.home, 'fail-deps'), '');
    const failed = m.run(m.shim('keel-board'), ['update', '--auto']);
    const state = json(join(m.data(), 'update-state.json'));
    assert.equal(readlinkSync(join(m.home, '.keel/plugins/keel/code/current')), '2.53.3', failed.all);
    assert.equal(readlinkSync(join(m.home, '.keel/plugins/keel-board/code/current')), OLD_BOARD, failed.all);
    assert.equal(m.build().version, OLD_BOARD, failed.all);
    assert.ok(existsSync(join(m.home, 'job-loaded')), 'the old daemon keeps running');
    m.nothingDangles();
    // Claude Code's install moved, so the old updater calls its run ok. It is tried again: the old daemon's
    // hourly release check asks this, and runs the update while something is "available".
    assert.deepEqual([state.state, state.from, state.to], ['ok', OLD_BOARD, OLD_BOARD]);
    const check = m.run(m.shim('keel'), ['update', '--check', '--json', '--auto']);
    assert.equal(JSON.parse(check.stdout.trim().split('\n').pop() ?? '{}').state, 'available', check.all);

    rmSync(join(m.home, 'fail-deps'));
    const again = m.run(m.shim('keel-board'), ['update', '--auto']);
    assert.equal(again.status, 0, again.all);
    m.onTheNewBoard(again.all);
  });

  test('the release as a person types it, the job stopped and disabled', { timeout: 900_000 }, () => {
    const m = oldMac('claude');
    writeFileSync(join(m.oldData, 'checkpoints.json'), '{"c":1}');
    const oldConfig = join(m.home, '.keel/plugins/keel-board/config');
    mkdirSync(oldConfig, { recursive: true });
    writeFileSync(join(oldConfig, 'board-settings.json'), '{"a":1}');
    const loaded = () => existsSync(join(m.home, 'job-loaded'));

    m.ok(m.shim('keel-board'), ['stop']);
    m.ok(join(m.bin, 'launchctl'), ['disable', `gui/${process.getuid!()}/com.keel.board`]);
    assert.ok(!loaded());
    releaseWorkingTree(m.remote);
    m.forget();

    // The OLD keel's `keel update`: keel's new copy and the shims; the board is left alone.
    const first = m.ok(m.shim('keel'), ['update']);
    assert.ok(!loaded(), first.all);
    assert.doesNotMatch(m.read('launchctl-calls'), /^(bootstrap|enable|kickstart)/m, first.all);
    assert.equal(m.build().version, OLD_BOARD, 'the board is not built by the old update');
    assert.equal(readlinkSync(join(m.home, '.keel/plugins/keel/code/current')), NEW, first.all);
    assert.equal(readlinkSync(join(m.home, '.keel/plugins/keel-board/code/current')), '../../keel/code/current/board', first.all);

    m.ok(m.shim('keel'), ['setup', 'claude-settings', '--yes']);
    const excluded = json(join(m.home, '.claude/settings.json')).sandbox.excludedCommands as string[];
    for (const c of ['keel board', 'keel board *', 'keel-board', 'keel-board *']) assert.ok(excluded.includes(c), `${c} in ${excluded}`);
    assert.ok(!loaded());

    // No `launchctl enable` of the person's own: the start enables the job it loads.
    const start = m.ok(m.shim('keel'), ['board', 'start']);
    assert.ok(loaded(), start.all);
    assert.ok(!existsSync(join(m.home, 'job-disabled')));
    m.onTheNewBoard(start.all);
    // The data and config folders are keel's now, with links where they were.
    for (const [old, now] of [[m.oldData, m.newData], [oldConfig, join(m.home, '.keel/plugins/keel/config/board')]]) {
      assert.ok(lstatSync(old).isSymbolicLink(), `${old}\n${start.all}`);
      assert.equal(realpathSync(old), realpathSync(now));
    }
    assert.equal(readFileSync(join(m.newData, 'checkpoints.json'), 'utf8'), '{"c":1}');
    assert.equal(readFileSync(join(m.home, '.keel/plugins/keel/config/board/board-settings.json'), 'utf8'), '{"a":1}');
    assert.match(readFileSync(join(m.home, 'Library/LaunchAgents/com.keel.board.plist'), 'utf8'), new RegExp(`<string>${m.newData}/daemon/dist/daemon.js</string>`));
    assert.ok(existsSync(join(m.newData, 'web/.next/BUILD_ID')), 'the board is built');

    const doctor = m.run(m.shim('keel'), ['doctor', '--json']);
    const checks = (JSON.parse(doctor.stdout) as { checks: { id: string; ok: boolean; level: string; message: string; fix: string | null }[] }).checks;
    const bad = checks.filter((c) => !c.ok && c.level !== 'info');
    // The one error is this fake Mac's: keel-linear without its token.
    assert.deepEqual(bad.filter((c) => c.level === 'error').map((c) => c.id), ['config:LINEAR_API_KEY'], JSON.stringify(bad));
    assert.deepEqual(bad.filter((c) => /board|sandbox|^keel:|^plugin/.test(c.id)), []);
    assert.equal(m.read('must-not-run'), '', 'no window');
  });

  test('a shared list that still has keel-board@keel: sync reports no problem, its install goes off, keel-messaging stays on', { timeout: 900_000 }, () => {
    const m = oldMac('claude');
    // The first list `keel project add` gave it has keel-board@keel; keel-messaging added to it.
    m.ok(m.shim('keel'), ['project', 'plugins', 'add', 'keel-messaging@keel']);
    m.ok(m.shim('keel'), ['setup', 'sync']);
    const entry = () => Object.values(json(join(m.home, '.keel/config/projects.json')).projects)[0] as { settings: { keelPlugins: string[] }; keelPluginsApplied: string[] };
    const enabled = () => json(join(m.proj, '.claude/settings.local.json')).enabledPlugins as Record<string, boolean>;
    assert.ok(entry().settings.keelPlugins.includes('keel-board@keel') && entry().keelPluginsApplied.includes('keel-messaging@keel'));
    assert.equal(enabled()['keel-board@keel'], true);

    releaseWorkingTree(m.remote);
    m.ok(m.shim('keel-board'), ['update', '--auto']);
    m.onTheNewBoard('after the update');
    const sync = m.ok(m.shim('keel'), ['setup', 'sync']);
    const status = m.ok(m.shim('keel'), ['setup', 'sync', '--status', '--json']);
    assert.doesNotMatch(sync.all, /not applied|conflict|failed|needs keel-board/i);
    const report = JSON.parse(status.stdout.trim().split('\n').pop() ?? '{}') as { state: string; projects: { applied: boolean; plugins: { key: string; claude: { state: string } }[] }[] };
    assert.deepEqual([report.state, report.projects[0].applied], ['ok', true]);
    assert.deepEqual(
      report.projects[0].plugins.map((p) => [p.key, p.claude.state]).sort(),
      [['keel-linear@keel', 'ok'], ['keel-messaging@keel', 'ok'], ['keel@keel', 'ok']],
    );
    assert.equal(enabled()['keel-board@keel'], false, 'its Claude Code install is switched off');
    assert.equal(enabled()['keel-messaging@keel'], true);
    assert.equal(enabled()['keel@keel'], true);
    assert.ok(entry().settings.keelPlugins.includes('keel-board@keel'), 'the shared list keeps it for the other Mac');
    assert.ok(entry().keelPluginsApplied.includes('keel-messaging@keel'));
    const doctor = m.run(m.shim('keel'), ['doctor', '--json']);
    const checks = (JSON.parse(doctor.stdout) as { checks: { id: string; ok: boolean; level: string; message: string }[] }).checks;
    assert.deepEqual(checks.filter((c) => !c.ok && c.level !== 'info' && /^plugins/.test(c.id)), []);
  });
});
