// lib/auto-notice.ts — the notice a device command posts when it turns auto-mode on here.
// Turning it on lifts the worktree's git commit / push ask rules (lib/auto-state.ts), and a
// command from another session or device must never do that silently: the daemon shows this
// as a macOS notice and writes the log line.

export interface AutoNoticeInput {
  /** The ticket or unit. */
  unit: string;
  /** Who asked (the command's `from.by`, already cleaned by askedBy). */
  by: string;
  /** How many ask rules were lifted; null when not known. */
  lifted: number | null;
}

export interface AutoNotice {
  title: string;
  subtitle: string;
  body: string;
  /** One line for the daemon log. */
  log: string;
}

export function autoNotice(n: AutoNoticeInput): AutoNotice {
  const what =
    n.lifted === null
      ? 'commit/push prompts lifted if the worktree had them'
      : n.lifted > 0
        ? `git commit/push prompts lifted in this worktree (${n.lifted} rule${n.lifted === 1 ? '' : 's'})`
        : 'no git commit/push prompts to lift in this worktree';
  const body = `Turned on from ${n.by} — ${what}`;
  return { title: `Auto-mode on: ${n.unit}`, subtitle: 'keel-board', body, log: `auto-mode on for ${n.unit} from ${n.by}: ${what}` };
}
