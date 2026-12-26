// The remove command's placeholders ({{path}}, {{identifier}}, {{title}}).
//
// The command is run through `eval`, so the VALUES (a ticket title is typed by
// anyone with Linear access) must never be pasted into it: each placeholder is
// replaced by a quoted reference to the environment variable /api/run-command
// sets for it (KEEL_WORKTREE, KEEL_IDENTIFIER, KEEL_TITLE), and the shell expands it
// as one word of plain text. A command written with a placeholder keeps working
// whether the placeholder is bare (`rm -rf {{path}}`), in double quotes
// (`"{{path}}/x"`) or in single quotes (`'{{path}}'`, where the quote is closed
// around the reference).

export const PLACEHOLDER_VARS: Record<string, string> = {
  '{{path}}': 'KEEL_WORKTREE',
  '{{identifier}}': 'KEEL_IDENTIFIER',
  '{{title}}': 'KEEL_TITLE',
};

type Quote = 'none' | 'single' | 'double';

export function substitutePlaceholders(command: string): string {
  let out = '';
  let quote: Quote = 'none';
  let i = 0;
  while (i < command.length) {
    const ch = command[i];
    // A backslash outside single quotes takes the next character literally.
    if (ch === '\\' && quote !== 'single' && i + 1 < command.length) {
      out += ch + command[i + 1];
      i += 2;
      continue;
    }
    if (ch === '{' && command[i + 1] === '{') {
      const hit = Object.keys(PLACEHOLDER_VARS).find((p) => command.startsWith(p, i));
      if (hit) {
        const v = PLACEHOLDER_VARS[hit];
        if (quote === 'none') out += `"\${${v}}"`;
        else if (quote === 'double') out += `\${${v}}`;
        else out += `'"\${${v}}"'`; // leave the single quotes around it
        i += hit.length;
        continue;
      }
    }
    if (ch === "'" && quote !== 'double') quote = quote === 'single' ? 'none' : 'single';
    else if (ch === '"' && quote !== 'single') quote = quote === 'double' ? 'none' : 'double';
    out += ch;
    i += 1;
  }
  return out;
}

/** What Remove runs when the project's command on this device is empty: the keel plugin's `keel worktree remove` (on PATH through the Keel shim). */
export const DEFAULT_REMOVE_COMMAND = 'keel worktree remove -D {{path}}';

/**
 * keel's old name for the removal command, `remove_worktree` (before keel 2.14.0), runs as
 * `keel worktree remove`: the old name left PATH. Wherever it stands as a command (at the
 * start, or after `&&`, `||`, `;`, `|`, `(` or a new line), so a saved
 * `cd ~/proj && remove_worktree -D {{path}}` keeps working. Nothing else changes: the rest
 * of the command is the user's and stays as written. The saved settings are this device's
 * file, so the rewrite happens when the command is read, every time.
 */
export function normalizeRemoveCommand(command: string): string {
  return command.replace(/(^|&&|\|\||[;|(\n])(\s*)remove_worktree(?=\s|$|[;&|)])/g, '$1$2keel worktree remove');
}
