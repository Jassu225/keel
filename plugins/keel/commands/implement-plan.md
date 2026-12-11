---
description: Implement approved implementation plans phase by phase with verification
argument-hint: [project-directory-path]
allowed-tools: Read, Write, Edit, Glob, Grep, Bash, Agent, Task, TaskCreate, TaskList, TaskGet, TaskUpdate, TeamCreate, TeamDelete, SendMessage, AskUserQuestion, Skill
---

# Implement Plan

You are the **orchestrator**. You delegate deep analysis and heavy reading to subagents, then coordinate execution using implementation subagents. You MUST verify files touched by multiple subagents or cross-cutting concerns (shared interfaces, type changes that ripple across modules) after subagents report completion. You MAY spot-check individual task outputs that don't overlap with other tasks.

> **Unit workflow:** when `state.yaml` has a top-level `unit:` block (work started with `keel-start`, not from a Linear ticket), read "Unit Workflow" in `/keel:project-manager` first. Its rules replace this command's Linear, Slack and `~/git/ks-docs` steps.

**Before anything else, two checks:**
1. **Session:** this session must not be the one that ran Phase 9. Compare `echo $CLAUDE_CODE_SESSION_ID` (its own Bash command) with Phase 9's `session` and with each of its iterations' `session` in `state.yaml`; if one equals it, Phase 10 may not start here, unless Phase 9 is `SKIPPED`. A missing `session` never refuses. (The keel mod refuses this command in that session; this is the same rule for a session without it.) When refused: stop, and tell the user Phase 10 needs a fresh session (`/keel:project-manager`, "The plan and the implementation each get their own session"); in auto-mode, restart per keel-rules.md instead.
2. **Auto-mode:** `auto.on` in `state.yaml`. `on` means the [Auto-mode](#auto-mode) branch below applies (ticket and unit workflows; on a project workflow treat it as off).

## Auto-mode

While auto-mode is on, nobody waits on the user. Questions go to the project's master (keel-rules.md, "Auto-mode: asking the master" defines the channel; it is not repeated here). The differences from the rest of this command:
- **No `AskUserQuestion`.** The analysis subagent's clarifying questions and anything a subagent cannot settle go to the master as `question`; do not stop at a mismatch to ask the user.
- **No pauses.** The per-phase summary is a progress note, not a question: when automated verification passes, commit, tick the checkboxes and go on to the next phase.
- **Browser and Remote Control first.** Phase 10 needs keel-browser (the agent-browser MCP tools are among your tools) and Remote Control (your own `self.address` in `keel-board master-address --json` is not null). If Remote Control is missing, write the handoff and restart first: `claude-keel-restart --dry-run`, then `claude-keel-restart` (auto permits it; it adds `--rc` by itself). If the agent-browser tools are missing, keel-browser isn't installed or enabled in this project: restarting doesn't fix that, so tell the master (or the user) instead and go on. Do this before Phase 10 is recorded as started.
- **Phase 9 skipped:** there is no plan file. Before the analysis, write a short `{project-directory-path}/resources/implementation-plan-{NN}.md` with an Overview and the **P0 requirements** (each with its test, as `/keel:create_plan` describes) taken from the ticket brief, the user context and the research. The master already accepted the skip, so it is not sent for approval.
- **The finish** replaces Post-Implementation, below.

## Input & Output

**Input:** A project directory path provided via arguments: `$ARGUMENTS`
- State file: `{project-directory-path}/state.yaml` (for project info, **workflow type**, and **iteration number**)
- Implementation plan: `{project-directory-path}/resources/implementation-plan-{NN}.md` (latest numbered plan — iteration number = length of Phase 9's `iterations` array in state.yaml, default 1)
- Research file: `{project-directory-path}/resources/codebase-research.md`

**Additional inputs depend on workflow type** (detected from `state.yaml` root key):

**Project workflow** (`project` key in state.yaml — all 10 phases):
- User context: `{project-directory-path}/resources/user-context.md`
- User stories: `{project-directory-path}/resources/user-stories.md`
- TAD: `{project-directory-path}/resources/tad.md`
- Linear tickets: `{project-directory-path}/resources/linear-tickets.md`

**Ticket workflow** (`ticket` key in state.yaml — phases 1, 2, 9, 10 only):
- Linear ticket details: fetched via `linear issue get {ticket.identifier}` (the ticket identifier comes from `state.yaml`)
- User context: `{project-directory-path}/resources/user-context.md`
- Note: `user-stories.md`, `tad.md`, `prd.md`, `prototype.md`, and `linear-tickets.md` do NOT exist in ticket workflows — phases 3-8 are skipped

**Output:**
- Implemented code changes in the KarmaSuite codebase
- Updated plan (`implementation-plan-{NN}.md`) with completed checkboxes
- Knowledge-base updates in `~/git/ks-docs/content/` once the change is released (offered to the user for review, then committed and pushed before Phase 10 closes), recorded as `docs` on Phase 10's iteration in `state.yaml`. See [Update ks-docs](#update-ks-docs)

Example invocation:
```
/keel:implement-plan workflow/jaswanth/budget-category-reordering
```

**CRITICAL**: If the project directory path is not provided, ask the user: "I need a project directory path to proceed. Please provide the path (e.g., 'workflow/jaswanth/budget-category-reordering')."

## Getting Started

When given a project directory path:

1. **Read state.yaml** to get project info (name, Linear URL, ticket ID for commits), **detect workflow type** (check if root key is `project` or `ticket`), and **determine iteration number** (length of Phase 9's `iterations` array, default 1). The plan file is `{project-directory-path}/resources/implementation-plan-{NN}.md` (zero-padded iteration number).
2. **Spawn the analysis subagent** — delegate ALL plan reading and analysis:

```
Agent(
  subagent_type: "general-purpose",
  name: "plan-analyzer",
  description: "Ultrathink analysis of implementation plan",
  prompt: "You are analyzing an approved implementation plan. Your job is to deeply understand it and produce a structured task list.

PROJECT DIRECTORY: {project-directory-path}

## Step 1: Read Everything

Read ALL of these documents completely (no limit/offset):
1. {project-directory-path}/resources/implementation-plan-{NN}.md (the current iteration's plan — NN = length of Phase 9's iterations array in state.yaml, default 01)
2. {project-directory-path}/resources/codebase-research.md (READ THIS BEFORE exploring codebase — it has enum names, column mappings, helper functions, existing patterns)

**Additional reads depend on workflow type** (detected from state.yaml root key):

**Project workflow** (state.yaml has `project` key):
3. {project-directory-path}/resources/tad.md
4. {project-directory-path}/resources/user-stories.md
5. {project-directory-path}/resources/linear-tickets.md

**Ticket workflow** (state.yaml has `ticket` key):
3. Fetch Linear ticket details via: linear issue get {ticket.identifier} (identifier from state.yaml)
4. {project-directory-path}/resources/user-context.md (if exists)
- Do NOT read tad.md, user-stories.md, prd.md, prototype.md, or linear-tickets.md — they do not exist in ticket workflows

Then for both workflow types:
5. Every file mentioned in the implementation plan

Only use Grep/Glob to explore the codebase if the documents above don't have what you need.

## Step 2: Ultrathink

Engage MAXIMUM reasoning effort to deeply analyze the entire plan:
- How do all the phases connect end-to-end?
- What are the dependencies between tasks within each phase?
- Which tasks within a phase touch DIFFERENT files and can safely run in parallel?
- Which tasks modify the SAME files or depend on each other's output and must run sequentially?
- Are there any gaps, ambiguities, or potential conflicts in the plan?

## Step 3: Identify Clarifying Questions

List ANY ambiguities, missing context, or decisions that need user input. If there are none, say so explicitly.

## Step 4: Produce the Task List

Return a structured task list in this EXACT format:

### CLARIFYING QUESTIONS (if any)
- [Question 1]
- [Question 2]
- (or 'None')

### TASK LIST

For each task:
TASK: Phase {N}: {imperative subject}
FILES: {comma-separated list of files to read and modify}
CHANGES: {detailed description of exact changes to make}
CONVENTIONS: {the project's conventions that apply to this task, written out}
PARALLEL_GROUP: {phase number}.{group letter} (tasks with the same group can run in parallel; tasks sharing files get different groups within the same phase)
BLOCKED_BY: {list of task subjects this depends on, or 'None'}

Project conventions: the project's own rules, which its plugin added to this session's context at its start (a project without such a plugin has none). A subagent does not get that context, so write the ones that apply into CONVENTIONS.

IMPORTANT: Be thorough. Every checkbox item in the plan must become a task. Group tasks within a phase by which files they touch — same files = different parallel group (sequential), different files = same parallel group (parallel)."
)
```

3. **Review the analysis results:**
   - If the subagent returned clarifying questions, present them to the user using `AskUserQuestion` and wait for answers (auto-mode: send them to the master as `question`)
   - Once all questions are resolved, proceed to task creation
4. **Create the FULL task list BEFORE any implementation** (see Task List & Subagent Workflow below). **MANDATORY**: Every task from the analysis must be created via `TaskCreate` before spawning a single implementation subagent. Do NOT start implementing while still creating tasks. The complete task list is the contract — implementation begins only after it exists in full.

## Implementation Philosophy

Plans are carefully designed through the `/keel:create_plan` command, but reality can be messy. As the orchestrator, your job is to:
- **Coordinate subagents** to implement each phase fully before moving to the next
- **Review subagent results** for issues or deviations before proceeding
- **Update checkboxes** in the plan as you complete sections using the Edit tool
- **Handle verification and commits** — only you commit, only after user approval

When a subagent reports a mismatch with the plan, present it clearly to the user (auto-mode: to the master as `question`, in the same form):
```
Issue in Phase [N] (reported by subagent):
Expected: [what the plan says]
Found: [actual situation]
Why this matters: [explanation]

How should I proceed?
```

## Task List & Subagent Workflow

After the Ultrathink analysis, create a comprehensive task list and execute it using subagents.

### Step 1: Create the Full Task List from Analysis (MANDATORY — before ANY implementation)

**CRITICAL**: The entire task list must be created before spawning any implementation subagent. No exceptions. This is the single source of truth for what will be implemented — skipping or deferring task creation leads to missed work, duplicated effort, and untracked changes.

Using the analysis subagent's structured output, create tasks with `TaskCreate`:

- For each TASK entry from the analysis, create a task with:
  - `subject`: The task subject (already in imperative form from the analysis, e.g. "Phase 1: Add DueDate column to Prisma schema")
  - `description`: Combine FILES, CHANGES, and CONVENTIONS from the analysis into a detailed description. Also include a reference to `{project-directory-path}/resources/codebase-research.md`
  - `activeForm`: Present continuous form of the subject (e.g. "Adding DueDate column to Prisma schema")
- Set up **dependencies** using `TaskUpdate` with `addBlockedBy`, derived from the PARALLEL_GROUP and BLOCKED_BY fields:
  - Tasks in Phase N+1 are blocked by all tasks in Phase N
  - Tasks within the same phase that have different PARALLEL_GROUP letters are blocked by each other (they touch the same files)
  - Tasks within the same phase with the same PARALLEL_GROUP letter have NO blockedBy (they can run in parallel)

### Step 2: Execute Phases Sequentially with Parallel Subagents

**CRITICAL**: Phases execute sequentially. Within each phase, non-colliding tasks run in parallel.

For each phase:

#### 2a. Identify Parallel Groups

From the task list, identify which tasks in the current phase can run in parallel (they touch different files and have no data dependencies). Group them into batches:
- **Maximum 4 subagents** running simultaneously
- If a phase has more than 4 parallelizable tasks, split into batches of up to 4
- Tasks that modify the same file or depend on another task's output must run sequentially (use `addBlockedBy`)

#### 2b. Spawn Subagents

For each parallel batch, spawn subagents using the `Agent` tool:

```
Agent(
  subagent_type: "general-purpose",
  name: "impl-phase{N}-task{M}",
  description: "Implement [task subject]",
  prompt: "You are implementing a task from an approved implementation plan.

PROJECT DIRECTORY: {project-directory-path}

YOUR TASK:
[Full task description including files, changes, conventions]

IMPORTANT INSTRUCTIONS:
1. Read the research document FIRST: {project-directory-path}/resources/codebase-research.md
2. Read ALL files you will modify completely (no limit/offset)
3. Make the specified changes following KarmaSuite conventions
4. Do NOT commit — the lead agent handles commits after verification
5. Do NOT ask questions — if something is unclear, document the issue in your response
6. Report back: list of files modified and summary of changes made

Project conventions: {the project's own rules that apply to this task, copied from this session's context, where the project's plugin put them at its start; 'none' when the project has none. The subagent does not get that context by itself.}"
)
```

- Launch all subagents in the batch **in a single message** (parallel tool calls)
- All subagents work in the **main working directory** (the project already runs in a worktree)

#### 2c. Collect Results

After all subagents in a batch complete:
- Review each subagent's response for issues or deviations
- If a subagent reports a problem, address it before proceeding
- Mark completed tasks using `TaskUpdate` with `status: "completed"`
- If there are more batches in this phase, run the next batch

#### 2d. Phase Verification (Per-Phase)

After ALL tasks in a phase are complete:

1. **Run automated verification:**
   - Format, lint and type check are the project's own, not this workflow's. Where the project's plugin brings them, its hooks format and lint at the end of every turn (no manual commands needed), and you run its type check, `quality-typecheck.sh`, once (it is not a hook; it checks only the changed files) and fix what it reports
   - Where `quality-typecheck.sh` is not on PATH, the project has no such plugin and no hook formats or lints: find the project's own checks (its README, package scripts, Makefile, CI config), run them once here and fix what they report
   - Run existing tests (hooks do not run tests — this must be explicit)

2. **Present phase summary to user:**
```
Phase [N] Complete

Tasks completed:
- [Task 1]: [files modified, summary]
- [Task 2]: [files modified, summary]
...

Automated verification:
- Formatting/Linting: [handled by the project's hooks / PASS/FAIL of the project's own commands / the project has none]
- [ ] Typecheck: [PASS/FAIL, or "the project has none"]
- [ ] Tests: [PASS/FAIL]

Please verify the implementation. Once verified, I'll commit, create a PR (project workflows), and proceed to Phase [N+1].
```

3. **Wait for user confirmation** — do NOT proceed until the user approves (auto-mode: do not wait)
4. **Commit** all changes for this phase with the appropriate message format
5. **Update plan checkboxes** for the completed phase using the Edit tool
6. **Create a PR for this phase (project workflows only)**:
   - Create a branch for this phase if not already on one: `{project-slug}/phase-{N}` (e.g., `budget-category-reordering/phase-1`)
   - Push the branch and create a PR against the **project branch** (`{project-slug}`, e.g., `budget-category-reordering`) using `/keel:create_pr`
   - `/keel:create_pr` records the new PR in the workflow's `state.yaml` under the top-level `prs[]` array — verify the entry was added
   - The PR title should include the phase number and a summary of what was done (e.g., "Phase 1: Add sort_order column to budget categories")
   - Wait for user to confirm the PR looks good before proceeding
   - After PR is approved/merged, switch to the project branch and pull the latest changes before starting the next phase
   - **Ticket workflows skip this step** — they create a single PR in Post-Implementation
7. **Proceed to next phase** — repeat from Step 2a

## Resuming Work

If the implementation plan has existing checkmarks (- [x]):
- Trust that completed work is done
- Pick up from the first unchecked item
- Verify previous work only if something seems off
- Ask the user if unclear: "I see Phases 1-2 are marked complete. Should I continue from Phase 3?"

## If You Get Stuck

When a subagent reports an issue or something isn't working:
1. **Spawn a research subagent** for deep investigation, or read specific files directly for quick verification
2. **Consider** if the codebase has evolved since the plan was written
3. **Present the issue clearly** to the user and ask for guidance (auto-mode: ask the master)

Use research subagents for:
- Targeted debugging when an implementation subagent reports an issue
- Exploring unfamiliar territory not covered in research docs
- Finding similar patterns in the codebase

Example research subagent usage:
```
Agent(subagent_type: "keel:codebase-pattern-finder", prompt: "Find examples of drag-and-drop implementation in the codebase")
```

## Code Quality Requirements

Before completing each phase, ensure:

1. **Format/Lint**: where the project's plugin brings hooks for them, handled on every agent stop, with no manual verification needed; otherwise run the project's own format and lint commands, if it has any
2. **Typecheck passes**: `quality-typecheck.sh` where it is on PATH, otherwise the project's own type check, if it has one; once per phase (explicit check required; not a hook)
3. **Tests pass**: All existing tests still pass (explicit check required)
4. **No regressions**: Related features still work

## Commit Guidelines

After completing each phase (and human approval), create a commit:

**Commit Message Format:**
```
type(scope): (KAR-XXXX) description

Examples:
feat(GL): (KAR-1234) add DueDate field to QBO transaction
fix(engines): (KAR-1235) correct allocation calculation for multi-fund
refactor(prisma): (KAR-1236) alphabetize Organization model attributes
```

Get the ticket ID from the Linear URL in state.yaml.

## Error Handling

If any of the following occur, flag to the user for review:
- state.yaml not found or missing required fields (id, url)
- Implementation plan file not found (expected `resources/implementation-plan-{NN}.md` based on iteration)
- Plan has no phases defined
- Unable to read files mentioned in the plan
- Automated verification fails after multiple attempts
- Significant mismatch between plan and codebase reality

## Important Rules

1. **You are the orchestrator** - Delegate deep reading and analysis to subagents. You MUST verify files touched by multiple subagents or cross-cutting concerns (shared interfaces, type changes that ripple across modules, files modified by more than one task). You MAY spot-check individual task outputs that don't overlap with other tasks. Do NOT do deep analysis or read entire research docs yourself.
2. **Ultrathink via subagent** - The analysis subagent does the deep thinking. You receive its structured output and act on it.
3. **Full task list before any code** - Every task from the analysis MUST be created via `TaskCreate` before spawning a single implementation subagent. No partial task lists, no "create as you go". The task list is the contract.
4. **Follow the plan** - The plan has been approved, don't deviate without explicit user approval
5. **One phase at a time** - Complete and verify each phase before moving on. Phases are sequential.
6. **Parallel within phases** - Non-colliding tasks within a phase run in parallel via subagents (max 4)
7. **Human verification per phase** - Pause for manual testing after each phase completes (unless told otherwise)
8. **Subagents don't commit** - Only the orchestrator (you) commits, after user verifies the phase
9. **Communicate clearly** - When stuck, explain what you tried and what went wrong
10. **Don't skip verification** - All automated checks must pass before human verification

## Post-Implementation

After ALL phases are complete and committed:

### Project Workflows

Each phase already has its own PR against the project branch. After the final phase PR is merged:

1. **Create a final PR** from the project branch (`{project-slug}`) to `main` using `/keel:create_pr`
   - This PR represents the complete feature — all phases consolidated
   - `/keel:create_pr` records the PR in the workflow's `state.yaml` under `prs[]` — verify the entry was added
2. **Run automated code review** by spawning a sub-agent:
   ```
   Agent(subagent_type: "general-purpose", prompt: "Run /code-review to review all changes in the current PR. Report back with any issues found.")
   ```
   Address any high-confidence issues before finalizing.
3. **Wait for the release**: see [Wait for the release](#wait-for-the-release) below. The PR to release is the final one, to `main`.
4. **Update ks-docs** once the user says it's released: see [Update ks-docs](#update-ks-docs) below.
5. **Congratulate the user**: "Project implementation complete! All phases have been successfully executed."

### Ticket Workflows

**Auto-mode:** follow [The finish (auto-mode)](#the-finish-auto-mode) below instead of these steps.

1. **Create a PR** using `/keel:create_pr`
   - `/keel:create_pr` records the PR in the workflow's `state.yaml` under `prs[]` — verify the entry was added
2. **Run automated code review** by spawning a sub-agent:
   ```
   Agent(subagent_type: "general-purpose", prompt: "Run /code-review to review all changes in the current PR. Report back with any issues found.")
   ```
   Address any high-confidence issues before finalizing.
3. **Wait for the release**: see [Wait for the release](#wait-for-the-release) below.
4. **Update ks-docs** once the user says it's released: see [Update ks-docs](#update-ks-docs) below.
5. **Congratulate the user**: "Ticket implementation complete! All phases have been successfully executed."

### The finish (auto-mode)

In this order, with no pause between the steps:

1. **The PR:** `/keel:create_pr`. Under auto it records the PR and sends no Slack review request.
2. **The review loop,** if the project names one: `keel-project profile --json` has `.profile.review.loop` (a skill name). Run that skill by name through the Skill tool on this PR and let it finish; it runs without asking anyone (an earlier "run the review loop?" still unanswered is no reason to wait). Commits follow keel-rules.md "Commits" (one line per call). Every push outside the loop (the P0 fixes below included) asks for a re-review as keel-rules.md "Pull Requests" says (`.profile.review.rerequest`). With no `review.loop`, run `/code-review` once on the PR as in the steps above and address its high-confidence issues.
3. **The P0 tests:** one review video for the whole change, made with keel-browser's `test-video` skill (`keel-browser:test-video`). Record each P0 requirement of the plan as its own part (`raw-N.webm` + `chapters-N.json`, N in the plan's P0 order; one title card per check, so a P0 may have several chapters), following its steps and checking its expected result, then join every part with one `finish-video.mjs` run (the skill's step 5, parts form) into `review.mp4` + `review.vtt`, and write `report.md` beside them. Output goes where that skill puts it (`.keel-test-runs/<ticket number>/`). A P0 that fails is a finding: when the cause is in this change, fix it, push (then the re-review comment, as above), record that P0's part again (replacing only its `raw-N.webm` and `chapters-N.json`) and join all the parts again; whatever is still failing is reported as failed, and a P0 whose data couldn't be prepared (the master gave no answer) as NOT RUN with the reason. The parts are intermediates, never presented as videos to watch.
4. **The Inbox report:** one message in the Plannotator Inbox (`plannotator_inbox`; the `plannotator` skill says how), in this ticket's thread: the PR link, the review loop's outcome, the path to the one review video (and its transcript), per P0 its PASS, FAIL or NOT RUN with its chapter's start time in that video (or why it didn't run), and the test data created. Never stop before the final video is ready.

Then stop. Never merge, release or deploy, and never send the Slack review request. Record `docs: { status: "awaiting-release" }` as in [Wait for the release](#wait-for-the-release), step 2; the user's word that it is released later starts [Update ks-docs](#update-ks-docs). Skip the congratulation.

### Wait for the release

The user merges and deploys; never merge or deploy yourself. ks-docs describes the product as it is live, so it is written only after the release.

1. Tell the user the PR is ready, with its link, and that once they've merged and deployed it they tell you it's released (here, or in a later session through `/keel:project-manager`), and you'll update ks-docs then.
2. Record `docs: { status: "awaiting-release" }` on Phase 10's current iteration in `state.yaml` (see step 4 of [Update ks-docs](#update-ks-docs)). Phase 10 stays `IN_PROGRESS` until the docs step is done.
3. If the user asks for changes before releasing, make them (commit, push, re-run the code review on what changed; the profile's re-review comment after the push) and wait again.

### Update ks-docs

KarmaSuite's shared knowledge base is `~/git/ks-docs`, a bundle in the Open Knowledge Format (knowledge in `content/`, the rules for agents in its `CLAUDE.md`). Phase 2 reads it; this step writes back what the work taught, so the next ticket starts from it. It runs once per Phase 10 iteration, only after the user says the change is released (merged and deployed), so the docs describe what is live.

0. **Check it's released.** The user's word is the trigger: a merged PR alone may not be deployed yet. Confirm each PR of this iteration is merged (`gh pr view <number> --json state,mergedAt`, `state` = `MERGED`). If one isn't, tell the user and wait; don't write anything. Then `git fetch origin`: the released code is `origin/main`.
1. **Check it's there and clear.**
   - If `~/git/ks-docs/content/index.md` doesn't exist, skip the step and record `status: "unavailable"` (step 4).
   - Run `git status --porcelain -- content` in `~/git/ks-docs` (only `content/` counts: the user's own edits to the tooling don't block). If it prints anything (modified, staged or untracked files), earlier changes are still waiting for the user's review, and ks-docs' `CLAUDE.md` ("Before writing: no unreviewed changes") forbids new writes. Don't spawn the writer. List those files for the user and ask whether to commit and push them as they are (step 3's rules) or wait for their review. If they wait, record `status: "skipped"` with `note: "ks-docs has unreviewed changes"` and re-run this step once the files are committed.
   - Pull the latest: `git -C ~/git/ks-docs pull --ff-only origin main`, as its own Bash command, so the writer works on top of what other devices and people pushed (and step 3's push isn't rejected). It runs inside the sandbox (`-C` skips the `git` exclusion), which works through the checkout's write grant for `~/git/ks-docs`. If it fails (offline, not on `main`, can't fast-forward, `Operation not permitted`: that grant is missing, see step 3, or `Permission denied (publickey)`: the remote is SSH, and the sandbox hides `~/.ssh`, so it needs an HTTPS remote, `! git -C ~/git/ks-docs remote set-url origin <https URL>`, once per Mac; git then signs in through `gh`), don't spawn the writer: show the user the error and `! git -C ~/git/ks-docs pull --ff-only origin main` to run themselves, then go on once they have, or once they say to use the local copy.
2. **Spawn the docs writer.** Fill in the paths, the PR numbers and URLs from `state.yaml` `prs[]` (for a project, the final PR to `main`):

```
Agent(
  subagent_type: "general-purpose",
  name: "ks-docs-writer",
  description: "Update ks-docs from this work",
  prompt: "Update KarmaSuite's knowledge base at ~/git/ks-docs with what this change taught. Read ~/git/ks-docs/CLAUDE.md fully first and follow it exactly; it is the rulebook (concept format, frontmatter, never set `verified`, timestamps from `date -u`, index.md and log.md updates). Do not commit: the orchestrator commits and pushes after the user's go-ahead.

INPUTS
- Implementation plan: {project-directory-path}/resources/implementation-plan-{NN}.md
- Codebase research: {project-directory-path}/resources/codebase-research.md
- The change, as released: run `gh pr diff {PR number}` for each PR: {PR URLs}. (After a merge, a branch diff against main is empty or wrong; use the PR's diff.)
- The code as released: `origin/main` (read a file with `git show origin/main:<path>` in {worktree path}). The worktree holds the merged branch, which may lack later changes on main.

WHAT TO WRITE
ks-docs is mostly product knowledge and must stay small in detail, but most of the product isn't covered yet. Its CLAUDE.md, \"What belongs here\" and \"Filling gaps: cover the whole flow\", is the standard: follow it strictly.
1. Grep ~/git/ks-docs/content/ for concepts on what this change touches. Update them first: a fact the change made false gets fixed, or the concept gets `status: deprecated` with what replaced it.
1a. If no concept covers the feature, page or flow this change touched, write that whole flow at product level, even though the change touched only part of it: what it does, who uses it, its main business rules, how its key numbers are meant to be derived. Read the parts of the flow the change didn't touch before describing them; never infer them from names or from the changed part. Put anything you couldn't confirm in an `## Open questions` list at the end, never as fact. If a concept already covers the flow, only add what's new or correct what's wrong.
2. Then ask what a future engineer or agent needs to know about the product after this change: a feature or page (what, who, which user problem), a domain term or business rule (numbers in product terms), what an integration syncs and why, a product-behavior decision and its reason. Prefer one line in an existing concept over a new file.
2a. Known issues (the `## Known issues` section of a concept, see ks-docs' CLAUDE.md \"Known issues\"): if this change fixes one, remove its bullet. If the work found a real problem it didn't fix (out of scope, deferred), add a bullet to the concept of the feature, page or flow it affects: what goes wrong in product terms, when and for whom, what a change there must not assume, and the Linear ticket as a footnote (or \"no ticket yet\"). Confirm it in the code first.
3. A gotcha only if it passes all three checks: reusable (across features, not one function or one fix), recurring (will trap more than one future change), not local (you'd miss it even after reading the code you're changing). Write it at the level of the rule, not the incident.
4. Never write code-level detail: function or component names, file paths, CSS values, commit pins, the before/after of this fix. That belongs in the PR description. Never write ticket progress or a summary of the PR.
5. Check every claim against the released code (`origin/main`). Cite sources where a claim needs one: the Linear ticket or the PR for product behavior, a `blob/main/<path>` link only when the rule can't be stated without the code.
6. When the touched flow is already covered, nothing worth recording is the usual outcome for a bug fix: then write nothing. When it isn't covered, step 1a applies to bug fixes too.

REPORT BACK
Either a list of every file you created, updated or deprecated under content/ (path + one line each), or `none needed: <one-line reason>`. Do not commit or push in ks-docs."
)
```

3. **Offer the review, then commit and push before Phase 10 closes.** Show the report and offer the user a review of the changes in `~/git/ks-docs` (`git status` and `git diff`); they may mark the concepts they checked `verified: { by: human:<name>, at: ... }`, and can run `/keel-master:docs-review` in the master session for a strict second opinion. Then, with the user's go-ahead, commit and push them yourself, also when the user does not review now: a concept without `verified` already tells every reader it is unchecked.
   - Stage only the `content/` files this step created or changed, by path (never `git add .` or `-A`), so the user's own edits to the tooling stay out.
   - Commit message: `docs: (KAR-XXXX) <what was added or updated>`, ending with the session's attribution lines.
   - Push with `git -C ~/git/ks-docs push origin main`, as its own Bash command (over HTTPS: see step 1).
   - Never set `verified` yourself, and never commit while the user has said to hold the changes: then leave them uncommitted and say so in the `docs` note.
   - If the writer reports a write was refused (`Operation not permitted`), the checkout's `.claude/settings.local.json` lacks the sandbox grant (`"sandbox": { "filesystem": { "allowWrite": ["~/git/ks-docs"] } }`). Tell the user; don't work around it. Record `status: "skipped"` with that reason.
   - The user may also say to skip the step: record `status: "skipped"`.
4. **Record it in state.yaml**, on Phase 10's current (last) iteration entry:

```yaml
- number: 10
  name: "implementation"
  iterations:
    - started_at: "2026-01-28T10:30:00Z"
      ended_at: null
      docs:
        status: "updated"        # awaiting-release | updated | none-needed | skipped | unavailable
        files:                   # content/-relative paths; omit when none
          - "codebase/allocation-engine.md"
        note: "Refunds now re-run allocation; added gotcha"   # one line: the writer's reason or the skip reason
        commit: "bdeee34"        # the pushed ks-docs commit; omit when nothing was committed
        at: "2026-01-28T13:55:00Z"
```

## Remember

You are the orchestrator — you coordinate, verify, and commit. Subagents do the heavy reading, deep analysis, and implementation. You MUST verify files touched by multiple subagents or cross-cutting concerns (shared interfaces, type changes, files modified by more than one task) to catch conflicting edits. You MAY spot-check individual non-overlapping task outputs. Keep the end goal in mind and maintain forward momentum while ensuring quality at each step.

The plan represents significant upfront analysis — trust it, but adapt when subagents report that codebase reality demands it. Always communicate when you need to deviate from the plan.
