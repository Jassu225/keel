import type { AutoMode, PhaseStatus, WorkflowPhase, WorkflowUnit } from '../../types'

export type ParsedState = WorkflowUnit

/** Phases the unit runs, in order (phase 0, initialization, left out). */
function sequence(unit: Pick<WorkflowUnit, 'kind' | 'version'>): number[] {
  if (unit.kind === 'project') return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  const { plan, implement } = phaseNumbers(unit.version)
  return [1, 2, plan, implement]
}

/** The plan's and the implementation's numbers in a workflow version (WORKFLOW-VERSIONS.md). */
export function phaseNumbers(version: number | undefined): { plan: number; implement: number } {
  return (version ?? 1) >= 2 ? { plan: 3, implement: 4 } : { plan: 9, implement: 10 }
}

const PLAN = 'implementation-plan-creation'
const IMPLEMENT = 'implementation'

/**
 * A state.yaml's version: its `version:`, else 1, unless its plan and implementation have only version
 * 2's numbers (the key is lost when an older keel refreshes the ticket). One entry at 9 or 10 is enough
 * for version 1: a new entry written there with version 2's number must not turn the ticket over.
 */
export function workflowVersion(stated: number | null, phases: { number: number; name: string }[]): number {
  if (stated) return stated
  const has = (plan: number, implement: number): boolean =>
    phases.some(p => (p.name === PLAN && p.number === plan) || (p.name === IMPLEMENT && p.number === implement))
  return has(3, 4) && !has(9, 10) ? 2 : 1
}

/**
 * The phases with the plan and the implementation, known by name, under their version's numbers, whatever
 * number the file gives them. Two entries of one of them become one: the later one's status (the earlier one's when the later has none), both's iterations.
 */
function numberByName(phases: WorkflowPhase[], version: number): WorkflowPhase[] {
  const { plan, implement } = phaseNumbers(version)
  const out: WorkflowPhase[] = []
  for (const p of phases) {
    const number = p.name === PLAN ? plan : p.name === IMPLEMENT ? implement : p.number
    const at = p.name === PLAN || p.name === IMPLEMENT ? out.findIndex(o => o.name === p.name) : -1
    const earlier = out[at]
    if (!earlier) out.push({ ...p, number })
    else out[at] = { ...p, number, status: p.status === 'NOT_STARTED' ? earlier.status : p.status, session: p.session ?? earlier.session, iterations: [...earlier.iterations, ...p.iterations] }
  }
  return out
}

/** Short labels, by the phase names state.yaml uses (both naming generations). */
const PHASE_LABELS: Record<string, string> = {
  'context-creation': 'Context',
  'codebase-research': 'Research',
  'initial-prd-draft': 'PRD draft',
  'prd-creation': 'PRD draft',
  'prd-user-stories': 'Stories',
  'user-stories': 'Stories',
  'prototype-creation': 'Prototype',
  'complete-prd': 'PRD',
  'product-requirements': 'PRD',
  'tad-creation': 'TAD',
  'linear-tickets-creation': 'Tickets',
  'implementation-plan-creation': 'Plan',
  'implementation': 'Implement',
}

/** Default names for phases not yet in state.yaml (version 1; version 2's plan and implementation: defaultName). */
const DEFAULT_PHASE_NAMES: Record<number, string> = {
  1: 'context-creation',
  2: 'codebase-research',
  3: 'initial-prd-draft',
  4: 'prd-user-stories',
  5: 'prototype-creation',
  6: 'complete-prd',
  7: 'tad-creation',
  8: 'linear-tickets-creation',
  9: 'implementation-plan-creation',
  10: 'implementation',
}

function defaultName(number: number, version: number | undefined): string {
  const { plan, implement } = phaseNumbers(version)
  if (number === plan) return PLAN
  if (number === implement) return IMPLEMENT
  return DEFAULT_PHASE_NAMES[number] ?? ''
}

const STATUSES: Record<string, PhaseStatus> = {
  NOT_STARTED: 'NOT_STARTED',
  IN_PROGRESS: 'IN_PROGRESS',
  REVISITING: 'REVISITING',
  COMPLETED: 'COMPLETED',
  SKIPPED: 'SKIPPED',
  INVALIDATED: 'INVALIDATED',
}

function scalar(raw: string): string {
  const v = raw.trim()
  // A value in quotes, as it always was: the same quote at both ends (escaped quotes and a `#` inside it stay).
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) return v.slice(1, -1)
  // A quoted value followed by a YAML comment (`"x" # why`).
  const quoted = /^(["'])(.*?)\1[ \t]+#.*$/.exec(v)
  if (quoted) return quoted[2] ?? ''
  // A bare one: a comment is ` #` after a space; a `#` inside a word or a URL fragment is part of the value.
  const bare = v.replace(/[ \t]+#.*$/, '')
  return bare === 'null' || bare === '~' ? '' : bare
}

/**
 * Reads the few fields the band needs from a keel state.yaml. The file is written
 * by keel start in a fixed layout (top-level keys at
 * column 0, entity fields at two spaces, list items at `  - `), so a line scan
 * is enough and no YAML library has to ship with the mod.
 */
export function parseState(text: string): ParsedState | null {
  let block = ''
  let kind: WorkflowUnit['kind'] | null = null
  let identifier = ''
  let name = ''
  let url = ''
  let stated: number | null = null
  const phases: WorkflowPhase[] = []
  let phase: WorkflowPhase | null = null
  const auto: AutoMode = { on: false, since: '', by: '' }
  /** Inside the current phase's `iterations:` list (its items sit at six spaces, their fields at eight). */
  let inIterations = false
  let iteration: { session: string | null } | null = null

  for (const line of text.split('\n')) {
    const top = /^([A-Za-z_]+):/.exec(line)
    if (top) {
      block = top[1] ?? ''
      if (block === 'version') stated = Number(scalar(line.slice('version:'.length))) || null
      inIterations = false
      iteration = null
      // The flow form, `auto: { on: true, since: "…", by: you }` (the rules show it): the keys are on this line.
      if (block === 'auto') {
        const flow = /^auto:[ \t]*\{(.*)\}/.exec(line)?.[1]
        for (const pair of flow?.matchAll(/\b(on|since|by):[ \t]*("[^"]*"|'[^']*'|[^,}]*)/g) ?? []) {
          const value = scalar(pair[2] ?? '')
          if (pair[1] === 'on') auto.on = value === 'true'
          else if (pair[1] === 'since') auto.since = value
          else auto.by = value
        }
      }
      if (block === 'ticket' || block === 'project') kind = block
      // A unit from any other source (`unit:`, written by keel start) runs the
      // ticket's phases and has the same three fields; its url may be empty.
      else if (block === 'unit') kind = 'ticket'
      continue
    }
    if (kind && (block === kind || block === 'unit')) {
      const m = /^ {2}(identifier|name|url):(.*)$/.exec(line)
      if (!m) continue
      const value = scalar(m[2] ?? '')
      if (m[1] === 'identifier') identifier = value
      else if (m[1] === 'name') name = value
      else url = value
    } else if (block === 'auto') {
      const m = /^ {2}(on|since|by):(.*)$/.exec(line)
      if (!m) continue
      const value = scalar(m[2] ?? '')
      if (m[1] === 'on') auto.on = value === 'true'
      else if (m[1] === 'since') auto.since = value
      else auto.by = value
    } else if (block === 'phases') {
      const m = /^ {2}(- | {2})(number|name|status|session):(.*)$/.exec(line)
      if (m) {
        inIterations = false
        iteration = null
        if (m[1] === '- ') {
          phase = { number: -1, name: '', status: 'NOT_STARTED', session: null, iterations: [] }
          phases.push(phase)
        }
        if (!phase) continue
        const value = scalar(m[3] ?? '')
        if (m[2] === 'number') phase.number = Number(value)
        else if (m[2] === 'name') phase.name = value
        else if (m[2] === 'session') phase.session = value || null
        else phase.status = STATUSES[value] ?? 'NOT_STARTED'
        continue
      }
      if (!phase) continue
      // Another key of the phase at four spaces: `iterations:` opens the list, any other closes it.
      const key = /^ {4}([A-Za-z_]+):/.exec(line)
      if (key) {
        inIterations = key[1] === 'iterations'
        iteration = null
        continue
      }
      if (!inIterations) continue
      const item = /^ {6}- ([A-Za-z_]+):(.*)$/.exec(line)
      const field = item ?? /^ {8}([A-Za-z_]+):(.*)$/.exec(line)
      if (!field) continue
      if (item) {
        iteration = { session: null }
        phase.iterations.push(iteration)
      }
      if (iteration && field[1] === 'session') iteration.session = scalar(field[2] ?? '') || null
    }
  }

  if (!kind) return null
  const version = workflowVersion(stated, phases)
  return { kind, identifier: identifier || null, name, url, phases: numberByName(phases, version), version, auto }
}

export type PhaseCell = { number: number; label: string; status: PhaseStatus }

export type Progress = {
  cells: PhaseCell[]
  /** The phase being worked (IN_PROGRESS or REVISITING), if any. */
  active: PhaseCell | null
  /** The first phase not yet completed or skipped, when nothing is active. */
  next: PhaseCell | null
  /** True when `next` starts in a fresh session (keel session start relaunch). */
  isSessionBoundary: boolean
}

export function phaseLabel(name: string, number: number): string {
  return PHASE_LABELS[name] ?? (name || `Phase ${number}`)
}

export function progress(unit: Pick<WorkflowUnit, 'kind' | 'phases' | 'version'>): Progress {
  const byNumber: Record<number, WorkflowPhase> = {}
  for (const p of unit.phases) byNumber[p.number] = p

  const cells = sequence(unit).map((number): PhaseCell => {
    const p = byNumber[number]
    const name = p?.name || defaultName(number, unit.version)
    return { number, label: phaseLabel(name, number), status: p?.status ?? 'NOT_STARTED' }
  })

  const active = cells.find(c => c.status === 'IN_PROGRESS' || c.status === 'REVISITING') ?? null
  const next = active
    ? null
    : (cells.find(c => c.status !== 'COMPLETED' && c.status !== 'SKIPPED') ?? null)
  // Research, the plan and the implementation start in a fresh `keel session start` session (see /keel:project-manager).
  const { plan, implement } = phaseNumbers(unit.version)
  const isSessionBoundary = next !== null && [2, plan, implement].includes(next.number)

  return { cells, active, next, isSessionBoundary }
}

/** Phases that moved to COMPLETED between two reads of the same state.yaml. */
export function newlyCompleted(before: WorkflowPhase[], after: WorkflowPhase[]): WorkflowPhase[] {
  const was: Record<number, PhaseStatus> = {}
  for (const p of before) was[p.number] = p.status
  return after.filter(p => p.status === 'COMPLETED' && was[p.number] !== 'COMPLETED')
}
