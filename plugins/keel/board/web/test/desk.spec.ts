// Desk (lib/desk.ts): per-project items, the Slack / Typed tag, where Briefing
// applies, typed items, and what a pasted Slack link does.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  addEvidence,
  applyTypedText,
  briefingApplies,
  masterBriefingApplies,
  parseDeskRef,
  refsForNewItem,
  refsInCard,
  buildSlackItem,
  buildTypedItem,
  decideSlack,
  isTyped,
  itemUid,
  itemsOfProject,
  parseSlackLink,
  resolveDueAt,
  slackGroupKey,
  splitText,
  tagOf,
  usesSlack,
} from '@/lib/desk';
import { applyDue } from '@/lib/briefingActions';
import { stageOf } from '@/lib/briefing-escalation';
import type { BriefingItemDoc } from '@/lib/types';

const NOW = new Date('2026-12-02T10:00:00'); // a Wednesday, local time

const slackItem = (over: Partial<BriefingItemDoc> = {}): BriefingItemDoc => ({
  ...buildSlackItem({
    projectId: 'karma-ccc333',
    link: { channel: 'C123', ts: '1700000000.123456' },
    url: 'https://t.slack.com/archives/C123/p1700000000123456',
    msg: { ts: '1700000000.123456', text: 'can you look?', userId: 'U1', userName: 'Dana', channelName: 'ai' },
    now: NOW,
  }),
  ...over,
});

// ── per project, tag, gating ────────────────────────────────────────────────

test('desk: items of the selected project only; an item without a project shows nowhere', () => {
  const list = [{ uid: 'a', projectId: 'a-111' }, { uid: 'b', projectId: 'b-222' }, { uid: 'old' }, { uid: 'blank', projectId: '' }];
  assert.deepEqual(itemsOfProject(list, 'a-111').map((i) => i.uid), ['a']);
  assert.deepEqual(itemsOfProject(list, 'b-222').map((i) => i.uid), ['b']);
  assert.deepEqual(itemsOfProject(list, null), []);
});

test('desk: the tag is Slack with a source and Typed without one', () => {
  const typed = buildTypedItem({ projectId: 'a-111', text: 'x', uuid: 'u1', now: NOW });
  assert.equal(tagOf(slackItem()), 'Slack');
  assert.equal(tagOf(typed), 'Typed');
  assert.equal(tagOf(slackItem({ source: { ...slackItem().source!, kind: 'grain' } })), 'Grain');
  assert.equal(tagOf(slackItem({ source: { ...slackItem().source!, kind: 'slack' } })), 'Slack');
  assert.equal(isTyped(typed), true);
  assert.equal(isTyped(slackItem()), false);
});

test('desk: Briefing applies when it is on AND the project uses Slack', () => {
  assert.equal(usesSlack({ sources: ['linear', 'slack'] }), true);
  assert.equal(usesSlack({ sources: ['linear'] }), false);
  assert.equal(usesSlack({}), false);
  assert.equal(usesSlack(null), false);
  assert.equal(briefingApplies(true, { sources: ['slack'] }), true);
  assert.equal(briefingApplies(false, { sources: ['slack'] }), false);
  assert.equal(briefingApplies(true, { sources: [] }), false);
  assert.equal(briefingApplies(true, undefined), false);
});

// ── typed items ─────────────────────────────────────────────────────────────

test('typed: a due makes an ask set by you; no due makes an fyi that never passes warm', () => {
  const due = '2026-12-02T12:00:00.000Z';
  const ask = buildTypedItem({ projectId: 'a-111', text: 'Reply to Dana', dueAt: due, uuid: 'abc-1', now: NOW });
  assert.equal(ask.kind, 'ask');
  assert.equal(ask.dueAt, due);
  assert.equal(ask.dueSetByYou, true);
  assert.equal(ask.fyiCap, false);
  assert.equal(ask.key, 'typed:abc-1');
  assert.equal(ask.groupKey, 'typed:abc-1');
  assert.equal(ask.uid, 'typed_abc-1');
  assert.equal(ask.source, undefined);
  assert.equal(ask.createdBy, 'you');
  assert.equal(ask.dueRule, 'manual');
  assert.equal(ask.projectId, 'a-111');
  assert.equal(ask.status, 'open');
  assert.deepEqual([ask.dueHistory, ask.evidence, ask.links, ask.pushedCount], [[], [], [], 0]);

  const fyi = buildTypedItem({ projectId: 'a-111', text: 'Read the memo', uuid: 'abc-2', now: NOW });
  assert.equal(fyi.kind, 'fyi');
  assert.equal(fyi.fyiCap, true);
  assert.equal(fyi.dueSetByYou, false);
  assert.ok(Date.parse(fyi.dueAt) > NOW.getTime());
  // long past its due, an fyi still reads warm at most
  assert.equal(stageOf(fyi, new Date('2027-01-01T00:00:00')), 'warm');
});

test('typed: the first line is the title (at most 120 chars), the rest is why', () => {
  assert.deepEqual(splitText('  Title\n\nwhy one\nwhy two '), { title: 'Title', why: 'why one\nwhy two' });
  assert.deepEqual(splitText('Just a title'), { title: 'Just a title', why: '' });
  const long = 'x'.repeat(200);
  const s = splitText(`${long}\nmore`);
  assert.equal(s.title.length, 120);
  assert.equal(s.why, `${long}\nmore`);
  const edited = applyTypedText(buildTypedItem({ projectId: 'a', text: 'old', uuid: 'u', now: NOW }), 'new\nbecause', new Date('2026-12-03T00:00:00Z'));
  assert.deepEqual([edited.title, edited.why, edited.updatedAt], ['new', 'because', '2026-12-03T00:00:00.000Z']);
});

test('typed: ids are made safe the way keys.ts does', () => {
  assert.equal(itemUid('typed:123e4567-e89b'), 'typed_123e4567-e89b');
  assert.equal(itemUid('slack:C123:1730392.45'), 'slack_C123_1730392_45');
});

test('due: an ISO string, a relative one, none, or invalid', () => {
  assert.equal(resolveDueAt({ dueAt: '2026-12-05T09:00:00Z' }, NOW), '2026-12-05T09:00:00.000Z');
  assert.equal(resolveDueAt({ relative: '2h' }, NOW), new Date(NOW.getTime() + 7_200_000).toISOString());
  assert.equal(resolveDueAt({ relative: '1d' }, NOW), new Date(NOW.getTime() + 86_400_000).toISOString());
  assert.equal(resolveDueAt({}, NOW), undefined);
  assert.equal(resolveDueAt({ dueAt: 'soon' }, NOW), null);
  assert.equal(resolveDueAt({ relative: '2 weeks' }, NOW), null);
});

// ── Slack links ─────────────────────────────────────────────────────────────

test('slack: a permalink gives channel, ts and the thread parent', () => {
  assert.deepEqual(parseSlackLink('https://t.slack.com/archives/C123/p1700000000123456'), { channel: 'C123', ts: '1700000000.123456', threadTs: undefined });
  assert.deepEqual(parseSlackLink('https://t.slack.com/archives/C123/p1700000005000001?thread_ts=1700000000.123456&cid=C123'), {
    channel: 'C123',
    ts: '1700000005.000001',
    threadTs: '1700000000.123456',
  });
  assert.equal(parseSlackLink('https://example.com/x'), null);
  assert.equal(parseSlackLink('nope'), null);
});

test('slack: the card is one per thread (groupKey of the thread root, key of the message)', () => {
  assert.equal(slackGroupKey('C1', '10.5'), 'slack:C1:10.5');
  assert.equal(slackGroupKey('C1', '12.5', '10.5'), 'slack:C1:10.5');
  const item = buildSlackItem({
    projectId: 'a-111',
    link: { channel: 'C1', ts: '1700000005.000001', threadTs: '1700000000.123456' },
    url: 'https://t.slack.com/archives/C1/p1700000005000001?thread_ts=1700000000.123456',
    msg: { ts: '1700000005.000001', text: 'ping', userId: 'U9', userName: null, channelName: null },
    now: NOW,
  });
  assert.equal(item.key, 'slack:C1:1700000005.000001');
  assert.equal(item.uid, 'slack_C1_1700000005_000001');
  assert.equal(item.groupKey, 'slack:C1:1700000000.123456');
  assert.equal(item.kind, 'ask');
  assert.equal(item.dueRule, 'manual');
  assert.equal(item.createdBy, 'you');
  assert.equal(item.dueSetByYou, false);
  assert.equal(item.source?.from.name, 'U9'); // no name found: the id stands in
  assert.equal(item.source?.threadTs, '1700000000.123456');
  const due = '2026-12-04T09:00:00.000Z';
  const withDue = buildSlackItem({ projectId: 'a-111', link: { channel: 'C1', ts: '1.5' }, url: 'u', msg: { ts: '1.5', text: 't', userId: '', userName: null, channelName: null }, dueAt: due, now: NOW });
  assert.equal(withDue.dueAt, due);
  assert.equal(withDue.dueSetByYou, true);
});

test('slack: an open item of the thread in the project gets the link as evidence; else a card; an archived twin refuses', () => {
  const link = { channel: 'C123', ts: '1700000000.123456' };
  const open = slackItem();
  assert.deepEqual(decideSlack([], 'karma-ccc333', link), { kind: 'create' });
  // the same message again: a no-op ('exists'), no duplicate self-evidence
  assert.equal(decideSlack([open], 'karma-ccc333', link).kind, 'exists');
  // another message of the thread joins the open card
  assert.equal(decideSlack([open], 'karma-ccc333', { channel: 'C123', ts: '1700000005.000001' , threadTs: link.ts }).kind, 'evidence');
  // a reply link of the same thread joins the same card
  const reply = decideSlack([open], 'karma-ccc333', { channel: 'C123', ts: '1700000009.000001', threadTs: '1700000000.123456' });
  assert.equal(reply.kind, 'evidence');
  // the same message already sits in another project: the uid is taken
  assert.equal(decideSlack([open], 'other-222', link).kind, 'elsewhere');
  assert.deepEqual(decideSlack([{ ...open, uid: 'x' }], 'other-222', link), { kind: 'create' });
  // archived: never overwritten
  const archived = { ...open, status: 'archived' as const };
  assert.equal(decideSlack([archived], 'karma-ccc333', link).kind, 'archived');
  // an archived reply item does not stop a new message of an open thread from joining its open card
  assert.equal(decideSlack([archived, { ...open, uid: 'x', key: 'k2' }], 'karma-ccc333', link).kind, 'evidence');

  const next = addEvidence(open, { text: '  a  b\nc ', url: 'https://t.slack.com/archives/C123/p1' }, new Date('2026-12-03T00:00:00Z'));
  assert.deepEqual(next.evidence, [{ at: '2026-12-03T00:00:00.000Z', text: 'a b c', url: 'https://t.slack.com/archives/C123/p1' }]);
  assert.equal(next.updatedAt, '2026-12-03T00:00:00.000Z');
  assert.equal(open.evidence.length, 0);
});

test('decideSlack: the pasted message\'s own item decides a re-paste; a race and other projects are refused', () => {
  const link = { channel: 'C123', ts: '1700000000.123456' };
  const open = slackItem();
  // own item (read by uid) open in this project: no-op, even when the group read missed it
  assert.equal(decideSlack([], 'karma-ccc333', link, open).kind, 'exists');
  assert.equal(decideSlack([open], 'karma-ccc333', link).kind, 'exists');
  // archived or another project: the existing refusals
  assert.equal(decideSlack([], 'karma-ccc333', link, { ...open, status: 'archived' }).kind, 'archived');
  assert.equal(decideSlack([], 'other-222', link, open).kind, 'elsewhere');
  // a reply link whose own item is not there still joins the open card
  const reply = { channel: 'C123', ts: '1700000009.000001', threadTs: '1700000000.123456' };
  assert.equal(decideSlack([open], 'karma-ccc333', reply, null).kind, 'evidence');
});

test('applyDue: a due on a typed fyi makes it an ask that escalates; a Slack item keeps its kind', () => {
  const typed = buildTypedItem({ projectId: 'karma-ccc333', text: 'think about X', uuid: 'u1', now: NOW });
  assert.equal(typed.kind, 'fyi');
  const next = applyDue(typed, new Date('2026-12-10T10:00:00Z').toISOString(), null, NOW);
  assert.equal(next.kind, 'ask');
  assert.equal(next.fyiCap, false);
  assert.equal(next.dueSetByYou, true);
  const slack = applyDue(slackItem({ kind: 'fyi' }), new Date('2026-12-10T10:00:00Z').toISOString(), null, NOW);
  assert.equal(slack.kind, 'fyi');
});

test('masterBriefingApplies: Briefing on AND a source checked under Read from (Slack when never saved) that the profile names', () => {
  assert.equal(masterBriefingApplies(true, { sources: ['slack'] }), true);
  assert.equal(masterBriefingApplies(true, { sources: ['linear'] }), false); // no step reads linear
  assert.equal(masterBriefingApplies(true, { sources: ['grain'] }), false); // Read from never saved: Slack only
  assert.equal(masterBriefingApplies(true, { sources: ['grain'] }, ['grain']), true);
  assert.equal(masterBriefingApplies(true, { sources: ['slack'] }, ['grain']), false);
  assert.equal(masterBriefingApplies(true, { sources: ['slack', 'grain'] }, []), false);
  assert.equal(masterBriefingApplies(false, { sources: ['slack'] }), false);
  assert.equal(masterBriefingApplies(true, { sources: [] }), false);
  assert.equal(masterBriefingApplies(true, {}), false);
  assert.equal(masterBriefingApplies(true, null), false);
  assert.equal(masterBriefingApplies(true, undefined), false);
});

test('refsForNewItem: joins the card\'s number, one past its highest index; else a new card; null when none can be had', async () => {
  const card = async () => 'KS-D9';
  const none = async () => null;
  const a = slackItem({ uid: 'a', ref: 'KS-D7.1', groupRef: 'KS-D7' });
  const b = slackItem({ uid: 'b', ref: 'KS-D7.3', groupRef: 'KS-D7', status: 'archived' });
  assert.deepEqual(await refsForNewItem([a, b], card), { ref: 'KS-D7.4', groupRef: 'KS-D7' });
  assert.deepEqual(await refsForNewItem([], card), { ref: 'KS-D9.1', groupRef: 'KS-D9' });
  assert.deepEqual(await refsForNewItem([slackItem({ uid: 'c' })], card), { ref: 'KS-D9.1', groupRef: 'KS-D9' }, 'a card with no reference yet takes a new number');
  assert.equal(await refsForNewItem([], none), null);
  assert.equal(await refsForNewItem([], async () => { throw new Error('offline') }), null);
  assert.deepEqual(parseDeskRef('ks-d7.2'), { prefix: 'KS', card: 7, item: 2 });
  assert.equal(parseDeskRef('KS-12'), null);
});

test('refsInCard: joins the card one past its highest; a new number only for a card with none', () => {
  const a = slackItem({ uid: 'a', ref: 'KS-D7.3', groupRef: 'KS-D7' });
  const b = slackItem({ uid: 'b' });
  assert.deepEqual(refsInCard([a, b], () => assert.fail('has a number')), { ref: 'KS-D7.4', groupRef: 'KS-D7' });
  assert.deepEqual(refsInCard([b], () => 'KS-D9'), { ref: 'KS-D9.1', groupRef: 'KS-D9' });
});
