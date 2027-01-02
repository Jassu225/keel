// The agents list (lib/agents.ts), the default agent in POST/GET /api/settings, and the card's agent from state.yaml.
// A Mac's own store (a fake one) and a throwaway data folder.
import { strict as assert } from 'node:assert';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Firestore } from 'firebase-admin/firestore';
import { FakeFirestore, localBoard } from './fakeFirestore';
import { GET, POST } from '@/app/api/settings/route';
import { AGENTS, agentId, agentInfo, agentOf, offeredAgents } from '@/lib/agents';
import { installedAgents, onThisMac } from '@/lib/agentsServer';
import { projectAgent, seedEntry, seedPatch } from '@/lib/projectSettings';
import type { WorkUnitDoc } from '@/lib/types';

const fake = new FakeFirestore();
fake.install(Firestore.prototype);

const KARMA = 'karma-ccc333';
const card = (state: Record<string, unknown> | null): Pick<WorkUnitDoc, 'state'> => ({ state });

test('agents: one list; a missing id is Claude Code, an unknown one is shown as itself', () => {
  assert.deepEqual(AGENTS.map((a) => [a.id, a.name]), [['claude', 'Claude Code'], ['codex', 'Codex'], ['grok', 'Grok Build']]);
  for (const v of ['codex']) assert.equal(agentId(v), 'codex');
  for (const v of [undefined, null, '', 'gemini', 5, {}, 'CODEX']) assert.equal(agentId(v), 'claude', String(v));
  assert.equal(agentInfo('gemini').name, 'gemini');
  assert.equal(agentInfo(undefined).name, 'Claude Code');
  const shown = (i: Record<string, boolean>, ...chosen: string[]): string[] => offeredAgents(i, ...chosen).map((a) => a.id);
  assert.deepEqual(shown({}), ['claude', 'codex']);
  assert.deepEqual(shown({ grok: true }), ['claude', 'codex', 'grok']);
  assert.deepEqual(shown({ grok: false }, 'grok'), ['claude', 'codex', 'grok']);
});

test('agentOf: the card’s agent is state.yaml’s top-level app, Claude Code when absent, its own id when unknown', () => {
  assert.equal(agentOf(card({ app: 'codex' })).id, 'codex');
  assert.equal(agentOf(card({ app: 'claude' })).id, 'claude');
  assert.equal(agentOf(card({ app: 'gemini' })).id, 'gemini');
  for (const s of [null, {}, { app: 1 }]) assert.equal(agentOf(card(s as never)).id, 'claude', JSON.stringify(s));
  assert.equal(agentOf(null).id, 'claude');
  assert.equal(agentOf(card({ app: 'codex' })).name, 'Codex');
});

test('onThisMac: a program on PATH or in ~/.local/bin', () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-agents-'));
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  mkdirSync(bin);
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  for (const p of [join(bin, 'claude'), join(home, '.local', 'bin', 'codex')]) {
    writeFileSync(p, '#!/bin/sh\n');
    chmodSync(p, 0o755);
  }
  writeFileSync(join(bin, 'notexec'), '');
  assert.equal(onThisMac('claude', { PATH: bin }, home), true);
  assert.equal(onThisMac('codex', { PATH: bin }, home), true, '~/.local/bin counts');
  assert.equal(onThisMac('codex', { PATH: bin }, join(root, 'elsewhere')), false);
  assert.equal(onThisMac('notexec', { PATH: bin }, home), false);
  assert.equal(onThisMac('claude', {}, home), false);
});

test('installedAgents: found on PATH or ~/.local/bin, else asked of the login shell (Homebrew’s folder is not on the board’s PATH)', () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-agents-'));
  const asked: string[] = [];
  const login = (b: string): boolean => (asked.push(b), b === 'codex');
  assert.deepEqual(installedAgents({ PATH: '' }, root, login), { claude: false, codex: true, grok: false });
  assert.deepEqual(asked, ['claude', 'codex']);
  mkdirSync(join(root, '.local', 'bin'), { recursive: true });
  writeFileSync(join(root, '.local', 'bin', 'claude'), '');
  chmodSync(join(root, '.local', 'bin', 'claude'), 0o755);
  asked.length = 0;
  assert.deepEqual(installedAgents({ PATH: '' }, root, login), { claude: true, codex: true, grok: false });
  assert.deepEqual(asked, ['codex'], 'the shell is asked only for what is not found');
  // Grok Build: its program alone doesn't count, only once it was set up here.
  const grok = (b: string): boolean => b === 'grok';
  assert.equal(installedAgents({ PATH: '' }, root, grok).grok, false);
  mkdirSync(join(root, '.keel', 'config'), { recursive: true });
  writeFileSync(join(root, '.keel', 'config', 'apps.json'), '{"grok":{"on":true}}');
  assert.equal(installedAgents({ PATH: '' }, root, grok).grok, true);
});

// ── the setting ─────────────────────────────────────────────────────────────

function setup(file: Record<string, unknown>): string {
  const d = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-agent-settings-'));
  fake.docs.clear();
  localBoard(d);
  writeFileSync(join(d, 'tracked.json'), JSON.stringify({ '/x/.git': { id: KARMA, name: 'KarmaSuite', root: '/x', backup: true } }));
  writeFileSync(join(d, 'board-settings.json'), JSON.stringify(file));
  return d;
}
const post = (body: unknown): Promise<Response> => POST(new Request('http://127.0.0.1:4317/api/settings', { method: 'POST', body: JSON.stringify(body) }));
const get = async (): Promise<Record<string, unknown>> =>
  (await (await GET(new Request(`http://127.0.0.1:4317/api/settings?project=${KARMA}`))).json()) as Record<string, unknown>;
const entryOf = (d: string): Record<string, unknown> => (JSON.parse(readFileSync(join(d, 'board-settings.json'), 'utf8')) as { projectSettings: Record<string, Record<string, unknown>> }).projectSettings[KARMA];

test('/api/settings: the default agent is saved with the project’s entry and read back; none set reads as ""', async () => {
  const d = setup({});
  const first = await get();
  assert.equal(first.agent, '');
  assert.equal(typeof (first.agentsInstalled as Record<string, boolean>).codex, 'boolean');
  const r = await post({ projectId: KARMA, agent: 'codex' });
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as { agent: string }).agent, 'codex');
  assert.equal(entryOf(d).agent, 'codex');
  assert.equal((await get()).agent, 'codex');
});

test('/api/settings: saving another block keeps the agent (and keys it does not own), and saving the agent keeps the other blocks', async () => {
  const d = setup({ projectSettings: { [KARMA]: { agent: 'codex', plugins: { ks: { memory: { dir: '~/m' } } }, updatedAt: '2026-12-01T00:00:00.000Z' } } });
  assert.equal((await post({ projectId: KARMA, reminders: { enabled: false } })).status, 200);
  let e = entryOf(d);
  assert.equal(e.agent, 'codex');
  assert.deepEqual(e.plugins, { ks: { memory: { dir: '~/m' } } });
  assert.equal((e.reminders as { enabled: boolean }).enabled, false);
  assert.equal((await post({ projectId: KARMA, briefing: { enabled: true, schedule: ['09:00'] } })).status, 200);
  assert.equal(entryOf(d).agent, 'codex');
  // the other way round: the agent save leaves the saved blocks as they are
  assert.equal((await post({ projectId: KARMA, agent: 'claude' })).status, 200);
  e = entryOf(d);
  assert.equal(e.agent, 'claude');
  assert.equal((e.reminders as { enabled: boolean }).enabled, false);
  assert.deepEqual((e.briefing as { schedule: string[] }).schedule, ['09:00']);
  assert.deepEqual(e.plugins, { ks: { memory: { dir: '~/m' } } });
});

test('/api/settings: a save of the agent alone leaves the rest of the entry exactly as it was (partial blocks, extra keys), and a project with no entry gets only the agent', async () => {
  const before = { reminders: { enabled: true }, gcsArchive: { bucket: 'b' }, extra: { nested: { k: 1 } }, plugins: { ks: { a: { b: 'c' } } }, updatedAt: '2026-12-01T00:00:00.000Z' };
  const d = setup({ projectSettings: { [KARMA]: before } });
  assert.equal((await post({ projectId: KARMA, agent: 'codex' })).status, 200);
  const { agent, updatedAt, ...rest } = entryOf(d);
  assert.equal(agent, 'codex');
  assert.ok(typeof updatedAt === 'string' && updatedAt > before.updatedAt);
  const { updatedAt: _was, ...unchanged } = before;
  assert.deepEqual(rest, unchanged);
  const fresh = setup({});
  assert.equal((await post({ projectId: KARMA, agent: 'codex' })).status, 200);
  assert.deepEqual(Object.keys(entryOf(fresh)).sort(), ['agent', 'updatedAt']);
});

test('/api/settings: an agent outside the list, or without a project, is a 400 and nothing is written', async () => {
  const d = setup({});
  assert.equal((await post({ projectId: KARMA, agent: 'gemini' })).status, 400);
  assert.equal((await post({ projectId: KARMA, agent: '' })).status, 400);
  assert.equal((await post({ agent: 'codex' })).status, 400);
  assert.equal(JSON.parse(readFileSync(join(d, 'board-settings.json'), 'utf8')).projectSettings, undefined);
});

test('seeding: a new project’s entry has no agent, and an entry that has one is not touched', () => {
  const top = { reminders: { enabled: true }, agent: 'codex' };
  assert.deepEqual(seedEntry(top), { reminders: { enabled: true } });
  const patch = seedPatch({ ...top, projectSettings: { a: { agent: 'codex' } } }, ['a', 'b']);
  assert.deepEqual(patch, { projectSettings: { b: { reminders: { enabled: true } } } });
  assert.equal(projectAgent({ projectSettings: { a: { agent: 'codex' } } }, 'a'), 'codex');
  assert.equal(projectAgent({ projectSettings: { a: { agent: 5 } } }, 'a'), undefined);
  assert.equal(projectAgent({}, 'a'), undefined);
});
