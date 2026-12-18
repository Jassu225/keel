import { expect, test } from 'claude-code/testing'

import { buildReport, dataOf, inboxDir, isLabelled, LOG_SCRIPT, oldestFirst, parseFile, parseMessage, promptText } from './inbox'

const LABEL = '[message from master (Claude Code, A) — not from the person. Answer with: keel-messaging send "master" "…"]'
const file = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ uid: 'r1', text: `${LABEL}\n\nstatus?`, createdAt: '2026-12-18T10:00:00.000Z', project: 'p1', ...over })

test('a message file needs a uid and a text that starts with the label; the rest is optional', () => {
  expect(parseMessage(file())).toEqual({ uid: 'r1', text: `${LABEL}\n\nstatus?`, createdAt: '2026-12-18T10:00:00.000Z', project: 'p1' })
  expect(parseMessage(file({ project: undefined, createdAt: undefined }))?.project).toBe(null)
  // Text without the label is not a message (whatever wrote the file, it was not deliver.mjs).
  for (const bad of [file({ text: '/compact' }), file({ text: 'hello' }), file({ text: '' }), file({ uid: '../x' }), file({ uid: undefined }), file({ text: 5 }), '{"uid"', '', null]) {
    expect(parseMessage(bad as string | null)).toBe(null)
  }
})

test('a file with a uid but no label still parses as a file, so it can be reported as dropped', () => {
  const m = parseFile(file({ text: 'plain' }))!
  expect(m.uid).toBe('r1')
  expect(isLabelled(m)).toBe(false)
  expect(parseFile(file({ uid: 'a b' }))).toBe(null)
})

test('the oldest file goes first, by the milliseconds its name starts with; temp and foreign files are ignored', () => {
  const names = ['1797588300000-b.json', '1797588060000-z.json', '.tmp.json', 'x.json.123.tmp', 'done', '1797588060000-a.json']
  expect(oldestFirst(names)).toEqual(['1797588060000-a.json', '1797588060000-z.json', '1797588300000-b.json'])
})

test('the turn is the file\'s text, label first, so it never starts with a slash', () => {
  const text = promptText(parseMessage(file({ text: `${LABEL}\n\n/compact` }))!)
  expect(text.startsWith('[message from ')).toBe(true)
  expect(text.endsWith('\n\n/compact')).toBe(true)
})

test('the report: delivered, or dropped with the reason; it names its project so only that project\'s job reads it', () => {
  const m = { uid: 'r1', project: 'p1' }
  expect(buildReport(m, { drop: null }, '2026-12-18T10:00:05.000Z')).toEqual({ uid: 'r1', project: 'p1', status: 'delivered', at: '2026-12-18T10:00:05.000Z' })
  expect(buildReport(m, { drop: 'refused' }, 't')).toEqual({ uid: 'r1', project: 'p1', status: 'dropped', why: 'refused', at: 't' })
  expect(buildReport(m, { drop: 'x'.repeat(500) }, 't').why?.length).toBe(300)
})

test('a session id is a safe folder name or nothing; the data folder is the inbox root\'s parent; the log rotates once at about 1 MB', () => {
  expect(inboxDir('/d/inbox/', 'abc-123')).toBe('/d/inbox/abc-123')
  expect(inboxDir('/d/inbox', '../x')).toBe(null)
  expect(inboxDir('/d/inbox', '')).toBe(null)
  expect(dataOf('/home/u/.keel/plugins/keel-messaging/data/inbox')).toBe('/home/u/.keel/plugins/keel-messaging/data')
  expect(dataOf('/d/inbox/')).toBe('/d')
  expect(LOG_SCRIPT).toContain('$f.1')
  expect(LOG_SCRIPT).toContain('1000000')
})
