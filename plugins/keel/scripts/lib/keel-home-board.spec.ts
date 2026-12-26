// keel-board's data and config folders into keel's (docs/keel-board-merge-plan.md, decision 4):
// each swapped with a link in one step, nothing lost at any point, and code from before still
// reaches the same files. Every test has its own HOME.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardDataDir, boardFiles, configFile, isNormalBoardData } from './keel-home.mjs';
import { boardProcesses, moveBoard, moveShared, perlSwap, status } from './keel-home-move.mjs';

const LIB = dirname(fileURLToPath(import.meta.url));
const MAC = '.claude/plugins/data/keel-board/mac';
const WAS_DATA = '.keel/plugins/keel-board/data';
const WAS_CONFIG = '.keel/plugins/keel-board/config';
const DATA = '.keel/plugins/keel/data/board';
const CONFIG = '.keel/plugins/keel/config/board';
const MARK = '.keel-board-folder';
/** The last commit before the board's folders moved: the "old Keel" of these tests. */
const OLD_KEEL = '53e00fd';

const tempHome = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'keel-board-move-')));
const put = (file: string, text = 'x'): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const read = (file: string): string => readFileSync(file, 'utf8');
const kind = (p: string): 'link' | 'dir' | 'file' | null => {
  try {
    const s = lstatSync(p);
    return s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'dir' : 'file';
  } catch {
    return null;
  }
};
const move = (h: string, opts: Parameters<typeof moveBoard>[1] = {}) => moveBoard(h, { env: {}, ...opts });
/** Every path under a folder with its kind, links not followed. */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      out.push(`${p}:${e.isSymbolicLink() ? `L ${readlinkSync(p)}` : e.isDirectory() ? 'D' : 'F'}`);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out.sort();
}

/** The files of the code from before, or null where the history does not have them. */
const oldCode = ((): string | null => {
  const dir = mkdtempSync(join(tmpdir(), 'keel-old-code-'));
  for (const [name, path] of [
    ['keel-home.sh', 'scripts/keel-home.sh'],
    ['keel-home.mjs', 'src/lib/keel-home.mjs'],
    ['keel-home-move.mjs', 'src/lib/keel-home-move.mjs'],
  ]) {
    const r = spawnSync('git', ['-C', LIB, 'show', `${OLD_KEEL}:plugins/keel-board/${path}`], { encoding: 'utf8' });
    if (r.status !== 0) return null;
    writeFileSync(join(dir, name), r.stdout);
  }
  return dir;
})();

/** A Mac from before ~/.keel. */
function firstMac(): string {
  const h = tempHome();
  put(join(h, '.config/keel/keel.env'), 'KEEL_PROJECT_ROOT_PATH=~/w\n');
  put(join(h, '.config/keel/gcs.env'), 'GCS_BUCKET=b\n');
  put(join(h, MAC, '.env'), 'DB_PROVIDER=firestore\n');
  put(join(h, MAC, 'board-settings.json'), '{"a":1}');
  put(join(h, MAC, 'device.json'), '{"deviceId":"d"}');
  put(join(h, MAC, 'outbox/1.json'), '{}');
  put(join(h, MAC, 'events.jsonl'), '{"n":0}\n');
  put(join(h, MAC, 'master/p-1/session.json'), '{}');
  return h;
}

/** A Mac as keel 2.20 to 2.53 left it, made by that code's own move. */
function keel220Mac(): string {
  const h = firstMac();
  for (const what of ['shared', 'board']) {
    execFileSync(process.execPath, [join(oldCode!, 'keel-home-move.mjs'), what], { env: { PATH: process.env.PATH, HOME: h } });
  }
  assert.equal(kind(join(h, WAS_DATA)), 'dir');
  assert.equal(kind(join(h, MAC)), 'link');
  return h;
}
const needsOld = { skip: oldCode ? false : `commit ${OLD_KEEL} is not in this clone` };

/** The files are there, by whatever path the code in use now gives. */
function reads(h: string, env: Record<string, string> = {}): string {
  const data = boardDataDir({ HOME: h, ...env });
  const f = boardFiles(data, { HOME: h });
  assert.equal(read(f.env), 'DB_PROVIDER=firestore\n', f.env);
  assert.equal(read(f.settings), '{"a":1}', f.settings);
  assert.equal(read(f.device), '{"deviceId":"d"}', f.device);
  assert.ok(existsSync(join(f.master, 'p-1/session.json')), f.master);
  assert.ok(existsSync(join(data, 'outbox/1.json')), data);
  assert.equal(read(configFile('gcs', { HOME: h })), 'GCS_BUCKET=b\n');
  // The shell says the same.
  const sh = execFileSync('/bin/bash', ['-c', `. "${LIB}/keel-home.sh"; d="$(kh_board_data)"; echo "$d"
for p in env settings device master; do kh_board_file "$d" $p; echo; done; kh_config_file gcs; echo`], { env: { PATH: process.env.PATH, HOME: h, ...env }, encoding: 'utf8' });
  assert.deepEqual(sh.trimEnd().split('\n'), [data, f.env, f.settings, f.device, f.master, configFile('gcs', { HOME: h })]);
  return data;
}

/** Both folders in their new places, every old path a link to them, and nothing left over. */
function finished(h: string): void {
  assert.equal(kind(join(h, DATA)), 'dir');
  assert.equal(kind(join(h, CONFIG)), 'dir');
  for (const p of [WAS_DATA, MAC]) {
    assert.equal(kind(join(h, p)), 'link', p);
    assert.equal(realpathSync(join(h, p)), join(h, DATA), p);
  }
  assert.equal(realpathSync(join(h, WAS_CONFIG)), join(h, CONFIG));
  assert.ok(existsSync(join(h, DATA, MARK)));
  assert.equal(reads(h), join(h, DATA));
  assert.deepEqual(move(h).lines, []);
}

test('two moves on: a Mac keel 2.20 moved goes on into keel\'s folders, and every old path still works', needsOld, () => {
  const h = keel220Mac();
  reads(h);
  assert.equal(boardDataDir({ HOME: h }), join(h, WAS_DATA), 'the old place until the move');
  const r = move(h);
  assert.equal(r.error, null);
  assert.deepEqual(r.lines, [`moved ${join(h, WAS_DATA)} -> ${join(h, DATA)}`, `moved ${join(h, WAS_CONFIG)} -> ${join(h, CONFIG)}`]);
  finished(h);
  const s = status(h);
  assert.deepEqual(Object.values(s.folders).map((f) => f.state), ['new', 'none', 'new', 'new']); // no time logs here
  assert.deepEqual(s.files, []);
});

test('straight from the folder before ~/.keel', () => {
  const h = firstMac();
  moveShared(h, {});
  assert.equal(move(h).error, null);
  finished(h);
});

test('the code from before reads and writes the same files after the move, and moves nothing', needsOld, () => {
  for (const make of [keel220Mac, firstMac]) {
    const h = make();
    put(join(h, boardDataDirBefore(h), 'dev-mode.json').replace(`${h}/${h}`, h), '{"root":"/r"}');
    moveShared(h, {});
    assert.equal(move(h).error, null);
    const env = { PATH: process.env.PATH, HOME: h };
    const old = (script: string, extra: Record<string, string> = {}): string =>
      execFileSync('/bin/bash', ['-c', `. "${oldCode}/keel-home.sh"; ${script}`], { env: { ...env, ...extra }, encoding: 'utf8' });
    // Its data folder is its own old path, also when a newer process exported the new one.
    for (const extra of [{}, { KEEL_BOARD_DATA: join(h, DATA) }] as Record<string, string>[]) {
      assert.equal(old('kh_board_data', extra), join(h, WAS_DATA));
    }
    assert.equal(spawnSync('/bin/bash', ['-c', `. "${oldCode}/keel-home.sh"; kh_is_normal_board_data "$1"`, 'x', join(h, DATA)], { env }).status, 0);
    const d = old('kh_board_data');
    assert.equal(read(old(`kh_board_file "${d}" env`)), 'DB_PROVIDER=firestore\n');
    assert.equal(read(old(`kh_board_file "${d}" settings`)), '{"a":1}');
    assert.equal(read(old(`kh_board_file "${d}" device`)), '{"deviceId":"d"}');
    assert.ok(existsSync(join(old(`kh_board_file "${d}" master`), 'p-1/session.json')));
    assert.equal(read(old('kh_config_file gcs')), 'GCS_BUCKET=b\n');
    assert.equal(read(join(d, 'dev-mode.json')), '{"root":"/r"}', 'an installed copy still finds the dev marker');
    // It writes: the new code sees it.
    old(`echo '{"n":1}' >>"${d}/events.jsonl"; echo 'X=1' >>"$(kh_board_file "${d}" env)"; mkdir -p "${d}/notify-state"`);
    assert.equal(read(join(h, DATA, 'events.jsonl')), '{"n":0}\n{"n":1}\n');
    assert.equal(read(join(h, CONFIG, '.env')), 'DB_PROVIDER=firestore\nX=1\n');
    assert.ok(existsSync(join(h, DATA, 'notify-state')));
    // Its node lookups, and its own move at its next bootstrap: nothing to do, nothing changed.
    const oldHome = execFileSync(process.execPath, ['--input-type=module', '-e', `import * as k from '${oldCode}/keel-home.mjs';
const d = k.boardDataDir({ HOME: process.env.HOME }, process.env.HOME); console.log(JSON.stringify([d, k.boardFiles(d, { HOME: process.env.HOME })]))`], { env, encoding: 'utf8' });
    const [nd, files] = JSON.parse(oldHome) as [string, { env: string; settings: string }];
    assert.equal(nd, join(h, WAS_DATA));
    assert.equal(read(files.settings), '{"a":1}');
    const before = tree(join(h, '.keel'));
    const mover = (what: string) => spawnSync(process.execPath, [join(oldCode!, 'keel-home-move.mjs'), what], { env, encoding: 'utf8' });
    assert.equal(mover('board-needed').status, 1);
    for (const what of ['board', 'shared']) assert.equal(mover(what).stdout, '');
    assert.deepEqual(tree(join(h, '.keel')), before);
  }
});

/** The data folder, from home, of a Mac not moved yet. */
function boardDataDirBefore(h: string): string {
  return boardDataDir({ HOME: h }).slice(h.length + 1);
}

test('a writer looping on the old paths through the move loses no line and never fails', async () => {
  // Two writers by the OLD paths: a tight one, and a hook's way (make the folder, then append). The
  // move is a few milliseconds of the loop, so several goes.
  const script = `d="$HOME/$1"; i=0
while [ ! -e "$HOME/stop" ]; do i=$((i+1))
  echo "$i" >>"$d/events.jsonl" || echo "$i" >>"$HOME/failed"
  if [ $((i % 5)) = 0 ]; then { mkdir -p "$d/notify-state" && echo "$i" >>"$d/notify-state/log"; } || echo "hook $i" >>"$HOME/failed"; fi
  echo "$i" >>"$HOME/written"
done`;
  for (let round = 0; round < 6; round++) {
    const h = firstMac();
    moveShared(h, {});
    const old = round % 2 || !oldCode ? MAC : WAS_DATA;
    if (old === WAS_DATA) {
      // As keel 2.20 left it, without the history: the folder there, the one before ~/.keel its link.
      mkdirSync(dirname(join(h, WAS_DATA)), { recursive: true });
      renameSync(join(h, MAC), join(h, WAS_DATA));
      symlinkSync(join(h, WAS_DATA), join(h, MAC));
    }
    const p = spawn('/bin/bash', ['-c', script, 'x', old], { env: { PATH: process.env.PATH, HOME: h }, stdio: 'ignore' });
    const done = new Promise((r) => p.on('close', r));
    const lines = (): number => (existsSync(join(h, 'written')) ? read(join(h, 'written')).split('\n').length : 0);
    const reach = async (n: number) => {
      while (lines() < n) await new Promise((r) => setTimeout(r, 1));
    };
    await reach(100);
    assert.equal(move(h).error, null);
    await reach(lines() + 100);
    writeFileSync(join(h, 'stop'), '');
    await done;
    assert.equal(existsSync(join(h, 'failed')) ? read(join(h, 'failed')) : '', '', 'a write failed');
    const written = read(join(h, 'written')).trim().split('\n');
    const got = new Set(read(join(h, old, 'events.jsonl')).split('\n'));
    assert.deepEqual(written.filter((n) => !got.has(n)), []);
    assert.equal(realpathSync(join(h, old)), join(h, DATA));
  }
});

test('a crash at each point of the move: the files stay readable, and the next run finishes', needsOld, () => {
  // The move in its own process, killed at one of the two swaps, before or after it.
  const crash = (h: string, at: number, after: boolean): void => {
    const code = `import { moveBoard, perlSwap } from '${join(LIB, 'keel-home-move.mjs')}';
let n = 0;
moveBoard(process.env.HOME, { env: {}, swap: (a, b) => {
  if (++n !== ${at}) return perlSwap(a, b);
  if (${after}) perlSwap(a, b);
  process.kill(process.pid, 'SIGKILL');
  return false;
} });`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { PATH: process.env.PATH, HOME: h }, encoding: 'utf8' });
    assert.equal(r.signal, 'SIGKILL', r.stderr);
  };
  for (const make of [keel220Mac, firstMac]) {
    for (const [at, after] of [[1, false], [1, true], [2, false], [2, true]] as const) {
      const h = make();
      moveShared(h, {});
      // From before ~/.keel there is no config folder of the board's own: one swap only.
      if (make === firstMac && at === 2) continue;
      crash(h, at, after);
      reads(h);
      const r = move(h);
      assert.equal(r.error, null, `${make.name} ${at} ${after}: ${r.error}`);
      finished(h);
    }
  }
});

test('the links a crash after the swaps left out are made by the next run', () => {
  const h = firstMac();
  moveShared(h, {});
  move(h);
  unlinkSync(join(h, WAS_DATA));
  unlinkSync(join(h, WAS_CONFIG));
  assert.equal(move(h).error, null);
  finished(h);
});

test('a swap that fails (another file system, no perl): everything as it was', needsOld, () => {
  assert.equal(perlSwap(join(tempHome(), 'none'), join(tempHome(), 'none either')), false);
  for (const make of [keel220Mac, firstMac]) {
    const h = make();
    moveShared(h, {});
    const all = () => [join(h, '.claude'), join(h, '.keel', 'plugins', 'keel-board')].flatMap((d) => (existsSync(d) ? tree(d) : []));
    const before = all();
    const where = reads(h);
    const r = move(h, { swap: () => false });
    assert.equal(r.ok, false);
    assert.match(r.error!, /could not swap .* stays in use/);
    assert.equal(kind(join(h, DATA)), null);
    // From before ~/.keel the settings had gone out first: they are back.
    assert.equal(existsSync(join(h, CONFIG, '.env')), false);
    assert.deepEqual(all(), before);
    assert.equal(reads(h), where);
  }
});

test('one folder moved and the other not: everything works, and a later run finishes', needsOld, () => {
  for (const stuck of [WAS_DATA, WAS_CONFIG]) {
    const h = keel220Mac();
    const r = move(h, { swap: (from, to) => from !== join(h, stuck) && perlSwap(from, to) });
    assert.equal(r.ok, false);
    assert.equal(r.lines.length, 1, 'the other one moved');
    assert.equal(kind(join(h, stuck)), 'dir');
    assert.equal(reads(h), join(h, stuck === WAS_DATA ? WAS_DATA : DATA));
    assert.equal(move(h).error, null);
    finished(h);
  }
});

test('something made a folder at the new place before the move: the old one stays in use, nothing is merged', needsOld, () => {
  const h = keel220Mac();
  put(join(h, DATA, 'daemon.log'), 'stray\n');
  assert.equal(reads(h), join(h, WAS_DATA));
  const r = move(h);
  assert.equal(r.error, null);
  assert.match(r.lines[0], new RegExp(`two keel-board folders: ${h}/${WAS_DATA} is in use, ${h}/${DATA} is not`));
  assert.equal(kind(join(h, WAS_DATA)), 'dir');
  assert.deepEqual(readdirSync(join(h, DATA)), ['daemon.log']);
  assert.equal(reads(h), join(h, WAS_DATA));
  // The config folder is on its own: it moved.
  assert.equal(kind(join(h, WAS_CONFIG)), 'link');
  const s = status(h).folders.board;
  assert.deepEqual([s.state, s.old, s.now], ['both', join(h, DATA), join(h, WAS_DATA)]);
  // Moved aside, as the line says: the next run finishes.
  rmSync(join(h, DATA), { recursive: true });
  move(h);
  finished(h);
});

test('a real folder again at the old place after the move: the moved one stays in use', () => {
  const h = firstMac();
  moveShared(h, {});
  move(h);
  unlinkSync(join(h, WAS_DATA));
  put(join(h, WAS_DATA, 'events.jsonl'), 'stray\n');
  assert.equal(reads(h), join(h, DATA));
  const r = move(h);
  assert.match(r.lines[0], new RegExp(`${h}/${DATA} is in use, ${h}/${WAS_DATA} is not`));
  assert.deepEqual(readdirSync(join(h, WAS_DATA)), ['events.jsonl']);
  assert.equal(read(join(h, WAS_DATA, 'events.jsonl')), 'stray\n');
  assert.equal(status(h).folders.board.state, 'both');
});

test('a new Mac: the new places at once, and nothing at the old ones', () => {
  const h = tempHome();
  assert.equal(boardDataDir({ HOME: h }), join(h, DATA));
  const f = boardFiles(join(h, DATA), { HOME: h });
  assert.equal(f.env, join(h, CONFIG, '.env'));
  assert.equal(configFile('gcs', { HOME: h }), join(h, CONFIG, 'gcs.env'));
  assert.deepEqual(move(h).lines, []);
  // As bootstrap.sh does: it makes the folder, the run marks it.
  mkdirSync(join(h, DATA), { recursive: true });
  put(f.env, 'A=1\n');
  assert.deepEqual(move(h).lines, []);
  assert.ok(existsSync(join(h, DATA, MARK)));
  assert.ok(existsSync(join(h, CONFIG, MARK)));
  assert.equal(existsSync(join(h, '.keel/plugins/keel-board')), false);
  assert.equal(existsSync(join(h, '.claude')), false);
});

test('try mode and another data folder: nothing moves', () => {
  const h = firstMac();
  const before = tree(h);
  for (const env of [{ KEEL_TRY: '1' }, { KEEL_BOARD_DATA: join(h, 'elsewhere') }] as Record<string, string>[]) {
    assert.deepEqual(move(h, { env }).lines, []);
    assert.deepEqual(tree(h), before);
  }
  // The normal folder by its old path is no other folder.
  assert.equal(move(h, { env: { KEEL_BOARD_DATA: join(h, MAC) } }).error, null);
  assert.equal(kind(join(h, DATA)), 'dir');
});

test('"is this the normal folder": every spelling of it, in shell and node, before, between and after', needsOld, () => {
  const sh = (h: string, dir: string): boolean =>
    spawnSync('/bin/bash', ['-c', `. "${LIB}/keel-home.sh"; kh_is_normal_board_data "$1"`, 'x', dir], { env: { PATH: process.env.PATH, HOME: h }, cwd: h }).status === 0;
  const states: [string, () => string][] = [
    ['before ~/.keel', firstMac],
    ['keel 2.20', keel220Mac],
    ['moved', () => {
      const h = keel220Mac();
      move(h);
      return h;
    }],
  ];
  for (const [state, make] of states) {
    const h = make();
    const inUse = boardDataDir({ HOME: h });
    symlinkSync(inUse, join(h, 'a-link'));
    symlinkSync(h, join(h, 'home-link'));
    mkdirSync(join(h, '.claude/plugins/data/keel-board/try'), { recursive: true });
    mkdirSync(join(h, 'other'), { recursive: true });
    const normal = [
      inUse, `${inUse}/`, join(h, DATA), join(h, WAS_DATA), join(h, MAC), join(h, 'a-link'),
      join(h, 'home-link', inUse.slice(h.length + 1)), `${inUse}/../${inUse.split('/').pop()}`,
    ];
    // On a file system that ignores case, another spelling is the same folder.
    const upper = join(h, inUse.slice(h.length + 1).replace('plugins', 'PLUGINS'));
    if (existsSync(upper)) normal.push(upper);
    for (const d of normal) {
      assert.equal(isNormalBoardData(d, h), true, `${state}: ${d}`);
      assert.equal(sh(h, d), true, `${state}: sh ${d}`);
      // So try mode can never be pointed at it.
      assert.equal(boardDataDir({ HOME: h, KEEL_BOARD_DATA: d }), inUse, `${state}: ${d}`);
    }
    for (const d of [join(h, '.claude/plugins/data/keel-board/try'), join(h, 'other'), join(h, 'nothing'), join(inUse, 'outbox'), dirname(inUse), h]) {
      assert.equal(isNormalBoardData(d, h), false, `${state}: ${d}`);
      assert.equal(sh(h, d), false, `${state}: sh ${d}`);
    }
    // In ~/.keel it is split through a link too, like the folder itself.
    if (state !== 'before ~/.keel') assert.deepEqual(boardFiles(join(h, 'a-link'), { HOME: h }), boardFiles(inUse, { HOME: h }), state);
  }
});

test('not while the daemon or board runs: their processes, a loaded job, another bootstrap, no answer', async () => {
  const h = firstMac();
  moveShared(h, {});
  const data = join(h, MAC);
  const before = tree(data);
  const stays = (why: RegExp, opts: Parameters<typeof moveBoard>[1] = {}): void => {
    const r = move(h, opts);
    assert.match(r.lines.join('\n'), why);
    assert.equal(r.ok, true);
    assert.equal(kind(data), 'dir');
    assert.equal(kind(join(h, DATA)), null);
  };
  // A node process with its folder in there (the board), and one that only has a file open (the daemon's log).
  for (const [cwd, code] of [
    [data, 'process.stdout.write("up"); setInterval(() => {}, 1000)'],
    [h, `require('fs').openSync(${JSON.stringify(join(data, 'daemon.err.log'))}, 'a'); process.stdout.write("up"); setInterval(() => {}, 1000)`],
  ] as const) {
    const p = spawn(process.execPath, ['-e', code], { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((r) => p.stdout!.once('data', r));
    try {
      assert.deepEqual(boardProcesses([data]), [p.pid]);
      stays(new RegExp(`the daemon or board is running \\(pid ${p.pid}\\)`));
    } finally {
      p.kill('SIGKILL');
      await new Promise((r) => p.on('close', r));
    }
  }
  rmSync(join(data, 'daemon.err.log'));
  assert.deepEqual(tree(data), before);
  stays(/the daemon is loaded/, { env: { KEEL_BOARD_JOB_LOADED: '1' } });
  put(join(data, 'bootstrap.lock/pid'), String(process.ppid));
  stays(/keel board is being set up/);
  // Its own bootstrap holds the lock: no reason to wait.
  const stubs = join(h, 'stubs');
  put(join(stubs, 'lsof'), '#!/bin/sh\nexit 2\n');
  chmodSync(join(stubs, 'lsof'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${stubs}:${path}`;
  try {
    stays(/lsof could not say/, { env: { KEEL_BOARD_LOCK_PID: String(process.ppid) } });
  } finally {
    process.env.PATH = path;
  }
  // This process's own open file does not count (the daemon moving at its own start).
  const own = (await import('node:fs')).openSync(join(data, 'daemon.log'), 'a');
  try {
    assert.equal(move(h, { env: { KEEL_BOARD_LOCK_PID: String(process.ppid) } }).error, null);
    assert.equal(kind(join(h, DATA)), 'dir');
    assert.equal(statSync(join(h, DATA, 'daemon.log')).isFile(), true);
  } finally {
    (await import('node:fs')).closeSync(own);
  }
});
