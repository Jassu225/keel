import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { SCRIPTS_DIR } from './env.js';
import type { SlackThread } from './workflow-types.js';

/**
 * The folder the user ran the script in (the keel wrappers cd into scripts/ and
 * export it as KEEL_ORIGINAL_DIR): keel root finds the plugin installed for that
 * project, and the plugin's source guard judges that project, not keel's folder.
 */
function callerDir(): string {
  const dir = process.env.KEEL_ORIGINAL_DIR;
  return dir && existsSync(dir) ? dir : process.cwd();
}

/** The keel-slack plugin's `slack` wrapper, or null when keel-slack is not installed. */
export function slackBin(keelRoot: string = path.join(SCRIPTS_DIR, 'keel-root')): string | null {
  try {
    // --live: never `claude plugin list`, so a missing keel-slack costs nothing.
    const root = execFileSync(keelRoot, ['keel-slack', '--live'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], cwd: callerDir(), timeout: 10_000 }).trim();
    const bin = path.join(root, 'scripts', 'slack');
    return root && existsSync(bin) ? bin : null;
  } catch {
    return null;
  }
}

/** `#name` of a Slack channel through keel-slack's `slack channel info`; '' without keel-slack or on any failure. */
function channelName(channelId: string, bin: string | null): string {
  if (!bin) return '';
  try {
    const out = execFileSync(bin, ['channel', 'info', channelId, '--json'], { cwd: callerDir(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 });
    const name = (JSON.parse(out) as { name?: unknown }).name;
    return typeof name === 'string' && name ? `#${name}` : '';
  } catch {
    return '';
  }
}

/**
 * Parse a Slack message URL into channel/timestamp components. The channel's
 * name is best-effort, asked of the keel-slack plugin's `slack` command when
 * it is installed (keel itself has no Slack code).
 */
export async function parseSlackMessageUrl(url: string, bin: string | null = slackBin()): Promise<SlackThread> {
  const match = url.match(/slack\.com\/archives\/([A-Z0-9]+)\/p(\d+)/i);
  if (!match) {
    throw new Error('Invalid Slack message URL. Expected format: https://{workspace}.slack.com/archives/{channel}/p{timestamp}');
  }
  const channel_id = match[1];
  const rawTs = match[2];
  // Insert dot before last 6 digits: 1234567890123456 -> 1234567890.123456
  const ts = rawTs.slice(0, -6) + '.' + rawTs.slice(-6);
  return { channel_id, channel_name: channelName(channel_id, bin), ts, url };
}
