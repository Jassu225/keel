---
date: 2026-11-30T23:30:00+05:30
git_commit: 9b58ce4 (pushed to jassu); docs/multi-project-design.md has an uncommitted edit (decision 13), and the previous handoff a one-line edit
branch: multi-project
task: Multi-project step 3, ks-flow follows several projects, with the board's project switcher (decision 13). The owner wants multi-project (and non-KarmaSuite projects) working before the branch is merged.
---

# Handoff: step 3, ks-flow for several projects

> **Read first, in this order:**
> 1. This file.
> 2. `docs/multi-project-design.md`: section 3 ("ks-flow: one daemon, one board, many projects"), the Decisions table (decisions 4, 5, 8, 12 reversed, **13 new**), "Order of work", and the step 1 "As built" sections for what `ks` already does for other projects (`flowServes`, `ksp_flow_tracks`, the device-label fallback, the TODO(multi-project) markers).
> 3. `docs/ks-flow-links-spec.md` sections 39 and 40 only (the store decision and what ks-flow 0.10.0 is). Sections 1 to 38 are a dropped design.
> 4. `handoffs/2026-11-30_20-30-00_ks-flow-back-to-main-plus-fixes-move-next.md` for the ks-flow 0.10 state and its working rules.

## Where things stand

- **Committed and pushed to `jassu` only** (owner's word): `5d2abf5` (ks-flow and ks-master back to `main`), `9b58ce4` (eleven fixes, `ks-flow store-switch --go`, docs; ks-flow 0.10.0), on top of `41c4f85` (multi-project step 1 plus the dropped link build). Not on `origin`; `main` untouched. Suites at `9b58ce4`: ks-flow src 361/361, web 7/7, ks scripts 146/147 (the old shim test).
- **ks-flow is one shared flat Firestore for several Macs, or PocketBase for one Mac** (section 39). It still follows ONE project: the checkout named by `KS_PROJECT_ROOT_PATH`. In another project: no cards, and backup / restore / card moves are skipped on purpose (`flowServes`).
- **Step 1 (`ks` follows the project list, profiles, units, `ks-start`) has never run in a real session**, in KarmaSuite on the branch or in any other project. Its acceptance run is open (design doc, end of "As built: the unit and `ks-start`").
- **The owner was told not to merge yet** and given a try-it-on-this-Mac recipe (detached checkout of `multi-project` in `~/git/ks`, `ks-setup apply`, `claude plugin update ks-suite@karmasuite` in the KarmaSuite checkout, `ks-flow restart`, `/reload-plugins`, doctor; then a KarmaSuite ticket session, `ks-project add` + `ks-start` in a personal project, and a `docs/backlog.md` entry here). Whether they did it is not known.

## Decided this session (decision 13, owner, chat)

The board with several projects is **a project switcher in the header; the board shows one project at a time and every page looks as it does today**. Rejected: a stacked "all projects" view, a merged board with project chips. Owner: "I like the switcher thingy because that way we can have minimal changes on the board. Everything just stays almost the same. It's just that which project we load the data from changes. Love it. Let's do that."

Designer's defaults, stated to the owner, open to change: the switcher shows each project's "needs you" count; Notes, Briefing and the Daily log ignore the switcher; Activity, Commands and Errors show the selected project's rows plus the rows that have no project.

Order changed by the designer (told to the owner): step 3 now, step 2 (install and config clean-up) after it.

## Next steps

1. **Design step 3** as a spec (a new file, e.g. `docs/ks-flow-multi-project-spec.md`), from section 3's table and decision 13. Settle first, against the code:
   - The data format: `projectId` on every row and `<projectId>~<unit>` card ids (decision 4), `SCHEMA_VERSION` 2, and **the one-time migration of existing data** (cards, backups, runs, reminders, commands get KarmaSuite's id; bucket objects move under its prefix; time logs renamed). The owner asked twice whether existing data is ported: this is where it is, and it must be said plainly. A Mac behind on the format goes read-only (`main`'s rule), so both Macs update close together; say how the migration runs once with two Macs (create-if-absent marker in `meta/settings`?).
   - The daemon following the project list (`~/.config/ks/projects.json`, only projects added with `ks-project add` and their `board` / `backup` switches), one data folder per Mac, `projects/<id>` collection (name, colour).
   - The board: the switcher (remembered per viewer in `localStorage`), every query filtered by the selected `projectId`, Settings "Tracked project" becoming "Projects", the needs-you counts.
   - Device commands: `start-ticket` with a project when a Mac has more than one.
   - What in `plugins/ks` loses its TODO(multi-project) fallback (`flowServes`, `ksp_flow_tracks`, the device-label fallback in `peer-name.sh`).
   - Collisions found by the mockup agent in the board code: `unitId` as the only card key everywhere (Column keys, reminders, pause, refresh, backup), one phase model for all cards (`derivePhaseModel`), lane types hard-coded to `ticket`/`project` (no `unit` lane yet), the Linear ribbon always shown ("No status" for a project without Linear), the header's one `projectPath`.
2. Ask the owner in the Inbox only what they would recognise from using the board (project names and colours, where the switcher sits, whether removing a project on the board is allowed); decide the rest and say so.
3. Slices (Sonnet high), the designer reruns every suite and reads `git diff --numstat` of every file a slice touched (a slice once deleted four cases from `bin/ks-flow`; no test reads the shell scripts). One check round by `ks-7c`. Commit and push to `jassu` only on the owner's word.

## Leftovers

- The mockups (`A-blocks`, `B-merged`, `C-one-project`, `pages`) were in this session's scratchpad, never rendered; not needed after decision 13. `C-one-project` was the chosen shape.
- The uncommitted edits (decision 13 in the design doc, a line in the previous handoff, this file) ride with the next commit.
- Inbox thread "Multi-project KS" (`msg_01M8HA6X37PCPSXJQCMJ3Y0KKD`): only the read-only Neon role question is open.
- Logged, not fixed, in the move: spec 40.8, L3 to L7. The move has never run on a real PocketBase Mac.

## Working rules (short)

Same as the previous handoff: this session designs, subagents write code; never run a daemon, a board, a real store, `bootstrap.sh` or `tailscale`; bare git commands, one per call; commit and push only on the owner's word, to `jassu` only; docs paused until it works; reports to the owner in the Inbox thread in plain words; caveman mode for chat only.
