#!/usr/bin/env npx tsx
/**
 * Keel Start Ticket - Initialize a Keel workflow from a single Linear ticket
 *
 * This script:
 * 1. Takes a Linear issue URL
 * 2. Fetches issue information
 * 3. Generates a workflow state YAML file for a single ticket task
 *
 * Re-running it on a ticket that already has a state.yaml (a reopened ticket)
 * refreshes the `ticket:` block from Linear and preserves everything the
 * workflow accumulated: `phases[]`, `prs[]`, the Slack threads, and
 * `worktree_dir`.
 *
 * Usage: npx tsx keel-start-ticket.ts <issue-url> [output-path]
 *
 * Environment: LINEAR_API_KEY must be set (loaded from .env file)
 */

import inquirer from 'inquirer';
import * as yaml from 'yaml';
import * as fs from 'fs';
import * as path from 'path';
import chalk from 'chalk';

import { loadEnv, SCRIPTS_DIR } from './lib/env.js';
import { linearJson, priorityName, type LinearIssue, type LinearUser } from './lib/linear.js';
import { phasesLast, schemaFile, workflowVersion, WORKFLOW_VERSION, type SlackThread } from './lib/workflow-types.js';
import { autoBlock, mergeWithExistingState, withAutoBlock, type TicketWorkflowState } from './lib/ticket-state.js';
import { parseSlackMessageUrl } from './lib/slack.js';
import { claimTicketDevice, createWorktreeAndLaunchClaude, findExistingWorktree, offerCloudRestore, requireAgent, warnAutoStops } from './lib/worktree.js';
import { DEFAULT_AGENT, badAgent, defaultsFor, isAgent, lockNote, pickAgent, pickNote, setTicketApp } from './lib/agents.mjs';
import { autoReadyFor } from './lib/auto-ready.mjs';
import { guardSource } from './lib/source-guard.js';

loadEnv();
// A ticket is a Linear item: only in a project that names linear as a source (lib/source-guard.ts).
guardSource('linear');

// ============================================================================
// Types
// ============================================================================

// ============================================================================
// URL Parsing
// ============================================================================

interface ParsedIssueUrl {
  identifier: string;
  slug: string;
}

function parseIssueUrl(url: string): ParsedIssueUrl {
  // Parse Linear issue URL: https://linear.app/{workspace}/issue/{identifier}/{slug}
  // Example: https://linear.app/acme/issue/KAR-123/fix-bug-in-login
  // identifier = KAR-123 (used for Linear API lookup)
  // slug = fix-bug-in-login (used for directory name)
  // A bare identifier (KAR-123, kar-123) works too: only the identifier is used.
  const bare = url.trim().match(/^([A-Za-z]+-\d+)$/);
  if (bare) {
    const identifier = bare[1].toUpperCase();
    return { identifier, slug: identifier.toLowerCase() };
  }
  const match = url.match(/linear\.app\/[^\/]+\/issue\/([A-Z]+-\d+)(?:\/([^\/\?]+))?/);
  if (!match) {
    throw new Error('Invalid Linear issue. Expected KAR-123 or a URL: https://linear.app/{workspace}/issue/{identifier}/{slug}');
  }

  const identifier = match[1];
  const slug = match[2] || identifier.toLowerCase();

  return {
    identifier,
    slug
  };
}

// ============================================================================
// Data Fetching
// ============================================================================

function fetchIssueData(identifier: string): LinearIssue {
  console.log(chalk.blue('Fetching issue information...'));
  // --full: with its attachments (the Slack thread below)
  return linearJson<LinearIssue>(['issue', 'get', identifier, '--full']);
}

// ============================================================================
// Slack Thread Resolution
// ============================================================================

async function extractSlackThreadFromIssue(issue: LinearIssue): Promise<SlackThread | null> {
  try {
    for (const attachment of issue.attachments ?? []) {
      // Slack attachments have a URL pointing to a Slack message
      if (attachment.url && /slack\.com\/archives\//.test(attachment.url)) {
        const thread = await parseSlackMessageUrl(attachment.url);
        return thread;
      }
    }
  } catch {
    // Attachments fetch failed -- fall through to manual prompt
  }
  return null;
}

async function getProjectThread(issue: LinearIssue): Promise<SlackThread | null> {
  // First, try to extract from the ticket's attachments
  console.log(chalk.blue('Checking ticket for Slack thread attachment...'));
  const thread = await extractSlackThreadFromIssue(issue);
  if (thread) {
    console.log(chalk.green(`✓ Found Slack thread from ticket attachment: ${thread.url}`));
    return thread;
  }

  // Not found -- ask the user (no terminal, e.g. the /keel:start-ticket skill: skip)
  console.log(chalk.gray('  No Slack thread found in ticket attachments.'));
  if (!process.stdin.isTTY) {
    console.log(chalk.gray('  No terminal to ask in: skipped (add it to state.yaml later).'));
    return null;
  }
  const { slackUrl } = await inquirer.prompt([{
    type: 'input',
    name: 'slackUrl',
    message: chalk.cyan('Paste Slack message URL for project thread (Enter to skip):'),
  }]);

  if (!slackUrl || slackUrl.trim() === '') return null;
  return parseSlackMessageUrl(slackUrl.trim());
}

// ============================================================================
// Workflow State Generation
// ============================================================================

async function generateTicketWorkflowState(
  issue: LinearIssue,
  viewer: LinearUser,
  projectThread: SlackThread | null
): Promise<TicketWorkflowState> {
  const { state, project, assignee, labels } = issue;

  return {
    version: WORKFLOW_VERSION,
    worktree_dir: null,
    ticket: {
      id: issue.id,
      identifier: issue.identifier,
      name: issue.title,
      url: issue.url,
      summary: issue.description || null,
      dates: {
        created_at: new Date(issue.createdAt).toISOString(),
        updated_at: new Date(issue.updatedAt).toISOString(),
        due_date: issue.dueDate || null
      },
      priority: {
        value: issue.priority ?? null,
        name: priorityName(issue.priority)
      },
      status: state ? {
        id: state.id,
        name: state.name
      } : null,
      labels: labels.map(l => ({ id: l.id, name: l.name })),
      assignee: assignee ? {
        id: assignee.id,
        name: assignee.name
      } : null,
      whoami: {
        id: viewer.id,
        name: viewer.name,
        username: viewer.displayName || viewer.name,
        email: viewer.email || ''
      },
      estimate: issue.estimate ?? null,
      parent_project: project ? {
        id: project.id,
        name: project.name,
        url: project.url
      } : null
    },
    slack: {
      project_thread: projectThread,
      release_thread: null
    },
    prs: [],
    phases: [
      {
        number: 0,
        name: 'ticket-initialization',
        status: 'COMPLETED',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString()
      }
    ]
  };
}

// ============================================================================
// Existing State (reopened tickets)
// ============================================================================

/**
 * Read the state.yaml already sitting at `outputPath`, if any.
 *
 * Returns null when there is no file, or when the file cannot be parsed into
 * something that looks like ticket state -- in which case the caller
 * regenerates from scratch rather than merging onto garbage.
 */
function loadExistingState(outputPath: string): TicketWorkflowState | null {
  if (!fs.existsSync(outputPath)) return null;

  try {
    const parsed = yaml.parse(fs.readFileSync(outputPath, 'utf-8')) as TicketWorkflowState | null;
    if (!parsed || typeof parsed !== 'object' || !parsed.ticket) {
      console.log(chalk.yellow('  ⚠ Existing state.yaml is not ticket state — regenerating from Linear.'));
      return null;
    }
    return parsed;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(chalk.yellow(`  ⚠ Could not parse existing state.yaml (${message}) — regenerating from Linear.`));
    return null;
  }
}

// ============================================================================
// YAML Formatting
// ============================================================================

function formatYaml(state: TicketWorkflowState): string {
  // Create YAML with comments
  const yamlContent = yaml.stringify(phasesLast(state), {
    lineWidth: 0,
    defaultKeyType: 'PLAIN',
    defaultStringType: 'QUOTE_DOUBLE'
  });

  // Add section comments
  const lines = yamlContent.split('\n');
  const formattedLines: string[] = [];

  // Add schema reference for editor validation
  formattedLines.push(`# yaml-language-server: $schema=${path.join(SCRIPTS_DIR, schemaFile('ticket', workflowVersion(state)))}`);
  formattedLines.push('');
  formattedLines.push('# Linear Ticket Information');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Add comments before specific sections
    if (line.startsWith('version:')) {
      formattedLines.push('# Workflow version (WORKFLOW-VERSIONS.md in the keel plugin)');
      formattedLines.push(line);
    } else if (line.startsWith('worktree_dir:')) {
      formattedLines.push('# Git worktree directory (updated after worktree creation)');
      formattedLines.push(line);
    } else if (line.startsWith('ticket:')) {
      formattedLines.push(line);
    } else if (line.match(/^\s{2}summary:/)) {
      formattedLines.push('');
      formattedLines.push('  # Ticket details');
      formattedLines.push(line);
    } else if (line.match(/^\s{2}dates:/)) {
      formattedLines.push('');
      formattedLines.push('  # Timeline');
      formattedLines.push(line);
    } else if (line.match(/^\s{2}priority:/)) {
      formattedLines.push('');
      formattedLines.push('  # Priority');
      formattedLines.push(line);
    } else if (line.match(/^\s{2}status:/)) {
      formattedLines.push('');
      formattedLines.push('  # Status');
      formattedLines.push(line);
    } else if (line.match(/^\s{2}labels:/)) {
      formattedLines.push('');
      formattedLines.push('  # Labels');
      formattedLines.push(line);
    } else if (line.match(/^\s{2}assignee:/)) {
      formattedLines.push('');
      formattedLines.push('  # Assignee');
      formattedLines.push(line);
    } else if (line.match(/^\s{2}whoami:/)) {
      formattedLines.push('');
      formattedLines.push('  # API key owner (who created this state)');
      formattedLines.push(line);
    } else if (line.match(/^\s{2}estimate:/)) {
      formattedLines.push('');
      formattedLines.push('  # Story points estimate');
      formattedLines.push(line);
    } else if (line.match(/^\s{2}parent_project:/)) {
      formattedLines.push('');
      formattedLines.push('  # Parent project (if any)');
      formattedLines.push(line);
    } else if (line.startsWith('auto:')) {
      formattedLines.push('# Auto-mode (/keel:auto on|off)');
      formattedLines.push(line);
    } else if (line.startsWith('slack:')) {
      formattedLines.push('');
      formattedLines.push('# Slack thread references');
      formattedLines.push(line);
    } else if (line.startsWith('phases:')) {
      formattedLines.push('');
      formattedLines.push('# Phases tracking');
      formattedLines.push(line);
    } else if (line.startsWith('time_spent:')) {
      formattedLines.push('');
      formattedLines.push('# Time spent (written by keel time --write)');
      formattedLines.push(line);
    } else {
      formattedLines.push(line);
    }
  }

  return formattedLines.join('\n');
}

// ============================================================================
// Main
// ============================================================================

async function main() {
  // --no-launch: prepare the ticket and its worktree, then print KEEL_WORKTREE= and
  // KEEL_PROMPT= instead of starting Claude (the /keel:start-ticket skill starts it).
  // --auto: auto-mode on for the ticket (state.yaml `auto`), and the session starts with
  // Remote Control (lib/worktree.ts autoLaunch).
  // --app <agent>: the agent to start (lib/agents.mjs), else the ticket's own, else the default.
  let auto = false;
  let flag: string | undefined;
  // Everything after `--` is the agent's own (its command's arguments), passed on as it is.
  const typed = process.argv.slice(2);
  const own = typed.indexOf('--');
  const agentArgs = own < 0 ? [] : typed.slice(own + 1);
  const args = (own < 0 ? typed : typed.slice(0, own)).filter((a, i, all) => {
    if (a === '--auto') {
      auto = true;
      return false;
    }
    if (a === '--app' || a.startsWith('--app=')) {
      flag = a === '--app' ? (all[i + 1] ?? '') : a.slice('--app='.length);
      return false;
    }
    if (all[i - 1] === '--app') return false;
    if (a !== '--no-launch') return true;
    process.env.KEEL_NO_LAUNCH = '1';
    return false;
  });

  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.log(`
${chalk.bold('Keel Start Ticket')} - Initialize a Keel workflow from a single Linear ticket

${chalk.cyan('Usage:')}
  keel start <issue-url | KAR-123> [output-path] [--no-launch] [--auto] [--app codex|claude|grok] [-- <agent args…>]

${chalk.cyan('Arguments:')}
  issue-url      Linear issue URL (e.g., https://linear.app/acme/issue/KAR-123/fix-bug), or just its identifier (KAR-123)
  output-path    Optional output file path (default: ./workflow/{username}/tickets/{identifier}/state.yaml)
  --auto         Auto-mode on: writes auto: { on, since, by } into state.yaml (by: $KEEL_AUTO_BY, else
                 keel start) and starts the session with Remote Control. Claude Code only
  --app          The agent to start in. Default: the one the ticket already runs in, else this Mac's or
                 the project's default (keel project agent), else Claude Code

${chalk.cyan('Environment:')}
  LINEAR_API_KEY  Required. Get from https://linear.app/settings/api

${chalk.cyan('What it does:')}
  1. Fetches issue info from Linear
  2. Generates a workflow state YAML file
  3. Creates a git worktree for the ticket
  4. Starts Claude in the worktree, named after the ticket
     (--no-launch: prints KEEL_WORKTREE= and KEEL_PROMPT= instead)

${chalk.cyan('Reopened tickets:')}
  If a state.yaml already exists at the output path, the ticket block is
  refreshed from Linear while phases, PRs, Slack threads and worktree_dir
  are preserved.

${chalk.cyan('Example:')}
  LINEAR_API_KEY=lin_api_xxx npx tsx keel-start-ticket.ts https://linear.app/acme/issue/KAR-123/fix-bug
`);
    process.exit(0);
  }

  const issueUrl = args[0];
  if (flag !== undefined && !isAgent(flag)) {
    console.error(`keel start: ${badAgent(flag)}`);
    process.exit(2);
  }

  // No terminal (an agent's Bash tool, a script) and a launch asked for: a foreground
  // claude would answer one turn on stdout and end. Agents start tickets through the
  // message board instead, which opens the session in its own window.
  if (process.env.KEEL_NO_LAUNCH !== '1' && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    const ticket = issueUrl.match(/[A-Za-z]+-\d+/)?.[0] ?? issueUrl;
    console.error(
      `keel start: no terminal here to run the session in. From an agent or a script, start the ticket with:\n` +
        `  keel board device-run self start-ticket ${ticket}${auto ? ' --auto' : ''} --wait\n` +
        `(another Mac: its label instead of self). keel start with a launch is for your own terminal; --no-launch only prepares.`,
    );
    process.exit(2);
  }

  try {
    // Parse URL
    console.log(chalk.bold('\n🎫 Keel Start Ticket\n'));
    console.log(chalk.gray(`Issue URL: ${issueUrl}`));

    const { identifier, slug } = parseIssueUrl(issueUrl);

    // The current Linear user (through the keel-linear plugin's `linear` command)
    console.log(chalk.blue('Fetching current user...'));
    const viewer = linearJson<LinearUser>(['user', 'me']);
    const username = viewer.displayName || viewer.name;
    console.log(chalk.green(`✓ Logged in as: ${username}`));

    // Default output path: ./workflow/{username}/tickets/{identifier}/state.yaml
    const baseDir = process.env.KEEL_ORIGINAL_DIR || process.cwd();
    const outputPath = args[1] || path.join(baseDir, 'workflow', username, 'tickets', identifier.toLowerCase(), 'state.yaml');
    const workflowRelPath = path.relative(baseDir, path.dirname(outputPath));
    console.log(chalk.gray(`Output: ${outputPath}\n`));

    // Fetch issue
    const issue = fetchIssueData(identifier);
    console.log(chalk.green(`✓ Found issue: ${issue.identifier} - ${issue.title}`));

    // One keel-board board for several devices: the ticket must not be live on
    // another device; a card left behind by one is moved here (lib/worktree.ts).
    claimTicketDevice(issue.identifier);

    // Get branch name from Linear (falls back to identifier if not available)
    const branchName = issue.branchName || identifier.toLowerCase();
    console.log(chalk.gray(`Branch name: ${branchName}`));

    // A state.yaml already here means this ticket was worked before and has
    // been reopened -- its phases, PRs and Slack threads must survive.
    //
    // Phases advance inside the worktree session, so when the worktree is still
    // on disk its copy is the live one and the copy in the main repo is stale.
    const existingWorktree = findExistingWorktree(branchName);
    const worktreeStatePath = existingWorktree
      ? path.join(existingWorktree, workflowRelPath, 'state.yaml')
      : null;

    // Restore from keel-board's cloud backup (when it is on) before state.yaml is
    // read or written: restore only fills in missing files, so writing first
    // would shadow the backed-up state.yaml and lose its phases, PRs and
    // time_spent. The restored copy is then refreshed below like any other.
    const restoreSessions = await offerCloudRestore(
      issue.identifier,
      worktreeStatePath ? path.dirname(worktreeStatePath) : path.dirname(outputPath),
    );

    const worktreeState = worktreeStatePath ? loadExistingState(worktreeStatePath) : null;
    const existingState = worktreeState ?? loadExistingState(outputPath);
    if (existingState) {
      const source = worktreeState ? 'worktree' : 'repo';
      console.log(chalk.green(`✓ Existing workflow state found (${source}) — refreshing ticket data, keeping phases, PRs and Slack threads`));
    }

    // The agent, settled before anything is written or made.
    const ticketApp = existingState ? (existingState.app ?? DEFAULT_AGENT) : undefined;
    const locked = lockNote(flag, ticketApp);
    if (locked) {
      console.error(chalk.red(`keel start: ${locked}`));
      process.exit(1);
    }
    const picked = pickAgent({
      flag,
      ticket: ticketApp,
      ...(flag || existingState ? {} : defaultsFor(baseDir)),
      isTyped: true, // a ticket follows the project's default whoever starts it (the board, the master, auto-mode)
    });
    const note = pickNote(picked);
    if (note) console.log(chalk.yellow(`  ${note}`));
    if (!isAgent(picked.id)) {
      console.error(chalk.red(`keel start: this ticket runs in "${picked.id}", which this version of Keel doesn't know: keel update`));
      process.exit(1);
    }
    if (picked.id !== DEFAULT_AGENT && (auto || existingState?.auto?.on)) {
      // Auto-mode needs a route to the project's master that this agent has (lib/auto-ready.mjs).
      const ready = autoReadyFor(picked.id, baseDir);
      if (!ready.ok) {
        console.error(chalk.red(`keel start: ${ready.reason} ${auto ? '' : 'Or turn auto-mode off first (the AUTO switch on its card).'}`.trim()));
        process.exit(1);
      }
      for (const w of ready.warnings) console.log(chalk.yellow(`  ${w}`));
      warnAutoStops(picked.id);
    }
    requireAgent(picked.id, !!existingState);

    // Try to get Slack thread from ticket attachments, then prompt if not found.
    // A thread already recorded is reused as-is, so a reopen does not re-prompt.
    let projectThread = existingState?.slack?.project_thread ?? null;
    if (projectThread) {
      console.log(chalk.gray(`  Reusing recorded Slack thread: ${projectThread.url ?? projectThread.channel_name}`));
    } else {
      projectThread = await getProjectThread(issue);
    }

    // Generate workflow state
    console.log(chalk.blue('\nGenerating workflow state...'));
    const freshState = await generateTicketWorkflowState(issue, viewer, projectThread);
    const merged = existingState ? mergeWithExistingState(freshState, existingState) : freshState;
    // --auto goes into the state that is written to the copy in use: the worktree's when it exists
    // (existingState came from it), and carried into a new worktree by create-worktree.
    const workflowState = withAutoBlock(merged, auto ? autoBlock() : merged.auto ?? null);

    // Format and write YAML
    const yamlContent = formatYaml(workflowState);

    // Ensure directory exists
    const dir = path.dirname(outputPath);
    if (dir && dir !== '.') {
      fs.mkdirSync(dir, { recursive: true });
    }

    fs.writeFileSync(outputPath, yamlContent, 'utf-8');
    setTicketApp(outputPath, picked.id);

    console.log(chalk.green(`\n✓ Workflow state ${existingState ? 'updated' : 'saved'}: ${outputPath}`));

    // Display summary
    console.log(chalk.bold('\n📋 Summary:\n'));
    console.log(`  Ticket: ${workflowState.ticket.identifier} - ${workflowState.ticket.name}`);
    console.log(`  Status: ${workflowState.ticket.status?.name || 'Unknown'}`);
    console.log(`  Priority: ${workflowState.ticket.priority.name}`);
    console.log(`  Assignee: ${workflowState.ticket.assignee?.name || 'Unassigned'}`);
    console.log(`  Project: ${workflowState.ticket.parent_project?.name || 'No project'}`);
    console.log(`  Estimate: ${workflowState.ticket.estimate ?? 'Not estimated'} points`);
    if (workflowState.auto?.on) console.log(`  Auto-mode: on (by ${workflowState.auto.by})`);
    if (existingState) {
      console.log(`  Carried over: ${workflowState.phases.length} phase(s), ${workflowState.prs.length} PR(s)`);
    }

    // Show workflow folder relative path before launching
    console.log(chalk.cyan(`\n  Workflow: ./${workflowRelPath}/`));

    // Create worktree and launch Claude-Keel
    await createWorktreeAndLaunchClaude(
      branchName,
      workflowRelPath,
      outputPath,
      restoreSessions ? issue.identifier : undefined,
      { auto, app: picked.id, agentArgs },
    );

  } catch (error) {
    console.error(chalk.red(`\n✗ Error: ${error instanceof Error ? error.message : String(error)}`));
    process.exit(1);
  }
}

main();
