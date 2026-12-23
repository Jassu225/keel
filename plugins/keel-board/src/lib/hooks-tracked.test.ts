// The keel-board hooks' project check (scripts/_common.sh): a folder is followed
// when its common git dir is a key of <dataDir>/tracked.json (spec D6). Runs
// the real script under /bin/bash with a throwaway data folder, and a stand-in
// `git` on PATH (no repository needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const COMMON = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', '_common.sh');

function setup(tracked: ((repo: string) => Record<string, unknown>) | null) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ksf-hook-')));
  const data = join(base, 'data');
  const bin = join(base, 'bin');
  const repo = join(base, 'repo');
  const other = join(base, 'other');
  for (const d of [data, bin, join(repo, '.git'), join(other, '.git')]) mkdirSync(d, { recursive: true });
  // git rev-parse --git-common-dir: "<cwd>/.git" (absolute), as git prints it in a worktree.
  writeFileSync(join(bin, 'git'), '#!/bin/bash\n[ "$1" = "-C" ] && cd "$2" && shift 2\n[ -d .git ] || exit 128\nprintf "%s/.git\\n" "$PWD"\n');
  chmodSync(join(bin, 'git'), 0o755);
  if (tracked) writeFileSync(join(data, 'tracked.json'), JSON.stringify(tracked(repo)));
  return { base, data, bin, repo, other };
}

function run(env: { data: string; bin: string; base: string }, script: string) {
  return spawnSync('/bin/bash', ['-c', `set -euo pipefail; . "${COMMON}"; init_data_dir x; ${script}`], {
    env: { PATH: `${env.bin}:/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin`, HOME: env.base, KEEL_BOARD_DATA: env.data },
    encoding: 'utf8',
  });
}

const one = (repo: string) => ({ [`${repo}/.git`]: { id: 'karmasuite-k3f9x2', name: 'karmasuite', root: repo, backup: true } });

test('hooks: a folder in a followed project passes, with its project id; others exit 0 silently', () => {
  const t = setup(one);
  const inside = run(t, `require_in_project "${t.repo}"; echo "in:$PROJECT_ID:$PROJECT_NAME:$PROJECT_COUNT"`);
  assert.equal(inside.status, 0, inside.stderr);
  assert.equal(inside.stdout.trim(), 'in:karmasuite-k3f9x2:karmasuite:1');
  const outside = run(t, `require_in_project "${t.other}"; echo reached`);
  assert.equal(outside.status, 0);
  assert.equal(outside.stdout, '', 'an unfollowed folder: silent exit');
  const notRepo = run(t, `require_in_project "${t.base}"; echo reached`);
  assert.equal(notRepo.status, 0);
  assert.equal(notRepo.stdout, '');
});

test('hooks: no tracked.json (the daemon has not run) follows nothing', () => {
  const t = setup(null);
  const r = run(t, `require_in_project "${t.repo}"; echo reached`);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('hooks: events carry the project; notices name it when several are followed', () => {
  const two = (repo: string) => ({
    ...one(repo),
    '/somewhere/else/.git': { id: 'other-a1b2c3', name: 'other', root: '/somewhere/else', backup: true },
  });
  const t = setup(two);
  const r = run(t, `require_in_project "${t.repo}"; append_event sid-1 Stop sid-1-1 "${t.repo}"; build_notify_fields "" main; echo "$NOTIFY_LABEL"`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'karmasuite · keel-board');
  const ev = JSON.parse(readFileSync(join(t.data, 'events.jsonl'), 'utf8').trim());
  assert.equal(ev.projectId, 'karmasuite-k3f9x2');
  assert.equal(ev.kind, 'Stop');
  assert.equal(ev.sessionId, 'sid-1');
});

test("hooks: KEEL_APP=codex (keel's Codex hook) marks the event and names Codex; Claude Code's stay as they were", () => {
  const t = setup(one);
  const say = `require_in_project "${t.repo}"; append_event sid PermissionRequest id "${t.repo}"; echo "$AGENT_NAME"`;
  const claude = run(t, say);
  const codex = spawnSync('/bin/bash', ['-c', `set -euo pipefail; . "${COMMON}"; init_data_dir x; ${say}`], {
    env: { PATH: `${t.bin}:/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin`, HOME: t.base, KEEL_BOARD_DATA: t.data, KEEL_APP: 'codex' },
    encoding: 'utf8',
  });
  assert.deepEqual([claude.stdout.trim(), codex.stdout.trim()], ['Claude', 'Codex'], codex.stderr);
  const apps = readFileSync(join(t.data, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).app);
  assert.deepEqual(apps, [undefined, 'codex']);
});
