// lib/plugin-list.mjs — which plugins a project has switched on, for the plain-Node scripts
// (codex-setup.mjs, auto-ready.mjs). The same rule as lib/plugin-refs.ts pluginsOn and
// lib/project.sh ksp_plugins_on (lib/project-sh.spec.ts keeps the three equal):
//   the project's shared plugin list as this Mac applied it, its entry's `keelPluginsApplied`
//   (`<name>@<marketplace>` each, this Mac's own, written once every app here matches the shared
//   `settings.keelPlugins`; docs/app-neutral-setup-plan.md, section 2), when there is one; else Claude Code's switches, any of
//   <main>/.claude/settings.local.json, <main>/.claude/settings.json and ~/.claude/settings.json setting
//   enabledPlugins["<name>@<marketplace>"] to true. `keel` always counts.
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { configDir } from './keel-home.mjs'

const LISTED_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(@[A-Za-z0-9._-]+)?$/
const json = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
const real = (p) => { try { return realpathSync(p) } catch { return p } }
const expandHome = (p, home) => (typeof p === 'string' ? p.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home) : p)

/** The shared list as this Mac applied it (`<name>@<marketplace>` entries) for the main checkout `main`; null until then. */
export function listedPlugins(main, env = process.env) {
  const home = env.HOME || homedir()
  const projects = json(join(configDir(env, home), 'projects.json'))?.projects
  if (!projects || typeof projects !== 'object') return null
  const want = real(main)
  const entry = Object.values(projects).find((p) => Array.isArray(p?.roots) && p.roots.some((r) => real(expandHome(r, home)) === want))
  const list = entry?.keelPluginsApplied
  return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && LISTED_RE.test(x)) : null
}

/** The names switched on in the project at the main checkout `main`, `keel` always, sorted. */
export function pluginsOn(main, env = process.env) {
  const on = new Set(['keel'])
  const listed = listedPlugins(main, env)
  if (listed) {
    for (const k of listed) on.add(k.replace(/@.*$/, ''))
    return [...on].sort()
  }
  const files = [join(main, '.claude', 'settings.local.json'), join(main, '.claude', 'settings.json'), join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude'), 'settings.json')]
  for (const f of files) {
    const ep = json(f)?.enabledPlugins
    if (!ep || typeof ep !== 'object' || Array.isArray(ep)) continue
    for (const [k, v] of Object.entries(ep)) if (v === true) on.add(k.replace(/@.*$/, ''))
  }
  return [...on].sort()
}
