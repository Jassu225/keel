#!/usr/bin/env node
/**
 * keel time — active time spent on a keel workflow unit (ticket or project).
 *
 * Reads the log time-log.sh writes (~/.keel/time/<project id>/<identifier>.jsonl;
 * a log from before projects sits at ~/.keel/time/<identifier>.jsonl until
 * the hook moves it) and prints engaged and agent time, by phase and by day.
 * See lib/time-tracking.ts for what counts, lib/time-log-files.ts for where the
 * files are.
 *
 *   keel time                 the unit this checkout belongs to
 *   keel time KAR-123         a unit by identifier: in this folder's project, else
 *                           the only project that has a log for it (several: it says so)
 *   keel time --all           every logged unit of every project, most recent first
 *   keel time --idle 15       a different idle cut-off, in minutes
 *   keel time --write         also write the figures into this checkout's
 *                           state.yaml (phases[].engaged_minutes and .sessions,
 *                           time_spent);
 *                           the time-log.sh hook runs this on Stop and SessionEnd
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import chalk from 'chalk';
import { parse } from 'yaml';

import { resolveProject } from './lib/project.js';
import { phaseSpans, withTimeSpent } from './lib/state-time.js';
import { findLog, listLogs, timeLogDir, type LogEntry } from './lib/time-log-files.js';
import { DEFAULT_IDLE_MS, formatDuration, parseLog, phaseSessions, summarize, withPhaseSpans } from './lib/time-tracking.js';
import type { TimeEvent, TimeSummary } from './lib/time-tracking.js';
import { workflowVersion } from './lib/workflow-types.js';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));

// `keel time --all | head`: a reader that stops early is not an error.
process.stdout.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EPIPE') process.exit(0);
  throw e;
});
const LOG_DIR = timeLogDir();

const PHASE_LABELS: Record<string, string> = {
  '1': 'Context',
  '2': 'Research',
  '3': 'PRD draft',
  '4': 'Stories',
  '5': 'Prototype',
  '6': 'PRD',
  '7': 'TAD',
  '8': 'Tickets',
  '9': 'Plan',
  '10': 'Implement',
  '-': 'No phase',
};

/** Version 2 numbers the plan 3 and the implementation 4 (WORKFLOW-VERSIONS.md). */
const PHASE_LABELS_V2: Record<string, string> = { '1': 'Context', '2': 'Research', '3': 'Plan', '4': 'Implement', '-': 'No phase' };

/** The id of the project this folder is in, or null (not in one, or the list cannot be read). */
function currentProjectId(): string | null {
  try {
    return resolveProject(process.cwd())?.project.id ?? null;
  } catch {
    return null;
  }
}

/** How a log is named on screen: the unit, and its project when it has one. */
function labelOf(e: LogEntry): string {
  return e.projectId ? `${e.unit} (${e.projectId})` : e.unit;
}

/** The unit this checkout belongs to, as time-log.sh names it, and its state.yaml. */
function currentUnit(): { id: string; stateFile: string } | null {
  const run = spawnSync(join(SCRIPTS_DIR, 'workflow-unit'), { encoding: 'utf8' });
  if (run.status !== 0 || !run.stdout.trim()) return null;
  const [stateFile = '', , id] = run.stdout.trim().split('\t');
  return { id: id && id !== '-' ? id : basename(dirname(stateFile)), stateFile };
}

/**
 * `file`: the log (lib/time-log-files.ts findLog).
 * `now`: count a session still going up to it (the screen); left out, only what the events close (the file).
 * `stateFile`: the unit's state.yaml, whose phase runs say which phase each event fell in.
 */
function load(file: string, idleMs: number, now?: number, stateFile?: string): TimeSummary | null {
  const events = eventsOf(file, stateFile);
  return events && summarize(events, idleMs, now);
}

/** The log's events, each under the phase state.yaml says was running; null: no log. */
function eventsOf(file: string, stateFile?: string): TimeEvent[] | null {
  if (!existsSync(file)) return null;
  const spans = stateFile && existsSync(stateFile) ? phaseSpans(readFileSync(stateFile, 'utf8')) : [];
  return withPhaseSpans(parseLog(readFileSync(file, 'utf8')), spans);
}

/**
 * Writes the figures and the phases' sessions into state.yaml when they changed; tmp + rename, so a
 * reader never sees half a file. An agent that wrote the file meanwhile wins: the next Stop tries again.
 */
function writeState(stateFile: string, events: TimeEvent[], idleMs: number): void {
  const raw = readFileSync(stateFile, 'utf8');
  const next = withTimeSpent(raw, summarize(events, idleMs), new Date().toISOString(), phaseSessions(events));
  if (next === null) return;
  const tmp = `${stateFile}.keel-time.tmp`;
  writeFileSync(tmp, next, 'utf8');
  if (readFileSync(stateFile, 'utf8') === raw) renameSync(tmp, stateFile);
  else rmSync(tmp, { force: true });
}

function when(ms: number | null): string {
  if (ms === null) return '—';
  const d = new Date(ms);
  return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })}`;
}

/** The phase names for a unit's numbers, by the version of its state.yaml (none at hand: told by the log's own phases). */
function phaseLabels(s: TimeSummary, stateFile?: string): Record<string, string> {
  if (stateFile && existsSync(stateFile)) {
    return workflowVersion(parse(readFileSync(stateFile, 'utf8'))) >= 2 ? PHASE_LABELS_V2 : PHASE_LABELS;
  }
  // Version 1 tickets have no phases 3-8, so a log that has 3 or 4 is version 2's.
  return s.byPhase['3'] || s.byPhase['4'] ? PHASE_LABELS_V2 : PHASE_LABELS;
}

function printUnit(identifier: string, s: TimeSummary, stateFile?: string): void {
  const labels = phaseLabels(s, stateFile);
  const pad = (text: string, n: number): string => text.padEnd(n);
  console.log(chalk.bold(`\n${identifier}`));
  console.log(`  ${pad('Engaged', 10)}${chalk.bold(formatDuration(s.engagedMs))}  ${chalk.dim(`(gaps over ${s.idleMs / 60_000}m count as away)`)}`);
  console.log(`  ${pad('Agent', 10)}${formatDuration(s.agentMs)}`);
  console.log(chalk.dim(`  ${s.sessions} session(s) · ${when(s.firstAt)} → ${when(s.lastAt)}`));

  const phases = Object.entries(s.byPhase).sort(([a], [b]) => (a === '-' ? 99 : Number(a)) - (b === '-' ? 99 : Number(b)));
  if (phases.length > 0) {
    console.log(chalk.bold('\n  By phase'));
    for (const [phase, f] of phases) {
      const label = `${phase === '-' ? '' : `${phase} `}${labels[phase] ?? `Phase ${phase}`}`;
      console.log(`  ${pad(label, 16)}${pad(formatDuration(f.engagedMs), 9)}${chalk.dim(`agent ${formatDuration(f.agentMs)}`)}`);
    }
  }
  const days = Object.entries(s.byDay);
  if (days.length > 0) {
    console.log(chalk.bold('\n  By day'));
    for (const [day, f] of days) {
      console.log(`  ${pad(day, 16)}${pad(formatDuration(f.engagedMs), 9)}${chalk.dim(`agent ${formatDuration(f.agentMs)}`)}`);
    }
  }
  console.log();
}

const program = new Command()
  .name('keel-time')
  .description('Active time spent on a keel workflow unit, from the hooks time log')
  .argument('[identifier]', 'unit identifier (KAR-123, or a unit\'s id); default: this checkout\'s unit')
  .option('--idle <minutes>', 'gaps longer than this count as time away', String(DEFAULT_IDLE_MS / 60_000))
  .option('--all', 'every logged unit, most recent first')
  .option('--json', 'machine-readable output')
  .option('--write', "write the figures into this checkout's state.yaml (no output)")
  .action((identifier: string | undefined, opts: { idle: string; all?: boolean; json?: boolean; write?: boolean }) => {
    const idleMinutes = Number(opts.idle);
    if (!Number.isFinite(idleMinutes) || idleMinutes <= 0) {
      console.error(chalk.red(`--idle must be a positive number of minutes, got ${opts.idle}`));
      process.exit(1);
    }
    const idleMs = idleMinutes * 60_000;

    if (opts.all) {
      const units = listLogs(LOG_DIR)
        .map(entry => ({ entry, summary: load(entry.file, idleMs, Date.now()) }))
        .filter((u): u is { entry: LogEntry; summary: TimeSummary } => u.summary !== null)
        .sort((a, b) => (b.summary.lastAt ?? 0) - (a.summary.lastAt ?? 0));
      if (opts.json) {
        // Keyed by `<project id>/<unit>`; a log from before projects by its unit alone.
        console.log(JSON.stringify(Object.fromEntries(units.map(u => [u.entry.projectId ? `${u.entry.projectId}/${u.entry.unit}` : u.entry.unit, u.summary])), null, 2));
        return;
      }
      if (units.length === 0) {
        console.log(`No time logged yet (${LOG_DIR}).`);
        return;
      }
      const width = Math.max(28, ...units.map(u => labelOf(u.entry).length + 2));
      for (const { entry, summary } of units) {
        console.log(`${labelOf(entry).padEnd(width)}${formatDuration(summary.engagedMs).padEnd(10)}${chalk.dim(`agent ${formatDuration(summary.agentMs).padEnd(9)} last ${when(summary.lastAt)}`)}`);
      }
      return;
    }

    if (opts.write) {
      // Only this checkout's own state.yaml: the one whose worktree_dir is here.
      const unit = currentUnit();
      if (!unit) {
        console.error(chalk.red('Not in a keel workflow checkout: --write needs the unit that owns this checkout'));
        process.exit(1);
      }
      // What the events close, not up to now: the file records finished time.
      const found = findLog(LOG_DIR, unit.id, currentProjectId());
      if (found.kind !== 'found') return;
      const events = eventsOf(found.entry.file, unit.stateFile);
      if (events) writeState(unit.stateFile, events, idleMs);
      return;
    }

    const here = currentUnit();
    const id = identifier ?? here?.id;
    if (!id) {
      console.error(chalk.red('Not in a keel workflow checkout; name the unit: keel time KAR-123'));
      process.exit(1);
    }
    const found = findLog(LOG_DIR, id, currentProjectId());
    if (found.kind === 'ambiguous') {
      console.error(chalk.yellow(`${id} has a log in more than one project: ${found.entries.map(e => e.projectId ?? 'from before projects').join(', ')}. Run keel time in that project's folder.`));
      process.exit(1);
    }
    // Counted up to now: a session still going shows its running turn.
    // Phases from this checkout's state.yaml when it is the unit asked for; else as logged.
    const summary = found.kind === 'found' ? load(found.entry.file, idleMs, Date.now(), here?.id === id ? here.stateFile : undefined) : null;
    if (!summary) {
      console.error(chalk.yellow(`No time logged for ${id} yet (${LOG_DIR}).`));
      process.exit(1);
    }
    if (opts.json) console.log(JSON.stringify({ identifier: id, ...summary }, null, 2));
    else printUnit(id, summary, here?.id === id ? here.stateFile : undefined);
  });

program.parse();
