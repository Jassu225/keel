/**
 * keel-browser's test profiles: browser profiles Keel keeps only for tests, which a person signs in to once, by hand,
 * in a normal window of their browser (Google refuses a sign-in typed in an automated one). A project uses one of them
 * on this Mac, or none: `overrides["plugins.keel-browser.testProfile"]`, its name; never shared, since the sign-ins are
 * in this Mac's folders. Each is `~/.keel/plugins/keel-browser/data/profiles/<name>/`: `browser` (the app's name) and
 * `data/` (the browser's folder). keel-browser's launcher and test-profile-browser read the same.
 */
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import * as path from 'path';

import { pluginDir } from './keel-home.mjs';

export const TEST_PROFILE_KEY = 'plugins.keel-browser.testProfile';

/** Chromium browsers. `app` is the name of the app and of the program in it. */
export const BROWSERS = [
  { id: 'chrome', app: 'Google Chrome' },
  { id: 'edge', app: 'Microsoft Edge' },
  { id: 'brave', app: 'Brave Browser' },
  { id: 'vivaldi', app: 'Vivaldi' },
  { id: 'chromium', app: 'Chromium' },
] as const;
export type Browser = (typeof BROWSERS)[number];

export interface TestProfile {
  name: string;
  /** The app's name; '' when its file is missing. */
  browser: string;
}

const appsDirs = (): string[] => [process.env.KEEL_APPS_DIR || '/Applications', path.join(homedir(), 'Applications')];
export const appPath = (app: string): string | null =>
  appsDirs()
    .map((d) => path.join(d, `${app}.app`))
    .find((p) => existsSync(path.join(p, 'Contents/MacOS', app))) ?? null;
export const browsersHere = (): Browser[] => BROWSERS.filter((b) => appPath(b.app));

/** Lowercase letters, digits and dashes: a folder's name, never a path or an option. `none` means no profile. */
export const isProfileName = (n: string): boolean => /^[a-z0-9][a-z0-9-]{0,29}$/.test(n) && n !== 'none';

export const profilesDir = (): string => path.join(pluginDir('keel-browser', 'data'), 'profiles');
const dataDir = (name: string): string => path.join(profilesDir(), name, 'data');

export function testProfiles(dir = profilesDir()): TestProfile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => isProfileName(n) && existsSync(path.join(dir, n, 'data')))
    .sort()
    .map((name) => {
      const file = path.join(dir, name, 'browser');
      return { name, browser: existsSync(file) ? readFileSync(file, 'utf8').split('\n')[0].trim() : '' };
    });
}

/** Makes it, or gives one that has no browser noted its browser. Only this user may read it: its sign-ins are not encrypted (signInArgs). */
export function createProfile(name: string, browser: Browser): TestProfile {
  mkdirSync(dataDir(name), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(profilesDir(), name, 'browser'), `${browser.app}\n`, { mode: 0o600 });
  return { name, browser: browser.app };
}

/**
 * `open`'s arguments for the sign-in window: the person's own browser, not automated, on the test profile. The last two
 * flags are the ones agent-browser always starts a profile folder with; without them here, it couldn't read the cookies.
 */
export const signInArgs = (app: string, name: string): string[] => [
  '-na',
  app,
  '--args',
  `--user-data-dir=${dataDir(name)}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--password-store=basic',
  '--use-mock-keychain',
];

/** Whether a browser runs on the profile: its lock links to <host>-<pid>. */
export function isInUse(name: string): boolean {
  try {
    const pid = readlinkSync(path.join(dataDir(name), 'SingletonLock')).replace(/^.*-/, '');
    const running = (spawnSync('ps', ['-ww', '-o', 'command=', '-p', pid], { encoding: 'utf8' }).stdout ?? '').trim();
    if (running) return running.includes(dataDir(name));
    process.kill(Number(pid), 0); // a sandbox may refuse `ps`: then a process with that number counts as the browser
    return true;
  } catch {
    return false; // no lock, or its process is gone
  }
}

/** Opens the sign-in window. Why it couldn't, or null. */
export function openSignIn(p: TestProfile, openBin = process.env.KEEL_OPEN_BIN || '/usr/bin/open'): string | null {
  const app = p.browser ? appPath(p.browser) : null;
  if (!app) return `${p.browser || 'the browser'} of the test profile "${p.name}" isn't installed on this Mac`;
  if (isInUse(p.name)) return `the test profile "${p.name}" is open already: a session is testing with it, or its sign-in window is still there`;
  const r = spawnSync(openBin, signInArgs(app, p.name), { encoding: 'utf8' });
  return r.status === 0 ? null : `${p.browser} didn't open: ${(r.stderr || String(r.error ?? '')).trim()}. Run it in a terminal window of your own: keel project browser --sign-in`;
}
