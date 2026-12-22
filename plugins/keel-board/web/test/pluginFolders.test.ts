// The plugins switched on in a project and their files (lib/pluginFolders.ts): the picker's choices, the read-only view, setup events.
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { enabledPluginKeys, findPluginFolder, listMarkdownFiles, promptChoices, readPromptFile, switchedOnPlugins, worktreeSetupEvents, type Locations } from '@/lib/pluginFolders';
import { fixtureCases, layOut } from './keelRootFixture';

const tmp = (): string => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-plugins-'));
const put = (file: string, text: string): void => {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
};

/** A project at <d>/proj with plugins `alpha@mk` (a directory marketplace) on its applied list and `off@mk` (not on it), Claude config at <d>/claude. */
function setup() {
  const d = tmp();
  const loc: Locations = { home: d, claudeDir: join(d, 'claude'), configDir: join(d, 'keel') };
  const root = join(d, 'proj');
  const mk = join(d, 'mk');
  mkdirSync(root, { recursive: true });
  put(join(loc.configDir, 'projects.json'), JSON.stringify({ v: 1, projects: { p: { id: 'p', name: 'p', roots: ['~/proj'], keelPluginsApplied: ['beta@mk', 'alpha@mk'] } } }));
  // What Claude Code has on says nothing.
  put(join(root, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'off@mk': true } }));
  put(join(loc.claudeDir, 'plugins', 'known_marketplaces.json'), JSON.stringify({ mk: { source: { source: 'directory', path: mk }, installLocation: mk } }));
  put(join(mk, '.claude-plugin', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'alpha', source: './plugins/alpha' }, { name: 'beta', source: './plugins/beta' }] }));
  for (const n of ['alpha', 'beta', 'off']) put(join(mk, 'plugins', n, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: n }));
  const a = join(mk, 'plugins', 'alpha');
  put(join(a, 'rules', 'main.md'), '# main rules\n');
  put(join(a, 'rules', 'sources', 'linear.md'), 'linear');
  put(join(a, 'README.md'), 'readme');
  put(join(a, 'notes.txt'), 'not markdown');
  put(join(a, 'node_modules', 'x', 'skip.md'), 'skip');
  put(join(a, '.hidden', 'skip.md'), 'skip');
  put(join(a, 'keel-plugin.json'), JSON.stringify({ events: { 'worktree-setup': { before: 'scripts/a.sh', after: 'scripts/b.sh' } } }));
  put(join(mk, 'plugins', 'beta', 'docs', 'b.md'), 'beta doc');
  put(join(mk, 'plugins', 'beta', 'keel-plugin.json'), JSON.stringify({ events: { 'worktree-setup': { after: 'x.sh' }, other: {} } }));
  return { d, loc, root, a, mk };
}

test('enabledPluginKeys: the shared list as applied here, sorted; none without one', () => {
  const s = setup();
  assert.deepEqual(enabledPluginKeys(s.root, s.loc), ['alpha@mk', 'beta@mk']);
  assert.deepEqual(enabledPluginKeys(s.mk, s.loc), []);
});

test('switchedOnPlugins: names and folders; keel is always on', () => {
  const s = setup();
  const on = switchedOnPlugins(s.root, s.loc);
  assert.deepEqual(on.map((p) => p.name), ['alpha', 'beta', 'keel']);
  assert.equal(on.find((p) => p.name === 'alpha')?.folder, s.a);
  assert.ok(!on.some((p) => p.name === 'off'));
});

test('listMarkdownFiles: .md only, no hidden, node_modules or symlinked folders', () => {
  const s = setup();
  symlinkSync(join(s.mk, 'plugins', 'beta'), join(s.a, 'linked'));
  assert.deepEqual(listMarkdownFiles(s.a), ['README.md', 'rules/main.md', 'rules/sources/linear.md']);
});

test('promptChoices: each switched-on plugin that was found, with its files', () => {
  const s = setup();
  const c = promptChoices(s.root, s.loc);
  assert.deepEqual(c.filter((p) => p.plugin !== 'keel'), [
    { plugin: 'alpha', files: ['README.md', 'rules/main.md', 'rules/sources/linear.md'] },
    { plugin: 'beta', files: ['docs/b.md'] },
  ]);
});

test('readPromptFile: a file of a plugin switched on; everything else is refused', () => {
  const s = setup();
  const r = readPromptFile('alpha:rules/main.md', s.root, s.loc);
  assert.deepEqual(r, { ok: true, text: '# main rules\n', truncated: false });
  const refused = (ref: unknown, status: number): void => {
    const x = readPromptFile(ref, s.root, s.loc);
    assert.ok(!x.ok && x.status === status, `${String(ref)} -> ${JSON.stringify(x)}`);
  };
  refused('off:docs/x.md', 404); // not switched on
  refused('nosuch:a.md', 404);
  refused('alpha:rules/missing.md', 404);
  refused('alpha:notes.txt', 400); // not .md
  refused('alpha:../beta/docs/b.md', 400); // ..
  refused('alpha:/etc/passwd.md', 400);
  refused('nocolon', 400);
  refused(undefined, 400);
  // a symlink inside the plugin pointing out of it
  put(join(s.d, 'outside.md'), 'secret');
  symlinkSync(join(s.d, 'outside.md'), join(s.a, 'rules', 'leak.md'));
  refused('alpha:rules/leak.md', 400);
  // a large file is cut, not loaded
  put(join(s.a, 'big.md'), 'x'.repeat(300 * 1024));
  const big = readPromptFile('alpha:big.md', s.root, s.loc);
  assert.ok(big.ok && big.truncated && big.text.length === 256 * 1024);
});

test('worktreeSetupEvents: each plugin’s before and after, name order; plugins without the event are left out', () => {
  const s = setup();
  assert.deepEqual(worktreeSetupEvents(s.root, s.loc), [
    { plugin: 'alpha', before: 'scripts/a.sh', after: 'scripts/b.sh' },
    { plugin: 'beta', after: 'x.sh' },
  ]);
});

// The shared fixture (plugins/keel/scripts/lib/fixtures/keel-root.json): key <plugin>@<marketplace>, projectRoot = cwd.
// KEEL_ROOT_<NAME> is the shell's and liveRoot's; Claude Code's own view (findPluginFolder) has no such override.
for (const c of fixtureCases.filter((x) => !x.env)) {
  test(`findPluginFolder fixture: ${c.name}`, () => {
    const l = layOut(c);
    try {
      const loc: Locations = { home: l.home, claudeDir: join(l.home, '.claude'), configDir: join(l.home, '.keel', 'config') };
      assert.equal(findPluginFolder(`${c.plugin}@${c.marketplace ?? 'keel'}`, l.cwd, loc), l.want);
    } finally {
      l.cleanup();
    }
  });
}

test("findPluginFolder and its plugin-pages twin: another marketplace's plugin from Keel's own copy, only when the copy is that marketplace's", async () => {
  const s = setup();
  const code = join(s.d, '.keel', 'plugins', 'own', 'code');
  put(join(code, '1.0.0', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'own', version: '1.0.0' }));
  put(join(code, '.meta', '1.0.0.json'), JSON.stringify({ version: '1.0.0', marketplace: 'ks' }));
  symlinkSync('1.0.0', join(code, 'current'));
  const pages = await import(pathToFileURL(join(process.cwd(), '..', 'scripts', 'plugin-pages.mjs')).href);
  for (const find of [
    (k: string) => findPluginFolder(k, s.root, s.loc),
    (k: string) => pages.findPluginFolder(k, s.root, s.loc.claudeDir, s.loc.configDir, s.d),
  ]) {
    assert.equal(find('own@ks'), realpathSync(join(code, '1.0.0')));
    assert.equal(find('own@two'), null);
    assert.equal(find('own@keel'), null);
  }
});
