#!/usr/bin/env node
// auto-cli.ts — turn auto-mode on or off in one unit's state.yaml (lib/auto-state.ts).
//
//   auto-cli.js --path <state.yaml> --unit <id> --by <who> on|off
//
// Run by the board's server for its switch on this device's card (the web side has no
// `yaml` package); the daemon's `auto` command calls the same writer in process.
// Exit 0 written or already so (one line says which), 1 refused or failed.
import { autoMessage, cleanBy, statePathProblem, writeAuto } from './lib/auto-state.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function fail(msg: string): never {
  console.error(`auto: ${msg}`);
  process.exit(1);
}

const word = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && !['--path', '--unit', '--by'].includes(all[i - 1] ?? ''))[0];
const path = arg('--path');
const unit = arg('--unit');
if (word !== 'on' && word !== 'off') fail('usage: auto-cli.js --path <state.yaml> --unit <id> --by <who> on|off');
if (!unit || !/^[A-Za-z0-9._-]+$/.test(unit)) fail('--unit must be a ticket or unit id');
const bad = statePathProblem(path, unit);
if (bad) fail(bad);
const by = cleanBy(arg('--by'));
if (!by) fail('--by is required');
try {
  const r = writeAuto(path!, { on: word === 'on', by });
  console.log(autoMessage(unit, word === 'on', r));
} catch (e) {
  fail((e as Error).message);
}
