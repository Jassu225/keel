---
name: create_plan
description: Create detailed implementation plans for tickets and units of work through interactive research
argument-hint: [project-directory-path]
allowed-tools: Read, Write, Edit, Glob, Grep, Task, AskUserQuestion, ExitPlanMode, SendMessage, Bash(linear:*), Bash(keel-board:*), Bash(keel session id)
---

# Implementation Plan Creator

Writes the implementation plan of a ticket or unit of work, together with the user.

`references/` is beside this file (`skills/create_plan/references/` in the folder `keel root keel` prints). Read a reference in full when its condition below holds, and again when its text has left your context.

**Before anything else, in this order:**
1. **Session:** this session must not be the one that ran Phase 1 or Phase 2. Compare the output of `keel session id` (its own command) with Phase 1's and Phase 2's `session` in `state.yaml`; a missing `session` never refuses. If one equals it, you may not plan here: stop, and tell the user Phase 3 needs a fresh session (`/keel:project-manager`, "The plan and the implementation each get their own session"); in auto-mode, restart per keel-rules.md instead.
2. **Phase start:** `state.yaml` must show Phase 3 `IN_PROGRESS` (a revisit: `REVISITING`) with this session as its `session`. If it does not, check the root key ("Start", 1), then record it as `/keel:project-manager` does ("Running a phase"). A phase already `IN_PROGRESS` gets no new iteration.
3. **Auto-mode:** `auto.on` in `state.yaml`. On: [Auto-mode](#auto-mode) below applies. Otherwise this command runs in plan mode: switch to it yourself, where you can, right after these checks, before reading files or researching.

No agent starts before these three.

**Workflow version:** phase numbers here are version 2's. A `state.yaml` without `version:` is version 1, where the plan is Phase 9 and the implementation Phase 10: find phases by `name`, keep that file's numbers, never convert it (`WORKFLOW-VERSIONS.md` in that keel folder).

**Unit workflow:** when `state.yaml` has a top-level `unit:` block (work started with `keel start`, not from a Linear ticket), first read "Unit Workflow" in `/keel:project-manager` (its `references/unit.md`). Its rules replace this command's Linear, Slack and `~/git/ks-docs` steps.

## Auto-mode

Only while `auto.on` is set: read `references/auto-mode.md` now. It replaces plan mode and every question to the user below; the project's master approves the plan. "Planning only" still holds.

## Planning only

An absolute boundary, also for a "small" change or "just this one file":
- Never edit or create any file but the plan (and the phase's record in `state.yaml`): no source, config, schema or test file.
- No database migration, no dependency install, no other change to the codebase.
- No tasks created for it, no start on the implementation, no move of the Linear ticket to "In Progress" (Phase 4 does that).
- Allowed: reading files, research agents, writing the plan, discussing with the user.

About to edit another file: stop at once. Implementation is Phase 4, in its own session.

## Start

`{dir}` is the workflow folder, `$ARGUMENTS`. Without it, ask for the path (e.g. `workflow/jaswanth/tickets/kar-123`).

1. Read `{dir}/state.yaml`. A `project` root key is the retired 10-phase workflow: stop, and point the user to `keel start`.
2. The iteration number is the count of Phase 3's `iterations` (none: 1). The plan's file is `{dir}/resources/implementation-plan-{NN}.md`, `{NN}` that number zero-padded (`implementation-plan-01.md`).
3. Read the inputs yourself, in full (the whole file, never a part), before any agent starts: the ticket in full (`linear issue get {ticket.identifier}`), `{dir}/resources/user-context.md` if it exists, and `{dir}/resources/codebase-research.md`.
4. Iteration 2+: read the latest earlier plan (`implementation-plan-*.md`) in full; its checked boxes are work done. The new plan refers to it and covers only what is new or changed.
5. **Knowledge base:** grep `~/git/ks-docs/content/` (or start at `content/index.md`) for the feature, page, terms and business rules of this work, and read the matching concepts: who uses the feature, which rules and numbers it must respect, what integrations sync. A concept without a `verified` key is a lead to confirm in the code, not a fact. Their `## Known issues` are broken behavior the plan must not rely on: the plan names each one (the template says how).

Always tell the user when `state.yaml` is missing or lacks required fields (a ticket: `ticket.identifier`), when `linear issue get` fails or returns no data, and when `codebase-research.md` is missing or empty though Phase 2 was not skipped.

## Step 1: Understand

1. `codebase-research.md` is the research: don't repeat it. Start research agents, in parallel, only for what it leaves open or is out of date on; none when nothing is open. When Phase 2 was skipped, they do its research now. Each is a subagent told to use one skill: `keel:codebase-locator` finds files, `keel:codebase-analyzer` explains how code works, `keel:codebase-pattern-finder` finds similar features to model on. Ask for file:line references, give them the matching concept paths as leads, and have them use Serena's tools for symbol queries when Serena is available.
2. Read every file the agents name as relevant, in full, yourself. Verify each claim the plan rests on by reading its file yourself.
3. Check the ticket's description and acceptance criteria against the code: discrepancies, assumptions to verify, the true scope. Question vague requirements, ask "why" and "what about", find problems early; verify in the code, never assume.
4. Only then tell the user what you understand the work to be and what you found (current implementation, patterns, constraints, edge cases, with file:line). Ask only what the code cannot answer: a technical point that needs human judgment, business logic, a design preference.

## Step 2: Design

Never write the whole plan in one go: get the user's agreement at each major step, and let them change course.

1. When the user corrects you, read the files or folders they name, start agents for what the correction raises, and go on only once you have verified it yourself.
2. Anything else still open: agents as in Step 1. Wait for all of them.
3. Present the current state, the design options with pros and cons, and the open questions. Ask which approach fits. If the available information shows no approach, tell the user.

## Step 3: Outline

Once the approach is agreed, show an outline: a 1-2 sentence overview and the phases, each small enough to test alone, with what it accomplishes. Ask whether the phasing, its order and its granularity are right, and write details only after that feedback.

## Step 4: Write the plan

Read `references/plan-template.md`. In KarmaSuite (the `karmasuite/karmasuite` repository) read `references/karmasuite.md` too: it fills the places where the template asks for the project's own.

Write the plan in the template's structure, where plan mode keeps its plan (outside plan mode: in its own file, "Start", 2):
- **P0 requirements**, in every plan: what the change must meet, each with a test someone can follow with nothing else. The template has the full rules.
- Follow the project's conventions: its own rules, which its plugin added to this session's context at its start (a project without such a plugin has none).
- No open questions in the final plan: when one comes up, stop and research or ask at once. Every decision is made before the plan is final, so it is complete and can be acted on.

## Step 5: Finalize

1. **Approval:** present the plan for approval the way plan mode does, which also ends plan mode. Only outside plan mode ask in a message, with the plan's path and a short summary. On feedback, revise the plan and present it again.
2. **Save it:** once approved, write the whole plan, word for word, to its own file ("Start", 2). It is then ready for Phase 4.
