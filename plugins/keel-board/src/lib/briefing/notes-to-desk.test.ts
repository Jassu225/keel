// Tests for lib/briefing/notes-to-desk.ts: which notes move, what they become,
// and that a rerun adds nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ReminderDoc } from '../db/types.js';
import { stageOf, sectionOf } from './escalation.js';
import { itemUid } from './keys.js';
import { notesToDesk, splitText, untagged } from './notes-to-desk.js';

const NOW = new Date(2026, 11, 2, 10); // Wed 10:00 local
const P = 'karmasuite-k1';
const at = (d: number, h = 9) => new Date(2026, 10, d, h).toISOString();
const note = (over: Partial<ReminderDoc>): ReminderDoc => ({
  uid: 'n1',
  projectId: 'old-hash',
  kind: 'note',
  section: 'generic',
  workType: 'professional',
  text: 'Call the printer\nabout the poster',
  createdAt: at(10),
  ...over,
});
const run = (reminders: ReminderDoc[], existing: string[] = []) =>
  notesToDesk({ reminders, existingUids: new Set(existing), now: NOW, projectId: P });
const LINK = 'https://acme.slack.com/archives/C123/p1761472800000100';
const REPLY = 'https://acme.slack.com/archives/C123/p1761472900000200?thread_ts=1761472800.000100&cid=C123';

test('splitText: first line is the title (at most 120), the rest is why', () => {
  assert.deepEqual(splitText('  one\n two\nthree '), { title: 'one', why: 'two\nthree' });
  assert.deepEqual(splitText('only'), { title: 'only', why: '' });
  const long = splitText('x'.repeat(200));
  assert.equal(long.title.length, 120);
  assert.equal(long.why, 'x'.repeat(200));
  assert.equal(splitText('  ').title, 'Note');
});

test('skips personal, Trash and linear notes, and non-notes', () => {
  const r = run([
    note({ uid: 'a', workType: 'personal' }),
    note({ uid: 'b', cleared: true }),
    note({ uid: 'c', section: 'linear' }),
    note({ uid: 'd', kind: 'custom' }),
  ]);
  assert.deepEqual(r.create, []);
  assert.deepEqual(r.skipped.map((s) => [s.uid, s.reason]), [['a', 'personal'], ['b', 'trash'], ['c', 'linear']]);
});

test('a plain note without a due time is a typed fyi that sits in Worth knowing', () => {
  const [it] = run([note({})]).create;
  assert.equal(it.key, 'typed:n1');
  assert.equal(it.groupKey, 'typed:n1');
  assert.equal(it.uid, itemUid('typed:n1'));
  assert.equal(it.source, undefined);
  assert.equal(it.projectId, P);
  assert.equal(it.title, 'Call the printer');
  assert.equal(it.why, 'about the poster');
  assert.equal(it.kind, 'fyi');
  assert.equal(it.fyiCap, true);
  assert.equal(it.dueRule, 'manual');
  assert.equal(it.dueSetByYou, false);
  assert.equal(it.createdBy, 'you');
  assert.equal(it.createdAt, at(10));
  assert.equal(it.receivedAt, at(10));
  assert.deepEqual([it.dueHistory, it.evidence, it.links, it.pushedCount], [[], [], [], 0]);
  assert.equal(it.status, 'open');
  assert.equal(sectionOf(stageOf(it, NOW), it, NOW), 'fyi');
  assert.equal(stageOf(it, NOW), 'warm', 'long past due, but an fyi never passes warm');
});

test('a note with a due time is an ask the person set', () => {
  const [it] = run([note({ dueAt: at(20) })]).create;
  assert.equal(it.kind, 'ask');
  assert.equal(it.dueAt, at(20));
  assert.equal(it.dueSetByYou, true);
  assert.equal(it.dueRule, 'manual');
  assert.equal(it.fyiCap, false);
});

test('a done note becomes an archived item, resolution done', () => {
  const [it] = run([note({ done: true })]).create;
  assert.equal(it.status, 'archived');
  assert.equal(it.archivedAt, NOW.toISOString());
  assert.equal(it.resolution, 'done');
});

test('a Slack note keeps its link, date and text; the thread is the group', () => {
  const [it] = run([note({ uid: 's', section: 'slack', sourceUrl: REPLY, sourceDate: at(5), text: 'reply to Ana' })]).create;
  assert.equal(it.key, 'slack:C123:1761472900.000200');
  assert.equal(it.groupKey, 'slack:C123:1761472800.000100');
  assert.equal(it.uid, itemUid(it.key));
  assert.equal(it.source?.messageUrl, REPLY);
  assert.equal(it.source?.threadTs, '1761472800.000100');
  assert.equal(it.source?.threadUrl, 'https://acme.slack.com/archives/C123/p1761472800000100');
  assert.equal(it.source?.text, 'reply to Ana');
  assert.equal(it.source?.sentAt, at(5));
  assert.equal(it.receivedAt, at(5));
  const root = run([note({ section: 'slack', sourceUrl: LINK })]).create[0];
  assert.equal(root.source?.threadTs, null);
  assert.equal(root.source?.threadUrl, null);
});

test('two notes on one thread make one card; the other note is evidence', () => {
  const r = run([
    note({ uid: 'a', section: 'slack', sourceUrl: LINK, text: 'first', createdAt: at(10) }),
    note({ uid: 'b', section: 'slack', sourceUrl: REPLY, text: 'second', createdAt: at(11) }),
  ]);
  assert.equal(r.create.length, 1);
  assert.equal(r.create[0].key, 'slack:C123:1761472800.000100');
  assert.deepEqual(r.create[0].evidence, [{ at: at(11), text: 'second', url: REPLY }]);
  assert.deepEqual(r.skipped, [{ uid: 'b', reason: 'merged-into-thread' }]);
});

test('a Slack note whose link is not a permalink becomes a typed item', () => {
  const [it] = run([note({ section: 'slack', sourceUrl: 'https://example.com/x' })]).create;
  assert.equal(it.key, 'typed:n1');
  assert.equal(it.source, undefined);
});

test('add-only: an item the store has is left alone, so a second run adds nothing', () => {
  const rows = [note({ uid: 'a' }), note({ uid: 'b', section: 'slack', sourceUrl: LINK })];
  const first = run(rows);
  assert.equal(first.create.length, 2);
  const again = run(rows, first.create.map((i) => i.uid));
  assert.deepEqual(again.create, []);
  assert.deepEqual(again.skipped.map((s) => s.reason), ['exists', 'exists']);
});

test('untagged: briefing rows without a projectId', () => {
  assert.deepEqual(
    untagged([
      { id: 'a', data: {} },
      { id: 'b', data: { projectId: 'p' } },
      { id: 'c', data: { projectId: '' } },
    ]),
    ['a', 'c'],
  );
});

test('second run with the created items in the store creates nothing', () => {
  const rows = [note({ uid: 's', section: 'slack', sourceUrl: LINK }), note({ uid: 't' })];
  const first = run(rows);
  const again = notesToDesk({
    reminders: rows,
    existingItems: first.create.map((i) => ({ uid: i.uid, groupKey: i.groupKey, evidence: i.evidence, status: i.status })),
    now: NOW,
    projectId: P,
  });
  assert.deepEqual(again.create, []);
  assert.deepEqual(again.evidenceOps, []);
});

test('a reply note on a thread that has a store item becomes an evidence op, never duplicated', () => {
  const root = run([note({ section: 'slack', sourceUrl: LINK })]).create[0];
  const reply = note({ uid: 'r', section: 'slack', sourceUrl: REPLY, text: 'reply to Ana', createdAt: at(11) });
  const existingItems = [{ uid: root.uid, groupKey: root.groupKey, evidence: [{ at: 'x', text: 'old' }], status: 'open' }];
  const r = notesToDesk({ reminders: [reply], existingItems, now: NOW, projectId: P });
  assert.deepEqual(r.create, []);
  assert.equal(r.evidenceOps.length, 1);
  assert.equal(r.evidenceOps[0].uid, root.uid);
  assert.deepEqual(r.evidenceOps[0].evidence.map((e) => e.text), ['old', 'reply to Ana']);
  // Already there: no op.
  existingItems[0].evidence = r.evidenceOps[0].evidence;
  assert.deepEqual(notesToDesk({ reminders: [reply], existingItems, now: NOW, projectId: P }).evidenceOps, []);
});

test('a Slack note with an unparseable URL is a typed item that keeps the URL in links', () => {
  const [it] = run([note({ section: 'slack', sourceUrl: 'https://example.com/x' })]).create;
  assert.equal(it.key, 'typed:n1');
  assert.deepEqual(it.links, [{ label: 'Slack', url: 'https://example.com/x' }]);
});
