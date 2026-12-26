// The board's plugin pages (lib/pluginPages.ts): finding a page in the registry, the tabs for the selected project,
// and that the registry committed in the repository is the empty one the generator writes.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findPluginPage, pluginPagePath, pluginsOnHere, pluginTabs } from '@/lib/pluginPages';
import { PLUGIN_PAGES } from '@/plugin-pages/registry';

const registry = [
  { plugin: 'keel-messaging', id: 'messages', title: 'Messages' },
  { plugin: 'keel-messaging', id: 'rules', title: 'Rules' },
  { plugin: 'other', id: 'notes', title: 'Notes' },
];

test('findPluginPage: the plugin and the id together; anything else is null', () => {
  assert.equal(findPluginPage(registry, 'keel-messaging', 'rules')?.title, 'Rules');
  assert.equal(findPluginPage(registry, 'other', 'rules'), null);
  assert.equal(findPluginPage(registry, 'keel-messaging', 'nope'), null);
  assert.equal(findPluginPage([], 'keel-messaging', 'messages'), null);
});

test('pluginTabs: a tab per page of a plugin the selected project has, in registry order', () => {
  assert.deepEqual(pluginTabs(registry, ['keel-messaging']), [
    { href: '/p/keel-messaging/messages', label: 'Messages' },
    { href: '/p/keel-messaging/rules', label: 'Rules' },
  ]);
  assert.deepEqual(pluginTabs(registry, ['other', 'keel']).map((t) => t.label), ['Notes']);
  assert.deepEqual(pluginTabs(registry, ['unknown']), []);
});

test('pluginTabs: none while the project row does not publish `plugins` (or lists none)', () => {
  assert.deepEqual(pluginTabs(registry, undefined), []);
  assert.deepEqual(pluginTabs(registry, null), []);
  assert.deepEqual(pluginTabs(registry, []), []);
});

test('pluginsOnHere: the board’s own device’s list for the project; another device’s list, another project, or none published is undefined', () => {
  const devices: Array<{ deviceId: string; projectPlugins?: Record<string, string[]> }> = [
    { deviceId: 'me', projectPlugins: { 'p-1': ['keel', 'keel-messaging'], 'p-2': [] } },
    { deviceId: 'other', projectPlugins: { 'p-1': ['keel'], 'p-3': ['keel-board'] } },
    { deviceId: 'bare' },
  ];
  assert.deepEqual(pluginsOnHere(devices, 'me', 'p-1'), ['keel', 'keel-messaging']);
  assert.deepEqual(pluginsOnHere(devices, 'me', 'p-2'), [], 'an empty list is published: no tabs, and the page says it is off');
  assert.equal(pluginsOnHere(devices, 'me', 'p-3'), undefined, 'only the other device has p-3');
  assert.equal(pluginsOnHere(devices, 'bare', 'p-1'), undefined);
  assert.equal(pluginsOnHere(devices, 'gone', 'p-1'), undefined);
  assert.equal(pluginsOnHere(devices, null, 'p-1'), undefined);
  assert.equal(pluginsOnHere(devices, 'me', null), undefined);
});

test('pluginPagePath: the address of a page', () => {
  assert.equal(pluginPagePath('my.plugin', 'a-b'), '/p/my.plugin/a-b');
});

test('the registry in the repository is empty (dev, tests and type checks run without plugins)', () => {
  assert.deepEqual(PLUGIN_PAGES, []);
  assert.match(readFileSync(fileURLToPath(new URL('../plugin-pages/registry.ts', import.meta.url)), 'utf8'), /PLUGIN_PAGES: PluginPageEntry\[\] = \[\];/);
});
