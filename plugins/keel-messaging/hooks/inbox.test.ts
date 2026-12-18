import { expect, test } from 'claude-code/testing'

import { dataDir, inboxDir, oldestFirst, outcomePatch, parseMessage, parseReport, promptText, updateArgs } from './inbox'

const file = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ uid: 'r1', label: '[message from master (Claude Code, A)]', text: 'status?', createdAt: '2026-12-18T10:00:00.000Z', project: 'p1', ...over })

test('a message file needs a uid, a label and text; the rest is optional', () => {
  expect(parseMessage(file())).toEqual({ uid: 'r1', label: '[message from master (Claude Code, A)]', text: 'status?', createdAt: '2026-12-18T10:00:00.000Z', project: 'p1' })
  expect(parseMessage(file({ project: undefined, createdAt: undefined }))?.project).toBe(null)
  expect(parseMessage(file({ text: '' }))?.text).toBe('')
  for (const bad of [file({ uid: '../x' }), file({ uid: undefined }), file({ label: ' ' }), file({ text: 5 }), '{"uid"', '', null]) {
    expect(parseMessage(bad as string | null)).toBe(null)
  }
})

test('the oldest file goes first, by the time its name starts with; temp and foreign files are ignored', () => {
  const names = ['2026-12-18T10:05:00.000Z-b.json', '2026-12-18T10:01:00.000Z-z.json', '.tmp.json', 'x.json.123.tmp', 'done', '2026-12-18T10:01:00.000Z-a.json']
  expect(oldestFirst(names)).toEqual(['2026-12-18T10:01:00.000Z-a.json', '2026-12-18T10:01:00.000Z-z.json', '2026-12-18T10:05:00.000Z-b.json'])
})

test('the label comes first, so the turn never starts with a slash', () => {
  const text = promptText(parseMessage(file({ text: '/compact' }))!)
  expect(text).toBe('[message from master (Claude Code, A)]\n\n/compact')
  expect(text.startsWith('/')).toBe(false)
})

test('what the board is told: delivered, or dropped with the reason', () => {
  expect(outcomePatch({ drop: null }, '2026-12-18T10:00:05.000Z')).toEqual({ status: 'delivered', deliveredAt: '2026-12-18T10:00:05.000Z' })
  expect(outcomePatch({ drop: 'refused' }, '')).toEqual({ status: 'dropped', why: 'refused' })
})

test('a report keeps its project for keel-board data update', () => {
  const r = parseReport(JSON.stringify({ uid: 'r1', project: 'p1', patch: { status: 'delivered' } }))!
  expect(updateArgs(r)).toEqual(['keel-board', 'data', 'update', 'keel-messaging/messages', 'r1', '--project', 'p1'])
  expect(updateArgs({ ...r, project: null })).toEqual(['keel-board', 'data', 'update', 'keel-messaging/messages', 'r1'])
  expect(parseReport('{"uid":"r1"}')).toBe(null)
})

test('the data folder is the plugin\'s own under ~/.keel, or an override; a session id is a safe folder name or nothing', () => {
  expect(dataDir('/Users/a/', null)).toBe('/Users/a/.keel/plugins/keel-messaging/data')
  expect(dataDir('/Users/a', '/tmp/x/')).toBe('/tmp/x')
  expect(inboxDir('/d', 'abc-123')).toBe('/d/inbox/abc-123')
  expect(inboxDir('/d', '../x')).toBe(null)
  expect(inboxDir('/d', '')).toBe(null)
})
