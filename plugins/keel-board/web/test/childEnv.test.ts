// The board server's copy of lib/child-env.ts: what its loaders put into process.env does not reach
// the commands the board starts (a session's commands could read it). Fake values only.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { childEnv, loadedNames } from '@/lib/child-env';
import { loadDataEnv } from '@/lib/envfile';

test('the server loaders record what they load; childEnv leaves it out and keeps what the environment had', () => {
  const dir = mkdtempSync(join(tmpdir(), 'child-env-'));
  const security = join(dir, 'security');
  writeFileSync(security, `#!/bin/bash\ncase "$*" in *SLACK_TOKEN*) printf 'fake-slack-token' ;; *) exit 44 ;; esac\n`);
  chmodSync(security, 0o755);
  mkdirSync(join(dir, 'config'));
  const envFile = join(dir, '.env');
  writeFileSync(envFile, 'POCKETBASE_ADMIN_PASSWORD=fake-pb\nKEPT=from-file\n');
  process.env.KEEL_SECURITY_BIN = security;
  process.env.KEEL_CONFIG_DIR = join(dir, 'config');
  process.env.KEPT = 'real-env';
  loadDataEnv(envFile);
  assert.equal(process.env.SLACK_TOKEN, 'fake-slack-token');
  const names = loadedNames();
  assert.ok(names.includes('SLACK_TOKEN') && names.includes('POCKETBASE_ADMIN_PASSWORD'));
  assert.ok(!names.includes('KEPT'));
  const env = childEnv();
  assert.equal(env.SLACK_TOKEN, undefined);
  assert.equal(env.POCKETBASE_ADMIN_PASSWORD, undefined);
  assert.equal(env.KEPT, 'real-env');
  assert.equal(process.env.SLACK_TOKEN, 'fake-slack-token');
});
