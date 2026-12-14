// The remove command's placeholders become quoted references to env vars, never the values (lib/removeCommand.ts).
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { normalizeRemoveCommand, substitutePlaceholders } from '@/lib/removeCommand';

test('substitutePlaceholders: a bare placeholder becomes one quoted variable reference', () => {
  assert.equal(substitutePlaceholders('remove_worktree -D {{path}}'), 'remove_worktree -D "${KEEL_WORKTREE}"');
  assert.equal(
    substitutePlaceholders('x {{identifier}} {{title}} {{path}}'),
    'x "${KEEL_IDENTIFIER}" "${KEEL_TITLE}" "${KEEL_WORKTREE}"',
  );
  assert.equal(substitutePlaceholders('rm -rf {{path}}/x-{{title}}.txt'), 'rm -rf "${KEEL_WORKTREE}"/x-"${KEEL_TITLE}".txt');
  assert.equal(substitutePlaceholders('no placeholder here'), 'no placeholder here');
  assert.equal(substitutePlaceholders('{{unknown}} {{path'), '{{unknown}} {{path', 'only the three names');
});

test('substitutePlaceholders: inside quotes the quoting already there is kept', () => {
  assert.equal(substitutePlaceholders('rm "{{path}}"'), 'rm "${KEEL_WORKTREE}"');
  assert.equal(substitutePlaceholders('echo "a {{title}} b"'), 'echo "a ${KEEL_TITLE} b"');
  assert.equal(substitutePlaceholders("echo '{{title}}'"), `echo ''"\${KEEL_TITLE}"''`, 'the single quotes are closed around the reference');
  assert.equal(substitutePlaceholders('echo "it\'s {{title}}" {{path}}'), 'echo "it\'s ${KEEL_TITLE}" "${KEEL_WORKTREE}"', 'a single quote inside double quotes opens nothing');
  assert.equal(substitutePlaceholders('echo \\"{{title}}'), 'echo \\""${KEEL_TITLE}"', 'an escaped quote opens nothing');
});

test('substitutePlaceholders: the substituted command never contains the value', () => {
  const evil = '$(touch pwned); `touch pwned`; "; touch pwned; "';
  for (const cmd of ['x {{title}}', 'x "{{title}}"', "x '{{title}}'"]) {
    assert.ok(!substitutePlaceholders(cmd).includes('pwned'), cmd);
    assert.ok(!substitutePlaceholders(cmd).includes(evil), cmd);
  }
});

const zsh = existsSync('/bin/zsh') ? '/bin/zsh' : null;

test('substitutePlaceholders: run through eval, a hostile title is only text', { skip: zsh === null }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'ks-rc-'));
  try {
    const evil = `x'; touch "${join(dir, 'pwned')}"; echo '$(touch ${join(dir, 'pwned2')})\`touch ${join(dir, 'pwned3')}\``;
    const env = { ...process.env, KEEL_WORKTREE: '/wt/with space', KEEL_IDENTIFIER: 'KAR-1', KEEL_TITLE: evil };
    for (const cmd of ['printf "%s|" {{path}} {{identifier}} {{title}}', 'printf "%s|" "{{path}}" "{{identifier}}" "{{title}}"', "printf '%s|' '{{path}}' '{{title}}'"]) {
      const r = spawnSync(zsh!, ['-c', 'eval "$KEEL_CMD"'], { env: { ...env, KEEL_CMD: substitutePlaceholders(cmd) }, cwd: dir, encoding: 'utf8' });
      assert.equal(r.status, 0, `${cmd}: ${r.stderr}`);
      assert.ok(r.stdout.startsWith('/wt/with space|'), `${cmd}: one word for the path (${r.stdout})`);
      assert.ok(r.stdout.includes(evil + '|'), `${cmd}: the title arrives whole (${r.stdout})`);
    }
    for (const n of ['pwned', 'pwned2', 'pwned3']) assert.equal(existsSync(join(dir, n)), false, `${n} must not exist`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeRemoveCommand: the old remove_worktree, wherever it stands as a command, runs as keel worktree remove', () => {
  assert.equal(normalizeRemoveCommand('remove_worktree -D {{path}}'), 'keel worktree remove -D {{path}}');
  assert.equal(normalizeRemoveCommand('ks-home && remove_worktree -D {{path}}'), 'ks-home && keel worktree remove -D {{path}}');
  assert.equal(normalizeRemoveCommand('cd ~/git/agent-works && remove_worktree -D {{path}}'), 'cd ~/git/agent-works && keel worktree remove -D {{path}}');
  assert.equal(normalizeRemoveCommand('a; remove_worktree x || remove_worktree y'), 'a; keel worktree remove x || keel worktree remove y');
  // not a command: an argument, or part of another name
  assert.equal(normalizeRemoveCommand('echo remove_worktree'), 'echo remove_worktree');
  assert.equal(normalizeRemoveCommand('my_remove_worktree -D {{path}}'), 'my_remove_worktree -D {{path}}');
  assert.equal(normalizeRemoveCommand('keel worktree remove -D {{path}}'), 'keel worktree remove -D {{path}}');
});
