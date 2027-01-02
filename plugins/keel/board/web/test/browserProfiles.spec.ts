// What `keel project browser --json` prints, as the board's Settings page reads it, and the arguments it
// runs that command with (lib/browserProfiles.ts).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { browserArgs, parseBrowserChoice } from '@/lib/browserProfiles';

test('the choice, the profiles and the browsers are read, and what is none is left out', () => {
  const out = JSON.stringify({ chosen: 'work', isOn: true, profiles: [{ name: 'work', browser: 'Microsoft Edge' }, { browser: 'x' }, null], browsers: [{ id: 'edge', app: 'Microsoft Edge' }, 1] });
  assert.deepEqual(parseBrowserChoice(out), { chosen: 'work', isOn: true, profiles: [{ name: 'work', browser: 'Microsoft Edge' }], browsers: [{ id: 'edge', app: 'Microsoft Edge' }] });
  assert.deepEqual(parseBrowserChoice('{"chosen":null,"profiles":[]}'), { chosen: null, isOn: false, profiles: [], browsers: [] });
  for (const bad of ['', 'x', '{}', '[]']) assert.equal(parseBrowserChoice(bad), null);
});

test('only known requests become arguments, never an option or a path', () => {
  const base = ['browser', '--project', 'p'];
  assert.deepEqual(browserArgs({ action: 'sign-in' }, 'p'), [...base, '--sign-in']);
  assert.deepEqual(browserArgs({ action: 'choose', profile: '' }, 'p'), [...base, 'none']);
  assert.deepEqual(browserArgs({ action: 'choose', profile: 'work' }, 'p'), [...base, 'work']);
  assert.deepEqual(browserArgs({ action: 'choose', profile: 'work', browser: 'edge' }, 'p'), [...base, '--browser', 'edge', 'work']);
  for (const bad of [null, {}, { action: 'choose' }, { action: 'choose', profile: '--json' }, { action: 'choose', profile: '../x' }, { action: 'choose', profile: 'a', browser: '-x' }])
    assert.equal(browserArgs(bad, 'p'), null, JSON.stringify(bad));
});
