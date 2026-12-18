# The analysis and the task list

For steps 2-3 of SKILL.md. `{dir}` is the workflow folder, `{NN}` the plan's number: fill them in, and the project conventions, before sending the prompt.

## The analysis subagent

One per run, before any task exists. It does all the reading of the plan and the deep thinking; you act on what it returns.

When the plan already has ticked boxes (`- [x]`), an earlier session did that work: trust it, go on from the first open box, and verify earlier work only if something seems off. Ask the user if unclear: "I see Phases 1-2 are marked complete. Should I continue from Phase 3?"

```
Agent(
  subagent_type: "general-purpose",
  name: "plan-analyzer",
  description: "Ultrathink analysis of implementation plan",
  prompt: "You are analyzing an approved implementation plan. Understand it deeply and return a structured task list.

PROJECT DIRECTORY: {dir}

## Step 1: Read everything

Read all of these completely (no limit/offset):
1. {dir}/resources/implementation-plan-{NN}.md (the plan)
2. {dir}/resources/codebase-research.md. Read it BEFORE exploring the codebase: it has the enum names, column mappings, helper functions and existing patterns
3. {dir}/state.yaml. With a `ticket:` block, fetch the Linear ticket: linear issue get {ticket.identifier}. With a `unit:` block instead, its description and source there; no Linear call
4. {dir}/resources/user-context.md (if it exists)
5. Every file the plan mentions

Use Grep/Glob on the codebase only for what these documents lack.

## Step 2: Ultrathink

Use MAXIMUM reasoning effort on the whole plan:
- How do the phases connect end to end?
- What depends on what among the tasks of each phase?
- Which tasks of a phase touch DIFFERENT files and can safely run in parallel?
- Which change the SAME files, or need another task's output, and must run in sequence?
- Any gaps, ambiguities or conflicts in the plan?

## Step 3: Clarifying questions

List every ambiguity, missing piece of context and decision that needs the user. If there is none, say so explicitly.

## Step 4: The task list

Return it in this EXACT format:

### CLARIFYING QUESTIONS
- [Question 1]
- [Question 2]
- (or 'None')

### TASK LIST

For each task:
TASK: Phase {N}: {imperative subject}
FILES: {comma-separated list of the files to read and modify}
CHANGES: {the exact changes to make, in detail}
CONVENTIONS: {the project's conventions that apply to this task, written out}
PARALLEL_GROUP: {phase number}.{group letter} (same group = can run in parallel; tasks sharing files get different groups in the same phase)
BLOCKED_BY: {the task subjects this depends on, or 'None'}

Project conventions: {the project's own rules, copied from this session's context, where the project's plugin put them at its start; 'none' when the project has none}. Write the ones that apply to a task into its CONVENTIONS: the subagent that implements it sees nothing else.

IMPORTANT: Be thorough. Every checkbox item in the plan must become a task; one already ticked (- [x]) is done and gets none. A phase whose boxes are all ticked is done: no task for its changes either. Group the tasks of a phase by the files they touch: same files = different parallel group (sequential), different files = same parallel group (parallel)."
)
```

## Tasks from the analysis

Tasks an earlier session left (`TaskList`): keep the ones that match, create no second copy. Else one `TaskCreate` per TASK:
- `subject`: the task's subject, in the imperative ("Phase 1: Add DueDate column to Prisma schema").
- `description`: its FILES, CHANGES and CONVENTIONS, and the path `{dir}/resources/codebase-research.md`.
- `activeForm`: the subject in the present continuous ("Adding DueDate column to Prisma schema").

Then the blocks, with `TaskUpdate` and `addBlockedBy`, from PARALLEL_GROUP and BLOCKED_BY:
- A task of phase N+1 is blocked by every task of phase N.
- In one phase, tasks with different group letters share files: they run one after the other, the later blocked by the earlier.
- In one phase, tasks with the same group letter get no block: they can run in parallel.

**No task tool:** a `/keel:create_plan` plan has boxes only on its success criteria and P0 tests, not on its changes. Add each TASK to the plan as a `- [ ]` line at the end of its phase, under `### Tasks`. Those boxes are the task list; tick one when its phase is committed, not when its subagent reports.
