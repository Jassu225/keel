// lib/plugin-list.mjs — which plugins a project has switched on, for the plain-Node scripts
// (codex-setup.mjs, auto-ready.mjs). The same rule as lib/plugin-refs.ts pluginsOn and
// lib/project.sh ksp_plugins_on (lib/project-sh.spec.ts keeps the three equal):
//   the project's shared plugin list as this Mac applied it, its entry's `keelPluginsApplied`
//   (`<name>@<marketplace>` each, this Mac's own, written once every app here matches the shared
//   `settings.keelPlugins`; docs/app-neutral-setup-plan.md, section 2). `keel` always counts; a project
//   without a list has only keel. Claude Code's own switches are never read ("Step 10").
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
  for (const k of listedPlugins(main, env) ?? []) on.add(k.replace(/@.*$/, ''))
  return [...on].sort()
}
