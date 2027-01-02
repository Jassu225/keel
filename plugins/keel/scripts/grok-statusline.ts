/**
 * grok-statusline.ts — the two lines of Keel's status line in Grok Build: the session's name, the model, the context
 * and the branch; then the unit, AUTO and its phase. The same figures as in Codex (codex-statusline.ts), without the
 * usage limits, which Grok doesn't send. Run by `grok-statusline`, with Grok's JSON on stdin (its guide, page 25).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pluginDir } from './lib/keel-home.mjs';

// The mod's file, by path: see phase-guard.ts.
const workflow = await import(new URL('../hooks/statusline/workflow.ts', import.meta.url).href);
const { parseState, progress } = workflow.default ?? workflow;

type Input = {
  session_id?: string;
  session_name?: string;
  model?: { display_name?: string };
  effort?: { level?: string };
  workspace?: { branch?: string };
  context_window?: { context_window_size?: number; context_tokens?: number; used_percentage?: number };
};
type Unit = { identifier: string | null; url: string; auto: { on: boolean } } & Record<string, unknown>;

/** Names come from files and branches: nothing in them may reach the terminal as an escape. */
const plain = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
const color = (n: number, s: string) => `\u001b[38;5;${n}m${plain(s)}\u001b[0m`;
const MUTED = 245, GREEN = 114, YELLOW = 220, BLUE = 39, PINK = 183, TEAL = 36, PURPLE = 141;
const k = (n: number) => `${Math.floor(n / 1000)}k`;

export function render(input: Input, unit: Unit | null, name: string | null): string {
  const { context_window_size: size, context_tokens: used, used_percentage: pct } = input.context_window ?? {};
  const full = pct ?? (size && used !== undefined ? Math.round((used * 100) / size) : undefined);
  const first = [
    name || input.session_name ? color(BLUE, `@${name || input.session_name}`) : null,
    input.model?.display_name ? plain([input.model.display_name, input.effort?.level].filter(Boolean).join(' ')) : null,
    full === undefined ? null : color(PINK, size && used !== undefined ? `${k(used)}/${k(size)} (${full}%)` : `${full}% context`),
    input.workspace?.branch ? color(TEAL, input.workspace.branch) : null,
  ].filter(Boolean).join(color(MUTED, ' | '));
  if (!unit) return first;
  const { active, next, isSessionBoundary } = progress(unit);
  const now = active ?? next, id = color(PURPLE, unit.identifier ?? 'PROJECT');
  const second = [
    /^https?:\/\//.test(unit.url) ? `\u001b]8;;${plain(unit.url)}\u001b\\${id}\u001b]8;;\u001b\\` : id,
    unit.auto.on ? color(BLUE, 'AUTO') : null,
    now ? plain(`${now.label} phase`) : null,
    active ? color(YELLOW, active.status === 'REVISITING' ? 'REVISITING' : 'IN PROGRESS')
      : next ? color(MUTED, isSessionBoundary ? 'NEXT · NEW SESSION' : 'UP NEXT')
        : color(GREEN, 'DONE'),
  ].filter(Boolean).join('  ');
  return [first, second].filter(Boolean).join('\n');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const input = JSON.parse(readFileSync(0, 'utf8')) as Input;
  const attempt = <T>(f: () => T): T | null => { try { return f(); } catch { return null; } };
  // Keel's own name for the session, which the peers list shows; Grok's is the conversation's title.
  const name = /^[\w-]+$/.test(input.session_id ?? '')
    ? attempt(() => JSON.parse(readFileSync(join(pluginDir('keel', 'data'), 'grok-sessions', `${input.session_id}.live.json`), 'utf8')).name as string) : null;
  const file = attempt(() => execFileSync(fileURLToPath(new URL('workflow-unit', import.meta.url)), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\t')[0]);
  const drawn = render(input, file ? attempt(() => parseState(readFileSync(file, 'utf8'))) : null, name);
  if (drawn) console.log(drawn);
}
