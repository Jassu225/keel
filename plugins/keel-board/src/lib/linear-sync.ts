// Live Linear fields for the board's tickets.
//
// A card's title, status, priority, estimate and URL come from its state.yaml —
// a snapshot taken when the ticket was started, which goes stale as the ticket
// moves in Linear. The daemon's `linear` job reads the current values for every
// ticket on the board in ONE call (`linear issue batch-get`, one GraphQL query
// per team) and lays them over the state.yaml values.
//
// Goes through the keel-linear plugin's `linear` CLI rather than the Linear API, as every
// Linear call in this repo does: it owns the API key (plugins/keel/scripts/.env).

import { execFile } from 'node:child_process';
import { dirname } from 'node:path';
import { resolveBinary } from './archive-core.js';
import { childEnv } from './child-env.js';

/** What Linear says about one issue, as the card shows it. */
export interface LinearFacts {
  title: string;
  url: string;
  priority: { value: number; name: string };
  estimate: number | null;
  status: { name: string; type: string; color: string } | null;
  /** When the daemon read these from Linear. */
  syncedAt: string;
}

interface IssueFactsJson {
  identifier: string;
  title: string;
  url: string;
  priority: number;
  priorityLabel: string;
  estimate: number | null;
  state: { name: string; type: string; color: string } | null;
}

let linearBin: string | null | undefined;

/**
 * Current Linear fields for `identifiers`, keyed by identifier. Throws when the
 * CLI is missing or the call fails, so the caller keeps its last good values.
 */
/** `cwd`: the project's checkout the CLI runs in (its profile names the `linear` source, so the CLI's source guard lets it through). */
export async function fetchLinearFacts(identifiers: string[], opts: { cwd?: string } = {}): Promise<Map<string, LinearFacts>> {
  const out = new Map<string, LinearFacts>();
  if (identifiers.length === 0) return out;
  // Resolved through the login shell once (launchd's PATH lacks it); retried
  // after a miss so installing keel later needs no daemon restart.
  if (!linearBin) linearBin = resolveBinary('linear');
  if (!linearBin) throw new Error('linear CLI not found (the keel-linear plugin puts it on PATH)');

  // The wrapper runs `npx tsx`: give it the daemon's own node on PATH.
  // LINEAR_API_KEY stays when this process has it: the `linear` CLI (Keel's own, not an agent) reads
  // the Keychain and Keel's config files itself but not keel-board's own .env, so a key kept only
  // there (loaded into process.env, hence dropped by childEnv) would otherwise leave the ribbon blank.
  const env = {
    ...childEnv(),
    ...(process.env.LINEAR_API_KEY ? { LINEAR_API_KEY: process.env.LINEAR_API_KEY } : {}),
    PATH: `${dirname(process.execPath)}:${process.env.PATH ?? '/usr/bin:/bin'}`,
  };
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      linearBin!,
      ['issue', 'batch-get', ...identifiers, '--json'],
      { env, timeout: 90_000, maxBuffer: 8 * 1024 * 1024, ...(opts.cwd ? { cwd: opts.cwd } : {}) },
      (err, so, se) => (err ? reject(new Error(`${err.message}${se ? ` — ${se.trim().slice(0, 300)}` : ''}`)) : resolve(so)),
    );
  });

  const parsed = JSON.parse(stdout) as { issues: IssueFactsJson[] };
  const syncedAt = new Date().toISOString();
  for (const i of parsed.issues ?? []) {
    out.set(i.identifier, {
      title: i.title,
      url: i.url,
      priority: { value: i.priority, name: i.priorityLabel },
      estimate: i.estimate ?? null,
      status: i.state ? { name: i.state.name, type: i.state.type, color: i.state.color } : null,
      syncedAt,
    });
  }
  return out;
}
