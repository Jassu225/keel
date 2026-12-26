// lib/power.ts — the Mac's sleep and wake, for pausing the listeners
// (lib/live-mirror.ts). Node gets no sleep event, so a small Swift helper
// (power-watch.swift, NSWorkspace notifications) prints `sleep`, `wake` and `screens`;
// it is compiled once per version of its source into <dataDir>/cache with the
// Xcode Command Line Tools, and run for as long as the daemon runs. Without the
// tools (or when the build fails) there is no helper, and the mirror's own gap
// check covers a wake (failures right after it are quiet).
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export interface PowerHooks {
  log(...args: unknown[]): void;
  /** The Mac is about to sleep. */
  onSleep(): void;
  /** The Mac woke up for the person, or its screens did (`screens`); never in a DarkWake. */
  onWake(how: 'wake' | 'screens'): void;
  /** The helper listens (again, after a restart: the daemon cannot know what it missed). */
  onReady?(): void;
}

/** The helper, for the Processes page (lib/daemon-status.ts). */
export interface PowerWatchStatus {
  /** building: compiling it; running; restarting: it exited, started again soon; off: no helper (see note). */
  state: 'building' | 'running' | 'restarting' | 'off';
  pid: number | null;
  /** Why it is off, or what it is restarting from. */
  note: string | null;
}

export interface PowerWatch {
  stop(): void;
  status(): PowerWatchStatus;
}

/** The helper's source: beside this file in the source tree, or in lib/ beside dist/ in the daemon's copy. */
function sourcePath(): string | null {
  for (const rel of ['./power-watch.swift', '../../lib/power-watch.swift']) {
    const p = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(p)) return p;
  }
  return null;
}

/** Compile the helper unless this version of it is already built. Resolves to its path, or null. */
async function build(cacheDir: string, log: PowerHooks['log'], why: (note: string) => void): Promise<string | null> {
  const src = sourcePath();
  if (!src) {
    log('power: power-watch.swift not found: no sleep notices (a wake is still noticed from the clock)');
    why('power-watch.swift not found');
    return null;
  }
  const hash = createHash('sha256').update(readFileSync(src)).digest('hex').slice(0, 12);
  const bin = join(cacheDir, `power-watch-${hash}`);
  if (existsSync(bin)) return bin;
  // /usr/bin/swiftc is a stub on every Mac; without the tools it opens Apple's install dialog.
  if (spawnSync('xcode-select', ['-p']).status !== 0) {
    log('power: no Xcode Command Line Tools (xcode-select --install): no sleep notices (a wake is still noticed from the clock)');
    why('no Xcode Command Line Tools (xcode-select --install)');
    return null;
  }
  mkdirSync(cacheDir, { recursive: true });
  const tmp = `${bin}.tmp-${process.pid}`;
  return new Promise((resolve) => {
    execFile(
      'swiftc',
      ['-O', '-module-cache-path', join(cacheDir, 'swift-module-cache'), src, '-o', tmp],
      { timeout: 5 * 60_000 },
      (err, _out, stderr) => {
        if (err) {
          rmSync(tmp, { force: true });
          const note = (s: string): void => why(s.slice(0, 300));
          const msg = String(stderr || err.message).split('\n').filter((l) => l && !/xcrun_db/.test(l)).slice(-2).join(' ');
          log('power: power-watch not built (no sleep notices; a wake is still noticed from the clock):', msg);
          note(`not built: ${msg}`);
          resolve(null);
          return;
        }
        renameSync(tmp, bin);
        log(`power: built ${bin}`);
        // Earlier versions' builds: no daemon runs them any more.
        for (const f of readdirSync(cacheDir)) {
          if (/^power-watch-[0-9a-f]{12}$/.test(f) && join(cacheDir, f) !== bin) rmSync(join(cacheDir, f), { force: true });
        }
        resolve(bin);
      },
    );
  });
}

/** Run the helper; it is started again (30 s, doubling to 10 min) if it exits. */
export function startPowerWatch(cacheDir: string, hooks: PowerHooks): PowerWatch {
  let stopped = false;
  let child: ChildProcess | null = null;
  let restartMs = 30_000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let state: PowerWatchStatus = { state: 'building', pid: null, note: null };

  const run = (bin: string): void => {
    if (stopped) return;
    const startedAt = Date.now();
    const c = spawn(bin, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    child = c;
    state = { state: 'running', pid: c.pid ?? null, note: null };
    createInterface({ input: c.stdout! }).on('line', (line) => {
      const l = line.trim();
      if (l === 'ready') hooks.onReady?.();
      else if (l === 'sleep') hooks.onSleep();
      else if (l === 'wake' || l === 'screens') hooks.onWake(l);
    });
    c.on('error', (e) => hooks.log('power: power-watch failed:', e.message));
    c.on('exit', (code, signal) => {
      child = null;
      if (stopped) return;
      if (Date.now() - startedAt > 10 * 60_000) restartMs = 30_000; // it ran a while: not a crash loop
      hooks.log(`power: power-watch exited (${signal ?? code}); started again in ${restartMs / 1000} s`);
      state = { state: 'restarting', pid: null, note: `exited (${signal ?? code}); started again in ${restartMs / 1000} s` };
      timer = setTimeout(() => run(bin), restartMs);
      restartMs = Math.min(restartMs * 2, 10 * 60_000);
    });
  };

  void build(cacheDir, hooks.log, (note) => {
    state = { state: 'off', pid: null, note };
  }).then((bin) => {
    if (bin) run(bin);
  });

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      child?.stdin?.end();
      child?.kill();
    },
    status: () => state,
  };
}
