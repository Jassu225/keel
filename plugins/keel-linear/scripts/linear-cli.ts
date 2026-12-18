#!/usr/bin/env npx tsx
/**
 * Linear CLI - A comprehensive command-line interface for the Linear API
 * Uses the official @linear/sdk for all operations
 *
 * Usage: npx tsx linear-cli.ts <command> [options]
 *
 * Environment: LINEAR_API_KEY must be set (loaded from .env file)
 */

import { LinearClient, Issue, Project, Team, User, Document, Comment, IssueLabel, Cycle, LinearDocument } from '@linear/sdk';
import { Command, Option } from 'commander';
import chalk from 'chalk';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';

// keel's config loader and source guard, from the keel plugin's folder (lib/keel.ts)
import { loadEnv, restoreCallerCwd, guardSource, guardOutput } from './lib/keel.js';
import { getLinearClient } from './lib/linear-client.js';
import { ISSUE_SORTS, issueSort, type IssueSort } from './lib/issue-sort.js';
import {
  AREAS, KINDS, dedupe, downloadUploads, findUploads, isUploadUrl, safeName, selectFiles, uploadFile,
  type Area, type ExternalLink, type FileFilter, type FoundFile, type Kind,
} from './lib/linear-files.js';

loadEnv();
restoreCallerCwd();
// In a project on this Mac's list that does not name linear as a source, stop here (lib/source-guard.ts).
guardSource('linear');

// Mimics @linear/sdk ProjectUpdateHealthType - SDK only exports as type, not runtime value
enum ProjectUpdateHealthType {
  AtRisk = 'atRisk',
  OffTrack = 'offTrack',
  OnTrack = 'onTrack'
}

// ============================================================================
// Client Initialization
// ============================================================================

function getClient(): LinearClient {
  return getLinearClient();
}

// ============================================================================
// Output Helpers
// ============================================================================

function output(data: unknown, json: boolean = false): void {
  if (json) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(data);
  }
}

function formatDate(date: Date | string | undefined): string {
  if (!date) return 'N/A';
  const d = new Date(date);
  return d.toISOString().split('T')[0];
}

// ============================================================================
// Project Commands
// ============================================================================

async function listProjects(options: { team?: string; limit?: number; json?: boolean }): Promise<void> {
  const client = getClient();
  const projects = await client.projects({
    first: options.limit || 50,
    // Note: team filtering done client-side as SDK filter types are limited
  });

  const data = await Promise.all(projects.nodes.map(async (p) => {
    const lead = await p.lead;
    const status = await p.status;
    return {
      id: p.id,
      name: p.name,
      slugId: p.slugId,
      url: p.url,
      status: status?.name || 'Unknown',
      lead: lead?.name || 'Unassigned',
      startDate: p.startDate,
      targetDate: p.targetDate,
      progress: p.progress,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt
    };
  }));

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold('\nProjects:\n'));
    data.forEach(p => {
      console.log(`${chalk.cyan(p.name)}`);
      console.log(`  ID: ${p.id}`);
      console.log(`  URL: ${p.url}`);
      console.log(`  Status: ${p.status} | Lead: ${p.lead}`);
      console.log(`  Progress: ${Math.round((p.progress || 0) * 100)}%`);
      console.log();
    });
  }
}

async function getProject(idOrSlug: string, options: { json?: boolean }): Promise<void> {
  const client = getClient();

  // Try to find by ID first, then by slug
  let project: Project | undefined;

  try {
    project = await client.project(idOrSlug);
  } catch {
    // Try searching by name/slug
    const projects = await client.projects({
      filter: { slugId: { eq: idOrSlug } }
    });
    project = projects.nodes[0];
  }

  if (!project) {
    console.error(chalk.red(`Project not found: ${idOrSlug}`));
    process.exit(1);
  }

  const lead = await project.lead;
  const status = await project.status;
  const teams = await project.teams();
  const initiatives = await project.initiatives();

  const data = {
    id: project.id,
    name: project.name,
    slugId: project.slugId,
    url: project.url,
    description: project.description,
    content: project.content,
    status: status ? { id: status.id, name: status.name } : null,
    lead: lead ? { id: lead.id, name: lead.name, email: lead.email } : null,
    teams: teams.nodes.map(t => ({ id: t.id, name: t.name, key: t.key })),
    initiatives: initiatives.nodes.map(i => ({ id: i.id, name: i.name })),
    priority: project.priority,
    progress: project.progress,
    startDate: project.startDate,
    targetDate: project.targetDate,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt
  };

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold(`\n${data.name}\n`));
    console.log(`ID: ${data.id}`);
    console.log(`URL: ${data.url}`);
    console.log(`Status: ${data.status?.name || 'Unknown'}`);
    console.log(`Lead: ${data.lead?.name || 'Unassigned'}`);
    console.log(`Priority: ${data.priority || 'None'}`);
    console.log(`Progress: ${Math.round((data.progress || 0) * 100)}%`);
    console.log(`Start: ${formatDate(data.startDate)} | Target: ${formatDate(data.targetDate)}`);
    if (data.description) {
      console.log(`\nSummary:\n${data.description}`);
    }
    if (data.content) {
      console.log(`\nDescription:\n${data.content}`);
    }
  }
}

async function getProjectFromUrl(url: string, options: { json?: boolean }): Promise<void> {
  // Parse Linear project URL: https://linear.app/{workspace}/project/{slug}-{id}
  const match = url.match(/linear\.app\/[^\/]+\/project\/([^\/]+)/);
  if (!match) {
    console.error(chalk.red('Invalid Linear project URL'));
    process.exit(1);
  }

  const slugWithId = match[1];
  // The ID is the last part after the last dash (UUID format)
  const idMatch = slugWithId.match(/([a-f0-9]{8,}[a-f0-9-]*)$/i);
  const projectId = idMatch ? idMatch[1] : slugWithId;

  await getProject(projectId, options);
}

async function resolveProjectId(client: LinearClient, idOrSlugOrUrl: string): Promise<string> {
  // Check if it's a URL
  const urlMatch = idOrSlugOrUrl.match(/linear\.app\/[^\/]+\/project\/([^\/]+)/);
  if (urlMatch) {
    const slugWithId = urlMatch[1];
    const idMatch = slugWithId.match(/([a-f0-9]{8,}[a-f0-9-]*)$/i);
    return idMatch ? idMatch[1] : slugWithId;
  }

  // Try to find by ID first, then by slug
  try {
    const project = await client.project(idOrSlugOrUrl);
    return project.id;
  } catch {
    // Try searching by slug
    const projects = await client.projects({
      filter: { slugId: { eq: idOrSlugOrUrl } }
    });
    if (projects.nodes[0]) {
      return projects.nodes[0].id;
    }
  }

  throw new Error(`Project not found: ${idOrSlugOrUrl}`);
}

async function listProjectUpdates(projectIdOrSlug: string, options: { limit?: number; json?: boolean }): Promise<void> {
  const client = getClient();

  let projectId: string;
  try {
    projectId = await resolveProjectId(client, projectIdOrSlug);
  } catch (e) {
    console.error(chalk.red((e as Error).message));
    process.exit(1);
  }

  const project = await client.project(projectId);
  const updates = await project.projectUpdates({
    first: options.limit || 20
  });

  const data = await Promise.all(updates.nodes.map(async (u) => {
    const user = await u.user;
    return {
      id: u.id,
      body: u.body,
      health: u.health,
      user: user ? { id: user.id, name: user.name } : null,
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
      url: u.url
    };
  }));

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold(`\nProject Updates for ${project.name}:\n`));
    if (data.length === 0) {
      console.log(chalk.gray('No updates found.'));
    } else {
      data.forEach(u => {
        const healthIcon = u.health === 'onTrack' ? chalk.green('●') :
                           u.health === 'atRisk' ? chalk.yellow('●') :
                           u.health === 'offTrack' ? chalk.red('●') : chalk.gray('○');
        console.log(`${healthIcon} ${chalk.cyan(formatDate(u.createdAt))} by ${u.user?.name || 'Unknown'}`);
        console.log(`  ${u.body?.substring(0, 200)}${(u.body?.length || 0) > 200 ? '...' : ''}`);
        console.log(`  URL: ${u.url}`);
        console.log();
      });
    }
  }
}

async function createProjectUpdate(projectIdOrSlug: string, options: {
  body: string;
  health?: ProjectUpdateHealthType;
  attachments?: string[];
  json?: boolean;
}): Promise<void> {
  const client = getClient();

  let projectId: string;
  try {
    projectId = await resolveProjectId(client, projectIdOrSlug);
  } catch (e) {
    console.error(chalk.red((e as Error).message));
    process.exit(1);
  }

  // Append attachments section to body if provided
  let body = options.body;
  if (options.attachments && options.attachments.length > 0) {
    const links = options.attachments.map(a => {
      const sepIdx = a.indexOf('|');
      if (sepIdx === -1) {
        console.error(chalk.red(`Invalid attachment format: "${a}". Use "Title|URL".`));
        process.exit(1);
      }
      const title = a.substring(0, sepIdx).trim();
      const url = a.substring(sepIdx + 1).trim();
      return `- [${title}](${url})`;
    });
    body += `\n\n---\n**Attachments**\n${links.join('\n')}`;
  }

  let result;
  try {
    result = await client.createProjectUpdate({
      projectId,
      body,
      health: options.health
    });
  } catch (e: unknown) {
    const err = e as Error & { errors?: Array<{ message: string }> };
    console.error(chalk.red('Failed to create project update:'));
    console.error(chalk.red(err.message));
    if (err.errors) {
      err.errors.forEach((error) => {
        console.error(chalk.red(`  - ${error.message}`));
      });
    }
    process.exit(1);
  }

  const update = await result.projectUpdate;

  if (!update) {
    console.error(chalk.red('Failed to create project update'));
    process.exit(1);
  }

  const project = await client.project(projectId);

  const data = {
    id: update.id,
    projectId: projectId,
    projectName: project.name,
    body: update.body,
    health: update.health,
    url: update.url,
    createdAt: update.createdAt
  };

  if (options.json) {
    output(data, true);
  } else {
    const healthIcon = data.health === 'onTrack' ? chalk.green('●') :
                       data.health === 'atRisk' ? chalk.yellow('●') :
                       data.health === 'offTrack' ? chalk.red('●') : chalk.gray('○');
    console.log(chalk.green(`\n✓ Created project update for ${data.projectName}`));
    console.log(`  Health: ${healthIcon} ${data.health || 'Not set'}`);
    console.log(`  URL: ${data.url}`);
  }
}

async function editProject(projectIdOrSlug: string, options: {
  name?: string;
  description?: string;
  descriptionFile?: string;
  content?: string;
  contentFile?: string;
  lead?: string;
  priority?: number;
  startDate?: string;
  targetDate?: string;
  color?: string;
  icon?: string;
  json?: boolean;
}): Promise<void> {
  const description = readTextOption(options.description?.replace(/\\n/g, '\n'), options.descriptionFile, 'description');
  const content = readTextOption(options.content?.replace(/\\n/g, '\n'), options.contentFile, 'content');
  const client = getClient();

  let projectId: string;
  try {
    projectId = await resolveProjectId(client, projectIdOrSlug);
  } catch (e) {
    console.error(chalk.red((e as Error).message));
    process.exit(1);
  }

  const updateInput: Record<string, unknown> = {};
  if (options.name) updateInput.name = options.name;
  if (description !== undefined) updateInput.description = description;
  if (content !== undefined) updateInput.content = content;
  if (options.priority !== undefined) updateInput.priority = options.priority;
  if (options.startDate) updateInput.startDate = options.startDate;
  if (options.targetDate) updateInput.targetDate = options.targetDate;
  if (options.color) updateInput.color = options.color;
  if (options.icon) updateInput.icon = options.icon;

  if (options.lead) {
    if (options.lead === 'me') {
      const me = await client.viewer;
      updateInput.leadId = me.id;
    } else if (options.lead === 'none') {
      updateInput.leadId = null;
    } else {
      updateInput.leadId = options.lead;
    }
  }

  if (Object.keys(updateInput).length === 0) {
    console.error(chalk.red('No update fields provided'));
    process.exit(1);
  }

  try {
    // Use raw GraphQL because the SDK types don't expose the 'content' field
    // on ProjectUpdateInput, even though the API accepts it
    await client.client.rawRequest(
      `mutation ProjectUpdate($id: String!, $input: ProjectUpdateInput!) {
        projectUpdate(id: $id, input: $input) {
          success
        }
      }`,
      { id: projectId, input: updateInput }
    );
  } catch (e: unknown) {
    const err = e as Error & { errors?: Array<{ message: string }> };
    console.error(chalk.red('Failed to update project:'));
    console.error(chalk.red(err.message));
    if (err.errors) {
      err.errors.forEach((error) => {
        console.error(chalk.red(`  - ${error.message}`));
      });
    }
    process.exit(1);
  }

  const project = await client.project(projectId);

  if (options.json) {
    output({ success: true, id: projectId, name: project.name }, true);
  } else {
    console.log(chalk.green(`✓ Updated project: ${project.name}`));
    console.log(`  URL: ${project.url}`);
  }
}

// ============================================================================
// Issue Commands
// ============================================================================

async function listIssues(options: {
  project?: string;
  team?: string;
  assignee?: string;
  state?: string;
  cycle?: string;
  sort?: string;
  limit?: number;
  json?: boolean
}): Promise<void> {
  const client = getClient();

  if (options.sort && !(ISSUE_SORTS as readonly string[]).includes(options.sort)) {
    console.error(chalk.red(`Invalid --sort: ${options.sort} (use manual, created, or updated)`));
    process.exit(1);
  }

  const filter: Record<string, unknown> = {};
  if (options.project) {
    filter.project = { id: { eq: options.project } };
  }
  if (options.team) {
    filter.team = { key: { eq: options.team } };
  }
  if (options.assignee) {
    if (options.assignee === 'me') {
      const me = await client.viewer;
      filter.assignee = { id: { eq: me.id } };
    } else {
      filter.assignee = { id: { eq: options.assignee } };
    }
  }
  if (options.state) {
    filter.state = { name: { eq: options.state } };
  }
  if (options.cycle) {
    const relative: Record<string, string> = { current: 'isActive', next: 'isNext', previous: 'isPrevious' };
    if (relative[options.cycle]) {
      filter.cycle = { [relative[options.cycle]]: { eq: true } };
    } else if (/^\d+$/.test(options.cycle)) {
      filter.cycle = { number: { eq: parseInt(options.cycle) } };
    } else {
      filter.cycle = { id: { eq: options.cycle } };
    }
  }

  const issues = await client.issues({
    first: options.limit || 50,
    filter: Object.keys(filter).length > 0 ? filter : undefined,
    // Sorted by Linear, before `first` applies (lib/issue-sort.ts).
    sort: issueSort(options.sort as IssueSort | undefined)
  });

  const data = await Promise.all(issues.nodes.map(async (i) => {
    const assignee = await i.assignee;
    const state = await i.state;
    const project = await i.project;
    const labels = await i.labels();
    const cycle = await i.cycle;

    return {
      id: i.id,
      identifier: i.identifier,
      title: i.title,
      url: i.url,
      state: state?.name || 'Unknown',
      assignee: assignee?.name || 'Unassigned',
      project: project?.name || null,
      cycle: cycle ? { number: cycle.number, name: cycle.name || null } : null,
      priority: i.priority,
      sortOrder: i.sortOrder,
      labels: labels.nodes.map(l => l.name),
      createdAt: i.createdAt,
      updatedAt: i.updatedAt
    };
  }));

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold('\nIssues:\n'));
    data.forEach(i => {
      const priorityIcon = ['⬜', '🔴', '🟠', '🟡', '🟢'][i.priority || 0];
      console.log(`${chalk.cyan(i.identifier)} ${i.title}`);
      console.log(`  ${priorityIcon} ${i.state} | ${i.assignee}`);
      if (i.labels.length > 0) {
        console.log(`  Labels: ${i.labels.join(', ')}`);
      }
      console.log();
    });
  }
}

/**
 * Resolve a text option that may come inline or from a file (`-` = stdin).
 * The file form keeps markdown with backticks off the command line.
 */
function readTextOption(inline: string | undefined, file: string | undefined, flag: string): string | undefined {
  if (inline !== undefined && file !== undefined) {
    console.error(chalk.red(`Use either --${flag} or --${flag}-file, not both`));
    process.exit(1);
  }
  if (file === undefined) return inline;
  try {
    return readFileSync(file === '-' ? 0 : file, 'utf8');
  } catch (e) {
    console.error(chalk.red(`Cannot read --${flag}-file ${file}: ${(e as Error).message}`));
    process.exit(1);
  }
}

const RELATION_TYPES = ['related', 'blocks', 'blocked-by', 'duplicate'] as const;
type RelationType = typeof RELATION_TYPES[number];

/**
 * Create one relation. `blocked-by` is stored as the inverse `blocks`;
 * `duplicate` marks `issue` as a duplicate of `other`.
 */
async function createRelation(client: LinearClient, issue: Issue, other: Issue, type: RelationType): Promise<void> {
  const [from, to] = type === 'blocked-by' ? [other, issue] : [issue, other];
  await client.createIssueRelation({
    issueId: from.id,
    relatedIssueId: to.id,
    type: (type === 'blocked-by' ? 'blocks' : type) as LinearDocument.IssueRelationType
  });
}

/** Relations on an issue, from its own point of view (inverse `blocks` reads as `blocked-by`). */
async function describeRelations(issue: Issue): Promise<Array<{ id: string; type: string; identifier: string; title: string }>> {
  const [outgoing, incoming] = await Promise.all([issue.relations(), issue.inverseRelations()]);
  const out = await Promise.all(outgoing.nodes.map(async r => {
    const other = await r.relatedIssue;
    return { id: r.id, type: r.type, identifier: other?.identifier || '?', title: other?.title || '' };
  }));
  const inc = await Promise.all(incoming.nodes.map(async r => {
    const other = await r.issue;
    const type = r.type === 'blocks' ? 'blocked-by' : r.type === 'duplicate' ? 'duplicated-by' : r.type;
    return { id: r.id, type, identifier: other?.identifier || '?', title: other?.title || '' };
  }));
  return [...out, ...inc];
}

/**
 * Resolve a cycle spec against a team: current | next | previous | none | <number> | <id>.
 * Returns null for "none" (remove from cycle).
 */
async function resolveCycle(team: Team, spec: string): Promise<Cycle | null> {
  if (spec === 'none') return null;
  const relative: Record<string, string> = { current: 'isActive', next: 'isNext', previous: 'isPrevious' };
  const filter = relative[spec]
    ? { [relative[spec]]: { eq: true } }
    : /^\d+$/.test(spec) ? { number: { eq: parseInt(spec) } } : { id: { eq: spec } };
  const cycles = await team.cycles({ filter });
  const cycle = cycles.nodes[0];
  if (!cycle) {
    console.error(chalk.red(`Cycle not found for team ${team.key}: ${spec}`));
    process.exit(1);
  }
  return cycle;
}

const SORT_STEP = 1000;

/**
 * Compute a manual-order `sortOrder` for `issue`. Linear's manual order in cycle,
 * project and team views is the single global `Issue.sortOrder` (ascending = top);
 * `prioritySortOrder` and `subIssueSortOrder` belong to priority-ordered views and
 * sub-issue lists. first/last are relative to the issues sharing its cycle (else
 * project, else team); after/before place it next to another issue.
 */
async function computeSortOrder(
  client: LinearClient,
  issue: Issue,
  scope: { cycleId?: string | null; projectId?: string | null; teamId: string },
  position: { position?: string; after?: string; before?: string }
): Promise<number | undefined> {
  const { position: edge, after, before } = position;
  if ([edge, after, before].filter(v => v !== undefined).length > 1) {
    console.error(chalk.red('Use only one of --position, --after, --before'));
    process.exit(1);
  }
  if (edge === undefined && after === undefined && before === undefined) return undefined;

  const filter = scope.cycleId
    ? { cycle: { id: { eq: scope.cycleId } } }
    : scope.projectId
      ? { project: { id: { eq: scope.projectId } } }
      : { team: { id: { eq: scope.teamId } } };
  let page = await client.issues({ first: 250, filter });
  const orders: Array<{ id: string; sortOrder: number }> = page.nodes.map(i => ({ id: i.id, sortOrder: i.sortOrder }));
  while (page.pageInfo.hasNextPage) {
    page = await page.fetchNext();
    orders.push(...page.nodes.map(i => ({ id: i.id, sortOrder: i.sortOrder })));
  }
  const others = orders.filter(o => o.id !== issue.id).sort((a, b) => a.sortOrder - b.sortOrder);

  if (edge !== undefined) {
    if (edge !== 'first' && edge !== 'last') {
      console.error(chalk.red(`Invalid --position: ${edge} (use first or last)`));
      process.exit(1);
    }
    if (others.length === 0) return undefined;
    return edge === 'last' ? others[others.length - 1].sortOrder + SORT_STEP : others[0].sortOrder - SORT_STEP;
  }

  const anchorId = (after ?? before) as string;
  const anchor = await findIssueByIdentifier(client, anchorId);
  if (!anchor) {
    console.error(chalk.red(`Issue not found: ${anchorId}`));
    process.exit(1);
  }
  const idx = others.findIndex(o => o.id === anchor.id);
  if (idx === -1) {
    console.error(chalk.red(`${anchor.identifier} is not in the same cycle/project/team as ${issue.identifier}`));
    process.exit(1);
  }
  const neighbour = after !== undefined ? others[idx + 1] : others[idx - 1];
  const step = after !== undefined ? SORT_STEP : -SORT_STEP;
  return neighbour ? (others[idx].sortOrder + neighbour.sortOrder) / 2 : others[idx].sortOrder + step;
}

async function getIssue(identifier: string, options: { json?: boolean; full?: boolean }): Promise<void> {
  const client = getClient();

  // identifier could be like "KAR-123" or a UUID
  let issue: Issue | undefined;

  // Parse identifier (e.g., "KAR-123") to get team key and number
  const match = identifier.toUpperCase().match(/^([A-Z]+)-(\d+)$/);
  if (match) {
    const [, teamKey, numStr] = match;
    const issueNumber = parseInt(numStr, 10);
    const issues = await client.issues({
      filter: {
        team: { key: { eq: teamKey } },
        number: { eq: issueNumber }
      }
    });
    issue = issues.nodes[0];
  }

  if (!issue) {
    // Try by ID
    try {
      issue = await client.issue(identifier);
    } catch {
      console.error(chalk.red(`Issue not found: ${identifier}`));
      process.exit(1);
    }
  }

  if (!issue) {
    console.error(chalk.red(`Issue not found: ${identifier}`));
    process.exit(1);
  }

  const assignee = await issue.assignee;
  const state = await issue.state;
  const project = await issue.project;
  const labels = await issue.labels();
  const parent = await issue.parent;
  const children = await issue.children();
  const cycle = await issue.cycle;
  const comments = options.full ? await issue.comments() : null;
  const attachments = options.full ? await issue.attachments() : null;
  const relations = await describeRelations(issue);

  const data = {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    url: issue.url,
    description: issue.description,
    state: state ? { id: state.id, name: state.name, type: state.type, color: state.color } : null,
    assignee: assignee ? { id: assignee.id, name: assignee.name, email: assignee.email } : null,
    project: project ? { id: project.id, name: project.name, url: project.url } : null,
    cycle: cycle ? { id: cycle.id, number: cycle.number, name: cycle.name || null, startsAt: cycle.startsAt, endsAt: cycle.endsAt } : null,
    labels: labels.nodes.map(l => ({ id: l.id, name: l.name })),
    priority: issue.priority,
    estimate: issue.estimate,
    sortOrder: issue.sortOrder,
    parent: parent ? { id: parent.id, identifier: parent.identifier, title: parent.title } : null,
    children: children.nodes.map(c => ({ id: c.id, identifier: c.identifier, title: c.title })),
    relations,
    comments: comments ? comments.nodes.map(c => ({ id: c.id, body: c.body, createdAt: c.createdAt })) : undefined,
    attachments: attachments ? attachments.nodes.map(a => ({ id: a.id, title: a.title, subtitle: a.subtitle, url: a.url, sourceType: a.sourceType, metadata: a.metadata, createdAt: a.createdAt })) : undefined,
    dueDate: issue.dueDate ?? null,
    branchName: issue.branchName,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    completedAt: issue.completedAt,
    canceledAt: issue.canceledAt
  };

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold(`\n${data.identifier}: ${data.title}\n`));
    console.log(`URL: ${data.url}`);
    console.log(`Status: ${data.state?.name || 'Unknown'}`);
    console.log(`Assignee: ${data.assignee?.name || 'Unassigned'}`);
    console.log(`Project: ${data.project?.name || 'None'}`);
    console.log(`Cycle: ${data.cycle ? `${data.cycle.number}${data.cycle.name ? ` (${data.cycle.name})` : ''} ${formatDate(data.cycle.startsAt)} - ${formatDate(data.cycle.endsAt)}` : 'None'}`);
    console.log(`Priority: ${data.priority || 'None'}`);
    if (data.labels.length > 0) {
      console.log(`Labels: ${data.labels.map(l => l.name).join(', ')}`);
    }
    if (data.relations.length > 0) {
      console.log(chalk.bold(`\nRelations (${data.relations.length}):`));
      for (const r of data.relations) {
        console.log(`  ${r.type.padEnd(13)} ${chalk.cyan(r.identifier)} ${r.title}`);
      }
    }
    if (data.description) {
      console.log(`\nDescription:\n${data.description}`);
    }
    if (data.attachments && data.attachments.length > 0) {
      console.log(chalk.bold(`\nAttachments (${data.attachments.length}):`));
      for (const a of data.attachments) {
        console.log(`  - ${a.title}${a.subtitle ? ` (${a.subtitle})` : ''}`);
        console.log(`    URL: ${a.url}`);
        if (a.sourceType) console.log(`    Source: ${a.sourceType}`);
      }
    }
  }
}

async function createIssue(options: {
  title: string;
  team: string;
  description?: string;
  descriptionFile?: string;
  project?: string;
  assignee?: string;
  state?: string;
  priority?: number;
  estimate?: number;
  labels?: string[];
  parent?: string;
  related?: string[];
  cycle?: string;
  position?: string;
  after?: string;
  before?: string;
  json?: boolean;
}): Promise<void> {
  const client = getClient();
  const description = readTextOption(options.description, options.descriptionFile, 'description');

  // Resolve related issues before creating, so a typo doesn't leave a half-linked issue
  const related: Issue[] = [];
  for (const id of options.related || []) {
    const other = await findIssueByIdentifier(client, id);
    if (!other) {
      console.error(chalk.red(`Related issue not found: ${id}`));
      process.exit(1);
    }
    related.push(other);
  }

  // Resolve team
  const teams = await client.teams({ filter: { key: { eq: options.team } } });
  const team = teams.nodes[0];
  if (!team) {
    console.error(chalk.red(`Team not found: ${options.team}`));
    process.exit(1);
  }

  const cycle = options.cycle ? await resolveCycle(team, options.cycle) : null;

  // Build create input with proper typing
  let assigneeId: string | undefined;
  if (options.assignee) {
    if (options.assignee === 'me') {
      const me = await client.viewer;
      assigneeId = me.id;
    } else {
      assigneeId = options.assignee;
    }
  }

  const result = await client.createIssue({
    title: options.title,
    teamId: team.id,
    description,
    projectId: options.project,
    priority: options.priority,
    estimate: options.estimate,
    parentId: options.parent,
    assigneeId,
    labelIds: options.labels,
    cycleId: cycle?.id
  });
  const issue = await result.issue;

  if (!issue) {
    console.error(chalk.red('Failed to create issue'));
    process.exit(1);
  }

  const sortOrder = await computeSortOrder(client, issue,
    { cycleId: cycle?.id, projectId: options.project, teamId: team.id }, options);
  if (sortOrder !== undefined) await client.updateIssue(issue.id, { sortOrder });

  for (const other of related) {
    await createRelation(client, issue, other, 'related');
  }

  const data = {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    url: issue.url,
    cycle: cycle ? cycle.number : null,
    related: related.map(r => r.identifier)
  };

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.green(`\nCreated issue: ${data.identifier}`));
    console.log(`URL: ${data.url}`);
    if (data.related.length > 0) console.log(`Related: ${data.related.join(', ')}`);
  }
}

async function updateIssue(identifier: string, options: {
  title?: string;
  description?: string;
  descriptionFile?: string;
  state?: string;
  assignee?: string;
  priority?: number;
  estimate?: number;
  project?: string;
  cycle?: string;
  position?: string;
  after?: string;
  before?: string;
  json?: boolean;
}): Promise<void> {
  const client = getClient();

  // Find the issue by parsing identifier (e.g., "KAR-123")
  let issue: Issue | undefined;
  const match = identifier.toUpperCase().match(/^([A-Z]+)-(\d+)$/);
  if (match) {
    const [, teamKey, numStr] = match;
    const issueNumber = parseInt(numStr, 10);
    const issues = await client.issues({
      filter: {
        team: { key: { eq: teamKey } },
        number: { eq: issueNumber }
      }
    });
    issue = issues.nodes[0];
  }

  if (!issue) {
    console.error(chalk.red(`Issue not found: ${identifier}`));
    process.exit(1);
  }

  const updateInput: Record<string, unknown> = {};
  if (options.title) updateInput.title = options.title;
  const description = readTextOption(options.description, options.descriptionFile, 'description');
  if (description) updateInput.description = description;
  if (options.priority !== undefined) updateInput.priority = options.priority;
  if (options.estimate !== undefined) updateInput.estimate = options.estimate;
  if (options.project) updateInput.projectId = options.project;

  if (options.state) {
    const team = await issue.team;
    if (team) {
      const states = await team.states();
      const state = states.nodes.find(s => s.name.toLowerCase() === options.state?.toLowerCase());
      if (state) {
        updateInput.stateId = state.id;
      }
    }
  }

  if (options.assignee) {
    if (options.assignee === 'me') {
      const me = await client.viewer;
      updateInput.assigneeId = me.id;
    } else if (options.assignee === 'none') {
      updateInput.assigneeId = null;
    } else {
      updateInput.assigneeId = options.assignee;
    }
  }

  const team = await issue.team;
  if (options.cycle && team) {
    const cycle = await resolveCycle(team, options.cycle);
    updateInput.cycleId = cycle ? cycle.id : null;
  }

  // Position against the cycle/project the issue ends up in after this update
  if (team) {
    const currentCycle = await issue.cycle;
    const currentProject = await issue.project;
    const sortOrder = await computeSortOrder(client, issue, {
      cycleId: 'cycleId' in updateInput ? updateInput.cycleId as string | null : currentCycle?.id,
      projectId: (updateInput.projectId as string | undefined) ?? currentProject?.id,
      teamId: team.id
    }, options);
    if (sortOrder !== undefined) updateInput.sortOrder = sortOrder;
  }
  // A status change keeps the issue's place in the manual order, as in Linear's
  // own UI: through the API, a new state without a sortOrder moves the issue.
  if ('stateId' in updateInput && updateInput.sortOrder === undefined) updateInput.sortOrder = issue.sortOrder;

  await client.updateIssue(issue.id, updateInput);

  if (options.json) {
    output({ success: true, identifier: issue.identifier, sortOrder: updateInput.sortOrder }, true);
  } else {
    console.log(chalk.green(`Updated issue: ${issue.identifier}`));
  }
}

/** Linear refuses an `issueBatchUpdate` over this many issues. */
const BATCH_UPDATE_MAX = 50;

/** One issue's card-facing fields, as `issue batch-get` prints them. */
interface IssueFacts {
  identifier: string;
  title: string;
  url: string;
  priority: number;
  priorityLabel: string;
  estimate: number | null;
  state: { name: string; type: string; color: string } | null;
}

/**
 * Read many issues in one GraphQL query per team (50 per page), with their
 * workflow state inline. The SDK's `issue.state` is a lazy fetch per issue, so
 * this goes through rawRequest to keep it to one round trip per page. Prints
 * the issues found; identifiers Linear doesn't know are listed under `missing`.
 */
async function batchGetIssues(identifiers: string[], options: { json?: boolean }): Promise<void> {
  const client = getClient();
  const wanted = [...new Set(identifiers.map(i => i.toUpperCase()))];
  const malformed = wanted.filter(i => !/^[A-Z]+-\d+$/.test(i));
  if (malformed.length > 0) {
    console.error(chalk.red(`Not issue identifiers: ${malformed.join(', ')}`));
    process.exit(1);
  }

  const byTeam = new Map<string, number[]>();
  for (const id of wanted) {
    const [teamKey, num] = id.split('-');
    byTeam.set(teamKey, [...(byTeam.get(teamKey) ?? []), parseInt(num, 10)]);
  }
  const found: IssueFacts[] = [];
  for (const [teamKey, numbers] of byTeam) {
    for (let i = 0; i < numbers.length; i += BATCH_UPDATE_MAX) {
      const chunk = numbers.slice(i, i + BATCH_UPDATE_MAX);
      const res = await client.client.rawRequest<{ issues: { nodes: IssueFacts[] } }, Record<string, unknown>>(
        `query IssueFacts($first: Int!, $filter: IssueFilter) {
          issues(first: $first, filter: $filter) {
            nodes { identifier title url priority priorityLabel estimate state { name type color } }
          }
        }`,
        { first: chunk.length, filter: { team: { key: { eq: teamKey } }, number: { in: chunk } } }
      );
      found.push(...(res.data?.issues.nodes ?? []));
    }
  }
  const missing = wanted.filter(id => !found.some(i => i.identifier === id));

  if (options.json) {
    output({ issues: found, missing }, true);
    return;
  }
  for (const i of found) {
    console.log(`${chalk.bold(i.identifier)}  ${i.state?.name ?? '—'}  ${i.priorityLabel}  ${i.title}`);
  }
  if (missing.length > 0) console.log(chalk.yellow(`Not found: ${missing.join(', ')}`));
}

/**
 * Set the same fields on many issues in ONE `issueBatchUpdate` request (not a
 * loop of updates). Sends no sortOrder: Linear decides where they land.
 */
async function bulkUpdateIssues(identifiers: string[], options: {
  state?: string;
  assignee?: string;
  priority?: number;
  cycle?: string;
  dryRun?: boolean;
  json?: boolean;
}): Promise<void> {
  const client = getClient();
  const fail = (message: string): never => {
    console.error(chalk.red(message));
    process.exit(1);
  };

  const wanted = [...new Set(identifiers.map(i => i.toUpperCase()))];
  if (wanted.length > BATCH_UPDATE_MAX) {
    fail(`${wanted.length} issues: Linear takes at most ${BATCH_UPDATE_MAX} per batch update. Split them into several calls.`);
  }
  const malformed = wanted.filter(i => !/^[A-Z]+-\d+$/.test(i));
  if (malformed.length > 0) fail(`Not issue identifiers: ${malformed.join(', ')}`);
  if (options.state === undefined && options.assignee === undefined && options.priority === undefined && options.cycle === undefined) {
    fail('Nothing to update: pass --cycle, --state, --assignee or --priority');
  }

  // One lookup per team: every number of that team in one query.
  const byTeam = new Map<string, number[]>();
  for (const id of wanted) {
    const [teamKey, num] = id.split('-');
    byTeam.set(teamKey, [...(byTeam.get(teamKey) ?? []), parseInt(num, 10)]);
  }
  const found: Issue[] = [];
  for (const [teamKey, numbers] of byTeam) {
    const page = await client.issues({ first: BATCH_UPDATE_MAX, filter: { team: { key: { eq: teamKey } }, number: { in: numbers } } });
    found.push(...page.nodes);
  }
  const missing = wanted.filter(id => !found.some(i => i.identifier === id));
  if (missing.length > 0) fail(`Issues not found: ${missing.join(', ')}`);
  // Keep the order they were given in.
  const issues = wanted.map(id => found.find(i => i.identifier === id) as Issue);

  const input: LinearDocument.IssueUpdateInput = {};
  if (options.priority !== undefined) input.priority = options.priority;
  if (options.assignee !== undefined) {
    input.assigneeId = options.assignee === 'me' ? (await client.viewer).id : options.assignee === 'none' ? null : options.assignee;
  }
  // Cycles and workflow states belong to a team: one value fits only issues of one team.
  if (options.cycle !== undefined || options.state !== undefined) {
    if (byTeam.size > 1) fail(`--cycle and --state are per team; these issues span ${[...byTeam.keys()].join(', ')}`);
    const team = await issues[0].team;
    if (!team) fail(`No team for ${issues[0].identifier}`);
    if (options.cycle !== undefined) {
      const cycle = await resolveCycle(team as Team, options.cycle);
      input.cycleId = cycle ? cycle.id : null;
    }
    if (options.state !== undefined) {
      const states = await (team as Team).states();
      const state = states.nodes.find(s => s.name.toLowerCase() === options.state?.toLowerCase());
      if (!state) fail(`State not found for team ${(team as Team).key}: ${options.state}`);
      input.stateId = (state as { id: string }).id;
    }
  }

  const summary = { count: issues.length, identifiers: issues.map(i => i.identifier), input };
  if (options.dryRun) {
    if (options.json) output({ dryRun: true, ...summary }, true);
    else console.log(chalk.yellow(`Dry run: would update ${issues.length} issues in one request with ${JSON.stringify(input)}\n  ${summary.identifiers.join(' ')}`));
    return;
  }

  const result = await client.updateIssueBatch(issues.map(i => i.id), input);
  if (!result.success) fail('Linear did not apply the batch update');
  // A status change keeps each issue's place in the manual order (as Linear's
  // UI does). One batch input can't carry each issue's own sortOrder, so put
  // back the place of any issue the new state moved.
  if (input.stateId !== undefined) {
    const before = new Map(issues.map(i => [i.id, i.sortOrder]));
    const after = await client.issues({ first: BATCH_UPDATE_MAX, filter: { id: { in: [...before.keys()] } } });
    for (const i of after.nodes) {
      const was = before.get(i.id);
      if (was !== undefined && i.sortOrder !== was) await client.updateIssue(i.id, { sortOrder: was });
    }
  }
  if (options.json) {
    output({ success: true, ...summary }, true);
  } else {
    console.log(chalk.green(`Updated ${issues.length} issues in one request: ${summary.identifiers.join(' ')}`));
  }
}

async function relateIssues(identifier: string, others: string[], options: { type: string; json?: boolean }): Promise<void> {
  const client = getClient();
  const type = options.type as RelationType;
  if (!RELATION_TYPES.includes(type)) {
    console.error(chalk.red(`Invalid --type: ${options.type} (use ${RELATION_TYPES.join(', ')})`));
    process.exit(1);
  }

  const issue = await findIssueByIdentifier(client, identifier);
  if (!issue) {
    console.error(chalk.red(`Issue not found: ${identifier}`));
    process.exit(1);
  }
  const targets: Issue[] = [];
  for (const id of others) {
    const other = await findIssueByIdentifier(client, id);
    if (!other) {
      console.error(chalk.red(`Issue not found: ${id}`));
      process.exit(1);
    }
    targets.push(other);
  }

  for (const other of targets) {
    await createRelation(client, issue, other, type);
  }

  if (options.json) {
    output({ success: true, identifier: issue.identifier, type, related: targets.map(t => t.identifier) }, true);
  } else {
    for (const t of targets) {
      console.log(chalk.green(`✓ ${issue.identifier} ${type} ${t.identifier}`));
    }
  }
}

async function unrelateIssues(identifier: string, others: string[], options: { json?: boolean }): Promise<void> {
  const client = getClient();
  const issue = await findIssueByIdentifier(client, identifier);
  if (!issue) {
    console.error(chalk.red(`Issue not found: ${identifier}`));
    process.exit(1);
  }

  const wanted = new Set(others.map(o => o.toUpperCase()));
  const relations = (await describeRelations(issue)).filter(r => wanted.has(r.identifier.toUpperCase()));
  for (const r of relations) {
    await client.deleteIssueRelation(r.id);
  }

  if (options.json) {
    output({ success: true, identifier: issue.identifier, removed: relations.map(r => ({ type: r.type, identifier: r.identifier })) }, true);
  } else if (relations.length === 0) {
    console.log(chalk.yellow(`No relations between ${issue.identifier} and ${others.join(', ')}`));
  } else {
    for (const r of relations) {
      console.log(chalk.green(`✓ Removed ${issue.identifier} ${r.type} ${r.identifier}`));
    }
  }
}

// ============================================================================
// Team Commands
// ============================================================================

async function listTeams(options: { json?: boolean }): Promise<void> {
  const client = getClient();
  const teams = await client.teams();

  const data = teams.nodes.map(t => ({
    id: t.id,
    name: t.name,
    key: t.key,
    description: t.description
  }));

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold('\nTeams:\n'));
    data.forEach(t => {
      console.log(`${chalk.cyan(t.key)} - ${t.name}`);
      if (t.description) {
        console.log(`  ${t.description}`);
      }
    });
  }
}

async function getTeam(keyOrId: string, options: { json?: boolean }): Promise<void> {
  const client = getClient();

  const teams = await client.teams({ filter: { key: { eq: keyOrId.toUpperCase() } } });
  let team = teams.nodes[0];

  if (!team) {
    try {
      team = await client.team(keyOrId);
    } catch {
      console.error(chalk.red(`Team not found: ${keyOrId}`));
      process.exit(1);
    }
  }

  const members = await team.members();
  const states = await team.states();

  const data = {
    id: team.id,
    name: team.name,
    key: team.key,
    description: team.description,
    members: members.nodes.map(m => ({ id: m.id, name: m.name, email: m.email })),
    states: states.nodes.map(s => ({ id: s.id, name: s.name, type: s.type }))
  };

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold(`\n${data.key} - ${data.name}\n`));
    console.log(`Members: ${data.members.map(m => m.name).join(', ')}`);
    console.log(`States: ${data.states.map(s => s.name).join(', ')}`);
  }
}

// ============================================================================
// User Commands
// ============================================================================

async function listUsers(options: { team?: string; json?: boolean }): Promise<void> {
  const client = getClient();
  const users = await client.users();

  const data = users.nodes.map(u => ({
    id: u.id,
    name: u.name,
    email: u.email,
    displayName: u.displayName,
    active: u.active
  }));

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold('\nUsers:\n'));
    data.forEach(u => {
      const status = u.active ? chalk.green('●') : chalk.gray('○');
      console.log(`${status} ${u.name} <${u.email}>`);
    });
  }
}

async function getMe(options: { json?: boolean }): Promise<void> {
  const client = getClient();
  const me = await client.viewer;

  const data = {
    id: me.id,
    name: me.name,
    email: me.email,
    displayName: me.displayName,
    active: me.active,
    admin: me.admin
  };

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold(`\n${data.name}\n`));
    console.log(`Email: ${data.email}`);
    console.log(`ID: ${data.id}`);
    console.log(`Admin: ${data.admin ? 'Yes' : 'No'}`);
  }
}

// ============================================================================
// Document Commands
// ============================================================================

async function listDocuments(options: { project?: string; issue?: string; limit?: number; json?: boolean }): Promise<void> {
  const client = getClient();

  const filter: Record<string, unknown> = {};
  if (options.project) {
    filter.project = { id: { eq: options.project } };
  }
  if (options.issue) {
    filter.issue = { id: { eq: (await requireIssue(client, options.issue)).id } };
  }

  const documents = await client.documents({
    first: options.limit || 50,
    filter: Object.keys(filter).length > 0 ? filter : undefined
  });

  const data = await Promise.all(documents.nodes.map(async (d) => {
    const project = await d.project;
    const creator = await d.creator;
    return {
      id: d.id,
      title: d.title,
      slugId: d.slugId,
      url: d.url,
      project: project ? { id: project.id, name: project.name } : null,
      creator: creator ? { id: creator.id, name: creator.name } : null,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt
    };
  }));

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold('\nDocuments:\n'));
    data.forEach(d => {
      console.log(`${chalk.cyan(d.title)}`);
      console.log(`  ID: ${d.id}`);
      console.log(`  Project: ${d.project?.name || 'None'}`);
      console.log(`  URL: ${d.url}`);
      console.log();
    });
  }
}

async function getDocument(idOrSlug: string, options: { json?: boolean }): Promise<void> {
  const client = getClient();

  let document: Document | undefined;
  try {
    document = await client.document(idOrSlug);
  } catch {
    console.error(chalk.red(`Document not found: ${idOrSlug}`));
    process.exit(1);
  }

  const project = await document.project;
  const creator = await document.creator;

  const data = {
    id: document.id,
    title: document.title,
    slugId: document.slugId,
    url: document.url,
    content: document.content,
    project: project ? { id: project.id, name: project.name } : null,
    creator: creator ? { id: creator.id, name: creator.name } : null,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt
  };

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold(`\n${data.title}\n`));
    console.log(`ID: ${data.id}`);
    console.log(`URL: ${data.url}`);
    console.log(`Project: ${data.project?.name || 'None'}`);
    if (data.content) {
      console.log(`\nContent:\n${data.content}`);
    }
  }
}

async function createDocument(options: {
  title: string;
  content?: string;
  contentFile?: string;
  project?: string;
  issue?: string;
  icon?: string;
  color?: string;
  json?: boolean;
}): Promise<void> {
  const client = getClient();
  rejectProjectAndIssue(options);
  // Inline content keeps its literal "\n" → newline expansion; file content is taken as-is
  const content = readTextOption(options.content?.replace(/\\n/g, '\n'), options.contentFile, 'content');
  const issue = options.issue ? await requireIssue(client, options.issue) : undefined;

  const input: Record<string, unknown> = {
    title: options.title,
  };
  if (content) input.content = content;
  if (options.project) input.projectId = options.project;
  if (issue) input.issueId = issue.id;
  if (options.icon) input.icon = options.icon;
  if (options.color) input.color = options.color;

  let result;
  try {
    result = await client.createDocument(input as Parameters<typeof client.createDocument>[0]);
  } catch (e: unknown) {
    const err = e as Error & { errors?: Array<{ message: string }> };
    console.error(chalk.red('Failed to create document:'));
    console.error(chalk.red(err.message));
    if (err.errors) {
      err.errors.forEach((error) => {
        console.error(chalk.red(`  - ${error.message}`));
      });
    }
    process.exit(1);
  }

  const document = await result.document;

  if (!document) {
    console.error(chalk.red('Failed to create document'));
    process.exit(1);
  }

  const project = await document.project;

  const data = {
    id: document.id,
    title: document.title,
    slugId: document.slugId,
    url: document.url,
    project: project ? { id: project.id, name: project.name } : null,
    issue: issue ? { id: issue.id, identifier: issue.identifier, title: issue.title } : null,
    createdAt: document.createdAt,
  };

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.green(`\n✓ Created document: ${data.title}`));
    console.log(`  ID: ${data.id}`);
    if (data.project) {
      console.log(`  Project: ${data.project.name}`);
    }
    if (data.issue) {
      console.log(`  Issue: ${data.issue.identifier}`);
    }
    console.log(`  URL: ${data.url}`);
  }
}

async function updateDocument(idOrSlug: string, options: {
  title?: string;
  content?: string;
  contentFile?: string;
  project?: string;
  issue?: string;
  icon?: string;
  color?: string;
  json?: boolean;
}): Promise<void> {
  const client = getClient();

  rejectProjectAndIssue(options);
  let document: Document | undefined;
  try {
    document = await client.document(idOrSlug);
  } catch {
    console.error(chalk.red(`Document not found: ${idOrSlug}`));
    process.exit(1);
  }
  const previousProject = options.issue ? await document.project : undefined;

  const content = readTextOption(options.content?.replace(/\\n/g, '\n'), options.contentFile, 'content');

  const updateInput: Record<string, unknown> = {};
  if (options.title) updateInput.title = options.title;
  if (content) updateInput.content = content;
  if (options.project) updateInput.projectId = options.project;
  if (options.issue) updateInput.issueId = (await requireIssue(client, options.issue)).id;
  if (options.icon) updateInput.icon = options.icon;
  if (options.color) updateInput.color = options.color;

  if (Object.keys(updateInput).length === 0) {
    console.error(chalk.red('No update fields provided'));
    process.exit(1);
  }

  let updated: Document | undefined;
  try {
    const payload = await client.updateDocument(document.id, updateInput as Parameters<typeof client.updateDocument>[1]);
    updated = await payload.document;
  } catch (e: unknown) {
    const err = e as Error & { errors?: Array<{ message: string }> };
    console.error(chalk.red('Failed to update document:'));
    console.error(chalk.red(err.message));
    if (err.errors) {
      err.errors.forEach((error) => {
        console.error(chalk.red(`  - ${error.message}`));
      });
    }
    process.exit(1);
  }

  // Report the document as it is now: `document` was read before the update
  const result = updated ?? document;
  if (options.json) {
    output({ success: true, id: result.id, title: result.title, url: result.url }, true);
  } else {
    console.log(chalk.green(`✓ Updated document: ${result.title}`));
    console.log(`  URL: ${result.url}`);
    if (previousProject) {
      console.log(chalk.yellow(`  Moved off project ${previousProject.name} (a document has one parent: a project or an issue)`));
    }
  }
}

// Linear gives a document one parent: setting an issue clears its project and vice versa
function rejectProjectAndIssue(options: { project?: string; issue?: string }): void {
  if (options.project && options.issue) {
    console.error(chalk.red('Use either --project or --issue, not both: a document belongs to one or the other'));
    process.exit(1);
  }
}

async function deleteDocument(id: string, options: { json?: boolean }): Promise<void> {
  const client = getClient();

  let document: Document | undefined;
  try {
    document = await client.document(id);
  } catch {
    console.error(chalk.red(`Document not found: ${id}`));
    process.exit(1);
  }

  const title = document.title;

  try {
    await client.deleteDocument(id);
  } catch (e: unknown) {
    const err = e as Error & { errors?: Array<{ message: string }> };
    console.error(chalk.red('Failed to delete document:'));
    console.error(chalk.red(err.message));
    if (err.errors) {
      err.errors.forEach((error) => {
        console.error(chalk.red(`  - ${error.message}`));
      });
    }
    process.exit(1);
  }

  if (options.json) {
    output({ success: true, id, title }, true);
  } else {
    console.log(chalk.green(`✓ Deleted document: ${title}`));
  }
}

// ============================================================================
// Document Comment Commands
// ============================================================================
//
// Comments hang off the document's DocumentContent, not the Document row:
// CommentCreateInput takes `documentContentId` (no `documentId`), and both
// Comment and CommentFilter expose `documentContent`. Reads can go through
// Document.comments(), which wraps that connection, so a document id/slug is
// enough; writes need document.documentContentId.

interface DocumentCommentNode {
  id: string;
  url: string;
  body: string;
  author: string;
  user: { id: string; name: string } | null;
  quotedText?: string;
  createdAt: Date;
  updatedAt: Date;
  editedAt?: Date;
  resolvedAt?: Date;
  replies: DocumentCommentNode[];
}

async function findDocument(client: LinearClient, idOrSlug: string): Promise<Document> {
  try {
    return await client.document(idOrSlug);
  } catch {
    console.error(chalk.red(`Document not found: ${idOrSlug}`));
    process.exit(1);
  }
}

async function toDocumentCommentNode(comment: Comment): Promise<DocumentCommentNode> {
  const user = await comment.user;
  const externalUser = user ? null : await comment.externalUser;

  return {
    id: comment.id,
    url: comment.url,
    body: comment.body,
    author: user?.name || externalUser?.name || comment.botActor?.name || 'Unknown',
    user: user ? { id: user.id, name: user.name } : null,
    quotedText: comment.quotedText,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
    editedAt: comment.editedAt,
    resolvedAt: comment.resolvedAt,
    replies: []
  };
}

function printDocumentComment(node: DocumentCommentNode, indent: string): void {
  const resolved = node.resolvedAt ? chalk.green(' [resolved]') : '';
  console.log(`${indent}${chalk.cyan(node.author)} - ${formatDate(node.createdAt)}${resolved} ${chalk.dim(node.id)}`);
  if (node.quotedText) {
    console.log(`${indent}  ${chalk.dim(`> ${node.quotedText}`)}`);
  }
  node.body.split('\n').forEach(line => console.log(`${indent}  ${line}`));
  console.log();
  node.replies.forEach(reply => printDocumentComment(reply, `${indent}    `));
}

async function listDocumentComments(idOrSlug: string, options: { json?: boolean }): Promise<void> {
  const client = getClient();

  const document = await findDocument(client, idOrSlug);

  // Document.comments() returns the whole thread flat, and a comment's parent
  // is only reachable through a fetch. Ask each comment for its children
  // instead, then treat everything that is nobody's child as a thread root.
  // (Filtering server-side on `parent: { null: true }` is rejected by the API
  // with "Entity not found: Comment: could not find by hash".)
  const comments = await document.comments();

  const childIds = new Map<string, string[]>();
  const isReply = new Set<string>();
  for (const comment of comments.nodes) {
    // Comment.children() does not inject its own id into the query - pass it.
    const children = await comment.children({ id: comment.id });
    childIds.set(comment.id, children.nodes.map(c => c.id));
    children.nodes.forEach(c => isReply.add(c.id));
  }

  const nodes = new Map<string, DocumentCommentNode>();
  for (const comment of comments.nodes) {
    nodes.set(comment.id, await toDocumentCommentNode(comment));
  }

  const build = (id: string, seen: Set<string>): DocumentCommentNode | undefined => {
    const node = nodes.get(id);
    if (!node || seen.has(id)) return undefined;
    seen.add(id);
    node.replies = (childIds.get(id) || [])
      .map(childId => build(childId, seen))
      .filter((n): n is DocumentCommentNode => n !== undefined);
    return node;
  };

  const seen = new Set<string>();
  const data = comments.nodes
    .filter(c => !isReply.has(c.id))
    .map(c => build(c.id, seen))
    .filter((n): n is DocumentCommentNode => n !== undefined);

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold(`\nComments on ${document.title}:\n`));
    if (data.length === 0) {
      console.log(chalk.dim('  No comments.\n'));
    }
    data.forEach(node => printDocumentComment(node, ''));
  }
}

async function createDocumentComment(idOrSlug: string, body: string, options: { parent?: string; json?: boolean }): Promise<void> {
  const client = getClient();

  const document = await findDocument(client, idOrSlug);

  if (!document.documentContentId) {
    console.error(chalk.red(`Document has no content to comment on: ${idOrSlug}`));
    process.exit(1);
  }

  const result = await client.createComment({
    documentContentId: document.documentContentId,
    parentId: options.parent,
    body
  });

  const comment = await result.comment;

  if (options.json) {
    output({ success: true, id: comment?.id, url: comment?.url }, true);
  } else {
    const what = options.parent ? 'Reply added to comment' : 'Comment added to';
    const target = options.parent || document.title;
    console.log(chalk.green(`${what} ${target}`));
    if (comment?.url) console.log(`  ${comment.url}`);
  }
}

// ============================================================================
// Label Commands
// ============================================================================

async function listLabels(options: { team?: string; json?: boolean }): Promise<void> {
  const client = getClient();

  const filter: Record<string, unknown> = {};
  if (options.team) {
    filter.team = { key: { eq: options.team } };
  }

  const labels = await client.issueLabels({
    filter: Object.keys(filter).length > 0 ? filter : undefined
  });

  const data = labels.nodes.map(l => ({
    id: l.id,
    name: l.name,
    color: l.color,
    description: l.description
  }));

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold('\nLabels:\n'));
    data.forEach(l => {
      console.log(`${chalk.hex(l.color || '#888')('●')} ${l.name}`);
      if (l.description) {
        console.log(`  ${l.description}`);
      }
    });
  }
}

// ============================================================================
// Attachment Commands
// ============================================================================

async function getAttachments(identifier: string, options: { json?: boolean }): Promise<void> {
  const client = getClient();
  const issue = await findIssueByIdentifier(client, identifier);

  if (!issue) {
    // Try by ID
    try {
      const fetched = await client.issue(identifier);
      if (fetched) {
        const attachments = await fetched.attachments();
        return displayAttachments(fetched.identifier, attachments.nodes, options.json);
      }
    } catch {
      // fall through
    }
    console.error(chalk.red(`Issue not found: ${identifier}`));
    process.exit(1);
  }

  const attachments = await issue.attachments();
  displayAttachments(issue.identifier, attachments.nodes, options.json);
}

function displayAttachments(issueIdentifier: string, attachments: Array<{ id: string; title: string; subtitle?: string; url: string; sourceType?: string; metadata: Record<string, unknown>; source?: Record<string, unknown> | null; createdAt: Date }>, json?: boolean): void {
  const data = attachments.map(a => ({
    id: a.id,
    title: a.title,
    subtitle: a.subtitle,
    url: a.url,
    sourceType: a.sourceType,
    metadata: a.metadata,
    source: a.source,
    createdAt: a.createdAt
  }));

  if (json) {
    output(data, true);
  } else {
    if (data.length === 0) {
      console.log(chalk.yellow(`No attachments found for ${issueIdentifier}`));
      return;
    }
    console.log(chalk.bold(`\nAttachments for ${issueIdentifier} (${data.length}):\n`));
    for (const a of data) {
      console.log(chalk.cyan(`  ${a.title}`));
      if (a.subtitle) console.log(`    ${a.subtitle}`);
      console.log(`    URL: ${a.url}`);
      if (a.sourceType) console.log(`    Source: ${a.sourceType}`);
      console.log(`    Created: ${formatDate(a.createdAt)}`);
      console.log();
    }
  }
}

async function createAttachment(issueIdentifier: string, options: {
  title: string;
  url: string;
  subtitle?: string;
  iconUrl?: string;
  metadata?: string;
  json?: boolean;
}): Promise<void> {
  const client = getClient();
  const issue = await findIssueByIdentifier(client, issueIdentifier);

  if (!issue) {
    console.error(chalk.red(`Issue not found: ${issueIdentifier}`));
    process.exit(1);
  }

  const input: Record<string, unknown> = {
    issueId: issue.id,
    title: options.title,
    url: options.url,
  };
  if (options.subtitle) input.subtitle = options.subtitle;
  if (options.iconUrl) input.iconUrl = options.iconUrl;
  if (options.metadata) input.metadata = JSON.parse(options.metadata);

  const result = await client.createAttachment(input as Parameters<typeof client.createAttachment>[0]);
  const attachment = await result.attachment;

  if (!attachment) {
    console.error(chalk.red('Failed to create attachment'));
    process.exit(1);
  }

  const data = {
    id: attachment.id,
    title: attachment.title,
    subtitle: attachment.subtitle,
    url: attachment.url,
    createdAt: attachment.createdAt,
  };

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.green(`\n✓ Created attachment on ${issue.identifier}`));
    console.log(`  Title: ${data.title}`);
    if (data.subtitle) console.log(`  Subtitle: ${data.subtitle}`);
    console.log(`  URL: ${data.url}`);
  }
}

async function updateAttachment(attachmentId: string, options: {
  title: string;
  subtitle?: string;
  iconUrl?: string;
  metadata?: string;
  json?: boolean;
}): Promise<void> {
  const client = getClient();

  const input: Record<string, unknown> = {
    title: options.title,
  };
  if (options.subtitle) input.subtitle = options.subtitle;
  if (options.iconUrl) input.iconUrl = options.iconUrl;
  if (options.metadata) input.metadata = JSON.parse(options.metadata);

  const result = await client.updateAttachment(attachmentId, input as Parameters<typeof client.updateAttachment>[1]);
  const attachment = await result.attachment;

  if (!attachment) {
    console.error(chalk.red('Failed to update attachment'));
    process.exit(1);
  }

  const data = {
    id: attachment.id,
    title: attachment.title,
    subtitle: attachment.subtitle,
    url: attachment.url,
  };

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.green(`\n✓ Updated attachment ${attachmentId}`));
    console.log(`  Title: ${data.title}`);
    if (data.subtitle) console.log(`  Subtitle: ${data.subtitle}`);
    console.log(`  URL: ${data.url}`);
  }
}

async function deleteAttachment(attachmentId: string, options: { json?: boolean }): Promise<void> {
  const client = getClient();
  await client.deleteAttachment(attachmentId);

  if (options.json) {
    output({ success: true, id: attachmentId }, true);
  } else {
    console.log(chalk.green(`\n✓ Deleted attachment ${attachmentId}`));
  }
}

// ============================================================================
// Comment Commands
// ============================================================================

async function findIssueByIdentifier(client: LinearClient, identifier: string): Promise<Issue | undefined> {
  const match = identifier.toUpperCase().match(/^([A-Z]+)-(\d+)$/);
  if (match) {
    const [, teamKey, numStr] = match;
    const issueNumber = parseInt(numStr, 10);
    const issues = await client.issues({
      filter: {
        team: { key: { eq: teamKey } },
        number: { eq: issueNumber }
      }
    });
    return issues.nodes[0];
  }
  return undefined;
}

async function requireIssue(client: LinearClient, identifier: string): Promise<Issue> {
  const issue = await findIssueByIdentifier(client, identifier);
  if (!issue) {
    console.error(chalk.red(`Issue not found: ${identifier}`));
    process.exit(1);
  }
  return issue;
}

async function listComments(issueIdentifier: string, options: { json?: boolean }): Promise<void> {
  const client = getClient();

  const issue = await findIssueByIdentifier(client, issueIdentifier);

  if (!issue) {
    console.error(chalk.red(`Issue not found: ${issueIdentifier}`));
    process.exit(1);
  }

  const comments = await issue.comments();

  const data = await Promise.all(comments.nodes.map(async (c) => {
    const user = await c.user;
    return {
      id: c.id,
      body: c.body,
      user: user ? { id: user.id, name: user.name } : null,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt
    };
  }));

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold(`\nComments on ${issueIdentifier}:\n`));
    data.forEach(c => {
      console.log(`${chalk.cyan(c.user?.name || 'Unknown')} - ${formatDate(c.createdAt)} ${chalk.dim(c.id)}`);
      console.log(`  ${c.body}`);
      console.log();
    });
  }
}

async function createComment(issueIdentifier: string, body: string, options: { json?: boolean }): Promise<void> {
  const client = getClient();

  const issue = await findIssueByIdentifier(client, issueIdentifier);

  if (!issue) {
    console.error(chalk.red(`Issue not found: ${issueIdentifier}`));
    process.exit(1);
  }

  const result = await client.createComment({
    issueId: issue.id,
    body
  });

  const comment = await result.comment;

  if (options.json) {
    output({ success: true, id: comment?.id }, true);
  } else {
    console.log(chalk.green(`Comment added to ${issueIdentifier}`));
  }
}

// A comment id is global across issues and documents, so these two back both
// `comment update|delete` and `document comment update|delete`.
async function updateComment(commentId: string, body: string, options: { json?: boolean }): Promise<void> {
  const client = getClient();

  let comment: Comment | undefined;
  try {
    const result = await client.updateComment(commentId, { body });
    comment = await result.comment;
  } catch (e: unknown) {
    console.error(chalk.red(`Failed to update comment ${commentId}: ${(e as Error).message}`));
    process.exit(1);
  }

  if (options.json) {
    output({ success: true, id: commentId, url: comment?.url, editedAt: comment?.editedAt }, true);
  } else {
    console.log(chalk.green(`✓ Updated comment ${commentId}`));
    if (comment?.url) console.log(`  ${comment.url}`);
  }
}

async function deleteComment(commentId: string, options: { json?: boolean }): Promise<void> {
  const client = getClient();

  try {
    await client.deleteComment(commentId);
  } catch (e: unknown) {
    console.error(chalk.red(`Failed to delete comment ${commentId}: ${(e as Error).message}`));
    process.exit(1);
  }

  if (options.json) {
    output({ success: true, id: commentId }, true);
  } else {
    console.log(chalk.green(`✓ Deleted comment ${commentId}`));
  }
}


// ============================================================================
// File Commands (uploads.linear.app: lib/linear-files.ts)
// ============================================================================

interface ItemFiles {
  files: FoundFile[];
  links: ExternalLink[];
}

async function commentFiles(comments: Comment[], area: Area, where: string): Promise<FoundFile[]> {
  const out: FoundFile[] = [];
  for (const c of comments) {
    if (!c.body.includes('uploads.linear.app')) continue;
    const user = await c.user;
    out.push(...findUploads(c.body, area, `${where}comment ${c.id} by ${user?.name ?? 'Unknown'} (${formatDate(c.createdAt)})`));
  }
  return out;
}

async function documentFiles(doc: Document): Promise<FoundFile[]> {
  const label = `document "${doc.title}"`;
  const comments = await doc.comments({ first: 250 });
  return [...findUploads(doc.content, 'documents', label), ...(await commentFiles(comments.nodes, 'documents', `${label} `))];
}

async function issueFiles(client: LinearClient, identifier: string): Promise<ItemFiles> {
  const issue = await requireIssue(client, identifier);
  const files: FoundFile[] = [...findUploads(issue.description, 'description', 'description')];
  files.push(...(await commentFiles((await issue.comments({ first: 250 })).nodes, 'comments', '')));
  const links: ExternalLink[] = [];
  for (const a of (await issue.attachments({ first: 250 })).nodes) {
    if (isUploadUrl(a.url)) files.push(uploadFile(a.url, 'attachments', `attachment "${a.title}"`, a.title));
    else links.push({ title: a.title, url: a.url, source: `attachment${a.sourceType ? ` (${a.sourceType})` : ''}` });
  }
  // DocumentFilter's type has no `issue`, but the API takes it (listDocuments --issue does the same).
  const byIssue: Record<string, unknown> = { issue: { id: { eq: issue.id } } };
  const docs = await client.documents({ first: 250, filter: byIssue });
  for (const d of docs.nodes) files.push(...(await documentFiles(d)));
  return { files: dedupe(files), links };
}

async function projectFiles(client: LinearClient, idOrSlugOrUrl: string): Promise<ItemFiles> {
  const project = await client.project(await resolveProjectId(client, idOrSlugOrUrl));
  const files: FoundFile[] = [
    ...findUploads(project.description, 'description', 'description'),
    ...findUploads(project.content, 'description', 'description'),
  ];
  for (const u of (await project.projectUpdates({ first: 250 })).nodes) {
    const label = `update ${formatDate(u.createdAt)}`;
    files.push(...findUploads(u.body, 'updates', label));
    files.push(...(await commentFiles((await u.comments({ first: 250 })).nodes, 'updates', `${label} `)));
  }
  for (const d of (await project.documents({ first: 250 })).nodes) files.push(...(await documentFiles(d)));
  return { files: dedupe(files), links: [] };
}

async function docFiles(client: LinearClient, idOrSlug: string): Promise<ItemFiles> {
  return { files: dedupe(await documentFiles(await findDocument(client, idOrSlug))), links: [] };
}

interface FilesOptions {
  out?: string;
  list?: boolean;
  json?: boolean;
  type?: string[];
  from?: string[];
  name?: string;
  id?: string[];
  pick?: string[];
}

/** Repeatable or comma-separated option values, checked against `allowed` when given. */
function listOption<T extends string>(values: string[] | undefined, flag: string, allowed?: readonly T[]): T[] | undefined {
  const all = (values ?? []).flatMap(v => v.split(',')).map(v => v.trim()).filter(Boolean);
  if (!all.length) return undefined;
  if (allowed) {
    const bad = all.filter(v => !allowed.includes(v as T));
    if (bad.length) {
      console.error(chalk.red(`${flag}: unknown ${bad.join(', ')} (one of ${allowed.join(', ')})`));
      process.exit(2);
    }
  }
  return all as T[];
}

function fileFilter(options: FilesOptions): FileFilter {
  const pick = listOption(options.pick, '--pick')?.map(Number);
  if (pick?.some(n => !Number.isInteger(n) || n < 1)) {
    console.error(chalk.red('--pick takes the numbers --list prints (1, 2, …)'));
    process.exit(2);
  }
  return {
    types: listOption<Kind>(options.type, '--type', KINDS),
    from: listOption<Area>(options.from, '--from', AREAS),
    name: options.name,
    ids: listOption(options.id, '--id'),
    pick,
  };
}

/** List or download the files of one issue, project or document, filtered. Exit 1 when a download failed. */
async function runFiles(label: string, collect: (client: LinearClient) => Promise<ItemFiles>, options: FilesOptions): Promise<void> {
  const client = getClient();
  const filter = fileFilter(options);
  const { files, links } = await collect(client);
  const chosen = selectFiles(files, filter);
  const dir = options.out ?? joinPath(process.env.TMPDIR || tmpdir(), 'linear-files', safeName(label));
  guardOutput(dir, 'folder'); // the default folder too

  if (options.list) {
    if (options.json) {
      output({ target: label, total: files.length, files: chosen, links }, true);
      return;
    }
    console.log(chalk.bold(`${label}: ${chosen.length} of ${files.length} file(s)`));
    for (const f of chosen) {
      console.log(`  ${String(f.n).padStart(2)}. ${f.name ?? f.id}  ${chalk.dim(`[${f.kind ?? '?'}] ${f.source}  id ${f.id}`)}`);
    }
    printLinks(links);
    return;
  }

  const results = await downloadUploads(chosen, dir, process.env.LINEAR_API_KEY!, { types: filter.types, beforeWrite: p => guardOutput(p, 'file') });
  const failed = results.filter(r => r.error);
  if (options.json) {
    output({ target: label, dir, total: files.length, files: results, links }, true);
  } else {
    const saved = results.filter(r => r.path);
    console.log(chalk.bold(`${label}: ${saved.length} file(s) saved${chosen.length < files.length ? ` (${chosen.length} of ${files.length} chosen)` : ''} in ${dir}`));
    for (const r of results) {
      if (r.path) console.log(`  ${r.path}  ${chalk.dim(`[${r.kind}] ${r.source}`)}`);
      else if (r.skipped) console.log(chalk.dim(`  skipped ${r.id}: ${r.skipped} (${r.source})`));
      else console.log(chalk.red(`  failed ${r.url}: ${r.error} (${r.source})`));
    }
    printLinks(links);
  }
  if (failed.length) process.exit(1);
}

function printLinks(links: ExternalLink[]): void {
  if (!links.length) return;
  console.log(chalk.bold('Links outside Linear (not downloaded):'));
  for (const l of links) console.log(`  ${l.title}  ${chalk.dim(`${l.source}  ${l.url}`)}`);
}

/** `linear file download <url…>`: uploads.linear.app links only. */
async function downloadFiles(urls: string[], options: { out?: string; json?: boolean }): Promise<void> {
  getClient();
  const bad = urls.filter(u => !isUploadUrl(u));
  if (bad.length) {
    console.error(chalk.red(`Only https://uploads.linear.app/… links can be fetched with the Linear key: ${bad.join(', ')}`));
    process.exit(2);
  }
  const dir = options.out ?? joinPath(process.env.TMPDIR || tmpdir(), 'linear-files', 'downloads');
  guardOutput(dir, 'folder'); // the default folder too
  const files = urls.map((u, i) => ({ ...uploadFile(u, 'description', 'link'), n: i + 1 }));
  const results = await downloadUploads(files, dir, process.env.LINEAR_API_KEY!, { beforeWrite: p => guardOutput(p, 'file') });
  if (options.json) output({ dir, files: results }, true);
  else for (const r of results) console.log(r.path ? r.path : chalk.red(`failed ${r.url}: ${r.error}`));
  if (results.some(r => r.error)) process.exit(1);
}

// ============================================================================
// Cycle Commands
// ============================================================================

async function listCycles(options: { team: string; json?: boolean }): Promise<void> {
  const client = getClient();

  const teams = await client.teams({ filter: { key: { eq: options.team.toUpperCase() } } });
  const team = teams.nodes[0];

  if (!team) {
    console.error(chalk.red(`Team not found: ${options.team}`));
    process.exit(1);
  }

  const cycles = await team.cycles();

  const data = cycles.nodes.map(c => ({
    id: c.id,
    number: c.number,
    name: c.name,
    startsAt: c.startsAt,
    endsAt: c.endsAt,
    progress: c.progress
  }));

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold(`\nCycles for ${options.team}:\n`));
    data.forEach(c => {
      console.log(`${chalk.cyan(`Cycle ${c.number}`)} ${c.name || ''}`);
      console.log(`  ${formatDate(c.startsAt)} - ${formatDate(c.endsAt)}`);
      console.log(`  Progress: ${Math.round((c.progress || 0) * 100)}%`);
      console.log();
    });
  }
}

// ============================================================================
// Initiatives/Roadmap Commands
// ============================================================================

async function listInitiatives(options: { json?: boolean }): Promise<void> {
  const client = getClient();
  const initiatives = await client.initiatives();

  const data = initiatives.nodes.map(i => ({
    id: i.id,
    name: i.name,
    description: i.description,
    slugId: i.slugId
  }));

  if (options.json) {
    output(data, true);
  } else {
    console.log(chalk.bold('\nInitiatives:\n'));
    data.forEach(i => {
      console.log(`${chalk.cyan(i.name)}`);
      console.log(`  ID: ${i.id}`);
      if (i.description) {
        console.log(`  ${i.description}`);
      }
      console.log();
    });
  }
}

// ============================================================================
// CLI Setup
// ============================================================================

const program = new Command();

program
  .name('linear-cli')
  .description('Comprehensive CLI for Linear API operations')
  .version('1.0.0');

// Project commands
const projectCmd = program.command('project').description('Project operations');

projectCmd
  .command('list')
  .description('List projects')
  .option('-t, --team <key>', 'Filter by team key')
  .option('-l, --limit <number>', 'Limit results', '50')
  .option('-j, --json', 'Output as JSON')
  .action((opts) => listProjects({ ...opts, limit: parseInt(opts.limit) }));

projectCmd
  .command('get <id>')
  .description('Get project by ID or slug')
  .option('-j, --json', 'Output as JSON')
  .action(getProject);

projectCmd
  .command('from-url <url>')
  .description('Get project from Linear URL')
  .option('-j, --json', 'Output as JSON')
  .action(getProjectFromUrl);

projectCmd
  .command('updates <project>')
  .description('List project updates (accepts ID, slug, or URL)')
  .option('-l, --limit <number>', 'Limit results', '20')
  .option('-j, --json', 'Output as JSON')
  .action((project, opts) => listProjectUpdates(project, { ...opts, limit: parseInt(opts.limit) }));

projectCmd
  .command('update <project>')
  .description('Create a project update (accepts ID, slug, or URL)')
  .requiredOption('-b, --body <text>', 'Update body/content (markdown supported)')
  .addOption(
    new Option('-h, --health <status>', 'Project health status')
      .choices(Object.values(ProjectUpdateHealthType))
  )
  .option('-a, --attachments <items...>', 'Attachments as "Title|URL" pairs, appended to body')
  .option('-j, --json', 'Output as JSON')
  .action((project, opts) => createProjectUpdate(project, opts));

projectCmd
  .command('edit <project>')
  .description('Edit project properties (accepts ID, slug, or URL)')
  .option('--name <name>', 'New project name')
  .option('--description <text>', 'Short summary shown under project title')
  .option('--description-file <path>', 'Read the summary from a file ("-" for stdin)')
  .option('--content <text>', 'Full project description in markdown (the "Description" section)')
  .option('--content-file <path>', 'Read the full description from a file ("-" for stdin)')
  .option('--lead <id>', 'Project lead (user ID, "me", or "none")')
  .option('--priority <number>', 'Priority (0=None, 1=Urgent, 2=High, 3=Normal, 4=Low)')
  .option('--start-date <date>', 'Start date (YYYY-MM-DD)')
  .option('--target-date <date>', 'Target date (YYYY-MM-DD)')
  .option('--color <color>', 'Project color')
  .option('--icon <icon>', 'Project icon')
  .option('-j, --json', 'Output as JSON')
  .action((project, opts) => editProject(project, { ...opts, priority: opts.priority !== undefined ? parseInt(opts.priority) : undefined }));


/** The options every `files` command takes. */
function withFileOptions(cmd: Command): Command {
  return cmd
    .option('-o, --out <dir>', 'Folder to save into (default: $TMPDIR/linear-files/<item>)')
    .option('-l, --list', 'Only list the files (numbered, for --pick); download nothing')
    .option('-t, --type <kinds...>', `Only these kinds: ${KINDS.join(', ')} (repeat or comma-separate)`)
    .option('--from <areas...>', `Only from: ${AREAS.join(', ')}`)
    .option('-n, --name <text>', 'Only files whose name (or id) contains this text, any case')
    .option('--id <ids...>', 'Only these files, by id (the last part of the uploads.linear.app URL)')
    .option('-p, --pick <numbers...>', 'Only these files, by the numbers --list prints')
    .option('-j, --json', 'Output as JSON');
}

// Issue commands
const issueCmd = program.command('issue').description('Issue operations');

issueCmd
  .command('list')
  .description('List issues')
  .option('-p, --project <id>', 'Filter by project ID')
  .option('-t, --team <key>', 'Filter by team key')
  .option('-a, --assignee <id>', 'Filter by assignee (use "me" for yourself)')
  .option('-s, --state <name>', 'Filter by state name')
  .option('--status <name>', 'Alias for --state')
  .option('-c, --cycle <cycle>', 'Filter by cycle: current, next, previous, a cycle number, or a cycle ID')
  .option('--sort <order>', 'Sort: manual (your drag-and-drop order), created, or updated (newest first)')
  .option('-l, --limit <number>', 'Limit results', '50')
  .option('-j, --json', 'Output as JSON')
  .action((opts) => listIssues({ ...opts, state: opts.state || opts.status, limit: parseInt(opts.limit) }));

issueCmd
  .command('get <identifier>')
  .description('Get issue by identifier (e.g., KAR-123)')
  .option('-j, --json', 'Output as JSON')
  .option('-f, --full', 'Include comments and full details')
  .action(getIssue);

issueCmd
  .command('create')
  .description('Create a new issue')
  .requiredOption('--title <title>', 'Issue title')
  .requiredOption('--team <key>', 'Team key')
  .option('--description <desc>', 'Issue description')
  .option('--description-file <path>', 'Read the description from a file ("-" for stdin)')
  .option('--project <id>', 'Project ID')
  .option('--assignee <id>', 'Assignee ID (use "me" for yourself)')
  .option('--priority <number>', 'Priority (1=urgent, 4=low)', (v: string) => parseInt(v, 10))
  .option('--estimate <number>', 'Estimate (story points)', (v: string) => parseInt(v, 10))
  .option('--labels <ids...>', 'Label IDs')
  .option('--parent <id>', 'Parent issue ID')
  .option('--related <identifiers...>', 'Mark the new issue as related to these issues (e.g., KAR-123)')
  .option('--cycle <cycle>', 'Cycle: current, next, previous, a cycle number, or a cycle ID')
  .option('--position <edge>', 'Manual order: first or last among issues in its cycle (else project, else team)')
  .option('--after <identifier>', 'Manual order: place directly after this issue')
  .option('--before <identifier>', 'Manual order: place directly before this issue')
  .option('-j, --json', 'Output as JSON')
  .action(createIssue);

issueCmd
  .command('batch-get <identifiers...>')
  .description('Read many issues in one query per team: title, state (name, type, color), priority, estimate, URL')
  .option('-j, --json', 'Output as JSON')
  .action((identifiers: string[], opts: { json?: boolean }) => batchGetIssues(identifiers, opts));

issueCmd
  .command('bulk-update <identifiers...>')
  .description(`Set the same fields on many issues in one request (at most ${BATCH_UPDATE_MAX}); sends no manual order`)
  .option('--cycle <cycle>', 'Cycle: current, next, previous, a cycle number, a cycle ID, or none')
  .option('--state <name>', 'New state name')
  .option('--status <name>', 'Alias for --state')
  .option('--assignee <id>', 'New assignee (use "me" or "none")')
  .option('--priority <number>', 'New priority', (v: string) => parseInt(v, 10))
  .option('--dry-run', 'Resolve the issues and the update, change nothing')
  .option('-j, --json', 'Output as JSON')
  .action((identifiers: string[], opts: Record<string, unknown>) =>
    bulkUpdateIssues(identifiers, { ...opts, state: opts.state || opts.status } as Parameters<typeof bulkUpdateIssues>[1])
  );

issueCmd
  .command('update <identifier>')
  .description('Update an issue (the same --cycle/--state/--assignee/--priority on many issues: use bulk-update)')
  .option('--title <title>', 'New title')
  .option('--description <desc>', 'New description')
  .option('--description-file <path>', 'Read the new description from a file ("-" for stdin)')
  .option('--state <name>', 'New state name')
  .option('--status <name>', 'Alias for --state')
  .option('--assignee <id>', 'New assignee (use "me" or "none")')
  .option('--priority <number>', 'New priority', (v: string) => parseInt(v, 10))
  .option('--estimate <number>', 'New estimate (story points)', (v: string) => parseInt(v, 10))
  .option('--project <id>', 'Project ID')
  .option('--cycle <cycle>', 'Cycle: current, next, previous, a cycle number, a cycle ID, or none')
  .option('--position <edge>', 'Manual order: first or last among issues in its cycle (else project, else team)')
  .option('--after <identifier>', 'Manual order: place directly after this issue')
  .option('--before <identifier>', 'Manual order: place directly before this issue')
  .option('-j, --json', 'Output as JSON')
  .action((identifier: string, opts: Record<string, unknown>) =>
    updateIssue(identifier, { ...opts, state: opts.state || opts.status } as Parameters<typeof updateIssue>[1])
  );

issueCmd
  .command('relate <identifier> <others...>')
  .description('Link issues: <identifier> related|blocks|blocked-by|duplicate (of) each of <others>')
  .addOption(new Option('--type <type>', 'Relation type').choices([...RELATION_TYPES]).default('related'))
  .option('-j, --json', 'Output as JSON')
  .action(relateIssues);

issueCmd
  .command('unrelate <identifier> <others...>')
  .description('Remove every relation between <identifier> and each of <others>, in either direction')
  .option('-j, --json', 'Output as JSON')
  .action(unrelateIssues);

withFileOptions(issueCmd
  .command('files <identifier>')
  .description('Download the files uploaded to an issue (images, video, PDFs, any file) from its description, comments, attachments and documents; links outside Linear are listed'))
  .action((identifier: string, opts: FilesOptions) => runFiles(identifier.toUpperCase(), c => issueFiles(c, identifier), opts));

issueCmd
  .command('attachments <identifier>')
  .description('List attachments/resources for an issue (e.g., KAR-123)')
  .option('-j, --json', 'Output as JSON')
  .action(getAttachments);

withFileOptions(projectCmd
  .command('files <project>')
  .description('Download the files uploaded to a project (id, slug or URL): its description, updates and their comments, documents and their comments'))
  .action((project: string, opts: FilesOptions) => runFiles(`project-${project.split('/').filter(Boolean).pop()}`, c => projectFiles(c, project), opts));

// Team commands
const teamCmd = program.command('team').description('Team operations');

teamCmd
  .command('list')
  .description('List teams')
  .option('-j, --json', 'Output as JSON')
  .action(listTeams);

teamCmd
  .command('get <key>')
  .description('Get team by key or ID')
  .option('-j, --json', 'Output as JSON')
  .action(getTeam);

// User commands
const userCmd = program.command('user').description('User operations');

userCmd
  .command('list')
  .description('List users')
  .option('-t, --team <key>', 'Filter by team')
  .option('-j, --json', 'Output as JSON')
  .action(listUsers);

userCmd
  .command('me')
  .description('Get current user')
  .option('-j, --json', 'Output as JSON')
  .action(getMe);

// Document commands
const docCmd = program.command('document').description('Document operations');

docCmd
  .command('list')
  .description('List documents')
  .option('-p, --project <id>', 'Filter by project ID')
  .option('-i, --issue <identifier>', 'Filter by issue (e.g., KAR-123)')
  .option('-l, --limit <number>', 'Limit results', '50')
  .option('-j, --json', 'Output as JSON')
  .action((opts) => listDocuments({ ...opts, limit: parseInt(opts.limit) }));

docCmd
  .command('get <id>')
  .description('Get document by ID')
  .option('-j, --json', 'Output as JSON')
  .action(getDocument);

docCmd
  .command('create')
  .description('Create a new document')
  .requiredOption('--title <title>', 'Document title')
  .option('--content <content>', 'Document content (markdown)')
  .option('--content-file <path>', 'Read the content from a file ("-" for stdin)')
  .option('--project <id>', 'Project ID to associate with')
  .option('--issue <identifier>', 'Issue to attach the document to, instead of a project (e.g., KAR-123)')
  .option('--icon <icon>', 'Document icon')
  .option('--color <color>', 'Icon color')
  .option('-j, --json', 'Output as JSON')
  .action(createDocument);

docCmd
  .command('update <id>')
  .description('Update a document')
  .option('--title <title>', 'New title')
  .option('--content <content>', 'New content (markdown)')
  .option('--content-file <path>', 'Read the new content from a file ("-" for stdin)')
  .option('--project <id>', 'New project ID')
  .option('--issue <identifier>', 'Move the document onto this issue; this takes it off its project (e.g., KAR-123)')
  .option('--icon <icon>', 'New icon')
  .option('--color <color>', 'New icon color')
  .option('-j, --json', 'Output as JSON')
  .action(updateDocument);

docCmd
  .command('delete <id>')
  .description('Delete (trash) a document')
  .option('-j, --json', 'Output as JSON')
  .action(deleteDocument);

// Document comment commands (comments live on the document's DocumentContent)
const docCommentCmd = docCmd.command('comment').description('Document comment operations');

docCommentCmd
  .command('list <id>')
  .description('List comments on a document (threads with replies)')
  .option('-j, --json', 'Output as JSON')
  .action(listDocumentComments);

docCommentCmd
  .command('create <id> <body>')
  .description('Create a comment on a document')
  .option('--parent <commentId>', 'Reply under an existing comment')
  .option('-j, --json', 'Output as JSON')
  .action(createDocumentComment);

docCommentCmd
  .command('update <commentId> <body>')
  .description('Replace the body of a document comment')
  .option('-j, --json', 'Output as JSON')
  .action(updateComment);

docCommentCmd
  .command('delete <commentId>')
  .description('Delete a document comment')
  .option('-j, --json', 'Output as JSON')
  .action(deleteComment);

withFileOptions(docCmd
  .command('files <id>')
  .description('Download the files uploaded to a document (id or slug): its content and comments'))
  .action((id: string, opts: FilesOptions) => runFiles(`document-${id}`, c => docFiles(c, id), opts));

// Label commands
const labelCmd = program.command('label').description('Label operations');

labelCmd
  .command('list')
  .description('List labels')
  .option('-t, --team <key>', 'Filter by team')
  .option('-j, --json', 'Output as JSON')
  .action(listLabels);

// Attachment commands
const attachmentCmd = program.command('attachment').description('Attachment operations');

attachmentCmd
  .command('list <identifier>')
  .description('List attachments for an issue (e.g., KAR-123)')
  .option('-j, --json', 'Output as JSON')
  .action(getAttachments);

attachmentCmd
  .command('create <identifier>')
  .description('Create an attachment on an issue (e.g., KAR-123)')
  .requiredOption('--title <title>', 'Attachment title')
  .requiredOption('--url <url>', 'Attachment URL')
  .option('--subtitle <subtitle>', 'Attachment subtitle')
  .option('--icon-url <iconUrl>', 'Icon URL (jpg/png, 20x20px)')
  .option('--metadata <json>', 'Metadata as JSON string')
  .option('-j, --json', 'Output as JSON')
  .action(createAttachment);

attachmentCmd
  .command('update <id>')
  .description('Update an attachment by ID')
  .requiredOption('--title <title>', 'Attachment title')
  .option('--subtitle <subtitle>', 'Attachment subtitle')
  .option('--icon-url <iconUrl>', 'Icon URL (jpg/png, 20x20px)')
  .option('--metadata <json>', 'Metadata as JSON string')
  .option('-j, --json', 'Output as JSON')
  .action(updateAttachment);

attachmentCmd
  .command('delete <id>')
  .description('Delete an attachment by ID')
  .option('-j, --json', 'Output as JSON')
  .action(deleteAttachment);

// File commands
const fileCmd = program.command('file').description('Files uploaded to Linear (uploads.linear.app)');

fileCmd
  .command('download <urls...>')
  .description('Download uploads.linear.app links with the Linear key (other hosts are refused)')
  .option('-o, --out <dir>', 'Folder to save into (default: $TMPDIR/linear-files/downloads)')
  .option('-j, --json', 'Output as JSON')
  .action(downloadFiles);

// Comment commands
const commentCmd = program.command('comment').description('Comment operations');

commentCmd
  .command('list <issue>')
  .description('List comments on an issue')
  .option('-j, --json', 'Output as JSON')
  .action(listComments);

commentCmd
  .command('create <issue> <body>')
  .description('Create a comment on an issue')
  .option('-j, --json', 'Output as JSON')
  .action(createComment);

commentCmd
  .command('update <commentId> <body>')
  .description('Replace the body of a comment (id from `comment list`)')
  .option('-j, --json', 'Output as JSON')
  .action(updateComment);

commentCmd
  .command('delete <commentId>')
  .description('Delete a comment')
  .option('-j, --json', 'Output as JSON')
  .action(deleteComment);

// Cycle commands
const cycleCmd = program.command('cycle').description('Cycle operations');

cycleCmd
  .command('list')
  .description('List cycles')
  .requiredOption('-t, --team <key>', 'Team key')
  .option('-j, --json', 'Output as JSON')
  .action(listCycles);

// Initiative commands
const initiativeCmd = program.command('initiative').description('Initiative/Roadmap operations');

initiativeCmd
  .command('list')
  .description('List initiatives')
  .option('-j, --json', 'Output as JSON')
  .action(listInitiatives);

// A path the command is told to write (--out / --output / --dir): in a Codex session only inside its checkout
// or $TMPDIR (keel's lib/write-guard.ts). Checked before anything is fetched.
program.hook('preAction', (_command, action) => {
  const o = action.opts() as Record<string, unknown>;
  for (const [key, flag] of [['out', '--out']] as const) if (typeof o[key] === 'string') guardOutput(o[key] as string, flag);
});

program.parse();
