// lib/installedPlugins.ts — every plugin Claude Code has installed on this Mac
// (<claude dir>/plugins/installed_plugins.json), for the Processes page: one row
// per plugin, with each version installed and where (a local install is one per
// project folder, so one plugin can sit at two versions in two folders).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface InstalledPlugin {
  /** e.g. keel-board */
  plugin: string;
  /** e.g. keel */
  marketplace: string;
  installs: { version: string; scope: string; projectPath: string | null; lastUpdated: string | null }[];
}

interface Entry {
  version?: unknown;
  scope?: unknown;
  projectPath?: unknown;
  lastUpdated?: unknown;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

export function installedPlugins(): InstalledPlugin[] {
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  let plugins: Record<string, Entry[]>;
  try {
    plugins = JSON.parse(readFileSync(join(claudeDir, 'plugins', 'installed_plugins.json'), 'utf8'))?.plugins ?? {};
  } catch {
    return [];
  }
  const out: InstalledPlugin[] = [];
  for (const [id, entries] of Object.entries(plugins)) {
    if (!Array.isArray(entries)) continue;
    const at = id.lastIndexOf('@');
    out.push({
      plugin: at > 0 ? id.slice(0, at) : id,
      marketplace: at > 0 ? id.slice(at + 1) : '',
      installs: entries
        .filter((e) => str(e?.version))
        .map((e) => ({ version: str(e.version)!, scope: str(e.scope) ?? '?', projectPath: str(e.projectPath), lastUpdated: str(e.lastUpdated) })),
    });
  }
  return out.sort((a, b) => a.marketplace.localeCompare(b.marketplace) || a.plugin.localeCompare(b.plugin));
}
