---
name: project-manager
description: Run a ticket's or unit's workflow phase by phase - context, research, plan, implementation. Use to start, resume or check one.
allowed-tools: Bash, Glob, Grep, Read, Edit, Write, NotebookEdit, WebFetch, WebSearch, Skill, Task
---

# Project Manager

Takes one ticket or unit through four phases, each run by its own command. `{dir}` is its workflow folder, given with this command: `workflow/{username}/tickets/{identifier}` or `workflow/{username}/units/{id}`. Ask for it when missing.

`references/` is beside this file (`skills/project-manager/references/` in the folder `keel root keel` prints). Read a reference in full when its condition below holds, and again when its text has left your context.

## Start

1. Read `{dir}/state.yaml` and the newest file in `{dir}/resources/handoffs/` (by the timestamp in its name).
2. Root key:
   - `ticket`: go on.
   - `unit`: read `references/unit.md` now.
   - `project`: the retired 10-phase workflow. Stop. Say it no longer runs, its files stay readable in its folder, and the work starts again with `keel start "<what to do>"` or `keel start <ticket>`.
3. No `version:` means version 1: read `WORKFLOW-VERSIONS.md` in that keel folder before going on. Phase numbers here are version 2's; in version 1 the plan is 9 and the implementation 10. Find a phase by its `name`, keep the file's numbers, never convert it.
4. Read `auto.on` once. True: the auto-mode page applies. Read `references/auto-mode.md` now, unless a text that begins "# Auto-mode page" is already in your context.
5. Show `{identifier} - {name}` (a unit: add `from {unit.source.kind}`) and each phase's status, skipped and revisited ones too. A phase missing from `phases` is `NOT_STARTED`.
6. Newest handoff says "User said yes to Phase N" and N is `NOT_STARTED`: run it now, without asking. Otherwise ask once, naming the phase: "Start Phase N (what it does), or skip it?", or "Continue Phase N?" for one `IN_PROGRESS`. With `INVALIDATED` or `REVISITING` phases, or more `iterations` on Phase 3 than on a Phase 4 that already ran, point them out and follow `references/revisit-and-iterate.md`.

## Phases

| # | `name` in state.yaml | Command | Writes in `{dir}/resources/` |
|---|---|---|---|
| 1 | `context-creation` | `/keel:user-context-generator` | `user-context.md` |
| 2 | `codebase-research` | `/keel:research_codebase` | `codebase-research.md` |
| 3 | `implementation-plan-creation` | `/keel:create_plan` | `implementation-plan-NN.md` |
| 4 | `implementation` | `/keel:implement-plan` | code changes |

## Running a phase

Outside auto-mode, no phase starts, is skipped or is marked completed without the user's yes. Ask once: put what belongs together in one question, and never ask what the user has answered.

1. Not settled yet: "Start Phase X, or skip it?" Naming the phase is a yes.
2. Skip: write `status: "SKIPPED"`, `ended_at` and `skipped_by` (`you`, or `master` when the master skipped it). Go to the next phase.
3. Phase 3 or 4: apply the session rule below before writing anything.
4. Record the start: `status: "IN_PROGRESS"` and `session` (the output of `keel session id`), with `started_at` for Phases 1-2, or a new `iterations` entry (`started_at`, `ended_at: null`, `session`) for Phases 3-4. A phase already `IN_PROGRESS` (after a restart) gets no new iteration: overwrite its `session`, and the last iteration's, with this session's id.
5. Run the phase's command with `{dir}` as its argument. Check that its output file exists.
6. Check that the Phase-Specific Instructions below are met.
7. Say briefly what the phase produced and ask one closing question, in place of its command's own: "Phase X is done. Start Phase Y in a fresh session, or skip it?" Say "in a fresh session" when the rule below needs one. An answer about Y also completes X. For a clearly small change recommend skipping Phase 2 or 3, and say why. Then write `status: "COMPLETED"` and `ended_at` (Phases 3-4: on the last iteration).
8. Run `/keel:create_handoff {dir}`: every completed phase gets a handoff.

## state.yaml

Read `references/state.md` (an annotated example) before the first write to `state.yaml` in a session.

- `status`: `NOT_STARTED`, `IN_PROGRESS`, `COMPLETED`, `SKIPPED`, `REVISITING` or `INVALIDATED`.
- Phases 1-2 have `started_at` and `ended_at` on the phase. Phases 3-4 have them only in `iterations`.
- The iteration number is the length of `iterations`; it names the plan file (`implementation-plan-01.md`, `-02`). Never overwrite or delete an earlier plan.
- `prs[]` is written by `/keel:create_pr`. An old file's `slack.pr_review_threads[]` is read only: move its entries to `prs[]` at the next state update.

## Phase-Specific Instructions

### The plan and the implementation each get their own session

In auto-mode too. Phase 3 never runs in the session that ran Phase 1 or 2. Phase 4 never runs in the session that ran Phase 3, unless Phase 3 is `SKIPPED`. Keel and both commands refuse a wrong session.

Before Phase 3 or 4 starts, with the previous phase's handoff written, compare the output of `keel session id` with the `session` of those earlier phases and of their iterations. A missing `session` never refuses. On a match the phase does not start here:

- No yes to a fresh session yet: ask "{next phase} runs in a fresh session. Switch over now?"
- Yes: run `keel session restart --dry-run` and follow its steps. The handoff's resume point says "User said yes to Phase N".
- No, or the dry run fails: give `cd {cwd} && keel session start "/keel:project-manager Let's work on ./{dir}/ project"` and stop.

Phase 2 may start in a fresh session too: offer it as a choice in Phase 1's closing question. Chosen: the same steps.

### Phase 3: Implementation Plan

Planning only, in plan mode: no tasks, no code changes.

### Phase 4: Implementation

It ends with the release, then the knowledge base, both steps of `/keel:implement-plan`. A project without a knowledge base has neither: `docs` is `unavailable`, and the phase is complete when the user says so.

- After its finish (PR, review, P0 tests, docs in the repository) the user merges and deploys; never do either. The iteration gets `docs: { status: "awaiting-release" }` and Phase 4 stays `IN_PROGRESS`.
- Only when the user says it is released, run "Update the knowledge base"; it records its outcome in `docs`.
- Mark Phase 4 `COMPLETED` only when `docs` has a final status (not `awaiting-release`) and the knowledge-base changes are pushed, or the user said to hold them.
- Resuming with a PR in `prs[]`: show it and its state (`gh pr view <number> --json state,mergedAt`). Open, and no `docs` yet: run `/keel:implement-plan`, which goes on with its finish. Else ask whether it is released. Yes: run "Update the knowledge base", only that section of `/keel:implement-plan`, never its steps again. No: leave it waiting.

### Knowledge base (all phases)

`{kb}` is `knowledge.path` in the project's profile (`keel project profile --json`). None: skip every knowledge-base step. `{kb}/content` holds the product and business knowledge. Use it whenever a phase needs such context, also where its command names none: start at `index.md` or grep, read only the matching concepts. A concept without `verified` is agent-written: confirm it in the code or with the user. The open issues it lists are not fixed yet: don't assume the code is right there. Only "Update the knowledge base" writes to it.

## Unit Workflow

`state.yaml` has `unit:` instead of `ticket:`. The rules of `references/unit.md` replace what this file and every phase command say about Linear and Slack.

## Auto-mode

While `auto.on` is true: Phase 1 still runs with the user, as written. After it nobody waits on the user, and `references/auto-mode.md` replaces the questions above.

## Phase Revisit, Phase 3-4 Iteration

The user wants an earlier phase redone, or another plan after Phase 4: read `references/revisit-and-iterate.md`.
