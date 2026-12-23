#!/usr/bin/env node
// state-check.mjs — what is wrong with a state.yaml, in one line; prints nothing when it is fine.
//
//   state-check.mjs <state.yaml>
//
// Run by lib/state-check.sh after a tool call that changed the file. A file that doesn't
// parse stops the phases, the time and the board's card without a word, and one more entry
// appended at the wrong place is enough. Only what breaks a reader is checked, not the schema.
import { readFileSync } from 'node:fs'
import { isMap, isSeq, parseDocument } from 'yaml'

export function problem(text) {
  const doc = parseDocument(text)
  if (doc.errors.length) return doc.errors[0].message.split('\n')[0].replace(/:$/, '')
  if (!isMap(doc.contents)) return 'it is not a mapping of keys'
  const phases = doc.get('phases')
  if (phases != null && !(isSeq(phases) && phases.items.every(p => isMap(p) && p.has('number')))) return '`phases` is not a list of phases, each with a `number`'
  if (doc.get('time_spent') != null && !isMap(doc.get('time_spent'))) return '`time_spent` is not a mapping of keys'
  return null
}

if (process.argv[1] && import.meta.filename === (await import('node:fs')).realpathSync(process.argv[1])) {
  try {
    const p = problem(readFileSync(process.argv[2], 'utf8'))
    if (p) console.log(p)
  } catch { /* unreadable, or gone: nothing to say */ }
}
