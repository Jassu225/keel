// mcp-servers.mjs — a plugin's own MCP servers for an app that Keel writes them for, one worktree at a time
// (codex-setup.mjs, grok-files.mjs; each writes its app's form). Only the stdio servers a plugin's .mcp.json starts
// from its own folder (a command under ${CLAUDE_PLUGIN_ROOT}/), whose place is asked for at each start
// (`keel root`), never stored.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const json = p => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }

/**
 * @param {string} plugin @param {string} root the plugin's folder @param {Record<string, string | undefined>} environ
 * @param {Set<string>} seen server names already used in this worktree: a second one of a name is left out, said on stderr
 * @param {string} where the file they go to, for that line
 * @returns {{ name: string, script: string, vars: string[], env: [string, string][] }[]} `script`: for bash -c;
 *   `vars`: the session's variables to pass on, by name; `env`: literal values
 */
export function pluginServers(plugin, root, environ, seen, where) {
  const file = json(join(root, '.mcp.json'))
  const servers = file?.mcpServers ?? file ?? {}
  const PREFIX = '${CLAUDE_PLUGIN_ROOT}/'
  const out = []
  for (const [name, s] of Object.entries(servers)) {
    if (!s || typeof s.command !== 'string' || !s.command.startsWith(PREFIX) || s.url) continue
    const rest = s.command.slice(PREFIX.length)
    if (!/^[\w.\/-]+$/.test(rest) || rest.split('/').includes('..') || !/^[\w-]+$/.test(plugin)) continue
    if (seen.has(name)) { console.error(`keel: warning: ${plugin}'s MCP server "${name}" was left out of ${where}: another plugin's server of that name is already there`); continue }
    seen.add(name)
    const word = a => String(a).split('${CLAUDE_PLUGIN_ROOT}').map(p => `'${p.replace(/'/g, `'\\''`)}'`).join('"$ROOT"')
    const args = (Array.isArray(s.args) ? s.args : []).map(a => ` ${word(a)}`).join('')
    const literal = {}, exported = [], passed = []
    for (const [k, v] of Object.entries(s.env ?? {})) {
      const text = String(v)
      if (text === `\${${k}}`) passed.push(k)
      else if (text.includes('${CLAUDE_PLUGIN_ROOT}') && /^[A-Za-z_]\w*$/.test(k)) exported.push(`export ${k}=${word(text)}; `)
      else literal[k] = text
    }
    const script = `ROOT="$("$HOME/.local/bin/keel" root ${plugin})" || exit 1; ${exported.join('')}exec "$ROOT/${rest}"${args}`
    const vars = [...new Set([...passed, ...Object.keys(environ).filter(k => /^KEEL_[A-Z0-9_]+$/.test(k) && !(k in literal))])].sort()
    out.push({ name, script, vars, env: Object.entries(literal) })
  }
  return out
}
