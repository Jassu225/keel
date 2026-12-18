/**
 * auto-nudge.ts — in Codex, the auto-mode context nudge. The rule and the note are the mod's
 * (hooks/auto/nudge.ts), so both apps nudge at the same fill with the same words;
 * `keel hook event` runs this only once a session's fill is at the threshold (it has read
 * the figure from the session's log itself, with no node), at PostToolUse and at Stop.
 *
 *   auto-nudge.ts <state.yaml> <context percent>
 *
 * Prints the note when it is due: the unit's `auto.on`, Phase 1 not in progress, the fill at or
 * past the threshold. Nothing otherwise. Whether it was already given in this session is the
 * caller's (a `<session id>.nudged` file). Anything it can't read prints nothing: a nudge is
 * help, never a gate.
 */
import { readFileSync } from 'node:fs';
// Loaded by path, not by name: they are the mod's files, outside this folder's build. Theirs
// has no `"type": "module"`, so they may load as CommonJS, with the exports under `default`.
const load = async (file: string) => {
  const m = await import(new URL(`../hooks/${file}`, import.meta.url).href);
  return m.default ?? m;
};
const { NUDGE_NOTE, nudgeDue } = await load('auto/nudge.ts');
const { parseState } = await load('statusline/workflow.ts');

const [stateFile, percent] = process.argv.slice(2);
try {
  const unit = parseState(readFileSync(stateFile, 'utf8'));
  const facts = {
    autoOn: unit?.auto.on,
    phaseOneOpen: unit?.phases.some((ph: { number: number; status: string }) => ph.number === 1 && ph.status === 'IN_PROGRESS') ?? false,
    percent: Number(percent),
    sessionId: '',
    given: false,
  };
  if (nudgeDue(facts)) console.log(NUDGE_NOTE);
} catch {
  /* nothing to say */
}
