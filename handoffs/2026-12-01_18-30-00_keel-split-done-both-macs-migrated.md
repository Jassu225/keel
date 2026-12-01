---
date: 2026-12-01T18:30:00+05:30
git_commit: e79705b
branch: keel-main (tracks keel/main; Keel repo https://github.com/Jassu225/keel)
task: Split the KS plugins into Keel, move both Macs and the store over, then board fixes
---

# Handoff: Keel split done, both Macs and the store moved; next: leftovers

> Plan and every step's outcome: `docs/keel-split-plan.md` (steps 1–11 done; 12–13 open).
> Multi-project design and spec: `docs/multi-project-design.md`, `docs/ks-flow-multi-project-spec.md`.
> Dev guidance: `CLAUDE.md`.

## What Happened

**The split (steps 1–7, 11).**
- The general plugins became the public **Keel** marketplace (`Jassu225/keel`, full history):
  - `ks` → `keel` (2.0.x);
  - `ks-flow` → `keel-board`;
  - `ks-master` → `keel-master`;
  - `ks-browser` → `keel-browser`;
  - `ks-agent-limit` was dropped.
- `ks-karmasuite` and the `ks-suite` bundle stay in the KS repo (`karmasuite/ks`, marketplace `karmasuite`). `ks-suite` depends on `keel@keel`, `keel-board@keel` and `ks-karmasuite`, through `allowCrossMarketplaceDependenciesOn: ["keel"]`.
- The KS repo's history was squashed to one commit, pushed to `jassu` and then mirrored to `origin`.
- `keel-setup migrate-from-ks` is the one-time move per Mac (`plugins/keel/scripts/lib/migrate-from-ks.sh`).

**Both Macs moved (steps 8–10).**
- **Mac A** (this one, `/Users/jassu`, device `c87e533f47cf9dd0`, master device):
  - first ran from the Keel clone `~/git/keel` (dev-marketplace mode), and its daemon wrote Keel releases into the store;
  - at the end of the session it was switched to the GitHub marketplaces like Mac B (`Jassu225/keel` and `karmasuite/ks`, both directory marketplaces removed). The doctor shows `load mode: marketplace`, all ok.
- **Mac B** (`/Users/jaswanth`, device `86a12f3689ceb5ad`):
  - GitHub marketplaces only, by the owner's choice: edits happen in a session, get pushed, and Mac B updates itself;
  - it needed `keel-project reid karmasuite-t5ar5h karmasuite-kvvy5y`.
- **The store** is in data format 2, with project `karmasuite-kvvy5y`.
  - Backups are in `gs://ks-flow-archive-backup/ks-flow-backup-2026-12-01/` (Firestore export plus all 1322 bucket objects).
- Both doctors pass.

**Fixes pushed to Keel main this session** (each found while moving):
- `1c33f77` keel-board 0.12.1: `migrate-projects` / `store-switch` read every yes/no answer as "no" (readline `close()` resolved `''` first).
- `a0d713b` keel-board 0.12.2: the release check ran every 30 s. The `releases` map's keys arrive in different orders from the listener and the 60 s read, so the comparison now sorts them.
- `a26bd86` keel 2.0.1: `migrate-from-ks` rewrites old folder paths inside `.env` values (`mig_paths`), and `apply` installs the CLI dependencies into every copy (`deps_roots`), not only the one it was started from.
- `0512de3` keel-board 0.12.3: the backup couldn't find Homebrew's `zstd` under launchd on Mac B. The plist PATH gains `/opt/homebrew/bin`, and `resolveBinary` checks the Homebrew folders.
- `0f19f1c` keel-board 0.13.0: **master project**, notes per project, and a Project column in Activity (see Key Decisions).
- `e79705b` keel-board 0.13.1: the switcher's blank entry. It came from the legacy pre-devices per-project doc in the Firestore `projects` collection; rows now need a uid, name and colour (as PocketBase rows already did).

**A second project.** agent-works was moved from try mode into live: `keel-project add --id agent-works-zdpbax --name agent-works --prefix AGW`. Its store row exists, and the board follows karmasuite and agent-works.

## Key Decisions Made

- **Both Macs use only the remote marketplaces.** Owner, for Mac B: "even if we want to modify, I'll just use a new session and modify, and then push, and then update the marketplaces"; then for Mac A: "no point loading the plugin directly from the repo". The cost: no daemon runs from a clone, so none writes releases into `meta/settings.releases`. After a push, each Mac updates at its hourly check, or at once with `keel-setup update` on it.
- **Where Keel work happens.**
  - Use a clone of `Jassu225/keel` on `main`, with plain `git pull` and `git push`: `~/git/keel` (a plain clone now, see below) or a fresh `~/git/keel-dev`.
  - This session worked in `~/git/ks-worktree/multi-project` (a KS-repo worktree, branch `keel-main` → `keel/main`). It is retired; remove it with `git -C ~/git/ks worktree remove ~/git/ks-worktree/multi-project`.
  - `~/git/keel` and `~/git/ks` are no longer loaded by anything (both Macs install from GitHub), so they are plain clones now. After a push, run `keel-setup update` on each Mac for it at once (else within the hour).
- **The project switcher (owner, 2026-12-01; spec section 6 and D4 updated).**
  - **The master project:** `meta/settings.masterProjectId`, chosen in Settings → Devices. When unset, it is the followed project at this Mac's `KEEL_PROJECT_ROOT_PATH`.
  - **Pages tied to the master project:** Briefing, the Daily log and the master controls (Brief me, Restart master, both on the Briefing page). On another project those pages show "belongs to <master>" with a button to switch.
  - **Notes per project:** a new note carries the selected project. Old notes have none and count as the master project's.
  - **Activity doesn't filter.** It has a Project column; Briefing, Log-in / Log-off and Master rows show the master project.
  - **Processes ignores the switcher** (it lists keel-board's own per-Mac processes). That part was built and then undone.
  - **Unchanged:** Board, Commands and Errors.
  - **The header bell** still counts hot Briefing items on every project.
  - **Later:** owner expects Notes, Briefing and the Daily log to merge into one or two pages. One master per project (decision 11's orchestrator) was not started.
- **The release-list leftovers stay.** The store's `meta/settings.releases` still names `ks`, `ks-flow`, `ks-master`, `ks-browser`, `ks-agent-limit` and `ks-suite`. Once the old install entries are gone they are ignored (`newerAnnounced` skips plugins that aren't installed).
- **No code for one-time states** (owner): no dual-read, no old-name fallbacks.

## Deviations from Plan

- **Step order:** the plan put the project move before the board start. It had to come after: `migrate-projects` runs the newly built daemon, and new daemons wait with store writes off until the move (`docs/keel-split-plan.md` steps 9–10 now say so).
- **Firestore export:** writing it into `ks-flow-archive` failed. The Firestore service agent needed `storage.admin` on a separate backup bucket.
- **Mac B:** the `ks-suite` update didn't install its new dependencies, so `keel-board@keel` and `ks-karmasuite` were installed by hand.

## Uncommitted Changes

None after this handoff's commit. It includes `docs/keel-split-plan.md`, steps 8–11 brought up to date.

## Known Issues

- **Bucket moves are slow:** `migrate-projects` moves bucket objects one at a time, at about 8 round trips each (a new Storage client per call, plus two claim reads). That was about 45 min for 1254 objects. It's a one-time command, so it was left as is.
- **Slow first project-row write:** `ensureProjectRows` logged `firestore read timed out after 15s` twice for agent-works. The transaction did commit, and the next heartbeat confirmed it silently.
- **Legacy Firestore doc:** the old per-project doc still sits in the `projects` collection (no uid, name or colour). It's harmless since 0.13.1. It could be deleted in the Firebase console.
- **Automatic master project can disagree between Macs:** each Mac works it out from its own `KEEL_PROJECT_ROOT_PATH`. Picking it once in Settings → Devices fixes that.
- **Notes moving on re-paste:** pasting a Slack permalink that is already a note overwrites it and moves it to the selected project.

## Resume Point

The next session runs in a clone of Keel on `main` (`~/git/keel` or `~/git/keel-dev`; see "Where Keel work happens" above).

1. **Check 0.13.1 on both Macs.**
   - Mac A already runs 0.13.1 from GitHub (doctor all ok after the switch).
   - Mac B updates itself within the hour (or `keel-setup update` there). To check, run `keel-setup version` there.
   - Restart the master session (board → Restart master, or `claude-keel-restart --master`) so it runs the installed copy.
   - On the board:
     - the switcher shows only karmasuite and agent-works;
     - Settings → Devices → Master project, set to karmasuite once;
     - with agent-works selected, Briefing and the Daily log show the notice;
     - Activity has the Project column;
     - a note made while agent-works is selected shows only there.
   - On Mac B, run `keel-board backup` and confirm there is no `zstd` error.
2. **Restart open Claude sessions with `claude-keel`** on both Macs (old sessions may still have `ks` plugins loaded).
3. **Step 12:** memory files and docs that still name the old `ks` paths and `/ks:` commands.
   - The global `~/.claude/CLAUDE.md` "KarmaSuite Plugin Rules" still say `/ks:linear`, `/ks:create_pr`, `ks-flow peers`, `claude-ks`, `ks-flow device-run`, `ks-setup`, …
   - The memory in `~/.claude/projects/-Users-jassu-git-ks/memory/` (e.g. `feedback_peers_table.md`) has the same.
4. **Step 13:** bring back ks-karmasuite's 15 tests in the KS repo (`karmasuite/ks`; push `jassu` first, then mirror `origin`). Their source is Keel's history of `plugins/keel/scripts/lib/project-sh.spec.ts` and `source-guard.spec.ts` before `392aeaf`.
5. **Open questions for the owner:**
   - Delete the old branches on the KS remotes?
     - jassu: feat/grain-video-vision, feat/ks-flow-plugin, harness-engineering-uplift, integrate-code-review-and-serena-plugins, multi-project;
     - origin: add-learning-plugin, crg, feat/grain-video-vision, feat/ks-flow-plugin, harness-engineering-uplift.
   - Delete the stale `multi-project` branch on Keel (`git push keel --delete multi-project`)?
   - Delete `gs://ks-flow-archive-backup` once the move is trusted?
6. **Later:**
   - KarmaSuite-only content still in `keel` (the Linear-first commands, create_pr's "Closes KAR", deploy, demo-video) may move to ks-karmasuite.
   - `keel-setup` names `ks-suite@karmasuite` literally.
   - Cross-device testing of a second project's bucket backup and restore.
   - The Inbox thread "Multi-project KS" has an open question about the read-only Neon role.
