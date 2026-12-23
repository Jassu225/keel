---
name: implement-plan
description: Implement approved implementation plans phase by phase with verification
argument-hint: [project-directory-path]
allowed-tools: Read, Write, Edit, Glob, Grep, Bash, Agent, Task, TaskCreate, TaskList, TaskGet, TaskUpdate, TeamCreate, TeamDelete, SendMessage, AskUserQuestion, Skill
---

# Implement Plan

You are the orchestrator. Subagents read, analyse and write the code. You create the tasks, check their results, run the checks, commit and tick the plan. Don't read the research document or do deep analysis yourself.

`{dir}` is the workflow folder given with this command: `$ARGUMENTS` (for example `workflow/jaswanth/tickets/kar-123`). Missing: ask for it. `references/` is beside this file (`skills/implement-plan/references/` in the folder `keel root keel` prints). Read a reference in full when its condition holds, and again when its text has left your context.

## Before anything else

Read `{dir}/state.yaml`. If it is missing or lacks a required field (id, url), stop and tell the user.

1. **Session:** this session must not be the one that ran the plan phase (Phase 3). Compare the output of `keel session id` (its own command) with that phase's `session` and each of its iterations' `session`. A missing `session` never refuses, and nothing refuses when the plan phase is `SKIPPED`. On a match stop, and tell the user the implementation needs a fresh session (`/keel:project-manager`, "The plan and the implementation each get their own session"). In auto-mode, restart as keel-rules.md says instead.
2. **Auto-mode:** `auto.on` true: "Auto-mode" below applies.
3. **Version:** phase numbers here are version 2's. A file without `version:` is version 1: the plan is Phase 9, the implementation Phase 10. Find phases by `name`, keep the file's numbers, never convert it (`WORKFLOW-VERSIONS.md` in the keel folder).
4. **Root key:** with `unit:`, first read "Unit Workflow" in `/keel:project-manager`. Its rules replace this command's Linear, Slack and `~/git/ks-docs` steps. `project:` is the retired workflow: stop and point the user to `keel start`.

The plan is `{dir}/resources/implementation-plan-{NN}.md`. `NN` is the number of `iterations` of the plan phase, zero-padded; `01` with none.

## Auto-mode

Nobody waits on the user. Where this skill asks or tells the user, send the project's master a `question` instead (keel-rules.md, "Auto-mode: asking the master"), unless it says otherwise.

- **No questions to the user, no pauses.** The phase summary is a progress note: when the checks pass, commit, tick and go on.
- **Browser and a way to the master first,** before the implementation phase is recorded as started. It needs keel-browser (the agent-browser MCP tools are among your tools). `keel-board master-address --json` with `restartHelps` true: write the handoff, run `keel session restart --dry-run`, then `keel session restart` (auto permits it; it adds Remote Control itself). Otherwise no restart: reach the master by the route your instructions give, else the Inbox. Agent-browser tools missing: keel-browser isn't installed or enabled in this project, and a restart doesn't fix that. Tell the master (or the user) and go on.
- **Plan phase skipped:** step 1 writes the P0 requirements. A `(no video)` mark on one of them needs the master's yes (a `question` with the P0 and why nothing shows on screen).

## Steps

1. **The plan file.** Missing, and the plan phase is `SKIPPED`: read `references/skipped-plan.md` and write the short plan it describes; it is not sent for approval. Missing otherwise, or without phases: stop and tell the user.
2. **Analysis.** Read `references/analysis-and-tasks.md` and spawn its subagent. It returns clarifying questions and a task list. Put the questions to the user and wait for the answers.
3. **Tasks.** Put every task of the analysis on your task list, each with what it waits for, before any implementation subagent starts. The full list is the contract: no "create as you go". No task list, or one that ends with the session or holds only titles: the plan file's checkboxes are the list as well ("The list in the plan file" in that reference).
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
8. **Code review:** a subagent reviews all changes in the PR and reports the issues it finds: with `/code-review` where that exists, else by reading the diff against its base for bugs and broken project rules. Fix its high-confidence issues. Then "Wait for the release".

## The finish (auto-mode)

In auto-mode, once step 6 is done, read `references/auto-finish.md` and follow it without pausing. Then do step 2 of "Wait for the release" and stop. Never merge, release or deploy, never send the Slack review request, never ask whether the change is released.

## Wait for the release

The user merges and deploys; never do either. The knowledge base describes what is live, so it is written only after the release.

1. Outside auto-mode, tell the user the PR is ready, with its link: once it is merged and deployed they tell you it is released (here, or later through `/keel:project-manager`), and you update ks-docs then.
2. Record `docs: { status: "awaiting-release" }` on the implementation phase's last iteration in `state.yaml`. The phase stays `IN_PROGRESS` until "Update ks-docs" is done. A unit whose profile has no `knowledge.path` has no knowledge base and no wait: record `status: "unavailable"` instead.
3. Changes asked for before the release: make them, commit, push, re-run the code review on what changed, post the profile's re-review comment (keel-rules.md, "Pull Requests"), and wait again.

## Update ks-docs

Once per implementation iteration, and only when the user says the change is released (merged and deployed). Their word starts it whenever it comes, in auto-mode too. They are there then, so this step's questions go to them, not the master.

Only a project with a knowledge base has this step. Read `references/ks-docs.md` and follow it. Its `{kb}` is `~/git/ks-docs`; for a unit, the profile's `knowledge.path`.

Outside auto-mode, end with: "Implementation complete! All phases have been successfully executed."
