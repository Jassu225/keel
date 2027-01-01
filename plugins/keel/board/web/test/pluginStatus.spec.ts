// Settings → Plugins (lib/pluginStatus.ts): every Mac's published status side by side.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { cellId, externalArgs, keelArgs, pluginTable, setupLeft, versionOrder } from '@/lib/pluginStatus';
import type { DeviceDoc, PluginStatusDoc } from '@/lib/types';

const mac = (deviceId: string, label: string, pluginStatus?: PluginStatusDoc, over: Partial<DeviceDoc> = {}): DeviceDoc => ({ deviceId, label, pluginStatus, ...over }) as DeviceDoc;
const ok = (version: string) => ({ state: 'ok', version });
const status = (plugins: PluginStatusDoc['projects'][string]['plugins'], over: Partial<PluginStatusDoc['projects'][string]> = {}, doc: Partial<PluginStatusDoc> = {}): PluginStatusDoc => ({
  at: '2026-12-24T00:00:00Z', apps: ['claude', 'codex'], projects: { p: { applied: true, plugins, ...over } }, ...doc,
});

test('versionOrder', () => {
  assert.equal(versionOrder('2.9.0', '2.10.0'), -1);
  assert.equal(versionOrder('1.0.0', '1.0.0'), 0);
  assert.equal(versionOrder('1.0.1', '1.0.0'), 1);
});

test('this Mac first, a row per plugin of any Mac, keel on top, others’ marketplaces last', () => {
  const t = pluginTable(
    [
      mac('b', 'B', status([{ key: 'keel@keel', claude: ok('1.0.0') }, { key: 'x@other', claude: ok('1.0.0') }], {}, { apps: ['claude'] })),
      mac('a', 'A', status([{ key: 'keel@keel', claude: ok('1.0.0'), codex: ok('1.0.0') }, { key: 'keel-board@keel', claude: ok('1.0.0'), codex: { state: 'none', why: 'w' } }])),
      mac('z', 'Z', undefined, { forgotten: true }),
    ],
    'a', 'p', null,
  );
  assert.deepEqual(t.macs.map((m) => [m.deviceId, m.self, m.apps]), [['a', true, ['claude', 'codex']], ['b', false, ['claude']]]);
  assert.deepEqual(t.rows.map((r) => r.key), ['keel@keel', 'keel-board@keel', 'x@other']);
  assert.deepEqual(t.rows[1].cells[cellId('a', 'codex')], { text: 'Claude Code only', tone: 'quiet', why: 'w' });
  const other = pluginTable([mac('a', 'A', status([{ key: 'keel-tasks@keel', claude: { state: 'none', why: 'w' }, codex: ok('1.0.0') }]))], 'a', 'p', null);
  assert.deepEqual(other.rows[0].cells[cellId('a', 'claude')], { text: 'not needed', tone: 'quiet', why: 'w' }, 'a plugin for Codex only');
  assert.equal(t.rows[1].cells[cellId('b', 'claude')], null, 'not in that Mac’s list');
  assert.deepEqual(t.macs.map((m) => m.toFix), [0, 0]);
});

test('behind another Mac or the newest release: shown, not counted as something to fix', () => {
  const t = pluginTable([mac('a', 'A', status([{ key: 'keel@keel', claude: ok('1.0.0'), codex: ok('1.2.0') }, { key: 'keel-board@keel', claude: ok('0.9.0') }]))], 'a', 'p', { 'keel-board': '0.10.0' });
  assert.equal(t.rows[0].cells[cellId('a', 'claude')]!.text, '1.0.0 → 1.2.0');
  assert.equal(t.rows[1].cells[cellId('a', 'claude')]!.text, '0.9.0 → 0.10.0');
  assert.equal(t.macs[0].toFix, 0);
});

test('a failed install counts once; retry only where applying the list again helps', () => {
  const failed = { state: 'failed', why: 'boom', fix: 'keel setup sync' };
  const t = pluginTable([mac('a', 'A', status([{ key: 'keel@keel', claude: ok('1.0.0'), codex: { state: 'hooks', version: '1.0.0', why: 'w', fix: 'f' } }, { key: 'k@o', claude: failed }], { applied: false, problem: { why: 'boom' } }))], 'a', 'p', null);
  assert.deepEqual([t.macs[0].toFix, t.macs[0].retry], [2, true]);
  assert.deepEqual(t.rows[1].cells[cellId('a', 'claude')], { text: 'install failed', tone: 'bad', why: 'boom', fix: 'keel setup sync' });
  const hooks = pluginTable([mac('a', 'A', status([{ key: 'keel@keel', codex: { state: 'hooks', version: '1.0.0' } }]))], 'a', 'p', null);
  assert.deepEqual([hooks.macs[0].toFix, hooks.macs[0].retry], [1, false]);
});

test('a Mac without the project, without a status, or whose last look failed says so', () => {
  const t = pluginTable([mac('a', 'A', status([], {}, { projects: {} })), mac('b', 'B'), mac('c', 'C', { at: '', apps: [], error: 'no keel', projects: {} })], 'a', 'p', null);
  assert.match(t.macs[0].note!, /not on this Mac/);
  assert.match(t.macs[1].note!, /No status yet/);
  assert.match(t.macs[2].problem!.why, /no keel/);
  assert.deepEqual(t.macs.map((m) => m.toFix), [0, 0, 1]);
});

test('on its way: installed or not, in words', () => {
  const pending = { state: 'pending', why: 'w' };
  const t = pluginTable([mac('a', 'A', status([{ key: 'keel-browser@keel', claude: { ...pending, version: '0.9.0' }, codex: pending }]))], 'a', 'p', null);
  assert.deepEqual([t.rows[0].cells[cellId('a', 'claude')]!.text, t.rows[0].cells[cellId('a', 'codex')]!.text, t.macs[0].toFix], ['0.9.0, not on yet', 'not installed yet', 0]);
});

test('a state this board does not know is shown with its reason', () => {
  const t = pluginTable([mac('a', 'A', status([{ key: 'keel@keel', claude: { state: 'strange', why: 'w' } }]))], 'a', 'p', null);
  assert.deepEqual(t.rows[0].cells[cellId('a', 'claude')], { text: 'strange', tone: 'bad', why: 'w' });
});

test('what isn’t Keel’s: below Keel’s own, programs first; one yes counts once; one taken off the list goes at once', () => {
  const ask = { state: 'ask', why: 'w', fix: 'f' };
  const devices = [
    mac('a', 'A', status([{ key: 'keel@keel', claude: ok('1.0.0') }], { external: [{ key: 'b@mk', claude: ok('1.0.0') }, { key: 'gone@mk', claude: ok('1.0.0') }, { key: 'plannotator', title: 'Plannotator', required: true, claude: ask, codex: ask }] })),
    mac('b', 'B', status([{ key: 'keel@keel', claude: ok('1.0.0') }], { external: [{ key: 'b@mk', claude: ok('2.0.0') }] })),
  ];
  const t = pluginTable(devices, 'a', 'p', null, { 'b@mk': {}, 'new@mk': {} });
  assert.deepEqual(t.rows.map((r) => [r.key, r.name, r.outside?.required]), [['keel@keel', 'keel', undefined], ['plannotator', 'Plannotator', true], ['b@mk', 'b', false], ['new@mk', 'new', false]]);
  assert.equal(t.macs[0].toFix, 1);
  assert.equal(t.rows[2].cells[cellId('a', 'claude')]!.text, '1.0.0 → 2.0.0');
  assert.equal(pluginTable(devices, 'a', 'p', null, { 'b@mk': { updates: false } }).rows[2].cells[cellId('a', 'claude')]!.text, '1.0.0', 'left at its version on purpose');
  assert.equal(pluginTable(devices, 'a', 'p', null).rows.length, 4, 'without the shared settings: what the Macs say');
});

test('the shared list decides Keel’s rows: one just added shows before any Mac has it, one taken off goes at once', () => {
  const devices = [mac('a', 'A', status([{ key: 'keel@keel', claude: ok('1.0.0') }, { key: 'keel-slack@keel', claude: ok('1.0.0') }]))];
  const t = pluginTable(devices, 'a', 'p', null, undefined, ['keel-linear@keel']);
  assert.deepEqual(t.rows.map((r) => r.key), ['keel@keel', 'keel-linear@keel']);
  assert.equal(t.rows[1].cells[cellId('a', 'claude')], null);
  assert.equal(t.macs[0].toFix, 0);
});

test('keelArgs: only what Keel offers', () => {
  const offered = [{ key: 'keel-slack@keel', title: 'Slack', does: '', steps: [] }];
  assert.deepEqual(keelArgs({ action: 'add', key: 'keel-slack@keel' }, offered), ['add', 'keel-slack@keel']);
  assert.deepEqual(keelArgs({ action: 'remove', key: 'keel-slack@keel' }, offered), ['remove', 'keel-slack@keel']);
  for (const b of [{ action: 'seed', key: 'keel-slack@keel' }, { action: 'add', key: 'x@y' }, { action: 'add', key: '--json' }, { action: 'add' }]) assert.equal(keelArgs(b, offered), null);
});

test('externalArgs: a repository, a key, never an option', () => {
  assert.deepEqual(externalArgs({ action: 'add', repo: ' o/r ', plugin: 'p' }), ['add', 'o/r', '--plugin', 'p']);
  assert.deepEqual(externalArgs({ action: 'add', repo: 'https://github.com/o/r' }), ['add', 'https://github.com/o/r']);
  assert.deepEqual(externalArgs({ action: 'updates', key: 'p@mk', on: false }), ['updates', 'p@mk', 'off']);
  for (const b of [{ action: 'add', repo: '--from=x/y' }, { action: 'add', repo: 'p@mk' }, { action: 'add', repo: 'o/r x' }, { action: 'remove', key: '-x' }, { action: 'seed' }]) assert.equal(externalArgs(b), null);
});

test('setupLeft: only what a Mac still needs, by Mac; an older Keel is not known, not missing', () => {
  const ffmpeg = { say: 'ffmpeg', check: 'tool:ffmpeg', run: 'x' };
  const plugin = { key: 'keel-browser@keel', title: 'B', does: '', steps: [ffmpeg] };
  const withSetup = (id: string, setup?: Record<string, boolean>) => mac(id, id.toUpperCase(), { ...status([]), ...(setup ? { setup } : {}) });
  const has = { 'tool:ffmpeg': true };
  const lacks = { 'tool:ffmpeg': false };
  assert.deepEqual(setupLeft(plugin, [withSetup('a', has), withSetup('b', has)], 'a', 'p'), { steps: [], unknown: [], macs: 2 });
  assert.deepEqual(setupLeft(plugin, [withSetup('a', has), withSetup('b', lacks)], 'a', 'p'), { steps: [{ step: ffmpeg, macs: ['b'] }], unknown: [], macs: 2 });
  assert.deepEqual(setupLeft(plugin, [withSetup('a', lacks), withSetup('b')], 'a', 'p', has), { steps: [], unknown: ['b'], macs: 2 }, 'this Mac: as just asked');
});
