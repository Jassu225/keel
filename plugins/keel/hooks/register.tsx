import { atom, read, update } from 'claude-code'
import type { Elements, EngineInterface, McpToolResult, Register, RenderChildren, RenderSurface, TextProps, Timer } from 'claude-code'

import type { PreviewDeploy, ProjectInfo, StatusFacts, WorkflowUnit } from '../types'
import { AUTO_RELOAD_ARGS, AUTO_RELOAD_COMMAND, AutoReload, hidesReloadOutput, reloadRan } from './reload/auto-reload'
import type { LoadedPluginInfo } from './reload/auto-reload'
import { currentPlugins, liveRoot, offerLabel, reloadOffer, switchedOn, targetOf, versionAt } from './reload/installed'
import type { PluginSet, ReloadOffer, RootContext } from './reload/installed'
import { linearStatus, textOn } from './live/linear'
import { scheduler } from './live/schedule'
import type { Scheduler } from './live/schedule'
import { ACTIVE_STATES, branchAlias, type Deployment, deployPill, githubRepo, latestPreview, listedDeployments } from './live/vercel'
import { formatDuration, parseLog, summarize, withPhaseSpans } from '../scripts/lib/time-tracking'
import { formatClock, formatWhen, projectInfo, workflowLabel } from './project/info'
import { PULSE_FRAMES, PULSE_MS, pulseCell } from './project/pulse'
import { COLORS, limitViews } from './statusline/usage'
import { newlyCompleted, parseState, progress } from './statusline/workflow'
import { IDLE_MS, idleNudgeDue, noteFor, nudgeDue } from './auto/nudge'
import type { NudgeFacts } from './auto/nudge'
import { recordObserved, ruleKindOf, sessionRuleReason } from './auto/session-rule'
import type { Progress } from './statusline/workflow'

// The keel statusline is split in two. scripts/statusline draws the static half
// (session name, context, branch) in the statusline's own area; in keel session start
// sessions (KEEL_MOD_STATUSLINE) it stops there. This module draws the
// interactive half in the prompt's hint line, one row under the engine's own
// line (kept, so its live pills stay): the checkout's keel workflow ticket and
// phase as pills, `≡ more`, and the rate-limit windows at the right.
//
// The project pane (/keel-project, or the statusline's `≡ more` / `≡ less`
// toggle) shows the whole state.yaml: the ticket, phases, Slack threads, PRs
// and the workspace, plus live figures fetched while it is open: the ticket's
// Linear state and each PR's Vercel preview deploy.
//
// Every refresh runs off one clock (live/schedule): a tick every TICK_MS runs
// the jobs whose interval has passed.
//
// The Keel plugins reload themselves after an update (reload/auto-reload.ts, a
// port of Plannotator's): every minute the mod compares what it loaded with
// what is on disk (reload/installed.ts), and at an idle moment, with an empty
// prompt box, runs `/reload-plugins keel` once per target. When that cannot
// work, a pill in the hint row says to run /reload-plugins by hand.

const unitAtom = atom({ plugin: 'keel', key: 'workflowUnit' } as const, null)
const factsAtom = atom({ plugin: 'keel', key: 'statusFacts' } as const, null)
const infoAtom = atom({ plugin: 'keel', key: 'projectInfo' } as const, null)
const linearAtom = atom({ plugin: 'keel', key: 'linearStatus' } as const, null)
const deployAtom = atom({ plugin: 'keel', key: 'previewDeploys' } as const, null)
const paneOpenAtom = atom({ plugin: 'keel', key: 'paneOpen' } as const, false)
const phaseTimeAtom = atom({ plugin: 'keel', key: 'phaseTime' } as const, null)
const reloadNoticeAtom = atom({ plugin: 'keel', key: 'reloadNotice' } as const, null)
const autoNudgeAtom = atom({ plugin: 'keel', key: 'autoNudge' } as const, null)
const sessionPhasesAtom = atom({ plugin: 'keel', key: 'sessionPhases' } as const, null)

const PANE = 'keel-project'
const PANE_COMMAND = 'keel-project'
const LABEL_COLUMNS = 16

/** Reads a YAML file to JSON with the `yaml` package keel scripts ship; argv: module, file. */
const YAML_TO_JSON =
  "const Y=require(process.argv[1]);process.stdout.write(JSON.stringify(Y.parse(require('fs').readFileSync(process.argv[2],'utf8'))))"

/** The one clock's period; every job interval is a multiple of it. */
const TICK_MS = 5000
const LINEAR_MS = 60_000
/** The time log grows every turn; re-read it this often while the pane shows it. */
const PHASE_TIME_MS = 60_000
const DEPLOY_ACTIVE_MS = 10_000
const DEPLOY_IDLE_MS = 120_000
/** After a `git push`, poll as if deploying: Vercel takes a few seconds to list the new build. */
const PUSH_WINDOW_MS = 90_000
/** The most deployments one poll asks for; a full page means more happened, and each branch is asked again. */
const SWEEP_LIMIT = 20
/** How far before the last poll the next one reaches: Vercel's clock is not this machine's. */
const SWEEP_SKEW_MS = 60_000
/** How often the plugins on disk are compared with what this module loaded (the auto reload's offer). */
const RELOAD_CHECK_MS = 60_000

/**
 * The Vercel MCP server's names: the vercel plugin's, then `vercel`, a project's
 * own entry for the same URL (karmasuite has one), which the engine keeps in the
 * plugin's place.
 */
const VERCEL_SERVERS = ['plugin:vercel:vercel', 'vercel']

// Nerd Font glyphs: the rounded ends of a pill.
const CAP_LEFT = ''
const CAP_RIGHT = ''

const TICKET_BG = '#7c3aed'
/** The AUTO badge: the unit's `auto.on` (auto-mode, docs/auto-mode-plan.md). */
const AUTO_BG = '#0e7490'
const TICKET_HOVER_BG = '#8b5cf6'
const PILL_TEXT = '#ffffff'
const ACCENT = '#f59e0b'

/** A phase's glyph in the project pane, by state.yaml status. */
const NOT_STARTED_GLYPH = { glyph: '○', color: '#6b7280' }
const PHASE_GLYPHS: Record<string, { glyph: string; color: string }> = {
  COMPLETED: { glyph: '✓', color: '#16a34a' },
  IN_PROGRESS: { glyph: '●', color: ACCENT },
  REVISITING: { glyph: '↺', color: ACCENT },
  INVALIDATED: { glyph: '✕', color: '#ef4444' },
  SKIPPED: { glyph: '–', color: '#6b7280' },
  NOT_STARTED: NOT_STARTED_GLYPH,
}

/** A surface's element table, as `$.ui.resolve(e)` hands it to a render hook. */
type Els = Elements[RenderSurface]
type TextStyle = Pick<TextProps, 'color' | 'backgroundColor' | 'bold' | 'dimColor' | 'hover'>

/**
 * The one way a link is drawn, in the statusline and the pane alike: its text
 * underlined, then ↗ (not underlined), both in `style`.
 */
function linkTo(els: Els, key: string, href: string, text: string, style: TextStyle = {}) {
  const { Link, Text } = els
  return (
    <Link key={key} href={href}>
      <Text {...style} underline>
        {text}
      </Text>
      <Text {...style}>{' ↗'}</Text>
    </Link>
  )
}

/**
 * A rounded pill (Nerd Font caps). With `href` its body is a link (linkTo); with
 * `hoverBg` it brightens under the pointer, caps and all: an instant swap the
 * surface makes while the pointer is over the pill's keyed Box (no hook runs,
 * so nothing can be animated).
 */
function pill(els: Els, key: string, text: string, colors: { bg: string; fg: string; hoverBg?: string }, href?: string) {
  const { Box, Text } = els
  const { bg, fg, hoverBg } = colors
  const capHover = hoverBg ? { color: hoverBg } : undefined
  const style: TextStyle = { color: fg, backgroundColor: bg, bold: true, hover: hoverBg ? { backgroundColor: hoverBg } : undefined }
  return (
    <Box key={key} flexDirection="row" flexShrink={0}>
      <Text color={bg} hover={capHover}>
        {CAP_LEFT}
      </Text>
      {href ? linkTo(els, `${key}-link`, href, text, style) : <Text {...style}>{text}</Text>}
      <Text color={bg} hover={capHover}>
        {CAP_RIGHT}
      </Text>
    </Box>
  )
}

/** The AUTO badge, beside the ticket pill while the unit's auto-mode is on. */
function autoPill(els: Els) {
  return pill(els, 'auto-pill', 'AUTO', { bg: AUTO_BG, fg: PILL_TEXT })
}

/** The ticket pill: links to Linear, brighter under the pointer. */
function ticketPill(els: Els, identifier: string | null, href: string) {
  return pill(els, 'ticket-pill', identifier ?? 'PROJECT', { bg: TICKET_BG, fg: PILL_TEXT, hoverBg: TICKET_HOVER_BG }, href)
}

/**
 * The current phase and its status pill, as the statusline and the project pane
 * both show them: the phase being worked, else the next one to start.
 */
function workflowStatus(unit: WorkflowUnit): { phase: string | null; pill: { text: string; bg: string; fg: string } } {
  const phases = progress(unit)
  const current = phases.active ?? phases.next
  // `Plan` alone can read as a noun; the suffix says it is the workflow's phase.
  return { phase: current ? `${current.label} phase` : null, pill: statusPill(phases) }
}

/** The status pill: where the workflow stands. */
function statusPill({ active, next, isSessionBoundary }: Progress): { text: string; bg: string; fg: string } {
  if (active?.status === 'REVISITING') return { text: '↺ REVISITING', bg: ACCENT, fg: '#1c1917' }
  if (active) return { text: '● IN PROGRESS', bg: ACCENT, fg: '#1c1917' }
  if (next) return { text: isSessionBoundary ? '◎ NEXT · NEW SESSION' : '◎ UP NEXT', bg: '#0e7490', fg: PILL_TEXT }
  return { text: '✓ DONE', bg: '#16a34a', fg: PILL_TEXT }
}

async function run($: EngineInterface, argv: string[]): Promise<string | null> {
  const result = await $.process.run(argv).catch(() => null)
  return result && result.exitCode === 0 ? result.stdout.trim() : null
}

/** The keel-linear plugin's `linear` wrapper, found once through keel root; null when that plugin is not installed. */
let linearCmd: string | null | undefined
async function linearCommand($: EngineInterface): Promise<string | null> {
  if (linearCmd === undefined) {
    // --live: never `claude plugin list`, so a missing keel-linear costs nothing.
    const root = await run($, [`${$.plugin.root}/scripts/keel-root`, 'keel-linear', '--live'])
    linearCmd = root && (await $.fs.exists(`${root}/scripts/linear`)) ? `${root}/scripts/linear` : null
  }
  return linearCmd
}

/**
 * The state.yaml that owns this checkout, the lookup scripts/workflow-unit does.
 * workflow/ is gitignored, but create-worktree copies the main checkout's into
 * each new worktree, so every checkout carries every unit's state.yaml; the
 * owner is the one whose worktree_dir points back at the git root. Older
 * ticket states predate worktree_dir, so fall back to the ticket id in the
 * branch name (workflow/<user>/tickets/<id>/state.yaml).
 */
async function findStateFile($: EngineInterface): Promise<string | null> {
  const root = await run($, ['git', 'rev-parse', '--show-toplevel'])
  if (!root || !(await $.fs.exists(`${root}/workflow`))) return null

  const home = (await $.env.get('HOME')) ?? ''
  const tilde = home && root.startsWith(home) ? `~${root.slice(home.length)}` : root
  const matches = await run($, [
    'grep', '-rlxF', '--include=state.yaml',
    '-e', `worktree_dir: "${tilde}"`, '-e', `worktree_dir: ${tilde}`,
    '-e', `worktree_dir: "${root}"`, '-e', `worktree_dir: ${root}`,
    `${root}/workflow`,
  ])
  const owned = matches?.split('\n')[0]
  if (owned) return owned

  const branch = await run($, ['git', 'rev-parse', '--abbrev-ref', 'HEAD'])
  const ticket = /[a-z]+-\d+/i.exec(branch ?? '')?.[0]?.toLowerCase()
  if (!ticket) return null
  const users = await $.fs.list(`${root}/workflow`).catch(() => [])
  for (const user of users) {
    if (user.kind !== 'dir') continue
    const path = `${root}/workflow/${user.name}/tickets/${ticket}/state.yaml`
    if (await $.fs.exists(path)) return path
  }
  return null
}

// The module re-runs on each reload, and session.start fires again with it.
let statePath: string | null = null
let mtimeMs = 0

/**
 * The plan-session rule's second source (hooks/auto/session-rule.ts): which phases of the unit moved while
 * this session ran, from the unit as last read, kept in an atom by session id. The first look in a
 * session is its baseline. Writes only a change.
 */
async function observeUnit($: EngineInterface): Promise<void> {
  const unit = await read($, unitAtom)
  if (!unit) return
  const id = await $.session.id()
  if (!id) return
  const next = recordObserved(await read($, sessionPhasesAtom), id, unit, await $.clock.now())
  if (next) await update($, sessionPhasesAtom, () => next)
}

async function loadUnit($: EngineInterface): Promise<void> {
  const stat = statePath ? await $.fs.stat(statePath).catch(() => null) : null
  if (!statePath || !stat) {
    statePath = null
    mtimeMs = 0
    await update($, unitAtom, () => null)
    await update($, infoAtom, () => null)
    return
  }
  if (stat.mtimeMs === mtimeMs) return
  mtimeMs = stat.mtimeMs

  const unit = parseState(await $.fs.read(statePath))
  if (!unit) return
  const before = await read($, unitAtom)
  await update($, unitAtom, () => unit)
  await observeUnit($).catch(() => undefined)
  await loadInfo($)

  // Only a change seen while the session watched: the first read is not news.
  if (before && before.url === unit.url) {
    for (const done of newlyCompleted(before.phases, unit.phases)) {
      const { next, isSessionBoundary } = progress(unit)
      const then = next ? ` → next: ${next.label}${isSessionBoundary ? ' (new session)' : ''}` : ''
      $.ui.toast(`${unit.identifier ?? 'keel'}: phase ${done.number} completed${then}`)
    }
  }
}

/** The host's UTC offset in minutes (`date +%z`), read once: the hooks run with no time zone of their own. */
let utcOffsetMinutes: number | null = null

async function hostOffset($: EngineInterface): Promise<number> {
  if (utcOffsetMinutes !== null) return utcOffsetMinutes
  const z = (await run($, ['date', '+%z'])) ?? '+0000'
  const m = /^([+-])(\d\d)(\d\d)$/.exec(z)
  utcOffsetMinutes = m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0
  return utcOffsetMinutes
}

/** The whole state.yaml for the pane, parsed by node with the keel scripts' `yaml` package. */
async function loadInfo($: EngineInterface): Promise<void> {
  if (!statePath) {
    await update($, infoAtom, () => null)
    return
  }
  const workflowDir = statePath.slice(0, -'/state.yaml'.length)
  const json = await run($, ['node', '-e', YAML_TO_JSON, `${$.plugin.root}/scripts/node_modules/yaml`, statePath])
  let doc: unknown = null
  try {
    doc = json ? JSON.parse(json) : null
  } catch {
    doc = null
  }
  const info = projectInfo(doc, { workflowDir, sources: projectSources ?? [] })
  const was = await read($, infoAtom)
  if (JSON.stringify(was) !== JSON.stringify(info)) await update($, infoAtom, () => info)
}

/** The pane's pulsing dot, while one is drawn: where to repaint it. */
let pulse: { requestId: string; key: string; glyph: string } | null = null
let pulseFrame = 0

/** Repaints the in-progress phase's dot with the next frame; a refused blit (pane closed) stops it. */
async function pulseTick($: EngineInterface): Promise<void> {
  if (!pulse) return
  pulseFrame = (pulseFrame + 1) % PULSE_FRAMES
  const { requestId, key, glyph } = pulse
  const result = await $.ui.blit({ requestId, key, cells: pulseCell(glyph, pulseFrame) }).catch(() => ({ deny: 'failed' }))
  if (result.deny !== undefined) pulse = null
}

async function openPane($: EngineInterface): Promise<void> {
  await loadInfo($)
  const info = await read($, infoAtom)
  await $.ui.open({ id: PANE, title: info?.identifier ?? 'Project' })
  paneIsOpen = true
  await update($, paneOpenAtom, () => true)
  // The Linear state, the time log and the previews are read only while the pane shows them: read now, not at the next interval.
  const now = await $.clock.now()
  jobs?.kick('linearStatus', now)
  jobs?.kick('phaseTime', now)
  jobs?.kick('previewDeploys', now)
}

/**
 * `≡ less`: closes the pane and flips the toggle back. The ui.close hook does
 * the same for every other close (Esc, the close mark); a plugin's own call
 * need not pass through its own hook.
 */
async function closePane($: EngineInterface): Promise<void> {
  await $.ui.close({ id: PANE })
  paneIsOpen = false
  await update($, paneOpenAtom, () => false)
}

/**
 * The sources of the project this session's folder is in (the names in its
 * profile: linear, slack, vercel…), or null when the folder is not in a project
 * on this Mac's list. Outside a listed project the status line and the pane
 * show nothing of the workflow; inside one they show the parts its sources
 * call for. Asked of scripts/project-context (jq and git, no node start).
 */
let projectSources: string[] | null = null
/** The listed project's id (the time log's folder); null outside one. */
let projectId: string | null = null

async function loadProjectContext($: EngineInterface): Promise<void> {
  const json = await run($, [`${$.plugin.root}/scripts/project-context`])
  let context: { listed?: boolean; id?: unknown; sources?: unknown } | null = null
  try {
    context = json ? JSON.parse(json) : null
  } catch {
    context = null
  }
  projectSources =
    context?.listed === true
      ? Array.isArray(context.sources)
        ? context.sources.filter((s): s is string => typeof s === 'string')
        : []
      : null
  projectId = context?.listed === true && typeof context.id === 'string' && context.id ? context.id : null
}

async function discoverUnit($: EngineInterface): Promise<void> {
  await loadProjectContext($)
  const found = projectSources ? await findStateFile($) : null
  if (found !== statePath) {
    mtimeMs = 0
    // Another unit's live figures are not this one's.
    await update($, linearAtom, () => null)
    await update($, phaseTimeAtom, () => null)
    await forgetPreviews($)
  }
  statePath = found
  await loadUnit($)
}

// What the scheduler's intervals read; the atoms hold the same for drawing.
let jobs: Scheduler | null = null
/** The clock timers the last session.start started: the one clock tick and the pulse. */
const timers: Timer[] = []
let paneIsOpen = false
let deployActive = false
let pushedAt = -Infinity
/** Each branch's stable preview alias, once Vercel has one: it never changes, so it is asked for once. */
const branchUrls = new Map<string, string>()
/** Each PR branch's newest preview as last seen (null: none yet); a branch missing here is looked up on its own. */
const previews = new Map<string, PreviewDeploy | null>()
/** When the last poll began: the next one asks only for deployments made since. Null: look every branch up. */
let sweptAt: number | null = null
/** Why the last preview poll failed, as last logged; null once one gets through. */
let previewFault: string | null = null
/** The name the Vercel server last answered under; tried first. */
let vercelServer = VERCEL_SERVERS[0]!

/** The ticket's Linear state, through the keel linear CLI (its source, run by tsx). */
async function loadLinear($: EngineInterface): Promise<void> {
  const info = await read($, infoAtom)
  // Only a project that names Linear as a source has a Linear state to show.
  if (!info?.identifier || !info.sources.includes('linear')) {
    await update($, linearAtom, () => null)
    return
  }
  // The keel-linear plugin's `linear` command; without that plugin there is no live state (state.yaml's shows).
  const linear = await linearCommand($)
  if (!linear) return
  const json = await run($, [linear, 'issue', 'get', info.identifier, '--json'])
  const status = linearStatus(json, Math.floor((await $.clock.now()) / 60000))
  // A failed fetch keeps the last good state; the pane falls back to state.yaml's when there is none.
  if (!status) return
  const was = await read($, linearAtom)
  if (JSON.stringify(was) !== JSON.stringify(status)) await update($, linearAtom, () => status)
}

/**
 * Each PR branch's newest Vercel preview, through the vercel plugin's MCP
 * server. A branch is looked up on its own once; after that one call per poll
 * covers every branch: the team's deployments since the last poll.
 */
async function loadPreviews($: EngineInterface): Promise<void> {
  const info = await read($, infoAtom)
  const branches = [...new Set((info?.prs ?? []).flatMap(p => (p.branch ? [p.branch] : [])))]
  const repo = githubRepo(await run($, ['git', 'remote', 'get-url', 'origin']))
  // Only a project that names Vercel as a source has previews to look for.
  if (branches.length === 0 || !repo || !info?.sources.includes('vercel')) {
    await forgetPreviews($)
    return
  }
  for (const branch of previews.keys()) if (!branches.includes(branch)) previews.delete(branch)

  const startedAt = await $.clock.now()
  const checkedMinute = Math.floor(startedAt / 60000)
  /** One `list_deployments` call; the deployments it lists. */
  const list = async (args: Record<string, unknown>): Promise<Deployment[]> => {
    const result = await callVercel($, 'list_deployments', { slug: repo.org, ...args })
    const text = result.content.map(c => ('text' in c ? String(c.text) : '')).join('')
    // The server answered but refused (auth, scope): show no previews, try again next interval.
    if (result.isError) throw new Error(`refused: ${text.slice(0, 200)}`)
    const listed = listedDeployments(text)
    if (!listed) throw new Error(`unreadable answer: ${text.slice(0, 200)}`)
    return listed
  }
  /** Each branch's newest deployment, asked one by one: a branch's last build can be weeks old. */
  const seed = (todo: string[]) =>
    Promise.all(todo.map(async branch => previews.set(branch, latestPreview(await list({ branch, limit: 1 }), branch, repo.repo, checkedMinute))))

  try {
    const known = branches.filter(b => previews.has(b))
    if (known.length > 0 && sweptAt !== null) {
      // Back to the last poll, and to the oldest build still under way: its state moves without a new deployment.
      const building = known.flatMap(b => {
        const d = previews.get(b)
        return d && ACTIVE_STATES.has(d.state) ? [d.createdAt] : []
      })
      const since = Math.min(sweptAt - SWEEP_SKEW_MS, ...building)
      const listed = await list({ since, limit: SWEEP_LIMIT })
      if (listed.length >= SWEEP_LIMIT) {
        // More happened than one page shows (a long-closed pane): ask each branch again.
        await seed(known)
      } else {
        for (const branch of known) {
          const was = previews.get(branch) ?? null
          const now = latestPreview(listed, branch, repo.repo, checkedMinute)
          if (now && (!was || now.createdAt >= was.createdAt)) previews.set(branch, now)
          else if (was) previews.set(branch, { ...was, checkedMinute })
        }
      }
    }
    await seed(branches.filter(b => !previews.has(b)))
    await Promise.all(
      branches.map(async branch => {
        const d = previews.get(branch)
        if (d && !d.branchUrl) previews.set(branch, { ...d, branchUrl: await previewAlias($, d.id, branch, repo.org) })
      }),
    )
  } catch (err) {
    // Refused (auth), not connected (still connecting, reconnecting after sleep) or not
    // installed: keep the last previews and ask again at the idle interval. Nothing here
    // tells a missing server from one between connections, so nothing stops for good.
    // The reason goes to the transcript once, so a pane without previews says why.
    const reason = err instanceof Error ? err.message : String(err)
    if (reason !== previewFault) $.ui.log(`keel: PR previews unavailable, retrying every 2 min: ${reason}`)
    previewFault = reason
    deployActive = false
    return
  }
  sweptAt = startedAt
  previewFault = null

  const deploys = Object.fromEntries(branches.flatMap(b => {
    const d = previews.get(b)
    return d ? [[b, d] as const] : []
  }))
  deployActive = Object.values(deploys).some(d => ACTIVE_STATES.has(d.state))
  const was = await read($, deployAtom)
  if (JSON.stringify(was) !== JSON.stringify(deploys)) await update($, deployAtom, () => deploys)
}

/**
 * Calls `tool` on the Vercel server under whichever name it answers: the one
 * that last did, then the others. Throws the first name's error when none does.
 */
async function callVercel($: EngineInterface, tool: string, args: Record<string, unknown>): Promise<McpToolResult> {
  try {
    return await $.mcp.call(vercelServer, tool, args)
  } catch (err) {
    for (const server of VERCEL_SERVERS.filter(s => s !== vercelServer)) {
      const result = await $.mcp.call(server, tool, args).catch(() => null)
      if (result) {
        vercelServer = server
        return result
      }
    }
    throw err
  }
}

/** Drops what is known of the previews: the next poll looks each branch up again. */
async function forgetPreviews($: EngineInterface): Promise<void> {
  previews.clear()
  sweptAt = null
  deployActive = false
  await update($, deployAtom, () => null)
}

/**
 * Engaged minutes per phase, from the unit's time log (scripts/time-log.sh
 * writes it; scripts/keel-time reads it the same way).
 */
async function loadPhaseTime($: EngineInterface): Promise<void> {
  const info = await read($, infoAtom)
  if (!info) {
    await update($, phaseTimeAtom, () => null)
    return
  }
  // The name time-log.sh gives the file: the identifier, else the workflow folder, object-name safe.
  const id = (info.identifier ?? info.workflowDir.split('/').pop() ?? '').replace(/[^A-Za-z0-9._-]/g, '_')
  const dir = (await $.env.get('KEEL_TIME_DIR')) ?? `${(await $.env.get('HOME')) ?? ''}/.claude/keel-time`
  // <dir>/<project id>/<id>.jsonl; a log from before projects sits at <dir>/<id>.jsonl until time-log.sh moves it.
  const read1 = (file: string) => $.fs.read(file).catch(() => null)
  let text = id && projectId ? await read1(`${dir}/${projectId}/${id}.jsonl`) : null
  if (!text && id) text = await read1(`${dir}/${id}.jsonl`)
  // Which phase each event fell in, from state.yaml's phase runs (older logs stamped the phase a turn began in).
  const spans = info.phases.flatMap(p =>
    p.runs.map(r => ({ phase: String(p.number), start: Date.parse(r.startedAt), end: r.endedAt ? Date.parse(r.endedAt) : null })),
  ).filter(s => Number.isFinite(s.start))
  // Up to now, so the phase being worked grows while a session is on it.
  const summary = text ? summarize(withPhaseSpans(parseLog(text), spans), undefined, await $.clock.now()) : null
  // Whole minutes: the pane shows no finer, and a write only when one ticks over.
  const toMinutes = (ms: number): number => Math.round(ms / 60_000)
  const minutes = summary
    ? {
        byPhase: Object.fromEntries(Object.entries(summary.byPhase).map(([phase, f]) => [phase, toMinutes(f.engagedMs)])),
        engaged: toMinutes(summary.engagedMs),
        agent: toMinutes(summary.agentMs),
      }
    : null
  const was = await read($, phaseTimeAtom)
  if (JSON.stringify(was) !== JSON.stringify(minutes)) await update($, phaseTimeAtom, () => minutes)
}

/**
 * The branch's stable preview URL (`<project>-git-<branch>.…`), asked of Vercel
 * once per branch: its name is Vercel's to shorten and hash, so it is not built
 * here. Null until the branch has one, or when the call fails.
 */
async function previewAlias($: EngineInterface, deploymentId: string, branch: string, org: string): Promise<string | null> {
  const known = branchUrls.get(branch)
  if (known) return known
  const result = await callVercel($, 'list_deployment_aliases', { id: deploymentId, slug: org }).catch(() => null)
  if (!result || result.isError) return null
  const alias = branchAlias(result.content.map(c => ('text' in c ? String(c.text) : '')).join(''))
  if (alias) branchUrls.set(branch, alias)
  return alias
}

// The auto reload (reload/auto-reload.ts). The module re-runs on each reload,
// so all of this starts over in the module a reload loaded.
/** What this module loaded, read once at its first session.start. */
let loadedPlugins: Promise<{ set: PluginSet; info: LoadedPluginInfo }> | null = null
/** Where the plugins are looked up: the session's env, folders and `$.fs`. */
let rootCtx: RootContext | null = null
/** The per-project Keel plugins, compared when this session's folder switches them on. */
const SWITCHED_PLUGINS = ['keel-browser', 'keel-linear', 'keel-slack', 'keel-grain'] as const
/**
 * The plugins compared: keel, keel-board (no module: read from disk), keel-master in a
 * master session, and each of SWITCHED_PLUGINS this session's folder switches on.
 */
let reloadNames: string[] = ['keel', 'keel-board']
let autoReload: AutoReload | null = null
/** The last offer read, for the notice's words. */
let reloadOfferNow: ReloadOffer | null = null
/** Main-loop turns running (turn.start without agentId, until its turn.complete). */
const mainTurns = new Set<string>()
/** False while session.start waits on the hooks beneath: `$.command.run` is refused inside it. */
let sessionStarted = false
/** Targets a toast was shown for: once each in this module. */
const toastedTargets = new Set<string>()

async function rootContextOf($: EngineInterface, cwd: string): Promise<RootContext> {
  // Each variable by its literal name: validate lists what a module reads.
  const set = (value: string | undefined): string | undefined => value || undefined
  const home = set(await $.env.get('HOME')) ?? ''
  const root = String($.plugin.root).replace(/\/+$/, '')
  return {
    home,
    configDir: set(await $.env.get('KEEL_CONFIG_DIR')) ?? `${home}/.config/keel`,
    claudeDir: set(await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${home}/.claude`,
    cwd,
    projectPath: set(await $.env.get('KEEL_PROJECT_ROOT_PATH')),
    pluginsDir: root.slice(0, root.lastIndexOf('/')) || null,
    env: {
      KEEL_ROOT_KEEL: set(await $.env.get('KEEL_ROOT_KEEL')),
      KEEL_ROOT_KEEL_BOARD: set(await $.env.get('KEEL_ROOT_KEEL_BOARD')),
      KEEL_ROOT_KEEL_MASTER: set(await $.env.get('KEEL_ROOT_KEEL_MASTER')),
      KEEL_ROOT_KEEL_BROWSER: set(await $.env.get('KEEL_ROOT_KEEL_BROWSER')),
      KEEL_ROOT_KEEL_LINEAR: set(await $.env.get('KEEL_ROOT_KEEL_LINEAR')),
      KEEL_ROOT_KEEL_SLACK: set(await $.env.get('KEEL_ROOT_KEEL_SLACK')),
      KEEL_ROOT_KEEL_GRAIN: set(await $.env.get('KEEL_ROOT_KEEL_GRAIN')),
    },
    fs: {
      read: path =>
        $.fs.read(path).then(
          t => (typeof t === 'string' ? t : null),
          () => null,
        ),
      isDir: path =>
        $.fs.stat(path).then(
          s => s?.kind === 'dir',
          () => false,
        ),
    },
  }
}

/**
 * What this module loaded: keel from its own folder, the others (keel-board has
 * no module) as found on disk now. Read once per module, at its first
 * session.start; `loaded_at` is that moment on `$.clock`.
 */
function loadedSnapshot($: EngineInterface): Promise<{ set: PluginSet; info: LoadedPluginInfo }> {
  loadedPlugins ??= (async () => {
    const at = await $.clock.now()
    const root = String($.plugin.root).replace(/\/+$/, '') || null
    const set: PluginSet = {}
    try {
      const ctx = rootCtx
      if (ctx) {
        set.keel = { root, version: await versionAt(ctx.fs, root) }
        for (const name of reloadNames.filter(n => n !== 'keel')) {
          const found = await liveRoot(name, ctx)
          set[name] = { root: found, version: await versionAt(ctx.fs, found) }
        }
      }
    } catch {
      // Unread: no version, so nothing is offered or run.
    }
    return { set, info: { version: targetOf(set, reloadNames), root, loaded_at: at } }
  })()
  return loadedPlugins
}

/**
 * After a `/reload-plugins` that left this module in place: the engine re-runs
 * a module only when its own files changed, so a release that changed keel's
 * scripts but not this module (or only keel-board / keel-master, which have none)
 * keeps it. Every plugin was reloaded all the same, so read every version
 * again into what this module counts as loaded: keel from this module's own
 * folder (a new install folder would have brought a new module), the others
 * from their live folders.
 */
async function refreshLoaded($: EngineInterface): Promise<void> {
  const ctx = rootCtx
  if (!ctx || !loadedPlugins) return
  const prev = await loadedPlugins
  const set: PluginSet = { ...prev.set }
  const ksRoot = prev.set.keel?.root ?? prev.info.root
  if (ksRoot) set.keel = { root: ksRoot, version: await versionAt(ctx.fs, ksRoot) }
  for (const name of reloadNames.filter(n => n !== 'keel')) {
    const found = await liveRoot(name, ctx)
    set[name] = { root: found, version: await versionAt(ctx.fs, found) }
  }
  loadedPlugins = Promise.resolve({ set, info: { ...prev.info, version: targetOf(set, reloadNames) } })
  await checkPlugins($)
}

/** The plugins on disk against the loaded ones: the offer the auto reload acts on, and the notice cleared when it no longer applies. */
async function checkPlugins($: EngineInterface): Promise<void> {
  const ctx = rootCtx
  if (!ctx || !autoReload) return
  const { set } = await loadedSnapshot($)
  const offer = reloadOffer(set, await currentPlugins(reloadNames, ctx, set), reloadNames)
  reloadOfferNow = offer
  autoReload.setOffer(offer?.target ?? null)
  const notice = await read($, reloadNoticeAtom)
  if (notice && notice.target !== offer?.target) await update($, reloadNoticeAtom, () => null)
}

/** The auto reload gave up on `target`: the manual notice, a pill in the hint row and one toast. */
async function showReloadNotice($: EngineInterface, target: string): Promise<void> {
  const offer = reloadOfferNow?.target === target ? reloadOfferNow : null
  const label = offer ? offerLabel(offer) : target.replace(/@/g, ' ').replace(/,/g, ', ')
  await update($, reloadNoticeAtom, () => ({ target, label }))
  if (toastedTargets.has(target)) return
  toastedTargets.add(target)
  $.ui.toast(`keel: ${label} is installed; run /reload-plugins to load it`)
}

/** This session's auto reload: a new one per session id (a /clear moves it), the module's memory shared. */
async function startAutoReload($: EngineInterface, cwd: string): Promise<void> {
  rootCtx = await rootContextOf($, cwd)
  // keel-board always (as before); keel-master in a master session (loaded with
  // --plugin-dir, never switched on); the per-project plugins only where a
  // settings file of this folder switches them on.
  const perProject = await switchedOn(SWITCHED_PLUGINS, rootCtx).catch(() => [] as string[])
  reloadNames = ['keel', 'keel-board', ...((await $.env.get('KEEL_MASTER_DIR')) ? ['keel-master'] : []), ...perProject]
  autoReload?.dispose()
  const sessionId = String(await $.session.id())
  const debug = (text: string): void => {
    try {
      $.ui.log(text, { to: 'debug' })
    } catch {
      // A log line is never worth a failure.
    }
  }
  const reload = new AutoReload({
    sessionId,
    now: () => $.clock.now(),
    storeGet: key => $.store.get(key),
    storeSet: (key, value) => $.store.set(key, value),
    loaded: async () => (await loadedSnapshot($)).info,
    promptText: async () => {
      const box = await $.prompt.read()
      return box && typeof box.text === 'string' ? box.text : ''
    },
    // From the mod's clock only, never from a hook a turn waits on; never --force.
    // A command this module runs skips this module's own hooks (`$.command.run`
    // "runs through every hook but the calling one"), so the command.run hook
    // below never sees it: re-read the loaded versions here, from its answer.
    run: async () => {
      const out = await $.command.run({ command: AUTO_RELOAD_COMMAND, args: AUTO_RELOAD_ARGS })
      if (reloadRan(out?.text)) await refreshLoaded($).catch(() => undefined)
      return out
    },
    busyReason: () => (!sessionStarted ? 'the session is starting' : mainTurns.size > 0 ? 'a turn runs' : null),
    after: (ms, fn) => {
      $.clock.after(ms, fn)
    },
    debug,
    gaveUp: target => {
      void showReloadNotice($, target).catch(() => undefined)
    },
  })
  autoReload = reload
  // A notice from before this module (a state that outlived the reload) is looked at afresh;
  // a /clear in the same module keeps it (this module's memory still holds the run).
  if (loadedPlugins === null) await update($, reloadNoticeAtom, () => null)
  await loadedSnapshot($)
  // A module the auto reload loaded says so first; off the hook's path.
  void reload.checkIn().catch(() => null)
}

/** Every refresh the mod makes, on the one clock. */
function makeJobs($: EngineInterface): Scheduler {
  return scheduler({
    workflowUnit: { every: () => TICK_MS, run: () => loadUnit($) },
    // The plugins on disk against the ones loaded: the auto reload's offer.
    pluginVersions: { every: () => RELOAD_CHECK_MS, run: () => checkPlugins($) },
    // The auto reload's look: cheap when nothing is offered. Never inside a hook (a $.clock tick).
    autoReload: { every: () => TICK_MS, run: async () => autoReload?.tick() },
    usage: { every: () => TICK_MS, run: () => loadFacts($) },
    linearStatus: { every: () => (paneIsOpen ? LINEAR_MS : null), run: () => loadLinear($) },
    phaseTime: { every: () => (paneIsOpen ? PHASE_TIME_MS : null), run: () => loadPhaseTime($) },
    previewDeploys: {
      every: now => {
        if (!statePath || !paneIsOpen) return null
        // A push moments ago polls as if deploying.
        const isRecentPush = now - pushedAt < PUSH_WINDOW_MS
        return deployActive || isRecentPush ? DEPLOY_ACTIVE_MS : DEPLOY_IDLE_MS
      },
      run: () => loadPreviews($),
    },
  })
}

async function loadFacts($: EngineInterface): Promise<void> {
  const usage = await $.session.usage().catch(() => null)
  const facts: StatusFacts = {
    limits: usage?.rateLimits ?? [],
    // The minute the figures were read: the reset countdowns move with it.
    minute: Math.floor((await $.clock.now()) / 60000),
  }
  // Write only a change: a write redraws the line.
  const was = await read($, factsAtom)
  if (JSON.stringify(was) !== JSON.stringify(facts)) await update($, factsAtom, () => facts)
}

/**
 * The auto-mode context nudge (hooks/auto/nudge.ts): while the unit has `auto.on`, a note once the
 * context passes the threshold, and reminders while the same session stays over it (no restart ran).
 * Primary path: a hidden context on a tool result (`tool.call`), again each STEP_PERCENT points. At
 * idle (after IDLE_MS): the note as a turn when no tool result carried it, or, when the session ended
 * its turn after the note without restarting, the stop note (once per session). The session id, the
 * fill and the stop flag go in the atom, which outlives /reload-plugins.
 */
let sessionStatus: 'busy' | 'waiting' | 'idle' = 'idle'
let idleTimer: Timer | null = null
type NudgeGiven = { sessionId: string; percent?: number; stopReminded?: boolean }
/** The last note this module gave, set synchronously: parallel tool results must not both take one. */
let lastNudge: NudgeGiven | null = null

async function nudgeFacts($: EngineInterface): Promise<NudgeFacts> {
  const [unit, nudged, usage, sessionId] = await Promise.all([
    read($, unitAtom),
    read($, autoNudgeAtom),
    $.session.usage().catch(() => null),
    $.session.id(),
  ])
  const phaseOneOpen = unit?.phases.some(ph => ph.number === 1 && ph.status === 'IN_PROGRESS') ?? false
  const given = (lastNudge?.sessionId === sessionId ? lastNudge : nudged) as NudgeGiven | null | undefined
  return {
    autoOn: unit?.auto.on,
    phaseOneOpen,
    percent: usage?.context.percent,
    sessionId,
    nudgedSession: given?.sessionId,
    nudgedPercent: given?.percent,
    stopReminded: given?.stopReminded,
  }
}

/** Takes the note if it is due and no other caller took one meanwhile; the facts it took on, else null. */
async function takeNudge($: EngineInterface, due: (facts: NudgeFacts) => boolean, atStop = false): Promise<NudgeFacts | null> {
  const before = lastNudge
  const facts = await nudgeFacts($)
  if (!due(facts) || lastNudge !== before) return null
  const sameSession = facts.nudgedSession === facts.sessionId
  // The stop note is the one given at idle in a session that already had the note.
  const stopReminded = (sameSession && facts.stopReminded === true) || (atStop && sameSession)
  const given: NudgeGiven = { sessionId: facts.sessionId, percent: facts.percent, ...(stopReminded ? { stopReminded } : {}) }
  lastNudge = given
  try {
    await update($, autoNudgeAtom, () => given)
  } catch {
    if (lastNudge === given) lastNudge = before
    return null
  }
  return facts
}

/** The idle backup: the note as a turn of its own. */
async function idleNudge($: EngineInterface): Promise<void> {
  const before = lastNudge
  const facts = await takeNudge($, f => idleNudgeDue(f, sessionStatus), true)
  if (!facts) return
  try {
    await $.prompt.submit({ text: noteFor(facts, true) })
  } catch {
    // Not delivered: give the note back so a tool result or the next idle can carry it.
    lastNudge = before
    await update($, autoNudgeAtom, () => before).catch(() => undefined)
  }
}

/**
 * The plan-session rule (hooks/auto/session-rule.ts): the reason `command` may not run in this session, or null.
 * The unit is read afresh first: a state.yaml written a moment ago is not yet in the atom.
 */
async function sessionRuleRefusal($: EngineInterface, command: string | undefined): Promise<string | null> {
  const kind = ruleKindOf(command)
  if (!kind) return null
  try {
    await loadUnit($)
    // Fold any change into what this session ran first (loadUnit does when the file moved), then decide.
    await observeUnit($).catch(() => undefined)
    const id = await $.session.id()
    const observed = (await read($, sessionPhasesAtom))?.[id]
    return sessionRuleReason(await read($, unitAtom), id, kind, observed)
  } catch {
    // The rule is a guard against a mistake, never a gate: whatever cannot be read allows.
    return null
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    idleTimer?.cancel()
    idleTimer = null
    await $.command.register({
      name: PANE_COMMAND,
      description: "Show this checkout's keel workflow: ticket, phases, Slack threads, PRs and its folder",
    })
    sessionStarted = false
    await hostOffset($)
    await startAutoReload($, typeof e.cwd === 'string' ? e.cwd : '').catch(() => undefined)
    await Promise.all([discoverUnit($), loadFacts($)])
    // A new session id (this start, a /clear) starts watching the unit from what it holds now.
    await observeUnit($).catch(() => undefined)
    // The pane outlives a reload (and a resume reopens it): start from where it stands.
    paneIsOpen = (await $.ui.panes().catch(() => [])).some(p => p.id === PANE)
    await update($, paneOpenAtom, () => paneIsOpen)
    jobs = makeJobs($)
    const tick = jobs.tick
    tick(await $.clock.now())
    // session.start fires again in the same module (a /clear, a resume): the previous
    // session's timers stop first, so each job runs at its own rate, not once per start.
    for (const timer of timers.splice(0)) timer.cancel()
    timers.push(
      $.clock.every(TICK_MS, () => {
        void $.clock.now().then(tick)
      }),
      // The pulse repaints one cell every 80ms: an animation, not a refresh, so not on the one clock.
      $.clock.every(PULSE_MS, () => {
        void pulseTick($)
      }),
    )
    try {
      return await next(e)
    } finally {
      sessionStarted = true
    }
  })

  // A checkout can change under the session (a branch switch, a worktree made
  // mid-session), and a turn moves the context figure: look again after each.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) mainTurns.delete(e.turnId)
    await Promise.all([discoverUnit($), loadFacts($)])
    return next(e)
  })

  // The auto reload waits while a main-loop turn runs. Subagents (agentId) do not hold it:
  // /reload-plugins leaves them running.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      mainTurns.add(e.turnId)
      autoReload?.onInputMoved()
    }
    return next(e)
  })

  // A prompt on its way in holds the auto reload: inside prompt.submit with no time
  // limit, then until its turn starts (Plannotator's notePromptSubmitting / notePromptLeft).
  // The plan-session rule, the user's way in: a typed `/keel:create_plan` or `/keel:implement-plan` in
  // a session that ran the earlier phase. A `{ drop }` stops a command before it is rendered, and its
  // reason is shown to the user. Asked first, before the auto reload is told a prompt is on its way.
  on('prompt.submit', async ($, e, next) => {
    const reason = e.command ? await sessionRuleRefusal($, e.command.name) : null
    if (reason) return { drop: reason }
    const reload = autoReload
    reload?.notePromptSubmitting()
    let entered
    try {
      entered = await next(e)
    } catch (err) {
      reload?.notePromptLeft('dropped')
      throw err
    }
    reload?.notePromptLeft(entered && typeof entered.text === 'string' ? (e.turnId ? 'into-turn' : 'new-turn') : 'dropped')
    return entered
  })

  // Any `/reload-plugins` (typed, or the auto reload's): once it ran, re-read
  // every plugin's version (refreshLoaded). Never fails the command.
  on('command.run', { command: AUTO_RELOAD_COMMAND }, async ($, e, next) => {
    const out = await next(e)
    if (reloadRan(out?.text)) await refreshLoaded($).catch(() => undefined)
    return out
  })

  // Our own `/reload-plugins keel` run's plain "Reloaded: …" row draws as nothing; a warning,
  // an error or a reload the person typed draws as always.
  on('ui.render', { component: 'CommandOutput', props: { command: 'reload-plugins' } }, ($, e, next) => {
    if (!hidesReloadOutput(e.props)) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  // Auto-mode: past the threshold, the first main-loop tool result of the session carries the note
  // (`context`: what the model reads after the result, never shown to the person), and again each
  // STEP_PERCENT points further while the session has not restarted. A subagent's own
  // calls are skipped; the Agent tool's result in the main loop is the call that follows its end.
  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId !== undefined || ran.deny !== undefined) return ran
    let facts: NudgeFacts | null
    try {
      facts = await takeNudge($, nudgeDue)
    } catch {
      return ran
    }
    if (!facts) return ran
    return { ...ran, context: [...(ran.context ?? []), noteFor(facts, false)] } as typeof ran
  }).catch(($, e, next) => next(e))

  // The plan-session rule, the model's way in: the Skill tool naming `/keel:create_plan` or
  // `/keel:implement-plan`. The call is denied before it runs; the model reads the reason as its error.
  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    const reason = await sessionRuleRefusal($, e.skill)
    return reason ? { deny: reason } : next(e)
  }).catch(($, e, next) => next(e))

  // At idle above the threshold: the note as a turn if no tool result carried it, or the stop note
  // when the session ended its turn after the note without restarting.
  on('session.state', async ($, e, next) => {
    sessionStatus = e.status
    idleTimer?.cancel()
    idleTimer = null
    if (e.status === 'idle') {
      idleTimer = $.clock.after(IDLE_MS, () => {
        void idleNudge($).catch(() => undefined)
      })
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // A push starts a Vercel build: watch closely now (while the pane shows it) rather than at the next idle interval.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    if (/\bgit\b[^;&|]*\bpush\b/.test(e.command)) {
      pushedAt = await $.clock.now()
      if (paneIsOpen) jobs?.kick('previewDeploys', pushedAt)
    }
    return ran
  }).catch(($, e, next) => next(e))

  // However the pane closes (Esc, its close mark, `≡ less`), the toggle reads `≡ more` again.
  on('ui.close', async ($, e, next) => {
    const closed = await next(e)
    if (e.id === PANE) {
      paneIsOpen = false
      await update($, paneOpenAtom, () => false)
    }
    return closed
  }).catch(($, e, next) => next(e))

  on('command.run', { command: PANE_COMMAND }, async $ => {
    await openPane($)
    const info = await read($, infoAtom)
    return { text: info ? `${info.identifier ?? info.name}: project pane opened.` : 'This checkout has no keel workflow (no state.yaml owns it).' }
  })

  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    const own = await next(e)
    const [unit, facts, isPaneOpen, reloadNotice] = await Promise.all([
      read($, unitAtom),
      read($, factsAtom),
      read($, paneOpenAtom),
      read($, reloadNoticeAtom),
    ])
    if (!unit && !facts && !reloadNotice) return own

    const els = $.ui.resolve(e)
    const { Box, Text, Button } = els
    const now = (facts?.minute ?? 0) * 60000

    const workflow = unit
      ? (() => {
          const status = workflowStatus(unit)
          return [
            <Box key="ticket" flexShrink={0}>
              {ticketPill(els, unit.identifier, unit.url)}
            </Box>,
            unit.auto.on && (
              <Box key="auto" flexShrink={0} marginLeft={1}>
                {autoPill(els)}
              </Box>
            ),
            status.phase && (
              <Box key="phase" flexShrink={0} marginLeft={1}>
                <Text color={ACCENT} bold>
                  {status.phase}
                </Text>
              </Box>
            ),
            <Box key="status" flexShrink={0} marginLeft={1}>
              {pill(els, 'status-pill', status.pill.text, status.pill)}
            </Box>,
          ]
        })()
      : []

    const limits = limitViews(facts?.limits ?? [], now)

    // One row under the engine's line: the interactive half of the statusline
    // (the workflow pills, the pane toggle, the rate limits). The static half (session,
    // context, branch) is scripts/statusline's, in the statusline's own area.
    return (
      <Box flexDirection="column">
        {own}
        <Box flexDirection="row">
          {workflow}
          {unit && (
            <Box key="details" flexShrink={0} marginLeft={1}>
              <Button
                key="open-project"
                label={isPaneOpen ? '≡ less' : '≡ more'}
                plain
                dimColor
                onPress={() => (isPaneOpen ? closePane($) : openPane($))}
              />
            </Box>
          )}
          {/* The auto reload gave up: the plugins on disk wait for a /reload-plugins by hand. */}
          {reloadNotice && (
            <Box key="reload" flexShrink={0} marginLeft={unit ? 1 : 0}>
              {pill(els, 'reload-pill', `⟳ ${reloadNotice.label} — run /reload-plugins`, { bg: '#b45309', fg: PILL_TEXT })}
            </Box>
          )}
          <Box flexGrow={1} />
          {limits.map(l => (
            <Box key={l.kind} flexDirection="row" flexShrink={0} marginLeft={1}>
              <Text color={l.color}>{l.text}</Text>
              {l.reset && <Text color={COLORS.muted}>{l.reset}</Text>}
            </Box>
          ))}
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const { Box, Text, Button } = els
    const info = await read($, infoAtom)
    pulse = null
    if (!info) {
      return (
        <Box flexDirection="column">
          <Text dimColor>This checkout has no keel workflow: no state.yaml under workflow/ owns it.</Text>
        </Box>
      )
    }
    const offset = utcOffsetMinutes ?? 0
    const when = (iso: string | null): string => (iso ? formatWhen(iso, offset) : '')

    const section = (title: string) => (
      <Box key={`h-${title}`} marginTop={1}>
        <Text bold color={TICKET_HOVER_BG}>
          {title}
        </Text>
      </Box>
    )

    // A labelled row: the label in a fixed dim column, the value wrapping beside it.
    const row = (key: string, label: string, value: RenderChildren) => (
      <Box key={key} flexDirection="row">
        <Box width={LABEL_COLUMNS} flexShrink={0}>
          <Text dimColor>{label}</Text>
        </Box>
        <Box flexDirection="row" flexWrap="wrap" flexShrink={1}>
          {value}
        </Box>
      </Box>
    )

    const link = (key: string, label: string, href: string | null) => (
      <Box key={key} marginRight={2}>
        {href ? linkTo(els, `${key}-a`, href, label) : <Text>{label}</Text>}
      </Box>
    )

    const fileUrl = (path: string): string => `file://${encodeURI(path)}`

    // A dim `copy` beside a path: copies it on the surface pressed, and says so.
    const copyButton = (key: string, text: string, what: string) => (
      <Button
        key={key}
        label="copy"
        plain
        dimColor
        onPress={async press => {
          const { isCopied } = await $.ui.copy({ text, surface: press.surface })
          $.ui.toast(isCopied ? `${what} copied` : text)
        }}
      />
    )
    const meta = [
      info.priority,
      info.estimate !== null ? `${info.estimate} pt` : null,
      info.owner ? `${info.owner.role} ${info.owner.name}` : null,
      info.dueDate ? `Due ${info.dueDate}` : null,
    ].filter(Boolean)
    const [unit, live, deploys, phaseTime] = await Promise.all([
      read($, unitAtom),
      read($, linearAtom),
      read($, deployAtom),
      read($, phaseTimeAtom),
    ])
    const status = unit ? workflowStatus(unit) : null
    /** `6:42 PM`: the host's clock time of an epoch minute. */
    const clockAt = (minute: number): string => formatClock(minute * 60000, offset)
    // The parts that belong to a source show only when the project names it (its profile's `sources`).
    const usesLinear = info.sources.includes('linear')
    const usesSlack = info.sources.includes('slack')

    return (
      <Box flexDirection="column">
        <Box flexDirection="row" flexWrap="wrap">
          <Box marginRight={1}>{ticketPill(els, info.identifier, info.url)}</Box>
          {/* Auto-mode: the badge, and when and by whom it was turned on. */}
          {unit?.auto.on && (
            <Box flexDirection="row" marginRight={1}>
              {autoPill(els)}
              {(unit.auto.since || unit.auto.by) && (
                <Text dimColor>
                  {` ${[unit.auto.since && `since ${formatWhen(unit.auto.since, offset)}`, unit.auto.by && `by ${unit.auto.by}`].filter(Boolean).join(' ')}`}
                </Text>
              )}
            </Box>
          )}
          {/* The Linear issue's state: live while the pane is open, else as keel start recorded it. */}
          {!usesLinear ? null : live ? (
            <Box flexDirection="row">
              {pill(els, 'linear-status', live.name, { bg: live.color, fg: textOn(live.color) })}
              <Text dimColor>{` live · ${clockAt(live.checkedMinute)}`}</Text>
            </Box>
          ) : (
            info.status && (
              <Box flexDirection="row">
                {pill(els, 'linear-status', info.status, { bg: '#334155', fg: '#e2e8f0' })}
                <Text dimColor> snapshot</Text>
              </Box>
            )
          )}
        </Box>
        {/* The workflow's phase and status, as the statusline shows them, on a line of their own. */}
        {status && (
          <Box flexDirection="row" marginTop={1}>
            {status.phase && (
              <Box marginRight={1}>
                <Text color={ACCENT} bold>
                  {status.phase}
                </Text>
              </Box>
            )}
            {pill(els, 'status', status.pill.text, status.pill)}
          </Box>
        )}
        <Box marginTop={1}>
          <Text bold>{info.name}</Text>
        </Box>
        {meta.length > 0 && <Text dimColor>{meta.join(' · ')}</Text>}

        {section('PHASES')}
        {info.phases.length === 0 && <Text dimColor>No phases recorded yet.</Text>}
        {info.phases.map(p => {
          const glyph = PHASE_GLYPHS[p.status] ?? NOT_STARTED_GLYPH
          // Time actually spent, from the time log; the phase's own span is calendar time and says little.
          const engaged = phaseTime?.byPhase[String(p.number)]
          const spent = engaged !== undefined ? `${formatDuration(engaged * 60_000)} engaged` : null
          const times = p.startedAt ? `${when(p.startedAt)} → ${p.endedAt ? when(p.endedAt) : '…'}` : ''
          const extra = [spent, p.iterations > 1 ? `${p.iterations} iterations` : null].filter(Boolean).join(', ')
          return row(
            `phase-${p.number}`,
            `${p.number}`.padStart(2) + ' ' + p.label,
            <Box flexDirection="row">
              {/* The phase being worked pulses: a Raster cell the pulse timer repaints (terminal only). */}
              {(p.status === 'IN_PROGRESS' || p.status === 'REVISITING') && e.surface === 'terminal' ? (
                (() => {
                  const { Raster } = $.ui.resolve(e)
                  const key = `pulse-${p.number}`
                  pulse = { requestId: e.requestId, key, glyph: glyph.glyph }
                  return (
                    <Box marginRight={1}>
                      <Raster key={key} columns={1} rows={1} cells={pulseCell(glyph.glyph, pulseFrame)} />
                    </Box>
                  )
                })()
              ) : (
                <Text color={glyph.color}>{`${glyph.glyph} `}</Text>
              )}
              <Text dimColor>{`${times || p.status.toLowerCase().replace(/_/g, ' ')}${extra ? `  (${extra})` : ''}`}</Text>
            </Box>,
          )
        })}
        {/* Time on the ticket with no phase in progress: before the first, between phases. */}
        {(phaseTime?.byPhase['-'] ?? 0) > 0 &&
          row('phase-none', '   No phase', <Text dimColor>{`${formatDuration((phaseTime?.byPhase['-'] ?? 0) * 60_000)} engaged`}</Text>)}
        {phaseTime &&
          row(
            'phase-total',
            '   Total',
            <Box flexDirection="row">
              <Text bold>{`${formatDuration(phaseTime.engaged * 60_000)} engaged`}</Text>
              <Text dimColor>{` · agent ${formatDuration(phaseTime.agent * 60_000)}`}</Text>
            </Box>,
          )}

        {/* Slack threads: only for a project that names Slack as a source. */}
        {usesSlack && section('SLACK')}
        {usesSlack && info.threads.length === 0 && <Text dimColor>No Slack threads recorded.</Text>}
        {usesSlack && info.threads.map((t, i) => row(`thread-${i}`, t.label, link(`thread-link-${i}`, t.channel ?? 'thread', t.url)))}

        {section('PULL REQUESTS')}
        {info.prs.length === 0 && <Text dimColor>No PRs yet.</Text>}
        {info.prs.map(pr => {
          // The PR branch's preview: only where the vercel plugin answers and the branch has one.
          const deploy = pr.branch ? deploys?.[pr.branch] : undefined
          const d = deploy && deployPill(deploy)
          return row(
            `pr-${pr.number}`,
            `PR #${pr.number}`,
            <Box flexDirection="column">
              <Box flexDirection="row" flexWrap="wrap">
                {link(`pr-link-${pr.number}`, 'GitHub', pr.url)}
                {usesSlack && pr.reviewThread && link(`pr-review-${pr.number}`, `review ${pr.reviewThread.channel ?? ''}`.trim(), pr.reviewThread.url)}
              </Box>
              {deploy && d && (
                <Box flexDirection="row" flexWrap="wrap">
                  <Box marginRight={2}>{pill(els, `pr-deploy-${pr.number}`, d.text, d)}</Box>
                  {/* The branch's alias, which follows every new build; this build's own URL until Vercel has one. */}
                  {(deploy.branchUrl ?? deploy.url) && link(`pr-preview-${pr.number}`, 'open preview', deploy.branchUrl ?? deploy.url)}
                  {deploy.inspectorUrl && link(`pr-logs-${pr.number}`, 'build logs', deploy.inspectorUrl)}
                </Box>
              )}
              {pr.createdAt && <Text dimColor>{when(pr.createdAt)}</Text>}
            </Box>,
          )
        })}

        {/* The Linear ticket and what hangs off it: only for a project that names Linear as a source. */}
        {usesLinear && section('LINEAR')}
        {usesLinear && row('linear-ticket', info.kind === 'ticket' ? 'Ticket' : 'Project', link('linear-link', info.identifier ?? info.name, info.url))}
        {usesLinear && info.parentProject && row('parent', 'Project', link('parent-link', info.parentProject.name, info.parentProject.url))}
        {usesLinear && info.relatedTickets.map(t => row(`related-${t.label}`, t.label, link(`related-link-${t.label}`, t.identifier, t.url)))}
        {usesLinear && info.initiatives.length > 0 && row('initiatives', 'Initiatives', <Text>{info.initiatives.join(', ')}</Text>)}
        {usesLinear && info.labels.length > 0 && row('labels', 'Labels', <Text>{info.labels.join(', ')}</Text>)}

        {section('WORKSPACE')}
        {info.worktree &&
          row(
            'worktree',
            'Worktree',
            <Box flexDirection="row" flexWrap="wrap">
              <Box marginRight={1} flexShrink={1}>
                <Text wrap="truncate-middle">{info.worktree}</Text>
              </Box>
              {copyButton('copy-worktree', info.worktree, 'Worktree path')}
            </Box>,
          )}
        {/* The unit's folder (state.yaml, resources/, handoffs/), shown from workflow/ on. */}
        {row(
          'workflow',
          'Workflow',
          <Box flexDirection="row" flexWrap="wrap">
            {link('workflow-link', workflowLabel(info.workflowDir), fileUrl(info.workflowDir))}
            {copyButton('copy-workflow', info.workflowDir, 'Workflow folder path')}
          </Box>,
        )}
      </Box>
    )
  })
}
