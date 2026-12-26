import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountFromConfig, accountHash, claudeConfigFile, readClaudeAccount } from './claude-account.js';

test('accountFromConfig: a hash of the account id only, the same for the same id; null without one', () => {
  const a = accountFromConfig(JSON.stringify({ oauthAccount: { accountUuid: 'u-1', emailAddress: 'x@y.z' } }));
  assert.equal(a, accountHash('u-1'));
  assert.match(a!, /^[0-9a-f]{16}$/);
  assert.ok(!a!.includes('u-1'));
  assert.notEqual(accountHash('u-1'), accountHash('u-2'));
  assert.equal(accountFromConfig(JSON.stringify({ primaryApiKey: 'k' })), null);
  assert.equal(accountFromConfig('not json'), null);
});

test('readClaudeAccount: reads the file, again only after it changed; null when it is missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acct-'));
  const file = join(dir, '.claude.json');
  assert.equal(readClaudeAccount(file), null);
  writeFileSync(file, JSON.stringify({ oauthAccount: { accountUuid: 'u-1' } }));
  assert.equal(readClaudeAccount(file), accountHash('u-1'));
  writeFileSync(file, JSON.stringify({ oauthAccount: { accountUuid: 'u-22' } }));
  assert.equal(readClaudeAccount(file), accountHash('u-22'));
  assert.equal(claudeConfigFile({ CLAUDE_CONFIG_DIR: dir }), file);
});
