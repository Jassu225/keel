// lib/claude-account.ts — which Claude account this Mac's Claude Code is signed in to,
// as a short hash, so `keel-board peers` can tell whether Remote Control reaches a
// session on another Mac: it carries messages only between one account's own sessions.
//
// Read from Claude Code's own `.claude.json` (`oauthAccount.accountUuid`), in
// `$CLAUDE_CONFIG_DIR` when set, else the home folder. Only a hash of the id leaves
// this Mac: no name, no email, no organization. Null when signed in some other way
// (an API key) or not at all.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function claudeConfigFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, '.claude.json') : join(homedir(), '.claude.json');
}

/** The account id's hash: the same on every Mac signed in to that account. */
export function accountHash(accountUuid: string): string {
  return createHash('sha256').update(`keel-claude-account:${accountUuid}`).digest('hex').slice(0, 16);
}

/** The hash from a `.claude.json` text; null when it names no account. */
export function accountFromConfig(text: string): string | null {
  try {
    const id = (JSON.parse(text) as { oauthAccount?: { accountUuid?: unknown } })?.oauthAccount?.accountUuid;
    return typeof id === 'string' && id ? accountHash(id) : null;
  } catch {
    return null;
  }
}

// The file is large and rewritten often: read it again only when it changed.
let cached: { file: string; stamp: string; account: string | null } | null = null;

/** This Mac's Claude account hash, or null (no file, no account, unreadable). */
export function readClaudeAccount(file: string = claudeConfigFile()): string | null {
  try {
    const st = statSync(file);
    const stamp = `${st.mtimeMs}:${st.size}`;
    if (cached?.file === file && cached.stamp === stamp) return cached.account;
    const account = accountFromConfig(readFileSync(file, 'utf8'));
    cached = { file, stamp, account };
    return account;
  } catch {
    return null;
  }
}
