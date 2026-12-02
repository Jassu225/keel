/**
 * Auto-mode lets a ticket's agent commit and push without a prompt: turning it
 * on lifts the `git commit` / `git push` Bash rules out of the worktree's
 * `permissions.ask` (`.claude/settings.local.json`) and records the exact strings
 * in state.yaml's `auto.lifted_ask`, so turning auto off can put them back (the
 * same shape keel-board's writer uses).
 *
 * Only the worktree's settings file is touched, never the main checkout's, and
 * only the five forms below; a rule for another command, or a narrower
 * `git push` rule (`Bash(git push --force:*)`), stays as it is.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { isMap, isScalar, parseDocument, Scalar, type YAMLMap } from 'yaml';

/** `Bash(git commit:*)`, `Bash(git commit *)`, bare `Bash(git commit)`, and the same for `git push`. */
const GIT_ASK_RULE = /^Bash\(git (?:commit|push)(?::\*| \*)?\)$/;

export function isGitAskRule(rule: unknown): rule is string {
  return typeof rule === 'string' && GIT_ASK_RULE.test(rule.trim());
}

/** `<worktree>/.claude/settings.local.json`. */
export function worktreeSettingsFile(worktree: string): string {
  return path.join(worktree, '.claude', 'settings.local.json');
}

/**
 * Removes every `git commit` / `git push` rule from `permissions.ask` in the
 * settings file and returns the exact strings removed, in file order. A missing
 * or unreadable file, or one without such rules, is nothing to lift: `[]`, file
 * untouched. Every other key stays; written through a tmp file and a rename.
 */
export function liftGitAsk(settingsFile: string): string[] {
  if (!existsSync(settingsFile)) return [];
  let raw: string;
  let json: unknown;
  try {
    raw = readFileSync(settingsFile, 'utf8');
    json = JSON.parse(raw);
  } catch {
    return [];
  }
  const permissions = (json as { permissions?: { ask?: unknown } } | null)?.permissions;
  if (!permissions || !Array.isArray(permissions.ask)) return [];
  const removed = permissions.ask.filter(isGitAskRule);
  if (removed.length === 0) return [];
  permissions.ask = permissions.ask.filter((rule) => !isGitAskRule(rule));
  // Keep the file's own indentation (2 spaces when it cannot tell).
  const indent = /^[ \t]+(?=")/m.exec(raw)?.[0] ?? '  ';
  const tmp = `${settingsFile}.keel-auto.tmp`;
  writeFileSync(tmp, `${JSON.stringify(json, null, indent)}\n`, 'utf8');
  renameSync(tmp, settingsFile);
  return removed;
}

/**
 * The state.yaml text with `removed` recorded as `auto.lifted_ask`, joined with
 * what is already recorded there (a second run lifts nothing, and must not lose
 * the first run's list). Unchanged when there is nothing to record or no `auto`
 * block. Comments and the `$schema` line stay (the `yaml` Document API).
 */
export function withLiftedAsk(raw: string, removed: string[]): string {
  if (removed.length === 0) return raw;
  const doc = parseDocument(raw);
  const auto = doc.get('auto', true);
  if (!isMap(auto)) return raw;
  const before = (doc.toJS()?.auto?.lifted_ask ?? []) as unknown[];
  const all = [...new Set([...before.filter((r): r is string => typeof r === 'string'), ...removed])];
  const items = all.map((rule) => {
    const s = new Scalar(rule);
    s.type = Scalar.QUOTE_DOUBLE;
    return s;
  });
  const hasKey = (auto as YAMLMap).items.some((p) => isScalar(p.key) && p.key.value === 'lifted_ask');
  if (hasKey) (auto as YAMLMap).set('lifted_ask', doc.createNode(items));
  else (auto as YAMLMap).items.push(doc.createPair('lifted_ask', doc.createNode(items)));
  return doc.toString({ lineWidth: 0 });
}

/** Records `removed` in each state.yaml that exists (tmp + rename). */
export function recordLiftedAsk(stateFiles: string[], removed: string[]): void {
  if (removed.length === 0) return;
  for (const file of new Set(stateFiles.map((f) => path.resolve(f)))) {
    if (!existsSync(file)) continue;
    const raw = readFileSync(file, 'utf8');
    const next = withLiftedAsk(raw, removed);
    if (next === raw) continue;
    const tmp = `${file}.keel-auto.tmp`;
    writeFileSync(tmp, next, 'utf8');
    renameSync(tmp, file);
  }
}

/**
 * Auto-mode on for a worktree: lifts its git ask rules and records them in the
 * given state files. Returns what was lifted.
 */
export function liftAskForAuto(worktree: string, stateFiles: string[]): string[] {
  const removed = liftGitAsk(worktreeSettingsFile(worktree));
  recordLiftedAsk(stateFiles, removed);
  return removed;
}
