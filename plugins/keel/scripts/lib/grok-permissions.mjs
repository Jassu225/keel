// grok-permissions.mjs — the [permission] rules Keel writes into a worktree's .grok/config.toml. The commands come
// from codex/keel.rules, so the two apps can't drift apart, with Grok's own additions in grok/permissions.json.
// Grok's matching (its guide, page 22; measured 2027-01-02 on 2.0.31): deny > ask > allow; a chain is allowed only
// when every part is; ask and deny also find a command behind env, sudo, a path, `bash -c` or quotes, and hold in
// "allow everything" mode. What it can't read holds nothing: `"$HOME/.local/bin/keel" …`, `$(echo git) push`, a
// script. A guard against accidents, like Claude Code's and Codex's, not a wall.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const KEEL = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

/**
 * The commands of a Codex rules file, each alternative written out: [["keel", "doctor"], …] by decision.
 * Throws on a rule it can't read, so none is dropped silently.
 * @param {string} text @returns {{ allow: string[][], prompt: string[][] }}
 */
export function codexCommands(text) {
  const code = text.split('\n').filter(l => !/^\s*#/.test(l)).join('\n')
  const rules = [...code.matchAll(/^prefix_rule\(pattern=(\[.*?\]), decision="(\w+)"/gm)], all = code.split('prefix_rule(').length - 1
  if (!all || rules.length !== all) throw new Error(`codex/keel.rules: ${all - rules.length} of ${all} rules can't be read`)
  /** @type {{ allow: string[][], prompt: string[][] }} */
  const out = { allow: [], prompt: [] }
  for (const [, pattern, decision] of rules) {
    if (decision !== 'allow' && decision !== 'prompt') throw new Error(`codex/keel.rules: decision "${decision}"`)
    /** @type {string[][]} */
    const words = JSON.parse(pattern).map((/** @type {string | string[]} */ w) => (Array.isArray(w) ? w : [w]))
    out[decision].push(...words.reduce((done, alts) => done.flatMap(d => alts.map(a => [...d, a])), /** @type {string[][]} */ ([[]])))
  }
  return out
}

/** The commands behind the rules. @param {string} [keel] the plugin's folder @returns {{ allow: string[], ask: string[], deny: string[] }} */
export function keelCommands(keel = KEEL) {
  const codex = codexCommands(readFileSync(join(keel, 'codex/keel.rules'), 'utf8')), own = JSON.parse(readFileSync(join(keel, 'grok/permissions.json'), 'utf8'))
  const all = (/** @type {string[][]} */ a, /** @type {string[]} */ b) => [...new Set([...a.map(c => c.join(' ')), ...b])]
  return { allow: all(codex.allow, own.allow), ask: all(codex.prompt, own.ask), deny: own.deny }
}

/**
 * The [permission] table's lists. Grok's prefix knows no word end, so an allow is two patterns that match the whole
 * command: itself (a class at its end makes it a glob) and itself with arguments. Ask and deny stay wide.
 * @param {string[]} [servers] Keel's MCP servers, whose tools run unasked @param {string} [keel]
 */
export function grokRules(servers = [], keel = KEEL) {
  const c = keelCommands(keel), rule = (/** @type {string} */ x) => `Bash(${x})`
  return {
    allow: [...c.allow.flatMap(x => [rule(`${x.slice(0, -1)}[${x.slice(-1)}]`), rule(`${x} *`)]), ...servers.map(s => `MCPTool(${s}__*)`)],
    ask: c.ask.map(rule),
    deny: c.deny.map(rule),
  }
}
