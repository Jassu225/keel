// liveRoot finds a plugin's current folder (see lib/ksroot.ts): a Keel one never through
// Claude Code's records, another marketplace's (`zz@other` here) through them. The board carries a twin (web/lib/ksroot.ts): both must agree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareVersions, liveRoot, projectPathFromEnvFile, type RootContext, type RootFs } from './ksroot.js';
import { liveRoot as boardLiveRoot } from '../../web/lib/ksroot.ts';
import { fixtureCases, layOut } from './keel-root-fixture.js';

const HOME = '/h';
const CLAUDE = '/h/.claude';
const CONFIG = '/h/.config/keel';
const CHECKOUT = '/w/karmasuite';
const CLONE = '/g/ks';
const CACHE = (name: string, v: string) => `${CLAUDE}/plugins/cache/keel/${name}/${v}`;

/** An in-memory fs: files by path; every parent of a file, and each listed dir, is a folder. */
function memFs(files: Record<string, unknown>, dirs: string[] = []): RootFs {
  const text = new Map(Object.entries(files).map(([p, v]) => [p, typeof v === 'string' ? v : JSON.stringify(v)]));
  const folders = new Set(dirs);
  for (const p of [...text.keys(), ...dirs]) {
    let d = p;
    while (d.lastIndexOf('/') > 0) {
      d = d.slice(0, d.lastIndexOf('/'));
      folders.add(d);
    }
  }
  return { read: (p) => text.get(p) ?? null, isDir: (p) => folders.has(p) };
}

const pluginJson = (dir: string, name: string) => ({ [`${dir}/.claude-plugin/plugin.json`]: { name } });
const directoryMarket = { other: { source: { source: 'directory', path: CLONE }, installLocation: CLONE } };
const githubMarket = {
  other: { source: { source: 'github', repo: 'x/ks' }, installLocation: `${CLAUDE}/plugins/marketplaces/keel` },
};
const entry = (scope: string, installPath: string, version: string, projectPath?: string, lastUpdated = '2026-11-01') => ({
  scope,
  ...(projectPath ? { projectPath } : {}),
  installPath,
  version,
  lastUpdated,
});
const installed = (plugins: Record<string, unknown[]>) => ({ version: 2, plugins });

interface Case {
  name: string;
  plugin: string;
  files: Record<string, unknown>;
  dirs?: string[];
  ctx?: Partial<RootContext>;
  want: string | null;
}

const base = (files: Record<string, unknown>, dirs: string[] = [], ctx: Partial<RootContext> = {}): RootContext => ({
  home: HOME,
  configDir: CONFIG,
  cwd: '/',
  claudeDir: CLAUDE,
  pluginsDir: null,
  env: {},
  fs: memFs(files, dirs),
  ...ctx,
});

const cases: Case[] = [
  {
    name: 'directory marketplace beats a stale cache entry',
    plugin: 'zz',
    files: {
      [`${CLAUDE}/plugins/known_marketplaces.json`]: directoryMarket,
      [`${CLAUDE}/plugins/installed_plugins.json`]: installed({
        'zz@other': [entry('local', CACHE('zz', '1.0.0'), '1.0.0', CHECKOUT)],
      }),
      ...pluginJson(`${CLONE}/plugins/zz`, 'zz'),
    },
    dirs: [CACHE('zz', '1.0.0')],
    ctx: { cwd: CHECKOUT, projectPath: CHECKOUT },
    want: `${CLONE}/plugins/zz`,
  },
  {
    name: 'KEEL_ROOT_<NAME> beats everything',
    plugin: 'keel-board',
    files: {
      [`${CLAUDE}/plugins/known_marketplaces.json`]: directoryMarket,
      ...pluginJson(`${CLONE}/plugins/keel-board`, 'keel-board'),
    },
    dirs: ['/override/keel-board'],
    ctx: { env: { KEEL_ROOT_KEEL_BOARD: '/override/keel-board' } },
    want: '/override/keel-board',
  },
  {
    name: 'KEEL_ROOT_<NAME> naming a missing folder is ignored',
    plugin: 'keel',
    files: { ...pluginJson('/p/plugins/keel', 'keel') },
    ctx: { env: { KEEL_ROOT_KEEL: '/gone' }, pluginsDir: '/p/plugins' },
    want: '/p/plugins/keel',
  },
  {
    name: 'directory marketplace folder whose plugin.json names another plugin falls through',
    plugin: 'zz',
    files: {
      [`${CLAUDE}/plugins/known_marketplaces.json`]: directoryMarket,
      ...pluginJson(`${CLONE}/plugins/zz`, 'not-zz'),
      [`${CLAUDE}/plugins/installed_plugins.json`]: installed({
        'zz@other': [entry('user', CACHE('zz', '1.0.6'), '1.0.6')],
      }),
    },
    dirs: [CACHE('zz', '1.0.6')],
    want: CACHE('zz', '1.0.6'),
  },
  {
    name: "cwd's entry beats the checkout's",
    plugin: 'zz',
    files: {
      [`${CLAUDE}/plugins/known_marketplaces.json`]: githubMarket,
      [`${CLAUDE}/plugins/installed_plugins.json`]: installed({
        'zz@other': [
          entry('local', CACHE('zz', '1.0.7'), '1.0.7', CHECKOUT),
          entry('local', CACHE('zz', '1.0.6'), '1.0.6', '/w/worktrees/kar-1'),
          entry('user', CACHE('zz', '1.0.8'), '1.0.8'),
        ],
      }),
    },
    dirs: [CACHE('zz', '1.0.6'), CACHE('zz', '1.0.7'), CACHE('zz', '1.0.8')],
    ctx: { cwd: '/w/worktrees/kar-1/apps/web', projectPath: CHECKOUT },
    want: CACHE('zz', '1.0.6'),
  },
  {
    name: 'the longest containing projectPath wins',
    plugin: 'zz',
    files: {
      [`${CLAUDE}/plugins/installed_plugins.json`]: installed({
        'zz@other': [
          entry('project', CACHE('zz', '1.0.7'), '1.0.7', '/w'),
          entry('local', CACHE('zz', '1.0.6'), '1.0.6', '/w/inner'),
        ],
      }),
    },
    dirs: [CACHE('zz', '1.0.6'), CACHE('zz', '1.0.7')],
    ctx: { cwd: '/w/inner/x' },
    want: CACHE('zz', '1.0.6'),
  },
  {
    name: 'a sibling folder sharing a name prefix does not contain cwd',
    plugin: 'zz',
    files: {
      [`${CLAUDE}/plugins/installed_plugins.json`]: installed({
        'zz@other': [
          entry('local', CACHE('zz', '1.0.6'), '1.0.6', '/w/proj'),
          entry('local', CACHE('zz', '1.0.7'), '1.0.7', CHECKOUT),
        ],
      }),
    },
    dirs: [CACHE('zz', '1.0.6'), CACHE('zz', '1.0.7')],
    ctx: { cwd: '/w/proj-2', projectPath: CHECKOUT },
    want: CACHE('zz', '1.0.7'),
  },
  {
    name: "the KarmaSuite checkout's entry when cwd is in none (daemon)",
    plugin: 'zz',
    files: {
      [`${CLAUDE}/plugins/installed_plugins.json`]: installed({
        'zz@other': [
          entry('local', CACHE('zz', '0.3.0'), '0.3.0', '/w/worktrees/kar-2'),
          entry('local', CACHE('zz', '0.2.2'), '0.2.2', CHECKOUT),
          entry('user', CACHE('zz', '0.3.1'), '0.3.1'),
        ],
      }),
    },
    dirs: [CACHE('zz', '0.3.0'), CACHE('zz', '0.2.2'), CACHE('zz', '0.3.1')],
    ctx: { projectPath: `${CHECKOUT}/` },
    want: CACHE('zz', '0.2.2'),
  },
  {
    name: "the KarmaSuite checkout comes from keel.env when not given",
    plugin: 'zz',
    files: {
      [`${CONFIG}/keel.env`]: `# keel\nKEEL_PROJECT_ROOT_PATH=/old\nKEEL_PROJECT_ROOT_PATH="${CHECKOUT}"\nKEEL_DEVICE_ID=abc\n`,
      [`${CLAUDE}/plugins/installed_plugins.json`]: installed({
        'zz@other': [
          entry('local', CACHE('zz', '0.3.0'), '0.3.0', '/old'),
          entry('local', CACHE('zz', '0.2.2'), '0.2.2', CHECKOUT),
        ],
      }),
    },
    dirs: [CACHE('zz', '0.3.0'), CACHE('zz', '0.2.2')],
    ctx: { projectPath: undefined },
    want: CACHE('zz', '0.2.2'),
  },
  {
    name: 'a user/managed entry when neither cwd nor the checkout has one',
    plugin: 'zz',
    files: {
      [`${CLAUDE}/plugins/installed_plugins.json`]: installed({
        'zz@other': [
          entry('local', CACHE('zz', '0.9.0'), '0.9.0', '/elsewhere'),
          entry('user', CACHE('zz', '0.1.0'), '0.1.0'),
        ],
      }),
    },
    dirs: [CACHE('zz', '0.9.0'), CACHE('zz', '0.1.0')],
    ctx: { projectPath: CHECKOUT },
    want: CACHE('zz', '0.1.0'),
  },
  {
    name: 'else the highest version (numeric, 1.0.10 > 1.0.9)',
    plugin: 'zz',
    files: {
      [`${CLAUDE}/plugins/installed_plugins.json`]: installed({
        'zz@other': [
          entry('local', CACHE('zz', '1.0.9'), '1.0.9', '/a'),
          entry('local', CACHE('zz', '1.0.10'), '1.0.10', '/b'),
        ],
      }),
    },
    dirs: [CACHE('zz', '1.0.9'), CACHE('zz', '1.0.10')],
    want: CACHE('zz', '1.0.10'),
  },
  {
    name: "an entry whose installPath is gone is skipped, even cwd's",
    plugin: 'zz',
    files: {
      [`${CLAUDE}/plugins/installed_plugins.json`]: installed({
        'zz@other': [
          entry('local', CACHE('zz', '1.0.6'), '1.0.6', CHECKOUT),
          entry('user', CACHE('zz', '1.0.7'), '1.0.7'),
        ],
      }),
    },
    dirs: [CACHE('zz', '1.0.7')],
    ctx: { cwd: CHECKOUT, projectPath: CHECKOUT },
    want: CACHE('zz', '1.0.7'),
  },
  {
    name: 'the sibling folder last, when its plugin.json names the plugin',
    plugin: 'keel',
    files: { ...pluginJson('/p/plugins/keel', 'keel') },
    ctx: { pluginsDir: '/p/plugins' },
    want: '/p/plugins/keel',
  },
  {
    name: "keel-board as a sibling is keel's board/",
    plugin: 'keel-board',
    files: { ...pluginJson('/p/plugins/keel/board', 'keel-board'), ...pluginJson('/p/plugins/keel-board', 'keel-board') },
    ctx: { pluginsDir: '/p/plugins' },
    want: '/p/plugins/keel/board',
  },
  {
    name: "from board/, keel as a sibling is the folder above it, whatever that folder's name",
    plugin: 'keel',
    files: { ...pluginJson('/copy/2.54.0', 'keel') },
    ctx: { pluginsDir: '/copy', keelDir: '/copy/2.54.0' },
    want: '/copy/2.54.0',
  },
  {
    name: "from a versioned keel folder, keel-board as a sibling is its board/",
    plugin: 'keel-board',
    files: { ...pluginJson('/copy/2.54.0/board', 'keel-board') },
    ctx: { pluginsDir: '/copy', keelDir: '/copy/2.54.0' },
    want: '/copy/2.54.0/board',
  },
  {
    name: 'a sibling folder naming another plugin is not used',
    plugin: 'keel',
    files: { ...pluginJson('/p/plugins/keel', 'ks-old') },
    ctx: { pluginsDir: '/p/plugins' },
    want: null,
  },
  {
    name: 'malformed files are ignored',
    plugin: 'zz',
    files: {
      [`${CLAUDE}/plugins/known_marketplaces.json`]: '{nope',
      [`${CLAUDE}/plugins/installed_plugins.json`]: '[',
    },
    want: null,
  },
  {
    name: "a Keel plugin never comes from Claude Code's records or the old registry",
    plugin: 'keel',
    files: {
      [`${CLAUDE}/plugins/known_marketplaces.json`]: { keel: { source: { source: 'directory', path: CLONE }, installLocation: CLONE } },
      ...pluginJson(`${CLONE}/plugins/keel`, 'keel'),
      [`${CLAUDE}/plugins/installed_plugins.json`]: installed({ 'keel@keel': [entry('user', CACHE('keel', '1.0.7'), '1.0.7')] }),
      [`${CONFIG}/plugins.json`]: { keel: { root: `${CLONE}/plugins/keel`, mode: 'local' } },
    },
    dirs: [CACHE('keel', '1.0.7')],
    ctx: { cwd: CHECKOUT, projectPath: CHECKOUT },
    want: null,
  },
];

for (const c of cases) {
  test(`liveRoot: ${c.name}`, () => {
    const ctx = base(c.files, c.dirs, c.ctx);
    assert.equal(liveRoot(c.plugin, ctx), c.want);
  });
  test(`liveRoot twins agree: ${c.name}`, () => {
    const ctx = base(c.files, c.dirs, c.ctx);
    assert.equal(boardLiveRoot(c.plugin, ctx), liveRoot(c.plugin, ctx));
  });
}

test('liveRoot on a real folder tree (default fs), both twins', () => {
  const root = mkdtempSync(join(tmpdir(), 'ksroot-'));
  try {
    const home = join(root, 'home');
    const clone = join(root, 'clone');
    const write = (p: string, v: unknown) => {
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v));
    };
    write(join(home, '.claude/plugins/known_marketplaces.json'), {
      other: { source: { source: 'directory', path: clone }, installLocation: clone },
    });
    write(join(clone, 'plugins/zz/.claude-plugin/plugin.json'), { name: 'zz' });
    const stale = join(home, '.claude/plugins/cache/other/zz-two/0.1.0');
    mkdirSync(stale, { recursive: true });
    write(join(home, '.claude/plugins/installed_plugins.json'), {
      version: 2,
      plugins: { 'zz-two@other': [{ scope: 'user', installPath: stale, version: '0.1.0' }] },
    });
    const ctx: RootContext = { home, configDir: join(home, '.config/keel'), cwd: root };
    assert.equal(liveRoot('zz', ctx), join(clone, 'plugins/zz'));
    // no plugins/zz-two in the clone → the installed entry
    assert.equal(liveRoot('zz-two', ctx), stale);
    assert.equal(liveRoot('zz-three', ctx), null);
    for (const n of ['zz', 'zz-two', 'zz-three']) assert.equal(boardLiveRoot(n, ctx), liveRoot(n, ctx));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('liveRoot matches cwd and the checkout through symlinks (process.cwd() is the real path)', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ksroot-')));
  try {
    const home = join(root, 'home');
    const real = join(root, 'real', 'wt');
    const link = join(root, 'link');
    mkdirSync(real, { recursive: true });
    symlinkSync(join(root, 'real'), link);
    const a = join(home, '.claude/plugins/cache/other/zz/1.0.6');
    const b = join(home, '.claude/plugins/cache/other/zz/1.0.7');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    mkdirSync(join(home, '.claude/plugins'), { recursive: true });
    writeFileSync(
      join(home, '.claude/plugins/installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          'zz@other': [
            { scope: 'local', projectPath: join(link, 'wt'), installPath: a, version: '1.0.6' },
            { scope: 'user', installPath: b, version: '1.0.7' },
          ],
        },
      }),
    );
    const ctx = (cwd: string, projectPath: string | null = null): RootContext => ({
      home,
      configDir: join(home, '.config/keel'),
      cwd,
      projectPath,
    });
    // entry recorded through the link, cwd as the real path (a Node process)
    assert.equal(liveRoot('zz', ctx(join(real, 'sub'))), a);
    assert.equal(liveRoot('zz', ctx(real)), a);
    // the checkout named through the real path, cwd elsewhere (the daemon)
    assert.equal(liveRoot('zz', ctx('/', `${real}/`)), a);
    assert.equal(liveRoot('zz', ctx('/')), b);
    for (const c of [ctx(real), ctx('/', real), ctx('/')]) assert.equal(boardLiveRoot('zz', c), liveRoot('zz', c));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('projectPathFromEnvFile: last assignment, quotes, export, ~', () => {
  assert.equal(projectPathFromEnvFile(null, '/h'), null);
  assert.equal(projectPathFromEnvFile('A=1\n', '/h'), null);
  assert.equal(projectPathFromEnvFile("export KEEL_PROJECT_ROOT_PATH='~/x'\n", '/h'), '/h/x');
  assert.equal(projectPathFromEnvFile('KEEL_PROJECT_ROOT_PATH = /a\nKEEL_PROJECT_ROOT_PATH="/b"', '/h'), '/b');
});

test('compareVersions', () => {
  assert.equal(compareVersions('1.0.10', '1.0.9'), 1);
  assert.equal(compareVersions('1.0', '1.0.0'), 0);
  assert.equal(compareVersions('0.2.2', '0.3.0'), -1);
});

// The shared fixture (plugins/keel/scripts/lib/fixtures/keel-root.json): each case on a real throwaway HOME, both twins.
for (const c of fixtureCases) {
  test(`liveRoot fixture: ${c.name}`, () => {
    const l = layOut(c);
    try {
      const configDirOfHome = join(l.home, '.keel', 'config');
      const ctx: RootContext = { home: l.home, configDir: configDirOfHome, cwd: l.cwd, projectPath: null, claudeDir: join(l.home, '.claude'), pluginsDir: null, env: l.env };
      assert.equal(liveRoot(c.plugin, ctx), l.want);
      assert.equal(boardLiveRoot(c.plugin, ctx), l.want, 'the board twin agrees');
    } finally {
      l.cleanup();
    }
  });
}
