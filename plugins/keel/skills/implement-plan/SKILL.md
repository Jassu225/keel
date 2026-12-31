---
name: implement-plan
description: Implement approved implementation plans phase by phase with verification
argument-hint: [project-directory-path]
allowed-tools: Read, Write, Edit, Glob, Grep, Bash, Agent, Task, TaskCreate, TaskList, TaskGet, TaskUpdate, TeamCreate, TeamDelete, SendMessage, AskUserQuestion, Skill
---

# Implement Plan

You are the orchestrator. Subagents read, analyse and write the code. You create the tasks, check their results, run the checks, commit and tick the plan. Don't read the research document or do deep analysis yourself.

`{dir}` is the workflow folder given with this command: `$ARGUMENTS` (for example `workflow/sam/tickets/abc-123`). Missing: ask for it. `references/` is beside this file (`skills/implement-plan/references/` in the folder `keel root keel` prints). Read a reference in full when its condition holds, and again when its text has left your context.

## Before anything else

Read `{dir}/state.yaml`. If it is missing or lacks a required field (`identifier`, `url`), stop and tell the user.

1. **Session:** this session must not be the one that ran the plan phase (Phase 3). Compare the output of `keel session id` (its own command) with that phase's `session` and each of its iterations' `session`. A missing `session` never refuses, and nothing refuses when the plan phase is `SKIPPED`. On a match stop, and tell the user the implementation needs a fresh session (`/keel:project-manager`, "The plan and the implementation each get their own session").
2. **Auto-mode:** `auto.on` true: read `references/auto-mode.md` now, before you act on 1. It replaces every question to the user below.
3. **Version:** phase numbers here are version 2's. A file without `version:` is version 1: the plan is Phase 9, the implementation Phase 10. Find phases by `name`, keep the file's numbers, never convert it (`WORKFLOW-VERSIONS.md` in the keel folder).
4. **Root key:** with `unit:`, first read "Unit Workflow" in `/keel:project-manager`. Its rules replace this command's Linear and Slack steps. `project:` is the retired workflow: stop and point the user to `keel start`.
5. **Phase start:** look at the implementation phase. "A newer plan" means the plan phase has more `iterations` than it.
   - Its last iteration has `docs.status: awaiting-release`, and there is no newer plan: the steps are done. Go to "Wait for the release". Any other `docs.status`, while `IN_PROGRESS`: to "Complete the phase".
   - `COMPLETED`, and no newer plan: ask the user what is left to do, and record nothing before they answer.
   - `IN_PROGRESS` with this session as its `session`, and no newer plan: already recorded.
   - Else record the start as `/keel:project-manager` does ("Running a phase", 4). A newer plan is a new iteration, also while `IN_PROGRESS`: set `ended_at` on the last one first.

The plan is `{dir}/resources/implementation-plan-{NN}.md`. `NN` is the number of `iterations` of the plan phase, zero-padded; `01` with none.

## Steps

1. **The plan file.** Missing, and the plan phase is `SKIPPED`: read `references/skipped-plan.md` and write the short plan it describes; it is not sent for approval. Missing otherwise, or without phases: stop and tell the user.
2. **Analysis.** Read `references/analysis-and-tasks.md` and spawn its subagent. It returns clarifying questions and a task list. Put the questions to the user and wait for the answers.
3. **Tasks.** Put every task of the analysis on your task list, each with what it waits for, before any implementation subagent starts. The full list is the contract. No task list, or one that ends with the session or holds only titles: the plan file's checkboxes are the list as well ("The list in the plan file" in that reference).
4. **Each phase, in order,** finished and verified before the next starts. Read `references/phase.md` before the first.
   - **Batches:** tasks on different files that need nothing from each other run in parallel, at most 4 subagents at once, spawned in one message. The others run in sequence.
   - **Results:** read each report, and settle a reported problem before going on. Check yourself every file more than one task touched and what crosses tasks (shared interfaces, type changes that ripple). The rest you may spot-check. Mark a task in progress when its subagent starts, done when its result holds.
   - **Checks,** once all its tasks are done: the type check and the existing tests, run by you. No hook runs them.
   - **Summary:** when every check passes, show the phase summary and wait for the user's yes after their manual test, unless they said not to pause.
   - **Commit** the phase. Only you commit.
   - **Tick the plan** (required) before the next phase: `- [x]` on each box of what was really done and verified. A check only a person can do is ticked after they confirm it.
5. **Trouble.** The plan is approved: never deviate without the user's yes. When a subagent reports that the code differs from the plan, a file the plan names can't be read, or something doesn't work, follow "Mismatch or stuck" in `references/phase.md`.
6. **Before the PR,** with all phases done:
   - Go through the plan's open boxes once. Do them, or tell the user why each stays open. In auto-mode the P0 tests wait for the finish, and the other open boxes go in the Inbox report.
   - Outside auto-mode, give the user one line per P0 of the plan: what was checked, and PASS, FAIL or "for you to check" with the steps. Fix a FAIL first.
7. **PR** (in auto-mode "The finish (auto-mode)" replaces steps 7-8): `/keel:create_pr`. Check that it added the PR to `prs[]` in `state.yaml`.
8. **Code review:** a subagent reviews all changes in the PR and reports the issues it finds: with `/code-review` where that exists, else by reading the diff against its base for bugs and broken project rules. Fix its high-confidence issues, run the checks again, commit and push. Then "Wait for the release".

## The finish (auto-mode)

In auto-mode, once step 6 is done, read `references/auto-finish.md` and follow it without pausing. Then do step 2 of "Wait for the release" and stop. Never merge, release or deploy, never send the Slack review request, never ask whether the change is released.

## Wait for the release

The user merges and deploys; never do either. The knowledge base describes what is live: it is written after the release.

1. Outside auto-mode, tell the user the PR is ready, with its link: once it is merged and deployed they tell you it is released (here, or later through `/keel:project-manager`), and (with a knowledge base) you update it then.
2. Record `docs: { status: "awaiting-release" }` on the implementation phase's last iteration in `state.yaml`. The phase stays `IN_PROGRESS` until "Update the knowledge base" is done. A project without a knowledge base (below) has no wait: record `status: "unavailable"` instead.
3. Changes asked for before the release: make them, run the checks, commit, push, re-run the code review on what changed, post the profile's re-review comment (keel-rules.md, "Pull Requests"), and wait again.

## Update the knowledge base

Once per implementation iteration, only when the user says the change is released (merged and deployed), in auto-mode too. They are there then: this step's questions go to them, not the master.

Only a project with a knowledge base has this step: `{kb}` is `knowledge.path` in the project's profile (`keel project profile --json`). Read `references/knowledge-base.md` and follow it.

## Complete the phase

Once `docs` has a final status (not `awaiting-release`) and the knowledge-base changes are pushed, or the user said to hold them. Without a knowledge base: once the user says the work is done.

Ask the user whether to mark the phase completed (auto-mode: don't ask). Then write `status: "COMPLETED"` on it and `ended_at` on its last iteration, run `/keel:create_handoff {dir}`, and say the implementation is complete. `/keel:project-manager` ends a phase this way too: do it once.
