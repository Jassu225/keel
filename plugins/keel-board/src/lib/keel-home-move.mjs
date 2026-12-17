// keel-home-move.mjs — moves Keel's files on this Mac into ~/.keel, once
// (docs/keel-home-plan.md; the folders: keel-home.mjs).
//
//   node keel-home-move.mjs shared   config/ and time/   (keel setup apply | shims, the SessionStart hook)
//   node keel-home-move.mjs board    keel-board's folder (its bootstrap.sh, with the daemon stopped)
//   node keel-home-move.mjs status   what is where, as JSON; changes nothing (keel setup doctor)
//
// `shared` and `board` print what they did, one line each, and nothing when
// there was nothing to do. Exit 1: something could not be moved, and it is as it
// was before (the code then keeps using the old folder).
//
// How a folder moves: one rename, then a symlink at the old path, so sessions
// already open, older copies of the plugins and old shims keep reading and
// writing the same files. Nothing is copied or deleted. Both folders there as
// real ones: neither is touched (the doctor names them).
//
// The files that leave a moved folder (a plugin's <ns>.env; keel-board's .env,
// board-settings.json, device.json and master/) leave a symlink too. Older code
// that saves such a file by writing a new one over it turns the link back into a
// file: each run puts that right. The newer of the two is kept as the file, the
// other one beside it as <name>.before-<time>.
//
// The same file is in plugins/keel/scripts/lib/ and plugins/keel-board/src/lib/:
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
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { boardFiles, configDir, keelHome, namespacePlugin, oldFolders, pluginDir } from './keel-home.mjs';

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
    to: join(pluginDir(/** @type {string} */ (namespacePlugin(ns)), 'config', home), `${ns}.env`),
  }));
}

/** keel-board's parts outside its data folder. @param {string} home */
function boardParts(home) {
  const data = pluginDir('keel-board', 'data', home);
  if (kind(data) !== 'dir') return [];
  // Looked up without KEEL_CONFIG_DIR: this is the normal layout, whatever the caller runs with.
  const f = boardFiles(data, { HOME: home });
  return [
    { at: join(data, '.env'), to: f.env },
    { at: join(data, 'board-settings.json'), to: f.settings },
    { at: join(data, 'device.json'), to: f.device },
    { at: join(data, 'master'), to: f.master },
  ];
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
  if (kind(oldFolders(home).board) === 'dir' && kind(pluginDir('keel-board', 'data', home)) === null) return true;
  return boardParts(home).some((p) => kind(p.at) === 'file' || kind(p.at) === 'dir');
}

/** keel-board's folder. Its daemon must be stopped. @param {string} [home] @returns {MoveResult} */
export function moveBoard(home = homedir()) {
  const none = { ok: true, lines: [], error: null };
  if (!boardNeedsMove(home)) return none;
  return (
    locked(home, () =>
      attempt((undo, say) => {
        const from = oldFolders(home).board;
        const to = pluginDir('keel-board', 'data', home);
        if (kind(to) === null) say(said(from, to, moveFolder(from, to, undo)));
        for (const p of boardParts(home)) say(splitOut(p.at, p.to, undo));
      }),
    ) ?? { ok: false, lines: [], error: 'another move is running' }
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
  return {
    home: keelHome(home),
    folders: {
      config: one(old.config, join(keelHome(home), 'config')),
      time: one(old.time, join(keelHome(home), 'time')),
      board: one(old.board, pluginDir('keel-board', 'data', home)),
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
