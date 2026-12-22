// scripts/plugin-pages.mjs: which switched-on plugins have board pages, what is copied into the board and
// the registry written, and what the Errors page is told. Throwaway folders only; Keel's real files are not read
// (KEEL_CONFIG_DIR, CLAUDE_CONFIG_DIR and the home folder all point into the temp folder).
//
// The script is loaded by a path built at run time: web/test is copied into the deployed board, where scripts/ does not exist.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixtureCases, layOut } from './keelRootFixture';

const scriptPath = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'scripts', 'plugin-pages.mjs');
const load = (): Promise<any> => import(pathToFileURL(scriptPath).href);

const put = (file: string, text: string): void => {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
};

const PAGE = `import { useState } from 'react';
import { PageShell, usePluginRecords } from '@keel-board/sdk';
import { helper } from './lib/helper';
export default function Page() { return null; }
`;

/** Home <d>, project <d>/proj switched on with `fake@mk` (a directory marketplace), config <d>/keel, Claude <d>/claude. */
function setup(pages: unknown[] = [{ id: 'messages', title: 'Messages', entry: 'board/messages.tsx' }]) {
  const d = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-pp-'));
  const env = { HOME: d, KEEL_CONFIG_DIR: join(d, 'keel'), CLAUDE_CONFIG_DIR: join(d, 'claude') };
  put(join(d, 'keel', 'projects.json'), JSON.stringify({ v: 1, projects: { 'proj-aaa111': { id: 'proj-aaa111', roots: ['~/missing', '~/proj'], keelPluginsApplied: ['fake@mk'] } } }));
  mkdirSync(join(d, 'proj'), { recursive: true });
  const mk = join(d, 'mk');
  put(join(d, 'claude', 'plugins', 'known_marketplaces.json'), JSON.stringify({ mk: { source: { source: 'directory', path: mk }, installLocation: mk } }));
  put(join(mk, '.claude-plugin', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'fake', source: './plugins/fake' }] }));
  const fake = join(mk, 'plugins', 'fake');
  put(join(fake, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'fake', version: '1.2.0' }));
  put(join(fake, 'keel-plugin.json'), JSON.stringify({ board: { pages } }));
  put(join(fake, 'board', 'messages.tsx'), PAGE);
  put(join(fake, 'board', 'lib', 'helper.ts'), 'export const helper = 1;\n');
  put(join(fake, 'board', 'node_modules', 'x', 'index.js'), 'skip');
  put(join(fake, 'board', '.hidden.ts'), 'skip');
  put(join(fake, 'scripts', 'other.sh'), 'not copied');
  return { d, env, fake, home: d };
}

test('discover: a plugin switched on in a project (root `~/proj`, the first that exists), with its folder, version and pages', async () => {
  const s = setup();
  const m = await load();
  const found = m.discover({ home: s.home, env: s.env });
  assert.deepEqual(found.problems, []);
  assert.equal(found.plugins.length, 1);
  const p = found.plugins[0];
  assert.equal(p.plugin, 'fake');
  assert.equal(p.version, '1.2.0');
  assert.equal(p.folder, s.fake);
  assert.deepEqual(p.projects, ['proj-aaa111']);
  assert.deepEqual(p.pages, [{ id: 'messages', title: 'Messages', entry: 'board/messages.tsx' }]);
});

test("discover: the project's shared list as applied here decides, without any switch of Claude Code", async () => {
  const s = setup();
  const m = await load();
  const applied = (list: unknown): void => put(join(s.d, 'keel', 'projects.json'), JSON.stringify({ v: 1, projects: { 'proj-aaa111': { id: 'proj-aaa111', roots: ['~/proj'], keelPluginsApplied: list } } }));
  put(join(s.d, 'proj', '.claude', 'settings.local.json'), '{}');
  applied(['fake@mk', '../x@mk', 7]);
  assert.deepEqual(m.discover({ home: s.home, env: s.env }).plugins.map((p: { plugin: string }) => p.plugin), ['fake']);
  put(join(s.d, 'proj', '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'fake@mk': true } }));
  applied([]);
  assert.deepEqual(m.discover({ home: s.home, env: s.env }).plugins, []);
});

test('discover: nothing when the project has no applied list (whatever Claude Code has on), or the project list is missing', async () => {
  const s = setup();
  const m = await load();
  put(join(s.d, 'proj', '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'fake@mk': true } }));
  put(join(s.d, 'keel', 'projects.json'), JSON.stringify({ projects: { 'proj-aaa111': { roots: ['~/proj'] } } }));
  assert.deepEqual(m.discover({ home: s.home, env: s.env }).plugins, []);
  assert.deepEqual(m.discover({ home: s.home, env: { ...s.env, KEEL_CONFIG_DIR: join(s.d, 'nowhere') } }).plugins, []);
});

test('discover: the highest version wins when two projects load different folders of one plugin', async () => {
  const s = setup();
  const m = await load();
  // a second project loads an installed (older) copy
  const cache = join(s.d, 'cache', 'fake', '1.0.0');
  put(join(cache, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'fake', version: '1.0.0' }));
  put(join(cache, 'keel-plugin.json'), JSON.stringify({ board: { pages: [{ id: 'old', title: 'Old', entry: 'board/old.tsx' }] } }));
  put(join(cache, 'board', 'old.tsx'), PAGE);
  mkdirSync(join(s.d, 'proj2'), { recursive: true });
  put(join(s.d, 'claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'fake@other': [{ scope: 'local', projectPath: join(s.d, 'proj2'), installPath: cache, version: '1.0.0' }] } }));
  put(
    join(s.d, 'keel', 'projects.json'),
    JSON.stringify({ projects: { 'proj-aaa111': { roots: [join(s.d, 'proj')], keelPluginsApplied: ['fake@mk'] }, 'proj-bbb222': { roots: [join(s.d, 'proj2')], keelPluginsApplied: ['fake@other'] } } }),
  );
  const [p] = m.discover({ home: s.home, env: s.env }).plugins;
  assert.equal(p.version, '1.2.0');
  assert.deepEqual(p.projects, ['proj-aaa111', 'proj-bbb222']);
  assert.deepEqual(p.pages.map((x: { id: string }) => x.id), ['messages']);
});

test('readPages: bad ids, duplicates, entries outside the plugin, at its root or missing are left out with a reason', async () => {
  const s = setup();
  const m = await load();
  put(join(s.fake, 'top.tsx'), PAGE);
  put(join(s.fake, 'board', 'ok.tsx'), PAGE);
  const { pages, problems } = m.readPages('fake', s.fake) as { pages: unknown[]; problems: unknown[] };
  assert.equal(pages.length, 1);
  assert.equal(problems.length, 0);
  const manifest = (list: unknown[]) => put(join(s.fake, 'keel-plugin.json'), JSON.stringify({ board: { pages: list } }));
  manifest([
    { id: 'Bad_Id', title: 'x', entry: 'board/ok.tsx' },
    { id: 'dup', title: 'x', entry: 'board/ok.tsx' },
    { id: 'dup', title: 'y', entry: 'board/ok.tsx' },
    { id: 'up', title: 'x', entry: '../outside.tsx' },
    { id: 'abs', title: 'x', entry: '/etc/passwd.tsx' },
    { id: 'root', title: 'x', entry: 'top.tsx' },
    { id: 'gone', title: 'x', entry: 'board/gone.tsx' },
    { id: 'ext', title: 'x', entry: 'board/ok.css' },
    { id: 'good', title: '  A\u0007 title  ', entry: './board/ok.tsx' },
  ]);
  const r = m.readPages('fake', s.fake) as { pages: { id: string; title: string }[]; problems: { message: string }[] };
  assert.deepEqual(r.pages.map((p) => [p.id, p.title]), [['dup', 'x'], ['good', 'A title']]);
  assert.equal(r.problems.length, 7);
  assert.ok(r.problems.some((p) => /must be in a folder/.test(p.message)));
  assert.ok(r.problems.some((p) => /declared twice/.test(p.message)));
});

test('readPages: an entry that is a symlink out of the plugin is refused', async () => {
  const s = setup();
  const m = await load();
  put(join(s.d, 'elsewhere', 'evil.tsx'), PAGE);
  symlinkSync(join(s.d, 'elsewhere'), join(s.fake, 'linked'));
  put(join(s.fake, 'keel-plugin.json'), JSON.stringify({ board: { pages: [{ id: 'evil', title: 'e', entry: 'linked/evil.tsx' }] } }));
  const r = m.readPages('fake', s.fake) as { pages: unknown[]; problems: { message: string }[] };
  assert.equal(r.pages.length, 0);
  assert.match(r.problems[0].message, /outside the plugin/);
});

test('sync: copies the page\'s folder (no node_modules, dot files, symlinks) and writes the registry', async () => {
  const s = setup();
  const m = await load();
  symlinkSync(join(s.d, 'proj'), join(s.fake, 'board', 'link'));
  const web = join(s.d, 'web');
  mkdirSync(web);
  const summary = m.sync(web, { discovered: m.discover({ home: s.home, env: s.env }) });
  const dir = join(web, 'plugin-pages', 'fake', 'messages');
  assert.ok(existsSync(join(dir, 'messages.tsx')));
  assert.ok(existsSync(join(dir, 'lib', 'helper.ts')));
  assert.ok(!existsSync(join(dir, 'node_modules')));
  assert.ok(!existsSync(join(dir, '.hidden.ts')));
  assert.ok(!existsSync(join(dir, 'link')));
  assert.ok(!existsSync(join(web, 'plugin-pages', 'fake', 'other.sh')));
  assert.deepEqual(summary.problems, []);
  assert.deepEqual(summary.included.map((p: { plugin: string; id: string }) => `${p.plugin}/${p.id}`), ['fake/messages']);
  const registry = readFileSync(join(web, 'plugin-pages', 'registry.ts'), 'utf8');
  assert.match(registry, /plugin: "fake",/);
  assert.match(registry, /title: "Messages",/);
  assert.match(registry, /import\("\.\/fake\/messages\/messages"\)/);
});

test('sync: a page is its entry and what it imports from its folder: a sibling page, even a broken one, is not part of it', async () => {
  const s = setup([
    { id: 'messages', title: 'Messages', entry: 'board/messages.tsx' },
    { id: 'other', title: 'Other', entry: 'board/other.tsx' },
  ]);
  const m = await load();
  put(join(s.fake, 'board', 'other.tsx'), `import { PageShell } from '@keel-board/sdk';\nimport './missing';\nimport 'lodash';\nexport default () => null;\n`);
  put(join(s.fake, 'board', 'assets', 'style.css'), 'a{}');
  put(join(s.fake, 'board', 'lib', 'helper.ts'), `import './../assets/style.css';\nexport * from './deep';\n`);
  put(join(s.fake, 'board', 'lib', 'deep', 'index.ts'), 'export const deep = 1;\n');
  const web = join(s.d, 'web');
  mkdirSync(web);
  const summary = m.sync(web, { discovered: m.discover({ home: s.home, env: s.env }) });
  assert.deepEqual(summary.included.map((p: { id: string }) => p.id), ['messages']);
  assert.equal(summary.problems.length, 1);
  assert.equal(summary.problems[0].page, 'other');
  assert.match(summary.problems[0].message, /"\.\/missing", which is not a file/);
  assert.match(summary.problems[0].message, /"lodash"/);
  const dir = join(web, 'plugin-pages', 'fake', 'messages');
  assert.ok(existsSync(join(dir, 'lib', 'deep', 'index.ts')), 'followed through a folder index');
  assert.ok(existsSync(join(dir, 'assets', 'style.css')), 'a stylesheet it imports comes along');
  assert.ok(!existsSync(join(dir, 'other.tsx')), 'the sibling page is not copied');
  assert.ok(!existsSync(join(web, 'plugin-pages', 'fake', 'other')));
});

test('sync: --exclude leaves a page out; --none writes the empty registry, the one committed in the repository', async () => {
  const s = setup();
  const m = await load();
  const web = join(s.d, 'web');
  mkdirSync(web);
  const found = m.discover({ home: s.home, env: s.env });
  const some = m.sync(web, { discovered: found, exclude: ['fake/messages'] });
  assert.deepEqual(some.included, []);
  assert.ok(!existsSync(join(web, 'plugin-pages', 'fake')));
  m.sync(web, { discovered: found });
  m.sync(web, { discovered: found, none: true });
  assert.ok(!existsSync(join(web, 'plugin-pages', 'fake')), 'the copied folders go too');
  const committed = readFileSync(fileURLToPath(new URL('../plugin-pages/registry.ts', import.meta.url)), 'utf8');
  assert.equal(readFileSync(join(web, 'plugin-pages', 'registry.ts'), 'utf8'), committed);
  assert.equal(m.registrySource([]), committed);
});

test('sync: a page importing anything but react, the SDK and its own files is left out, with the reason', async () => {
  const s = setup();
  const m = await load();
  put(join(s.fake, 'board', 'messages.tsx'), `${PAGE}\nimport fs from 'node:fs';\nimport x from '../keel-plugin.json';\nconst y = import('lodash');\n// import z from 'commented-out';\n`);
  const web = join(s.d, 'web');
  mkdirSync(web);
  const summary = m.sync(web, { discovered: m.discover({ home: s.home, env: s.env }) });
  assert.deepEqual(summary.included, []);
  assert.equal(summary.problems.length, 1);
  const msg = summary.problems[0].message as string;
  assert.match(msg, /"node:fs"/);
  assert.match(msg, /"\.\.\/keel-plugin\.json"/);
  assert.match(msg, /"lodash"/);
  assert.doesNotMatch(msg, /commented-out/);
  assert.ok(!existsSync(join(web, 'plugin-pages', 'fake')));
});

test('hash: "none" without pages; a change in any file of a page, or its version, changes it', async () => {
  const s = setup();
  const m = await load();
  const hash = (): string => m.hashPages(m.discover({ home: s.home, env: s.env }).plugins);
  const a = hash();
  assert.match(a, /^[0-9a-f]{24}$/);
  assert.equal(hash(), a);
  put(join(s.fake, 'board', 'lib', 'helper.ts'), 'export const helper = 2;\n');
  const b = hash();
  assert.notEqual(b, a);
  put(join(s.fake, 'board', 'node_modules', 'x', 'index.js'), 'ignored');
  assert.equal(hash(), b, 'node_modules is not part of a page');
  put(join(s.fake, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'fake', version: '1.3.0' }));
  assert.notEqual(hash(), b);
  assert.equal(m.hashPages([]), 'none');
});

test('culprits: the pages a build log names, among the pages in the build', async () => {
  const m = await load();
  const included = [
    { plugin: 'fake', id: 'messages' },
    { plugin: 'fake', id: 'rules' },
  ];
  const log = 'Failed to compile.\n\n\u001b[31m./plugin-pages/fake/rules/rules.tsx:12:3\u001b[0m\nType error: nope\n./plugin-pages/other/x/y.tsx:1:1\n';
  assert.deepEqual(m.culprits(log, included), ['fake/rules']);
  assert.deepEqual(m.culprits('Error in app/page.tsx', included), []);
});

test('report: entries for what was left out, ErrorEntry-shaped; a later clean build marks them resolved', async () => {
  const s = setup();
  const m = await load();
  const data = join(s.d, 'data');
  const summary = {
    included: [{ plugin: 'fake', id: 'rules' }],
    problems: [{ plugin: 'fake', page: 'messages', message: 'messages.tsx imports "lodash"' }],
  };
  const log = 'x\n./plugin-pages/fake/rules/rules.tsx:12:3\nType error: nope\n';
  const t0 = new Date('2026-12-18T10:00:00Z');
  m.report(data, summary, { excluded: 'fake/rules', log }, t0);
  const read = () => JSON.parse(readFileSync(join(data, 'plugin-page-errors.json'), 'utf8')).entries;
  let entries = read();
  assert.deepEqual(entries.map((e: { key: string }) => e.key).sort(), ['plugin-page:fake/messages', 'plugin-page:fake/rules']);
  const rules = entries.find((e: { key: string }) => e.key === 'plugin-page:fake/rules');
  assert.match(rules.message, /Type error: nope/);
  assert.equal(rules.resolvedAt, null);
  assert.equal(rules.count, 1);
  assert.equal(typeof rules.firstAt, 'string');
  assert.equal(typeof rules.title, 'string');

  // the same failure again counts
  m.report(data, summary, { excluded: 'fake/rules', log }, new Date('2026-12-18T11:00:00Z'));
  assert.equal(read().find((e: { key: string }) => e.key === 'plugin-page:fake/rules').count, 2);

  // a clean build: both resolved, kept
  m.report(data, { included: [], problems: [] }, {}, new Date('2026-12-19T10:00:00Z'));
  entries = read();
  assert.equal(entries.length, 2);
  assert.ok(entries.every((e: { resolvedAt: string | null }) => e.resolvedAt === '2026-12-19T10:00:00.000Z'));

  // …and gone after a week
  m.report(data, { included: [], problems: [] }, {}, new Date('2026-12-30T10:00:00Z'));
  assert.deepEqual(read(), []);
});

test('report: when no page can be blamed, every page of the build is named', async () => {
  const s = setup();
  const m = await load();
  const data = join(s.d, 'data');
  m.report(data, { included: [{ plugin: 'fake', id: 'a' }, { plugin: 'fake', id: 'b' }], problems: [] }, { excluded: '*', log: 'Error: something broke\nmore\n' });
  const entries = JSON.parse(readFileSync(join(data, 'plugin-page-errors.json'), 'utf8')).entries;
  assert.equal(entries.length, 2);
  assert.match(entries[0].message, /every plugin page was left out/);
  assert.match(entries[0].message, /something broke/);
});

test('the command line: list, hash, sync --out, culprits (exit 3 with no pages), report', async () => {
  const s = setup();
  const run = (...args: string[]) => spawnSync(process.execPath, [scriptPath, ...args], { env: { ...process.env, ...s.env }, encoding: 'utf8' });
  const list = JSON.parse(run().stdout);
  assert.equal(list.plugins[0].plugin, 'fake');
  assert.match(run('hash').stdout.trim(), /^[0-9a-f]{24}$/);
  const web = join(s.d, 'web');
  mkdirSync(web);
  const out = join(s.d, 'summary.json');
  const sync = run('sync', web, '--out', out);
  assert.equal(sync.status, 0, sync.stderr);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).included[0].id, 'messages');
  const log = join(s.d, 'build.log');
  writeFileSync(log, './plugin-pages/fake/messages/messages.tsx:1:1\nType error\n');
  assert.equal(run('culprits', log, out).stdout.trim(), 'fake/messages');
  const empty = join(s.d, 'empty.json');
  writeFileSync(empty, JSON.stringify({ included: [], problems: [] }));
  assert.equal(run('culprits', log, empty).status, 3);
  const data = join(s.d, 'data');
  assert.equal(run('report', data, out, '--excluded', 'fake/messages', '--log', log).status, 0);
  assert.equal(JSON.parse(readFileSync(join(data, 'plugin-page-errors.json'), 'utf8')).entries[0].key, 'plugin-page:fake/messages');
  assert.equal(run('nonsense').status, 1);
});

// The shared fixture (plugins/keel/scripts/lib/fixtures/keel-root.json): key <plugin>@<marketplace>, projectRoot = cwd.
// KEEL_ROOT_<NAME> is the shell's and liveRoot's; Claude Code's own view (findPluginFolder) has no such override.
for (const c of fixtureCases.filter((x) => !x.env)) {
  test(`plugin-pages findPluginFolder fixture: ${c.name}`, async () => {
    const l = layOut(c);
    try {
      const { findPluginFolder } = await load();
      assert.equal(findPluginFolder(`${c.plugin}@${c.marketplace ?? 'keel'}`, l.cwd, join(l.home, '.claude'), join(l.home, '.keel', 'config'), l.home), l.want);
    } finally {
      l.cleanup();
    }
  });
}
