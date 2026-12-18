/**
 * phase-guard.ts — in Codex, the rule that the plan and the implementation each get a
 * session of their own. The rule itself is the mod's (hooks/auto/session-rule.ts), so
 * both apps refuse the same things with the same words; `keel hook event` runs this when
 * a session opens the plan's or the implementation's skill, and when the unit's
 * state.yaml changed under it.
 *
 *   phase-guard.ts <session id> <state.yaml> <memory file> [plan|implement]
 *
 * The memory file holds what this session was seen to run (phases that moved in
 * state.yaml while it was open), for an agent that didn't record its `session` there.
 * Prints the reason when the skill may not be opened here, else nothing. Anything it
 * can't read allows: a guard against a mistake, never a gate.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
// Loaded by path, not by name: they are the mod's files, outside this folder's build. Theirs
// has no `"type": "module"`, so they may load as CommonJS, with the exports under `default`.
const load = async (file: string) => {
  const m = await import(new URL(`../hooks/${file}`, import.meta.url).href);
  return m.default ?? m;
};
const { observePhases, sessionRuleReason } = await load('auto/session-rule.ts');
const { parseState } = await load('statusline/workflow.ts');

const [session, stateFile, memory, kind] = process.argv.slice(2);
try {
  const unit = parseState(readFileSync(stateFile, 'utf8'));
  if (unit) {
    let before: unknown;
    try {
      before = JSON.parse(readFileSync(memory, 'utf8'));
    } catch {
      // The session's first look at the unit: its baseline.
    }
    const now = observePhases(before, unit, Date.now());
    mkdirSync(dirname(memory), { recursive: true });
    writeFileSync(memory, JSON.stringify(now));
    const reason = kind ? sessionRuleReason(unit, session, kind, now) : null;
    if (reason) console.log(reason);
  }
} catch {
  // Unreadable: allowed.
}
