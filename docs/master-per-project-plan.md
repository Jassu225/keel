# One master per project

Owner's decisions (Inbox thread "Master per project", 2026-12-01):

- **Every project can have its own master** session. Each project picks its
  master's device, and any device on the board can be picked. At most one
  device runs a project's master.
- **Briefing** runs for a project when Briefing is on and the project's profile
  names at least one source. Each run reads only the sources it has a step
  for, which today is Slack only. So KarmaSuite gets Briefing, and agent-works
  (no sources) gets a master without Briefing. Log-in and log-off stay stashed.
- **A master starts sessions only when you ask it** ("start KAR-123", "do X in
  agent-works"). It may split one job into several sessions without asking
  again.
- **It may start them on any Mac on the board**: the Mac you name, else its own.
- **Stop master** keeps a project's master stopped: no restarts, no scheduled
  runs. When it is started again, it does **one** Briefing run if any scheduled
  run was missed while it was stopped.
- **Check for updates** in the board's toolbar runs the release check now. When
  a release is out, an **Update now** button runs `keel-board update` on this
  Mac, with its output in a log panel.
- **All of it ships in one release.**

(Q1 and Q5 were read back for a yes in the thread. This plan follows the
read-back.)

Release: keel-board 0.15.0, keel-master 0.4.0 and keel 2.1.0 (the launchers).
The store's data format goes from 3 to 4, because a master now belongs to a
project. An older device goes read-only until it updates.

## Store

1. **`meta/settings.masters`: `{ [projectId]: { deviceId, stopped, stoppedAt } }`.**
   - A project with no entry, or `deviceId: null`, has no master.
   - The first 0.15 daemon to start fills in KarmaSuite's entry from today's
     `masterDeviceId` and `masterProjectId`, and only when `masters` is absent.
   - `masterDeviceId` and `masterProjectId` stay as they are and are no longer
     read. While a device still runs 0.14, its daemon keeps supervising only its
     own master, as it does today, so there are never two KarmaSuite masters.
2. **`devices/{id}.masters: { [projectId]: DeviceMasterStatus }`** replaces
   `devices/{id}.master`. Each device publishes one status per project whose
   master it runs.
3. **`masterRequests` docs gain `projectId`.** A doc without one is for the
   project in the old `masterProjectId`, since only a 0.14 board can write one.
   Stop and Start are not requests: the board writes `masters[id].stopped` and
   the master device's daemon acts on the change.
4. **`SCHEMA_VERSION` 3 → 4.**

## Local files and the launcher

5. **`<dataDir>/master/<projectId>/`** holds each project's own files:
   session.json, heartbeat, requests, daemon-state, notices, launch.log and
   handoffs.
   - Handoffs move out of the project's `workflow/` folder, because agent-works
     doesn't gitignore it.
   - No move code: the README gives the one `cp` command that brings
     KarmaSuite's old handoffs over. A new master with no handoff starts clean.
6. **`claude-keel-master --project <id>`**:
   - It runs in that project's checkout (`keel-project root <id>`).
   - Its tmux session and peer name are `<project name>-master`, e.g.
     `karmasuite-master` and `agent-works-master`.
   - It has one viewer per project.
   - Without `--project`, it uses the project of the folder it is run in.
   - `claude-keel-restart --master` takes `--project` too.
7. **Today's master** (tmux `keel-master`) is left running after the update. Its
   daemon no longer watches it, the same as after a master-device switch, and
   you close it yourself. The new `karmasuite-master` starts in its place.

## Daemon

8. **Every job runs once per project whose master is on this device**: the
   schedule, the supervisor, status publishing and the masterRequests taken.
9. **A master starts only when you press Start** (owner, after the first test
   run). Every new entry is stopped: the fill-in from the old fields, a device
   picked for a project, and a master moved to another device. Nothing
   restarts it either (owner): a master gone (crash, exit, reboot, failed
   start) is marked stopped by its device's daemon and stays down until Start.
   A stuck master is only reported; Restart is the board's.
   agent-works' master exists for delegation.
10. **The schedule writes a Briefing request only where Briefing applies** (on,
    and at least one source).
    - While a master is stopped, missed slots are counted, not written.
    - On Start, one Briefing request is written if one or more slots were
      missed, and then the clock resumes.
11. **Stop**: the board writes `stopped: true` first, so nothing restarts the
    master. Then the master device's daemon writes a `stop` request file.
    - The mod submits `/keel-master:stop` when idle. The skill writes a handoff
      and runs `claude-keel-restart --master --project <id> --stop --handoff
      <file>`, which records the handoff and ends the session without starting
      a new one.
    - If it is still running 3 minutes later, the daemon ends it (kills its
      tmux pane).
12. **Desk notices** (hot or overdue items) are sent only by the daemon of the
    project's master device (owner, confirmed after the build started). The
    notices file is per project.
    - A project with no master gets no Desk notices.
    - An item with no project gets none either.

## keel-master plugin

13. **New skill `delegate`**: when you ask the master for work, it:
    - plans the work, then splits it into sessions when it splits cleanly;
    - starts a ticket with `keel-start-ticket KAR-123` on its own Mac, or
      `keel-board device-run <mac> start-ticket KAR-123` on another;
    - starts other work with `keel-start "<words>"` on its own Mac. On another
      Mac it uses `device-run <mac> new-session <checkout>` and then messages
      the task to that session (the message board carries no free text, by
      design);
    - finds its sessions with `keel-board peers`, talks to them by message, and
      follows their cards;
    - reports to you through the Inbox when a session needs a decision, gets
      stuck or finishes.

    It never restarts or replaces a session you didn't ask it to, and it never
    starts a session without being asked.
14. **New skill `stop`**: writes a handoff, then exits.
15. **`instructions.md` and `start`** become project-neutral:
    - which project the master is in comes from `KEEL_MASTER_PROJECT`;
    - Briefing steps apply only when the board says Briefing applies to the
      project;
    - nothing about KarmaSuite.
16. **`briefing`** is unchanged, apart from reading the project's sources from
    `scripts/project-context` (Slack today).

## Board

17. **Settings → Masters** (a new section, which replaces "Master device" and
    "Master project" in Devices). It has one row per project:
    - the project's master device (None, Mac A, Mac B…);
    - its status (live, busy, starting, stopped, down);
    - a **Stop** or **Start** switch.

    It writes `meta/settings.masters`. The stale lines about "Briefing page" and
    "Daily log" go.
18. **Desk's master card** shows the selected project's master, with Brief me
    (only where Briefing applies), Restart and the **Stop / Start** switch. A
    project with no master shows "No master — pick a device in Settings →
    Masters".
19. **Toolbar: Check for updates**:
    - `POST /api/update/check` runs `keel-setup update --check` and shows the
      result in a small popover: up to date, or which plugins have a new
      version.
    - **Update now** runs `keel-board update` in a bottom-right log panel, like
      backups.
    - The board restarts at the end, so the panel says "Board restarting…" and
      the page reloads itself when the board answers again.
20. **Activity Log** master events gain the project (filtered to the selected
    one).

## Docs and tests

21. **Docs:**
    - `docs/briefing.md` ("The master", Daemon);
    - the keel-master README (with the handoff `cp`);
    - the keel-board README (Settings, the toolbar);
    - the `CLAUDE.md` keel-master line;
    - `keel/scripts/README.md` (the launchers).
22. **Tests:**
    - `decideSupervision`/`decideSchedule` per project, covering stopped, the
      missed-while-stopped catch-up and "Briefing applies";
    - the `masters` fill-in from the old fields;
    - masterRequests with and without a project;
    - the launcher's `--dry-run` per project;
    - the update-check route's parsing.

## Contract between the parts (for the builders)

**Store (`src/lib/db/types.ts`; web twin `web/lib/types.ts`):**

```ts
interface MasterSetting { deviceId: string | null; stopped: boolean; stoppedAt: string | null }
SettingsDoc.masters?: Record<string /* projectId */, MasterSetting> | null
DeviceDoc.masters?: Record<string /* projectId */, DeviceMasterStatus> | null   // replaces DeviceDoc.master (left as is for old boards, no longer written)
MasterRequestDoc.projectId?: string | null   // absent = settings.masterProjectId's project
MasterEventDoc.projectId?: string | null     // the project whose master it was
```

- `SCHEMA_VERSION` = 4 (`src/lib/versioning.ts` and `web/lib/outbox.ts`).
- Fill-in, by the daemon, once: when `meta/settings.masters` is absent and
  `masterDeviceId` is set, it writes
  `masters = { [masterProjectId ?? <effective master project>]: { deviceId: masterDeviceId, stopped: false, stoppedAt: null } }`.
  It is a merge write and never overwrites an existing `masters`.
- "Briefing applies to project P" = Briefing `enabled` and `projects/P.sources`
  is a non-empty array.

**Local files (per project):** `<dataDir>/master/<projectId>/`, the same names
as today's `<dataDir>/master/`:
- `session.json`, `heartbeat.json`, `requests/`, `done/`, `daemon-state.json`,
  `notices.json`, `launch.log`, `start-request.json`, `viewer.pid`, `mod.log`;
- plus `handoffs/`.

`daemon-state.json` gains `missedWhileStopped: boolean`.

The old `<dataDir>/master/*` files are no longer read or written.

**Env the launcher exports to the master session:**
- `KEEL_MASTER_DIR` = `<dataDir>/master/<projectId>`
- `KEEL_MASTER_HANDOFFS` = `$KEEL_MASTER_DIR/handoffs`
- `KEEL_MASTER_PROJECT` = `<projectId>`
- `KEEL_MASTER_PROJECT_NAME` = `<name>`

**Launchers (plugins/keel/scripts):**
- `claude-keel-master --project <id> [--detached] [--pane <p>] [--no-viewer] [--dry-run]`.
  - Without `--project`, the project is the cwd's (`keel-project id`).
  - It resolves the root and name from `~/.config/keel/projects.json`: the
    first existing root.
  - The tmux session and the `--name` / `--remote-control` name are both
    `<name>-master`.
- `claude-keel-restart --master --project <id> [--force] [--handoff <f>] [--stop]`.
  - `--stop` records the handoff in session.json, ends the session and starts
    nothing.
  - Without `--project` inside a master session, it uses `$KEEL_MASTER_PROJECT`.
- `keel-master-view <masterDir>` attaches to `<name>-master`. The tmux session
  name is passed as a second argument.

**Request files** (written by the daemon or the board, read by the mod):
- triggers `schedule`, `button`, `restart`, `catchup` and `stop`;
- `catchup` prompt: `/keel-master:briefing catchup`;
- `stop` prompt: `/keel-master:stop requested from the board`.

**Daemon commands:**
- start: `claude-keel-master --project <id> --detached`
- the stop fallback, 3 min after the stop request was written while the
  session still lives: `tmux kill-pane -t <session.tmuxPane>`, then `SIGTERM`
  to the pid.

**Board routes:**
- `POST /api/briefing/request` takes `{ trigger, projectId }`.
- `POST /api/settings` takes the actions
  `{ action: 'masterDevice', projectId, deviceId | null }` and
  `{ action: 'masterStop', projectId, stopped: boolean }`. These replace
  `master` and `masterProject`.
- `GET /api/update/check` → `{ ok, upToDate, plugins: [{ name, installed, latest }], raw }`.
  - It runs `keel-setup update --check`.
- `POST /api/update/run` streams `keel-board update`, in the same way as the
  backup stream.
- `masterStatusAnywhere(projectId)` (`web/lib/masterFiles.ts`) gives one
  project's status:
  - on this device, it reads that project's local files;
  - on another device, it reads `devices/<id>.masters[projectId]`.

## Decided without asking (say if any is wrong)

- The Briefing settings (on/off, times, names) stay one set for the board.
- The peer and tmux names are `<project name>-master`.
- Handoffs live in keel-board's data dir, not the project's `workflow/`.
- A master runs without Briefing too, once started.
- Today's `keel-master` session is left for you to close.
