// keel-home-move.mjs — moves Keel's files on this Mac into ~/.keel, once
// (docs/keel-home-plan.md; the folders: keel-home.mjs).
//
//   node keel-home-move.mjs shared   config/ and time/   (keel setup apply | shims, the SessionStart hook)
//   node keel-home-move.mjs board    keel-board's folders (its bootstrap.sh; the daemon at its start)
//   node keel-home-move.mjs status   what is where, as JSON; changes nothing (keel doctor)
//
// `shared` and `board` print what they did, one line each, and nothing when
// there was nothing to do. Exit 1: something could not be moved, and it is as it
// was before (the code then keeps using the old folder).
//
// How config/ and time/ move: one rename, then a symlink at the old path, so
// sessions already open, older copies of the plugins and old shims keep reading
// and writing the same files. Nothing is copied or deleted. Both folders there
// as real ones: neither is touched (the doctor names them).
//
// keel-board's data and config folders (plugins/keel-board/{data,config} into
// plugins/keel/{data,config}/board) move in one step each: a link to itself is
// made at the new path, then swapped with the folder (renameatx_np, RENAME_SWAP),
// so the old path is never missing, not even for a moment. No swap (another file
// system, no perl): nothing changes. Each folder on its own; only while neither
// the daemon nor the board runs. The mark BOARD_MARK goes into the folder first
// (keel-home.mjs pickBoard: a new folder without it never wins over an old one).
//
// The files that leave a moved folder (a plugin's <ns>.env; keel-board's .env,
// board-settings.json, device.json and master/) leave a symlink too. Older code
// that saves such a file by writing a new one over it turns the link back into a
// file: each run puts that right. The newer of the two is kept as the file, the
// other one beside it as <name>.before-<time>.
//
// The same file is in plugins/keel/scripts/lib/ and plugins/keel/board/src/lib/:
// change both (keel-home.spec.ts compares them).
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  BOARD_MARK,
  boardConfigDir,
  boardFiles,
  boardHome,
  configDir,
  isNormalBoardData,
  keelHome,
  namespacePlugin,
  normalBoardData,
  oldFolders,
  pluginConfigDir,
  pluginDir,
  sameFile,
} from './keel-home.mjs';

/** 'dir' | 'file' | 'link' | null (nothing there). Never follows a link. @param {string} p */
function kind(p) {
  try {
    const s = lstatSync(p);
    return s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'dir' : 'file';
  } catch {
    return null;
  }
}
/** @param {string} dir */
const ensureDir = (dir) => mkdirSync(dir, { recursive: true, mode: 0o700 });

/**
 * What a hook wrote at the old path between the rename and the link (it makes
 * the folder again when it is missing), put into the moved folder: a new file is
 * moved, lines of a .jsonl are added to the one there, and any other file that is
 * already there is kept beside it as <name>.before-<time>.
 * @param {string} from @param {string} to
 */
export function mergeStray(from, to, stamp = Date.now()) {
  for (const name of readdirSync(from)) {
    const a = join(from, name);
    const b = join(to, name);
    if (kind(b) === null) renameSync(a, b);
    else if (kind(a) === 'dir' && kind(b) === 'dir') mergeStray(a, b, stamp);
    else if (kind(a) === 'file' && name.endsWith('.jsonl')) {
      appendFileSync(b, readFileSync(a));
      unlinkSync(a);
    } else renameSync(a, `${b}.before-${stamp}`);
  }
  rmdirSync(from);
}

/** A symlink at `at` pointing to `to`; a folder or file made there meanwhile is merged first. @param {string} at @param {string} to */
function linkTo(at, to) {
  for (let i = 0; ; i++) {
    try {
      symlinkSync(to, at);
      return;
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'EEXIST' || i >= 20) throw e;
      if (kind(at) === 'dir') mergeStray(at, to);
      else throw e;
    }
  }
}

/**
 * Move one folder and leave the link; `undo` gets how to take it back.
 * @param {string} from @param {string} to @param {(() => void)[]} undo
 * @returns {'moved' | 'none' | 'both'}
 */
export function moveFolder(from, to, undo) {
  if (kind(from) !== 'dir') return 'none';
  if (kind(to) !== null) return 'both';
  ensureDir(dirname(to));
  renameSync(from, to);
  undo.push(() => {
    if (kind(from) === 'link') unlinkSync(from);
    else if (kind(from) === 'dir') mergeStray(from, to);
    renameSync(to, from);
  });
  linkTo(from, to);
  return 'moved';
}

/**
 * A file or folder that has its own place outside the moved folder: at `at`
 * (inside it) a link, the real one at `to`. Moves it there the first time, and
 * puts a link that became a file again right.
 * @param {string} at @param {string} to @param {(() => void)[]} undo
 * @returns {string | null} what it did
 */
export function splitOut(at, to, undo, stamp = Date.now()) {
  const here = kind(at);
  if (here === 'link') return null;
  if (here === null) {
    // Nothing at the old place: a link for older code once there is something to point to.
    if (kind(to) !== null) {
      linkTo(at, to);
      undo.push(() => unlinkSync(at));
    }
    return null;
  }
  if (kind(to) === null) {
    ensureDir(dirname(to));
    renameSync(at, to);
    undo.push(() => {
      if (kind(at) === 'link') unlinkSync(at);
      renameSync(to, at);
    });
    linkTo(at, to);
    return `${at} -> ${to}`;
  }
  if (here === 'dir') {
    mergeStray(at, to, stamp);
    linkTo(at, to);
    return `${at} was a folder again: merged into ${to}`;
  }
  const newer = lstatSync(at).mtimeMs > lstatSync(to).mtimeMs;
  const aside = `${to}.before-${stamp}`;
  if (newer) {
    renameSync(to, aside);
    renameSync(at, to);
  } else renameSync(at, aside);
  linkTo(at, to);
  return `${at} was a file again (older code saved it): the newer one is ${to}, the other ${aside}`;
}

/** Every <ns>.env of the shared folder that belongs to a plugin, and its place. @param {string} home */
function pluginFiles(home) {
  const dir = join(keelHome(home), 'config');
  if (kind(dir) !== 'dir') return [];
  return ['gcs', 'linear', 'slack', 'grain'].map((ns) => ({
    at: join(dir, `${ns}.env`),
    to: join(pluginConfigDir(/** @type {string} */ (namespacePlugin(ns)), home), `${ns}.env`),
  }));
}

/** keel-board's old and new folders. @param {string} home */
function boardPlaces(home) {
  return {
    data: { old: pluginDir('keel-board', 'data', home), now: boardHome('data', home) },
    config: { old: pluginDir('keel-board', 'config', home), now: boardHome('config', home) },
    before: oldFolders(home).board, // the data folder from before ~/.keel
  };
}

/** A link to itself: what a swap that never happened leaves. @param {string} p */
function isSelfLink(p) {
  return kind(p) === 'link' && resolve(dirname(p), readlinkSync(p)) === p;
}

/** The folders that still have to be swapped to their new place. @param {string} home */
function boardSwaps(home) {
  const p = boardPlaces(home);
  const free = (/** @type {string} */ to) => kind(to) === null || isSelfLink(to);
  const data = kind(p.data.old) === 'dir' ? p.data.old : kind(p.data.old) === null && kind(p.before) === 'dir' ? p.before : null;
  return [
    ...(data && free(p.data.now) ? [{ from: data, to: p.data.now }] : []),
    ...(kind(p.config.old) === 'dir' && free(p.config.now) ? [{ from: p.config.old, to: p.config.now }] : []),
  ];
}

/** Two real folders for one thing: the one in use, and the others. Nothing moves or merges them. @param {string} home */
function boardBoth(home) {
  const p = boardPlaces(home);
  /** @param {string} used @param {string[]} places */
  const one = (used, places) => places.filter((x) => kind(x) === 'dir' && !sameFile(x, used)).map((other) => ({ used, other }));
  const data = [p.data.now, p.data.old, p.before];
  const config = [p.config.now, p.config.old];
  return [
    ...(data.filter((x) => kind(x) === 'dir').length > 1 ? one(normalBoardData(home), data) : []),
    ...(config.filter((x) => kind(x) === 'dir').length > 1 ? one(boardConfigDir(home), config) : []),
  ];
}

/** Old places older code still looks at, missing after a move: on a Mac that had one of them. @param {string} home */
function missingLinks(home) {
  const p = boardPlaces(home);
  if (kind(p.data.old) === null && kind(p.config.old) === null && kind(p.before) === null) return [];
  // Only with the data moved; a Mac whose swap failed keeps using the old places.
  if (kind(p.data.now) !== 'dir' || normalBoardData(home) !== p.data.now) return [];
  return [p.data, p.config].filter((f) => kind(f.old) === null && (kind(f.now) === 'dir' || kind(f.now) === null));
}

/** The parts of the data folder `dir` that have their own places, and those. @param {string} home @param {string} dir */
function partsIn(home, dir) {
  // Looked up without KEEL_CONFIG_DIR: this is the normal layout, whatever the caller runs with.
  const f = boardFiles(boardPlaces(home).data.now, { HOME: home });
  return [
    { at: join(dir, '.env'), to: f.env },
    { at: join(dir, 'board-settings.json'), to: f.settings },
    // The plugin's saved options (scripts/options.sh), beside .env.
    { at: join(dir, 'plugin-options.env'), to: join(dirname(f.env), 'plugin-options.env') },
    { at: join(dir, 'device.json'), to: f.device },
    { at: join(dir, 'master'), to: f.master },
  ];
}

/** keel-board's parts outside its data folder, once that is in ~/.keel. @param {string} home */
function boardParts(home) {
  const p = boardPlaces(home);
  const data = normalBoardData(home);
  return (data === p.data.now || data === p.data.old) && kind(data) === 'dir' ? partsIn(home, data) : [];
}

/** `from`'s folder is at `to` afterwards and `from` is a link to `to`, in one step: a writer of the old
 * path never sees a gap. @param {string} from @param {string} to */
export function perlSwap(from, to) {
  // renameatx_np(AT_FDCWD, from, AT_FDCWD, to, RENAME_SWAP)
  const r = spawnSync('/usr/bin/perl', ['-e', 'exit(syscall(488,-2,$ARGV[0],-2,$ARGV[1],2)==0?0:1)', from, to], { stdio: 'ignore' });
  return r.status === 0;
}

/** Move one of keel-board's folders, or leave everything as it was and throw.
 * @param {string} from @param {string} to @param {(from: string, to: string) => boolean} [swap] */
export function swapFolder(from, to, swap = perlSwap) {
  ensureDir(dirname(to));
  if (isSelfLink(to)) unlinkSync(to);
  const mark = join(from, BOARD_MARK);
  const marked = kind(mark) !== null;
  if (!marked) writeFileSync(mark, 'keel-board uses this folder: keep this file\n');
  symlinkSync(to, to);
  if (swap(from, to) && kind(from) === 'link' && kind(to) === 'dir') return;
  if (isSelfLink(to)) unlinkSync(to);
  if (!marked && kind(from) === 'dir') rmSync(mark, { force: true });
  throw new Error(`could not swap ${from} with ${to} (another file system, or no /usr/bin/perl): ${from} stays in use`);
}

/** The daemon's and the board's kind of process (node, next, npm, pocketbase) with a file open or its
 * working folder under one of `dirs`, this one aside. null: lsof could not tell. @param {string[]} dirs */
export function boardProcesses(dirs, self = process.pid) {
  const args = ['-a', '-u', String(process.getuid?.() ?? 0), '-c', 'node', '-c', 'next', '-c', 'npm', '-c', 'pocketbase', '-n', '-P', '-w', '-Fpn'];
  let r = spawnSync('lsof', args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 256 * 1024 * 1024 });
  // The daemon's PATH (launchd) has no /usr/sbin.
  if (/** @type {NodeJS.ErrnoException | undefined} */ (r.error)?.code === 'ENOENT') {
    r = spawnSync('/usr/sbin/lsof', args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 256 * 1024 * 1024 });
  }
  // 1: one of the names has no process.
  if (r.error || (r.status !== 0 && r.status !== 1)) return null;
  // lsof names real paths.
  const under = [...new Set(dirs.flatMap((d) => (kind(d) === null ? [] : [d, realpathSync(d)])))];
  /** @type {Set<number>} */
  const found = new Set();
  let pid = 0;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid !== self && under.some((d) => line.slice(1) === d || line.slice(1).startsWith(`${d}/`))) found.add(pid);
  }
  return [...found];
}

/** Why the folders can't move now, or null. @param {string} home @param {Record<string, string | undefined>} env */
function boardBusy(home, env) {
  if (env.KEEL_BOARD_JOB_LOADED === '1') return 'the daemon is loaded';
  const p = boardPlaces(home);
  const data = normalBoardData(home);
  // Another bootstrap.sh at work in the folder (KEEL_BOARD_LOCK_PID: the one calling).
  try {
    const pid = Number(readFileSync(join(data, 'bootstrap.lock', 'pid'), 'utf8'));
    if (pid > 0 && String(pid) !== env.KEEL_BOARD_LOCK_PID) {
      process.kill(pid, 0);
      return `keel board is being set up (pid ${pid})`;
    }
  } catch {
    // no lock, or its process is gone
  }
  const pids = boardProcesses([data, p.data.old, p.before].filter((d) => kind(d) === 'dir' || sameFile(d, data)));
  if (pids === null) return 'lsof could not say whether the daemon or board runs';
  return pids.length ? `the daemon or board is running (pid ${pids.join(', ')})` : null;
}

/** One move at a time on this Mac (a lock folder; one whose process is gone is taken over).
 * @template T @param {string} home @param {() => T} work @returns {T | null} null: another one is running */
function locked(home, work) {
  const lock = join(keelHome(home), '.moving');
  ensureDir(keelHome(home));
  for (let i = 0; i < 2; i++) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, 'pid'), String(process.pid));
      try {
        return work();
      } finally {
        rmSync(lock, { recursive: true, force: true });
      }
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'EEXIST' || kind(lock) !== 'dir') throw e;
      let pid = 0;
      try {
        pid = Number(readFileSync(join(lock, 'pid'), 'utf8'));
      } catch {
        // Just made, its pid not written yet, or left by a crash: old ones are taken over.
        if (Date.now() - lstatSync(lock).mtimeMs < 10_000) return null;
      }
      if (pid) {
        try {
          process.kill(pid, 0);
          return null;
        } catch (err) {
          if (/** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM') return null;
        }
      }
      rmSync(lock, { recursive: true, force: true });
    }
  }
  return null;
}

/** @typedef {{ ok: boolean, lines: string[], error: string | null }} MoveResult */

/** Run the steps of one move; a failure takes all of them back. @param {(undo: (() => void)[], say: (l: string | null) => void) => void} steps @returns {MoveResult} */
function attempt(steps) {
  /** @type {(() => void)[]} */
  const undo = [];
  /** @type {string[]} */
  const lines = [];
  try {
    steps(undo, (l) => l && lines.push(l));
    return { ok: true, lines, error: null };
  } catch (e) {
    const why = [String(/** @type {Error} */ (e)?.message ?? e)];
    for (const u of undo.reverse()) {
      try {
        u();
      } catch (err) {
        why.push(`taking it back failed too: ${/** @type {Error} */ (err)?.message ?? err}`);
      }
    }
    return { ok: false, lines: [], error: why.join('; ') };
  }
}

/** @param {string} from @param {string} to @param {'moved' | 'none' | 'both'} r */
const said = (from, to, r) => (r === 'moved' ? `moved ${from} -> ${to}` : null);

/** config/ and time/. A folder its variable points elsewhere is not this Mac's normal one: left alone.
 * @param {string} [home] @param {Record<string, string | undefined>} [env] @returns {MoveResult} */
export function moveShared(home = homedir(), env = process.env) {
  const old = oldFolders(home);
  const base = keelHome(home);
  const none = { ok: true, lines: [], error: null };
  const config = !env.KEEL_CONFIG_DIR && (kind(old.config) === 'dir' || pluginFiles(home).some((f) => kind(f.at) === 'file'));
  const time = !env.KEEL_TIME_DIR && kind(old.time) === 'dir';
  if (!config && !time) return none;
  return (
    locked(home, () => {
      const results = [];
      if (config) {
        results.push(
          attempt((undo, say) => {
            const to = join(base, 'config');
            say(said(old.config, to, moveFolder(old.config, to, undo)));
            for (const f of pluginFiles(home)) if (kind(f.at) !== null) say(splitOut(f.at, f.to, undo));
          }),
        );
      }
      if (time) results.push(attempt((undo, say) => say(said(old.time, join(base, 'time'), moveFolder(old.time, join(base, 'time'), undo)))));
      const bad = results.filter((r) => !r.ok);
      return { ok: bad.length === 0, lines: results.flatMap((r) => r.lines), error: bad.map((r) => r.error).join('; ') || null };
    }) ?? none
  );
}

/** Whether `board` has anything to do. @param {string} [home] */
export function boardNeedsMove(home = homedir()) {
  const p = boardPlaces(home);
  return (
    isSelfLink(p.data.now) ||
    isSelfLink(p.config.now) ||
    boardSwaps(home).length > 0 ||
    missingLinks(home).length > 0 ||
    boardParts(home).some((f) => kind(f.at) === 'file' || kind(f.at) === 'dir')
  );
}

/** Mark the new folders that are in use (a new Mac's: bootstrap made them). @param {string} home */
function markBoard(home) {
  const p = boardPlaces(home);
  for (const [dir, used] of [
    [p.data.now, normalBoardData(home)],
    [p.config.now, boardConfigDir(home)],
  ]) {
    if (dir === used && kind(dir) === 'dir' && kind(join(dir, BOARD_MARK)) === null) {
      writeFileSync(join(dir, BOARD_MARK), 'keel-board uses this folder: keep this file\n');
    }
  }
}

/**
 * keel-board's folders: the swaps (only while neither the daemon nor the board runs), the links older
 * code needs, and the files it saved over their links. Nothing in try mode or with another data folder.
 * @param {string} [home]
 * @param {{ env?: Record<string, string | undefined>, swap?: (from: string, to: string) => boolean, busy?: () => string | null }} [opts]
 * @returns {MoveResult}
 */
export function moveBoard(home = homedir(), opts = {}) {
  const env = opts.env ?? process.env;
  const none = { ok: true, lines: [], error: null };
  if (env.KEEL_TRY === '1' || (env.KEEL_BOARD_DATA && !isNormalBoardData(env.KEEL_BOARD_DATA, home))) return none;
  const warn = boardBoth(home).map(
    ({ used, other }) => `two keel-board folders: ${used} is in use, ${other} is not; nothing is moved or merged (look into ${other}, move it aside, then keel board restart)`,
  );
  markBoard(home);
  if (!boardNeedsMove(home)) return { ...none, lines: warn };
  return (
    locked(home, () => {
      const p = boardPlaces(home);
      /** @type {MoveResult[]} */
      const results = [];
      for (const at of [p.data.now, p.config.now]) if (isSelfLink(at)) unlinkSync(at);
      const swaps = boardSwaps(home);
      const busy = swaps.length ? (opts.busy ?? (() => boardBusy(home, env)))() : null;
      if (busy) warn.push(`not moved yet, ${busy}: keel board restart moves it (${swaps.map((s) => s.from).join(', ')})`);
      else {
        for (const { from, to } of swaps) {
          results.push(
            attempt((undo, say) => {
              // From before ~/.keel: the parts go out first. That folder reads them through their
              // links, so it works at every step, a crash included; a failure takes them back.
              if (from === p.before) for (const f of partsIn(home, from)) say(splitOut(f.at, f.to, undo));
              swapFolder(from, to, opts.swap);
              say(`moved ${from} -> ${to}`);
            }),
          );
        }
      }
      results.push(
        attempt((undo) => {
          for (const f of missingLinks(home)) {
            ensureDir(f.now);
            ensureDir(dirname(f.old));
            symlinkSync(f.now, f.old);
            undo.push(() => unlinkSync(f.old));
          }
        }),
      );
      results.push(
        attempt((undo, say) => {
          for (const f of boardParts(home)) say(splitOut(f.at, f.to, undo));
        }),
      );
      markBoard(home);
      const bad = results.filter((r) => !r.ok);
      return { ok: bad.length === 0, lines: [...warn, ...results.flatMap((r) => r.lines)], error: bad.map((r) => r.error).join('; ') || null };
    }) ?? { ok: false, lines: warn, error: 'another move is running' }
  );
}

/** What is where (the doctor). @param {string} [home] */
export function status(home = homedir()) {
  const old = oldFolders(home);
  /** @param {string} from @param {string} to */
  const one = (from, to) => {
    const a = kind(from);
    const b = kind(to);
    let state = 'new';
    if (a === 'dir') state = b === null ? 'old' : 'both';
    else if (b === null) state = 'none';
    else if (a === 'link') {
      try {
        if (realpathSync(from) !== realpathSync(to)) state = 'elsewhere';
      } catch {
        state = 'elsewhere';
      }
    }
    return { old: from, now: to, state, ...(a === 'link' ? { link: readlinkSync(from) } : {}) };
  };
  const p = boardPlaces(home);
  const both = boardBoth(home);
  /** keel-board's: `now` is the folder in use when there are two. @param {{ old: string, now: string }} f @param {string[]} others */
  const boards = (f, others) => {
    const two = both.find((x) => [f.old, f.now, ...others].includes(x.other));
    if (two) return { old: two.other, now: two.used, state: 'both' };
    const from = [f.old, ...others].find((x) => kind(x) === 'dir') ?? [f.old, ...others].find((x) => kind(x) === 'link') ?? f.old;
    return one(from, f.now);
  };
  // A link to itself holds nothing: the folder is still at the old place.
  const at = (/** @type {{ old: string, now: string }} */ f, /** @type {string[]} */ others) =>
    isSelfLink(f.now) ? { old: [f.old, ...others].find((x) => kind(x) === 'dir') ?? f.old, now: f.now, state: 'old' } : boards(f, others);
  return {
    home: keelHome(home),
    folders: {
      config: one(old.config, join(keelHome(home), 'config')),
      time: one(old.time, join(keelHome(home), 'time')),
      board: at(p.data, [p.before]),
      'board-config': at(p.config, []),
    },
    // Links older code turned back into files.
    files: [...pluginFiles(home), ...boardParts(home)].filter((f) => kind(f.at) === 'file' || kind(f.at) === 'dir').map((f) => f.at),
    inUse: configDir({ HOME: home }),
  };
}

if (process.argv[1] && existsSync(process.argv[1]) && basename(realpathSync(process.argv[1])) === 'keel-home-move.mjs') {
  const what = process.argv[2];
  if (what === 'status') process.stdout.write(`${JSON.stringify(status())}\n`);
  else if (what === 'board-needed') process.exit(boardNeedsMove() ? 0 : 1);
  else if (what === 'shared' || what === 'board') {
    const r = what === 'shared' ? moveShared() : moveBoard();
    for (const l of r.lines) console.log(l);
    if (!r.ok) {
      console.error(`not moved, left as it was: ${r.error}`);
      process.exit(1);
    }
  } else {
    console.error('usage: keel-home-move.mjs shared | board | board-needed | status');
    process.exit(2);
  }
}
