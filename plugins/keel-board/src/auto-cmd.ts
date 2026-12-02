#!/usr/bin/env node
// auto-cmd.ts — `keel-board auto on|off|status [--unit <id>] [--json]`: auto-mode of a unit
// from a terminal or the agent's own session (docs/auto-mode-plan.md).
//
//   keel-board auto on|off [--unit <id>] [--json]
//     Writes `auto: { on, since, by: you }` into the unit's live state.yaml (the worktree
//     copy), through lib/auto-state.ts; turning it on also takes the `git commit` /
//     `git push` ask rules out of that worktree's .claude/settings.local.json (kept in
//     `auto.lifted_ask`), turning it off puts them back. The agent cannot edit that file
//     itself, so /keel:auto calls this.
//   keel-board auto status [--unit <id>] [--json]
//     on or off, since when, by whom.
//   Without --unit: the unit whose worktree is the current folder's git root. With
//   --unit: that unit's live copy, in this worktree or another worktree of the project.
//   --json: { unit, path, on, since, by, changed, lifted: [...], restored: [...], settings }
//
// Exit: 0 done / answered; 1 no such unit (or no live state.yaml for it); 2 usage or an error.
import { toplevel, listWorktrees } from './lib/worktree.js';
import { autoMessage, readAuto, writeAuto } from './lib/auto-state.js';
import { findLiveState } from './lib/auto-find.js';

function fail(code: number, msg: string): never {
  console.error(`keel-board auto: ${msg}`);
  process.exit(code);
}

const argv = process.argv.slice(2);
const json = argv.includes('--json');
const ui = argv.indexOf('--unit');
const unit = ui >= 0 ? argv[ui + 1] : undefined;
if (ui >= 0 && (!unit || unit.startsWith('-'))) fail(2, '--unit needs a ticket or unit id');
if (unit && !/^[A-Za-z0-9._-]+$/.test(unit)) fail(2, '--unit must be a ticket or unit id');
const word = argv.filter((a, i) => !a.startsWith('--') && !(ui >= 0 && i === ui + 1))[0];
if (word !== 'on' && word !== 'off' && word !== 'status') fail(2, 'usage: keel-board auto on|off|status [--unit <id>] [--json]');

const here = toplevel(process.cwd());
if (!here) fail(2, 'run it inside a git checkout of the project');
// This worktree first, then the project's other worktrees (a unit named from the main checkout lives in its own).
const found = findLiveState([here, ...listWorktrees(here).map((w) => w.path)], here, unit);
if (!found.ok) fail(1, found.error);

try {
  if (word === 'status') {
    const a = readAuto(found.path);
    if (json) console.log(JSON.stringify({ unit: found.identifier, path: found.path, on: a.on, since: a.since || null, by: a.by || null, lifted: a.lifted_ask ?? [] }));
    else console.log(`${found.identifier}: auto-mode ${a.on ? 'on' : 'off'}${a.since ? ` since ${a.since}` : ''}${a.by ? ` (by ${a.by})` : ''}`);
    process.exit(0);
  }
  const r = writeAuto(found.path, { on: word === 'on', by: 'you' });
  if (json) {
    console.log(
      JSON.stringify({ unit: found.identifier, path: found.path, on: r.auto.on, since: r.auto.since || null, by: r.auto.by || null, changed: r.changed, lifted: r.settings.lifted, restored: r.settings.restored, settings: r.settings.path || null }),
    );
  } else console.log(autoMessage(found.identifier, word === 'on', r));
} catch (e) {
  fail(2, (e as Error).message);
}
