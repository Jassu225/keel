// grok-config.mjs — the two things Keel sets in the person's ~/.grok/config.toml, its status line and that Grok leaves
// the window's title alone, read and changed as text: every other line, comments included, stays as it is. No TOML
// parser: what can't be told for sure is 'unclear', and left alone.

export const COMMAND = '~/.local/bin/keel grok-statusline'
const SECTION = `[ui.status_line]\ntype = "command"\ncommand = "${COMMAND}"\n`
const HEADER = /^\s*\[\s*ui\s*\.\s*(?:status_line|"status_line"|'status_line')\s*\]\s*(?:#.*)?$/

/**
 * @param {string} text the whole file
 * @returns {{ kind: 'none' | 'keel' | 'other' | 'unclear', section: string, from: number, to: number }} `section`: its
 * lines as they are, from line `from` up to `to`
 */
export function statusLineIn(text) {
  const lines = text.split('\n'), code = lines.map(l => (/^\s*#/.test(l) ? '' : l))
  const none = { section: '', from: -1, to: -1 }
  const from = code.findIndex(l => HEADER.test(l))
  const others = code.filter((l, i) => i !== from && /status_line/.test(l)).length
  // A text over several lines may hold anything that looks like a table; `ui = {…}` takes no table of its own.
  if (/"""|'''/.test(text) && (from >= 0 || others)) return { kind: 'unclear', ...none }
  if (others || code.some(l => /^\s*ui\s*=/.test(l))) return { kind: 'unclear', ...none }
  if (from < 0) return { kind: 'none', ...none }
  let to = code.findIndex((l, i) => i > from && /^\s*\[/.test(l))
  if (to < 0) to = lines.length
  while (to > from + 1 && !code[to - 1].trim()) to-- // blank lines and comments before the next table are its own
  const section = lines.slice(from, to).join('\n')
  return { kind: /^\s*command\s*=\s*["'][^"']*\bkeel grok-statusline\b/m.test(section) ? 'keel' : 'other', section, from, to }
}

/** The text with Keel's section, in place of the one there or at the end. @param {string} text */
export function withStatusLine(text) {
  const at = statusLineIn(text)
  if (at.kind === 'none') return `${text}${text && !text.endsWith('\n') ? '\n' : ''}${text.trim() ? '\n' : ''}${SECTION}`
  return replaced(text, at, SECTION.trimEnd())
}
/** The text without Keel's section, or with the person's earlier one in its place. @param {string} text @param {string} [before] */
export function withoutStatusLine(text, before = '') {
  const at = statusLineIn(text)
  if (at.kind !== 'keel') return text
  const out = replaced(text, at, before)
  return before ? out : out.replace(/\n{2,}$/, '\n').replace(/^\n+$/, '')
}
const replaced = (text, at, section) => {
  const lines = text.split('\n')
  return [...lines.slice(0, at.from), ...(section ? section.split('\n') : []), ...lines.slice(at.to)].join('\n')
}

// ── the window's title: `enabled` in [ui.notifications.title], on when it is not set. On, Grok writes its own title for
// the conversation there, over the session's name; no setting turns that off for one session (2.0.31, measured).
const TITLE = /^\s*\[\s*ui\s*\.\s*notifications\s*\.\s*title\s*\]\s*(?:#.*)?$/
const ENABLED = /^(\s*enabled\s*=\s*)(true|false)(\s*(?:#.*)?)$/
/**
 * @param {string} text
 * @returns {{ kind: 'unset' | 'on' | 'off' | 'unclear', from: number, line: number }} the lines of the section and of its `enabled`, -1: none
 */
export function titleIn(text) {
  const code = text.split('\n').map(l => (/^\s*#/.test(l) ? '' : l)), from = code.findIndex(l => TITLE.test(l))
  const unclear = { kind: /** @type {const} */ ('unclear'), from: -1, line: -1 }
  if (/"""|'''/.test(text) || code.some(l => /^\s*(ui|notifications)\s*=/.test(l))) return unclear
  // A title set by a dotted key, an inline table or a quoted header.
  if (code.some((l, i) => i !== from && (/notifications.*title/.test(l) || /^\s*["']?title["']?\s*[.=]/.test(l) && /^\s*\[\s*ui\b/.test(code.slice(0, i).findLast(h => /^\s*\[/.test(h)) ?? '')))) return unclear
  if (from < 0) return { kind: 'unset', from, line: -1 }
  const next = code.findIndex((l, i) => i > from && /^\s*\[/.test(l)), to = next < 0 ? code.length : next
  const line = code.findIndex((l, i) => i > from && i < to && /^\s*["']?enabled\b/.test(l))
  if (line < 0) return { kind: 'unset', from, line }
  const value = ENABLED.exec(code[line])?.[2]
  return value ? { kind: value === 'true' ? 'on' : 'off', from, line } : unclear
}
/** The text with Grok's title off. `undo`: what withTitleBack needs. @param {string} text @returns {{ text: string, undo: 'section' | 'line' | 'on' }} */
export function withTitleOff(text) {
  const at = titleIn(text), lines = text.split('\n')
  if (at.from < 0) return { text: `${text}${text && !text.endsWith('\n') ? '\n' : ''}${text.trim() ? '\n' : ''}[ui.notifications.title]\nenabled = false\n`, undo: 'section' }
  if (at.line < 0) { lines.splice(at.from + 1, 0, 'enabled = false'); return { text: lines.join('\n'), undo: 'line' } }
  lines[at.line] = lines[at.line].replace(ENABLED, '$1false$3')
  return { text: lines.join('\n'), undo: 'on' }
}
/** As it was before withTitleOff; a title the person has since switched on stays. @param {string} text @param {string} undo */
export function withTitleBack(text, undo) {
  const at = titleIn(text), lines = text.split('\n')
  if (at.kind !== 'off') return text
  if (undo === 'on') lines[at.line] = lines[at.line].replace(ENABLED, '$1true$3')
  else lines.splice(at.line, 1)
  // The header Keel added goes too, unless something was put under it.
  if (undo === 'section' && !(lines[at.from + 1] ?? '').trim()) lines.splice(at.from > 0 && !lines[at.from - 1].trim() ? at.from - 1 : at.from, at.from > 0 && !lines[at.from - 1].trim() ? 2 : 1)
  return lines.join('\n')
}
