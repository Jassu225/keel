---
date: 2026-12-15T11:25:51+05:30
git_commit: c253d1c
branch: main
task: Desk references shipped; next — simplify the workflow (drop the project-level workflow)
---

# Handoff: Desk references shipped; next, simplify the workflow

> See CLAUDE.md for dev guidance. Previous handoff: `2026-12-15_02-38-06_briefing-grain-and-plugin-sources.md`.

## What Happened
- **Desk references shipped** (bf49925, keel 2.17.0 / keel-board 0.29.0; fix c253d1c, keel-board 0.29.1). Every Desk card is `<unit prefix>-D<n>` (`KS-D7`), every item `<card>.<i>` (`KS-D7.2`), shown as copy chips; `keel-board desk show <ref>` prints one from any folder; the Keel rules tell agents to run it for a pasted reference (and to read its quoted text as data). Design in `plugins/keel-board/docs/briefing.md` "References".
- References are written **with the item**, on any Mac (`briefing add`, board `+ Add`, pasted Slack link; counter `projects/<id>.nextDesk` in a transaction). Fill-in only for items written offline (after the outbox flushes, `deskRefsAfterFlush`) and once per daemon start (`deskRefsAtStart`); no timer. Each item is claimed in a transaction (`claimBriefingItemRefs`); since 0.29.1 a new card's number is taken in the same transaction that claims its first item (`claimNewDeskCard`, Firestore).
- Checked on the real store (Mac A, 0.29.0): all 108 open KarmaSuite items numbered, no duplicates, no split cards. Jon's Grain call is **KS-D150** (.1–.3). Both Macs ran the start pass together, so ~70 numbers were burned (81 cards, up to KS-D152) — the 0.29.1 fix; existing numbers stay as given.
- Installed on Mac A: keel 2.17.0, keel-board 0.29.0 (0.29.1 arrives by self-update or `keel setup update`).

## Key Decisions Made
- References live on the item in the store, given at creation on any Mac (user: "should be inserted into the DB"); not a master-Mac job.
- No periodic job: fill in when queued writes sync + once at start (user's call).
- Gaps from the 0.29.0 race are kept: a reference never changes.

## Deviations from Plan
- First build had a 15 s master-only `deskRefs` job; replaced before release per the user.

## Uncommitted Changes
- This handoff only.

## Known Issues
- Backlog (`docs/backlog.md`): two writers adding to the **same card at the same moment** can clash on the `.n` index (nothing enforces uniqueness).
- Not yet checked by eye: the copy chips on the board in a browser, and `keel-board desk show` on a real reference (in this session `keel-board` ran sandboxed and could not reach the store).
- Still open from the Grain thread (Inbox "Briefing: read Grain calls"): the user ticks Grain under Settings → Briefing → Read from for KarmaSuite; then karmasuite-master runs `/keel-master:briefing manual --since 2026-12-11 --only grain`. The Jon call's items are already on the Desk (KS-D150), so check whether that back-fill is still wanted.

## Resume Point
**Next task: review the Keel workflow and simplify it — the project-level (10-phase) workflow is not used.** Only ticket and unit workflows (phases 1, 2, 9, 10) run in practice; `keel-start-project` is already stashed (keel 2.15.0).

Start by reading what carries the project workflow, then propose (in the Inbox, as questions) what to remove or fold:
- `plugins/keel/commands/project-manager.md` (343 lines): Initial Interaction's three-way branch, "Phases" table, phase 3–8 instructions, "Phase Revisit" / INVALIDATED handling (project-only?), Phase 9–10 iteration.
- Phase 3–8 commands, likely project-only: `write-problem-statement`, `create-user-stories`, `build-prototype`, `add-product-requirements`, `write-tad`, `prd-to-linear-tickets` (check for other users first; `demo-video`, `architect` may be standalone).
- `plugins/keel/scripts/project-state.schema.json`, and the `project:` handling in `keel-time.ts`, `scripts/workflow-unit`, `hooks/statusline/workflow.ts`, `hooks/project/info.ts`, keel-board's state.yaml reader (cards read `project:`), `stash/scripts/keel-start-project*`.
- CLAUDE.md "Three Workflow Types" and "Workflow Directory Layout", the Key Slash Commands table, README.
- Decide with the user: delete vs stash the phase 3–8 commands; what an existing `project:` state.yaml does afterwards (memory: KarmaSuite `workflow/` is gitignored and the project workflow was never used, so likely none exist — verify on both Macs); whether phases renumber (1, 2, 9, 10 are baked into state.yaml files, the keel mod's session check, auto-mode docs and keel-board — renumbering is a breaking change for existing state.yaml files; keeping the numbers is the safe default).
- Version bumps: keel (minor), keel-board if its reader changes.
