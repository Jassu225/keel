// The address the board reaches PocketBase at is the daemon's reading (src/lib/config.ts configFromEnv):
// only the plugin option names the port, and an empty POCKETBASE_URL is no URL.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { pocketbasePort, pocketbaseUrl } from '@/lib/pbEndpoint';

test('the port is the plugin option; unset, empty or not a number is 8090', () => {
  assert.equal(pocketbasePort({ CLAUDE_PLUGIN_OPTION_pocketbase_port: '8123' }), 8123);
  assert.equal(pocketbasePort({}), 8090);
  assert.equal(pocketbasePort({ CLAUDE_PLUGIN_OPTION_pocketbase_port: '' }), 8090);
  assert.equal(pocketbasePort({ CLAUDE_PLUGIN_OPTION_pocketbase_port: 'abc' }), 8090);
});

test('a raw POCKETBASE_PORT is ignored: no daemon process reads it', () => {
  assert.equal(pocketbasePort({ POCKETBASE_PORT: '9999' }), 8090);
  assert.equal(pocketbaseUrl({ POCKETBASE_PORT: '9999' }), 'http://127.0.0.1:8090');
  assert.equal(pocketbaseUrl({ POCKETBASE_PORT: '9999', CLAUDE_PLUGIN_OPTION_pocketbase_port: '8123' }), 'http://127.0.0.1:8123');
});

test('POCKETBASE_URL wins when it is not empty; an empty one falls back to the local server', () => {
  assert.equal(pocketbaseUrl({ POCKETBASE_URL: 'http://pb.local:1234' }), 'http://pb.local:1234');
  assert.equal(pocketbaseUrl({ POCKETBASE_URL: '' }), 'http://127.0.0.1:8090');
  assert.equal(pocketbaseUrl({ POCKETBASE_URL: '', CLAUDE_PLUGIN_OPTION_pocketbase_port: '8123' }), 'http://127.0.0.1:8123');
});
