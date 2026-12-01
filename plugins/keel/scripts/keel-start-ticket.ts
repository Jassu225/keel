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

import { Issue, User } from '@linear/sdk';
import inquirer from 'inquirer';
import * as yaml from 'yaml';
import * as fs from 'fs';
import * as path from 'path';
import chalk from 'chalk';

import { loadEnv, SCRIPTS_DIR } from './lib/env.js';
import { getLinearClient, getPriorityName } from './lib/linear-client.js';
import type { SlackThread, Phase, PrEntry, TimeSpent } from './lib/workflow-types.js';
import { parseSlackMessageUrl } from './lib/slack.js';
import { claimTicketDevice, createWorktreeAndLaunchClaude, findExistingWorktree, offerCloudRestore } from './lib/worktree.js';
import { guardSource } from './lib/source-guard.js';

loadEnv();
// A ticket is a Linear item: only in a project that names linear as a source (lib/source-guard.ts).
guardSource('linear');

// ============================================================================
// Types
// ============================================================================

interface TicketWorkflowState {
  worktree_dir: string | null;
  ticket: {
    id: string;
    identifier: string;
    name: string;
    url: string;
    summary: string | null;
    dates: {
      created_at: string;
      updated_at: string;
      due_date: string | null;
    };
    priority: {
      value: number | null;
      name: string;
    };
    status: {
      id: string;
      name: string;
    } | null;
    labels: Array<{ id: string; name: string }>;
    assignee: {
      id: string;
      name: string;
    } | null;
    whoami: {
      id: string;
      name: string;
      username: string;
      email: string;
    } | null;
    estimate: number | null;
    parent_project: {
      id: string;
      name: string;
      url: string;
    } | null;
  };
  slack: {
    project_thread: SlackThread | null;
    release_thread: SlackThread | null;
  };
  prs: PrEntry[];
  phases: Phase[];
  time_spent?: TimeSpent;
}

// ============================================================================
// URL Parsing
// ============================================================================

interface ParsedIssueUrl {
  identifier: string;
  slug: string;
}

function parseIssueUrl(url: string): ParsedIssueUrl {
  // Parse Linear issue URL: https://linear.app/{workspace}/issue/{identifier}/{slug}
  // Example: https://linear.app/karmasuite/issue/KAR-123/fix-bug-in-login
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

async function fetchIssueData(identifier: string): Promise<Issue> {
  console.log(chalk.blue('Fetching issue information...'));

  const client = getLinearClient();
  const issue = await client.issue(identifier);

  if (!issue) {
    throw new Error(`Issue not found: ${identifier}`);
  }

  return issue;
}

// ============================================================================
// Slack Thread Resolution
// ============================================================================

async function extractSlackThreadFromIssue(issue: Issue): Promise<SlackThread | null> {
  try {
    const attachments = await issue.attachments();
    for (const attachment of attachments.nodes) {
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

async function getProjectThread(issue: Issue): Promise<SlackThread | null> {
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
  issue: Issue,
  viewer: User,
  projectThread: SlackThread | null
): Promise<TicketWorkflowState> {
  const state = await issue.state;
  const project = await issue.project;
  const assignee = await issue.assignee;
  const labels = await issue.labels();

  return {
    worktree_dir: null,
    ticket: {
      id: issue.id,
      identifier: issue.identifier,
      name: issue.title,
      url: issue.url,
      summary: issue.description || null,
      dates: {
        created_at: issue.createdAt.toISOString(),
        updated_at: issue.updatedAt.toISOString(),
        due_date: issue.dueDate || null
      },
      priority: {
        value: issue.priority ?? null,
        name: getPriorityName(issue.priority)
      },
      status: state ? {
        id: state.id,
        name: state.name
      } : null,
      labels: labels.nodes.map(l => ({ id: l.id, name: l.name })),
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

/**
 * Carry the accumulated workflow forward onto freshly fetched ticket data.
 *
 * Linear owns the `ticket:` block -- a reopened ticket has a new status, and
 * may have picked up labels, an estimate or a different assignee since the
 * last run, so that half is always taken from `fresh`. Everything else is
 * history this script cannot re-derive, so it comes from `existing`.
 */
function mergeWithExistingState(
  fresh: TicketWorkflowState,
  existing: TicketWorkflowState
): TicketWorkflowState {
  return {
    ...fresh,
    worktree_dir: existing.worktree_dir ?? fresh.worktree_dir,
    slack: {
      // `fresh.slack.project_thread` is already the existing thread when there
      // was one; it is only newly resolved when the old state had none.
      project_thread: fresh.slack.project_thread ?? existing.slack?.project_thread ?? null,
      release_thread: existing.slack?.release_thread ?? null
    },
    prs: existing.prs ?? [],
    phases: existing.phases?.length ? existing.phases : fresh.phases,
    // Time already spent survives a restart; `keel-time --write` keeps it current.
    ...(existing.time_spent ? { time_spent: existing.time_spent } : {})
  };
}

// ============================================================================
// YAML Formatting
// ============================================================================

function formatYaml(state: TicketWorkflowState): string {
  // Create YAML with comments
  const yamlContent = yaml.stringify(state, {
    lineWidth: 0,
    defaultKeyType: 'PLAIN',
    defaultStringType: 'QUOTE_DOUBLE'
  });

  // Add section comments
  const lines = yamlContent.split('\n');
  const formattedLines: string[] = [];

  // Add schema reference for editor validation
  formattedLines.push(`# yaml-language-server: $schema=${path.join(SCRIPTS_DIR, 'ticket-state.schema.json')}`);
  formattedLines.push('');
  formattedLines.push('# Linear Ticket Information');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Add comments before specific sections
    if (line.startsWith('worktree_dir:')) {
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
      formattedLines.push('# Time spent (written by keel-time --write)');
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
  const args = process.argv.slice(2).filter((a) => {
    if (a !== '--no-launch') return true;
    process.env.KEEL_NO_LAUNCH = '1';
    return false;
  });

  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.log(`
${chalk.bold('Keel Start Ticket')} - Initialize a Keel workflow from a single Linear ticket

${chalk.cyan('Usage:')}
  keel-start-ticket <issue-url | KAR-123> [output-path] [--no-launch]

${chalk.cyan('Arguments:')}
  issue-url      Linear issue URL (e.g., https://linear.app/karmasuite/issue/KAR-123/fix-bug), or just its identifier (KAR-123)
  output-path    Optional output file path (default: ./workflow/{username}/tickets/{identifier}/state.yaml)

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
  LINEAR_API_KEY=lin_api_xxx npx tsx keel-start-ticket.ts https://linear.app/karmasuite/issue/KAR-123/fix-bug
`);
    process.exit(0);
  }

  const issueUrl = args[0];

  try {
    // Parse URL
    console.log(chalk.bold('\n🎫 Keel Start Ticket\n'));
    console.log(chalk.gray(`Issue URL: ${issueUrl}`));

    const { identifier, slug } = parseIssueUrl(issueUrl);

    // Initialize client and fetch current user
    const client = getLinearClient();
    console.log(chalk.blue('Fetching current user...'));
    const viewer = await client.viewer;
    const username = viewer.displayName || viewer.name;
    console.log(chalk.green(`✓ Logged in as: ${username}`));

    // Default output path: ./workflow/{username}/tickets/{identifier}/state.yaml
    const baseDir = process.env.KEEL_ORIGINAL_DIR || process.cwd();
    const outputPath = args[1] || path.join(baseDir, 'workflow', username, 'tickets', identifier.toLowerCase(), 'state.yaml');
    const workflowRelPath = path.relative(baseDir, path.dirname(outputPath));
    console.log(chalk.gray(`Output: ${outputPath}\n`));

    // Fetch issue
    const issue = await fetchIssueData(identifier);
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
    const workflowState = existingState ? mergeWithExistingState(freshState, existingState) : freshState;

    // Format and write YAML
    const yamlContent = formatYaml(workflowState);

    // Ensure directory exists
    const dir = path.dirname(outputPath);
    if (dir && dir !== '.') {
      fs.mkdirSync(dir, { recursive: true });
    }

    fs.writeFileSync(outputPath, yamlContent, 'utf-8');

    console.log(chalk.green(`\n✓ Workflow state ${existingState ? 'updated' : 'saved'}: ${outputPath}`));

    // Display summary
    console.log(chalk.bold('\n📋 Summary:\n'));
    console.log(`  Ticket: ${workflowState.ticket.identifier} - ${workflowState.ticket.name}`);
    console.log(`  Status: ${workflowState.ticket.status?.name || 'Unknown'}`);
    console.log(`  Priority: ${workflowState.ticket.priority.name}`);
    console.log(`  Assignee: ${workflowState.ticket.assignee?.name || 'Unassigned'}`);
    console.log(`  Project: ${workflowState.ticket.parent_project?.name || 'No project'}`);
    console.log(`  Estimate: ${workflowState.ticket.estimate ?? 'Not estimated'} points`);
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
    );

  } catch (error) {
    console.error(chalk.red(`\n✗ Error: ${error instanceof Error ? error.message : String(error)}`));
    process.exit(1);
  }
}

main();
