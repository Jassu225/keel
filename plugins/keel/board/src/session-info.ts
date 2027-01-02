// session-info.ts — `keel board session [<unit>] [--json]`: which Claude Code
// process is working a unit's worktree right now, as the daemon recorded it.
//
//   keel board session KAR-123 [--project <id|name>] --json
//     { uid, projectId, unitId, worktreeDir, workflowDir, activeSession, liveSessions,
//       deviceId, device, local }
//     The card is `<project>~<unit>`: the project from --project, else the
//     current folder's (<dataDir>/tracked.json), else the only one this Mac
//     follows (docs/ks-flow-multi-project-spec.md D6).
//     activeSession: { pid, sessionId, cwd, procStart, startedAt, tmuxPane, name } | null
//     codexSessions: the Codex ones, in the same shape; activeSession and the exit code are Claude Code's only
//     agentSessions: the later apps' (Grok Build), each with its `app`
//     deviceId/device: the card's owner device (id, name); local: it is this one
//   keel board session            every unit with a live session (every project), one per line
//
// A card on another device: its pid and tmux pane are that device's, so the
// plain output says "on <name>" and the exit is 1, as for no live session
// here (--json still prints the record, local: false).
//
// Exit: 0 found on this device; 1 unknown unit, no live session for it, or it
// is on another device; 2 usage, or the store or daemon can't answer. The record trails reality by up to one daemon
// tick (15 s): a caller about to signal the pid re-checks it against `ps` first.
import { dirname } from 'node:path';
import { dataDir, loadConfig } from './lib/config.js';
import { createProvider } from './lib/db/index.js';
import { appName } from './lib/db/types.js';
import type { DeviceDoc, WorkUnitDoc } from './lib/db/types.js';
import { deviceId } from './lib/device.js';
import { deviceName } from './lib/card-owner.js';
import { ANY_PROJECT, gitCommonDirOf, projectForCli, readTracked, resolveProjectArg, safeCardUid, trackedProjects } from './lib/projects.js';

function fail(code: number, msg: string): never {
  console.error(`keel board session: ${msg}`);
  process.exit(code);
}

// <dataDir>/.env first: a KEEL_DEVICE_ID pinned there must name this device.
loadConfig();
const SELF = deviceId(dataDir());
let devices = new Map<string, DeviceDoc>();

function summary(u: WorkUnitDoc) {
  const owner = u.deviceId ?? null;
  return {
    uid: u.uid ?? null,
    projectId: u.projectId ?? null,
    unitId: u.unitId,
    worktreeDir: u.worktreeDir,
    workflowDir: dirname(u.stateYamlPath),
    activeSession: u.activeSession ?? null,
    liveSessions: u.liveSessions ?? [],
    codexSessions: u.codexSessions ?? [],
    agentSessions: u.agentSessions ?? [],
    deviceId: owner,
    device: owner ? deviceName(devices.get(owner), owner) : null,
    // A card with no owner yet (before the device backfill) is this device's.
    local: !owner || owner === SELF,
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const pi = argv.indexOf('--project');
  const projectArg = pi >= 0 ? argv[pi + 1] : undefined;
  const unitId = argv.find((a, i) => !a.startsWith('-') && !(pi >= 0 && i === pi + 1));

  let units: WorkUnitDoc[];
  const provider = createProvider(loadConfig());
  // With a unit: the card `<project>~<unit>` (refused when no project can be chosen).
  let wantUid: string | null = null;
  if (unitId) {
    const tracked = readTracked(dataDir());
    let rows: { id: string; name: string }[] = [];
    if (projectArg && !resolveProjectArg(projectArg, trackedProjects(tracked))) {
      rows = (await provider.devices().getProjects().catch(() => [])).map((r) => ({ id: r.uid, name: r.name }));
    }
    const p = projectForCli({ arg: projectArg, cwdCommonDir: gitCommonDirOf(process.cwd()), tracked, rows });
    if ('error' in p) fail(2, p.error);
    wantUid = safeCardUid(p.id, unitId);
    if (!wantUid) fail(2, `not a unit id: ${JSON.stringify(unitId)}`);
  }
  try {
    const [list, devs] = await Promise.all([
      provider.source().getWorkUnits(ANY_PROJECT),
      provider.devices().getDevices().catch(() => [] as DeviceDoc[]),
    ]);
    units = list;
    devices = new Map(devs.map((d) => [d.deviceId, d]));
  } catch (e) {
    fail(2, `can't read the store (${(e as Error).message}) — is the daemon running? \`keel board start\``);
  }
  // A daemon built before live-session tracking never writes the field.
  if (units.length && units.every((u) => u.liveSessions === undefined)) {
    fail(2, 'the running daemon predates live-session tracking — run `keel board start` to rebuild it');
  }

  if (!unitId) {
    // This device's live sessions only: another device's pid means nothing here.
    const live = units.filter((u) => u.activeSession).map(summary).filter((u) => u.local);
    if (json) console.log(JSON.stringify(live, null, 2));
    else
      for (const u of live)
        console.log(`${u.unitId}\tpid ${u.activeSession!.pid}\t${u.activeSession!.tmuxPane ?? '-'}\t${u.worktreeDir}`);
    process.exit(0);
  }

  const unit = units.find((u) => (u.uid ?? '').toLowerCase() === wantUid!.toLowerCase());
  if (!unit) fail(1, `no unit ${unitId} on the board (card ${wantUid})`);
  const out = summary(unit);
  if (json) console.log(JSON.stringify(out, null, 2));
  else if (!out.local) console.log(`${out.unitId}: on ${out.device}`);
  else if (out.activeSession)
    console.log(
      `${out.unitId}: pid ${out.activeSession.pid}, session ${out.activeSession.sessionId}, ` +
        `tmux ${out.activeSession.tmuxPane ?? '-'}, in ${out.activeSession.cwd}`,
    );
  else if (out.codexSessions.length)
    console.log(`${out.unitId}: Codex, pid ${out.codexSessions[0].pid}, session ${out.codexSessions[0].sessionId}, in ${out.codexSessions[0].cwd}`);
  else if (out.agentSessions.length)
    console.log(`${out.unitId}: ${appName(out.agentSessions[0].app)}, pid ${out.agentSessions[0].pid}, session ${out.agentSessions[0].sessionId}, in ${out.agentSessions[0].cwd}`);
  else console.log(`${out.unitId}: no live session`);
  process.exit(out.local && out.activeSession ? 0 : 1);
}

main().catch((e) => fail(2, (e as Error).message));
