---
date: 2026-12-16T22:58:09+05:30
git_commit: c253d1c (the work below is in the commit that adds this file)
branch: main
task: 4-phase workflow with versioning, and the `(no video)` P0 mark; next — check both on a real ticket
---

# Handoff: 4-phase workflow with versioning; the `(no video)` P0 mark

> See CLAUDE.md for dev guidance and `plugins/keel/WORKFLOW-VERSIONS.md` for the workflow versions. Previous handoff: `2026-12-15_11-25-51_desk-references-shipped-next-simplify-workflow.md`.

## What Happened
- **Workflow version 2** (keel 2.18.0, keel-board 0.30.0). New tickets and units carry `version: 2` and run 1 context, 2 research, 3 plan, 4 implementation. A `state.yaml` without `version:` is version 1 (plan 9, implementation 10), is never converted, and finishes as it started. Schemas are in `plugins/keel/scripts/schemas/v1|v2/`.
- **The project (10-phase) workflow is retired:** the six phase 3–8 commands and their evals are in `plugins/keel/stash/`; `/keel:project-manager` stops on a `project:` file and points to `keel start`.
- **Readers go by phase name.** The mod (`numberByName` in `hooks/statusline/workflow.ts`), `workflowVersion` (there and in `scripts/lib/workflow-types.ts`) and keel-board (`storedNumber` in `src/lib/stateyaml.ts`) find the plan and the implementation by name, so a wrong number in a file does not turn a ticket over. keel-board stores 9 and 10 for both versions; headings show 3 and 4 unless an old project card is on screen.
- **`(no video)` mark** (keel 2.18.0, keel-master 0.6.1), from feedback in the KAR-12327 session: a P0 with nothing to see on screen ends its heading with it. It still runs and gets PASS or FAIL, with its evidence in `report.md`. Only the mark skips a recording; for an unmarked one the agent asks the master.
- **Reviewed by a Fable agent** against the old ticket workflow, two rounds. Final verdict: the same, apart from the intended differences.
- **Backlog:** `test-video` should research and create missing data before testing (`docs/backlog.md`, top of `## ks`).

## Key Decisions Made
- All six project commands stashed, not deleted (user: easy to bring back).
- New tickets get new numbers; tickets in progress keep theirs (user agreed). Old schemas are kept, with a running document of the versions (user's request).
- `(no video)` in the P0 heading instead of a separate field (user: keep it simple).

## Deviations from Plan
- The previous handoff suggested keeping the numbers 1, 2, 9, 10; the user chose to renumber, with versioning.

## Uncommitted Changes
- None, once this commit is in.

## Known Issues
- **Not tried live:** a real `keel start <ticket>` through the phases, the board in a browser, and the `(no video)` rules on a real ticket.
- A version 1 ticket with no plan entry yet becomes version 2 if the agent writes the plan as 3: it looks the same as a version 2 file that lost its key. Every step still runs. Three worktrees on Mac A were at that stage.
- In a file with mixed numbers, the project pane's phase rows and the time log keep the raw numbers (display only).
- A Mac with keel 2.18 but keel-board below 0.30.0 would put new tickets in the wrong columns; the normal update brings both.
- `plugins/keel-linear/evals/commands/linear/eval-set.json` still names `prd-to-linear-tickets` (left, to avoid a version raise there).

## Resume Point
1. Check both Macs took the update: `keel setup version` (keel 2.18.0, keel-board 0.30.0, keel-master 0.6.1).
2. On the next new KarmaSuite ticket, check that its `state.yaml` starts with `version: 2`, the status line shows Plan and Implement, the card moves through the columns headed 3 and 4, and an old ticket beside it still shows right.
3. The user's own, still open:
   - Delete the two leftover project folders in `~/karmasuite/karmasuite/workflow/jaswanth/` (`basic-auto-create-missing-dimensions-in-egl-2ba16ac71ea1`, `basic-improve-message-and-action-for-nocategorymetadatacombination-589eb0b55c92`).
   - Tick Grain under Settings → Briefing → Read from for KarmaSuite.
4. Then pick from `docs/backlog.md`; the newest is the `test-video` data entry. Its first step is to look at recent runs with NOT RUN cases.
