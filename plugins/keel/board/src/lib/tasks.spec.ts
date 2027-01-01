// Run: npm test. A card's task list, from Claude Code's folder or the unit's own.
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { TaskLists, taskDirs } from './tasks.js';

const T = mkdtempSync(join(tmpdir(), 'board-tasks-'));
after(() => rmSync(T, { recursive: true, force: true }));
const put = (p: string, v: unknown, at?: number): void => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v));
  if (at) utimesSync(p, at, at);
};
const task = (id: string, status = 'pending', more: object = {}) => ({ id, subject: `t${id}`, description: 'long', status, blocks: [], blockedBy: [], ...more });
const home = join(T, 'home');
const card = (name: string) => ({ worktreeDir: join(T, name), stateYamlPath: join(T, name, 'workflow/me/units/u/state.yaml') });

test("taskDirs: the unit's folder, and Claude Code's by the worktree's id, else its branch; never a path", () => {
  const u = card('a');
  const own = join(dirname(u.stateYamlPath), 'tasks');
  assert.deepEqual(taskDirs(u, home), [own]);
  put(join(T, 'gitdir/HEAD'), 'ref: refs/heads/me/abc-1\n');
  put(join(u.worktreeDir, '.git'), `gitdir: ${join(T, 'gitdir')}\n`);
  assert.deepEqual(taskDirs(u, home), [own, join(home, '.claude/tasks/me-abc-1')]);
  put(join(u.worktreeDir, '.claude/settings.local.json'), { env: { CLAUDE_CODE_TASK_LIST_ID: 'proj-abc-1' } });
  assert.deepEqual(taskDirs(u, home)[1], join(home, '.claude/tasks/proj-abc-1'));
  for (const id of ['../x', '..', '/etc']) {
    put(join(u.worktreeDir, '.claude/settings.local.json'), { env: { CLAUDE_CODE_TASK_LIST_ID: id } });
    assert.equal(taskDirs(u, home).length, 1, id);
  }
});

test('scan: what the board shows, in number order; changed only when a file did', () => {
  const u = card('b'), dir = join(dirname(u.stateYamlPath), 'tasks'), lists = new TaskLists(home);
  assert.equal(lists.scan([u]), false);
  assert.equal(lists.get(u.stateYamlPath), null);
  put(join(dir, '1.json'), task('1', 'completed'));
  put(join(dir, '2.json'), task('2', 'in_progress', { owner: 'helper' }));
  put(join(dir, '10.json'), task('10', 'pending', { blockedBy: ['1', '2'] }));
  put(join(dir, '.highwatermark'), '10');
  assert.equal(lists.scan([u]), true);
  assert.deepEqual(lists.get(u.stateYamlPath), [
    { id: '1', subject: 't1', status: 'completed' },
    { id: '2', subject: 't2', status: 'in_progress', owner: 'helper' },
    { id: '10', subject: 't10', status: 'pending', waitsFor: ['2'] },
  ]);
  assert.equal(lists.scan([u]), false);
  put(join(dir, '2.json'), '{ half');
  assert.equal(lists.scan([u]), false, 'in the middle of a write: the last good list stays');
  assert.equal(lists.get(u.stateYamlPath)?.length, 3);
  rmSync(dir, { recursive: true });
  assert.equal(lists.scan([u]), true);
  assert.equal(lists.get(u.stateYamlPath), null);
});

test('scan: with a list in both apps the one written last counts; a card that is gone is forgotten', () => {
  const u = card('c'), lists = new TaskLists(home);
  put(join(u.worktreeDir, '.claude/settings.local.json'), { env: { CLAUDE_CODE_TASK_LIST_ID: 'proj-c' } });
  put(join(home, '.claude/tasks/proj-c/1.json'), task('1', 'pending', { subject: 'from claude' }), 2000);
  put(join(dirname(u.stateYamlPath), 'tasks/1.json'), task('1', 'pending', { subject: 'from codex' }), 1000);
  lists.scan([u]);
  assert.equal(lists.get(u.stateYamlPath)?.[0].subject, 'from claude');
  put(join(dirname(u.stateYamlPath), 'tasks/1.json'), task('1', 'pending', { subject: 'from codex' }), 3000);
  assert.equal(lists.scan([u]), true);
  assert.equal(lists.get(u.stateYamlPath)?.[0].subject, 'from codex');
  assert.equal(lists.scan([]), true);
  assert.equal(lists.get(u.stateYamlPath), null);
});
