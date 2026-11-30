// `ks-flow backup` and `ks-flow briefing` check the copy gate BEFORE they do
// anything (lib/copy-gate.ts providerCopyHold): while the daemon copies this
// device's data into its part of the store, a write command exits non-zero with
// the gate's sentence, uploads nothing and writes nothing. The two tools run as
// child processes with a throwaway home, config and data folder and no store
// reachable (PocketBase, nothing listens); no daemon is started.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { COPY_BLOCK, writeCopyState } from './copy-gate.js';
import { writesBriefing } from './briefing/cli.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const made: string[] = [];
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A throwaway home with a data folder that has a project.conf, and the copy state asked for. */
function home(state: 'copying' | 'done' | null): { env: NodeJS.ProcessEnv; data: string } {
  const root = mkdtempSync(join(tmpdir(), 'ksf-cli-'));
  made.push(root);
  const data = join(root, 'data');
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, 'project.conf'), JSON.stringify({ projectPath: root, commonDir: join(root, '.git'), projectId: 'proj', worktreePaths: [] }));
  writeFileSync(join(data, 'board-settings.json'), JSON.stringify({ gcsArchive: { enabled: false } }));
  if (state) writeCopyState(data, state, 'test');
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    KS_CONFIG_DIR: join(root, 'config'),
    KS_FLOW_DATA: data,
    KS_DEVICE_ID: 'dev-test',
    KS_MEMORY_DIR: '',
    POCKETBASE_URL: 'http://127.0.0.1:1',
  };
  return { env, data };
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv, input = ''): { status: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, ['--import', 'tsx', file, ...args], { cwd: SRC, env, input, encoding: 'utf8', timeout: 60_000 });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

const ITEM = JSON.stringify({ key: 'slack:C1:1', groupKey: 'g', dueAt: '2026-12-01T09:00:00.000Z' });

test('which briefing commands write', () => {
  for (const [c, rest] of [['add', ['f.json']], ['evidence', ['u']], ['run', ['start']], ['run', ['finish', 'x']], ['daily', ['set', '2026-11-30']]] as const) assert.equal(writesBriefing(c, [...rest]), true, c);
  for (const [c, rest] of [['context', []], ['find', []], ['daily', ['get']], ['daily', []]] as const) assert.equal(writesBriefing(c, [...rest]), false, c);
});

test('ks-flow briefing: every writing command exits 2 with the gate’s sentence while copying, before it reads its input or the store', () => {
  const { env } = home('copying');
  const sentence = `not written (${COPY_BLOCK})`;
  for (const args of [['add', '-'], ['evidence', 'u1', '--text', 'x'], ['run', 'start', '--trigger', 'manual'], ['run', 'finish', 'r1', '--cursor', 'x', '--added', '0', '--updated', '0'], ['daily', 'set', '2026-11-30', '--part', 'log-in', '-']]) {
    const r = run('briefing-cli.ts', args, env, ITEM);
    assert.equal(r.status, 2, `${args[0]} ${args[1] ?? ''}: ${r.err}`);
    assert.ok(r.err.includes(sentence), `${args[0]}: ${r.err}`);
    assert.equal(r.out, '');
  }
});

test('ks-flow briefing: a read is not held by the gate (it fails later only because no store is reachable here)', () => {
  const { env } = home('copying');
  for (const args of [['context'], ['find', '--key', 'k'], ['daily', 'get']]) {
    const r = run('briefing-cli.ts', args, env);
    assert.ok(!r.err.includes('copying'), `${args[0]}: ${r.err}`);
  }
});

test('ks-flow backup: copying holds every mode that uploads or writes the index (exit 1, the sentence, nothing else)', () => {
  const { env } = home('copying');
  const sentence = `not written (${COPY_BLOCK})`;
  for (const args of [[], ['--unit', 'KAR-1'], ['--all'], ['--force'], ['--completed'], ['--worktree', '/nowhere', 'KAR-9', '--force'], ['--reindex']]) {
    const r = run('transcript-backup.ts', args, env);
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.err}`);
    assert.ok(r.err.includes(sentence), `${args.join(' ')}: ${r.err}`);
    assert.ok(!/uploading|run [0-9a-f-]+ started/.test(r.out + r.err));
  }
  const j = run('transcript-backup.ts', ['--json'], env);
  assert.equal(j.status, 1);
  assert.deepEqual(JSON.parse(j.out), { ok: false, error: sentence });
});

test('ks-flow backup: history, status and a dry run only read, so the gate does not hold them; and no copying holds nothing', () => {
  const copying = home('copying');
  for (const args of [['--dry-run'], ['--status', '--json']]) {
    const r = run('transcript-backup.ts', args, copying.env);
    assert.ok(!(r.out + r.err).includes('copying its data'), `${args.join(' ')}: ${r.out}${r.err}`);
    assert.equal(r.status, 0);
  }
  const done = home('done');
  const r = run('transcript-backup.ts', ['--unit', 'KAR-1'], done.env);
  assert.ok(!(r.out + r.err).includes('copying its data'));
  assert.equal(r.status, 0, 'archive disabled in the settings: skipped, not held');
});
