# The analysis and the task list

For steps 2-3 of SKILL.md. `{dir}` is the workflow folder, `{NN}` the plan's number: fill them in, and the project conventions, before sending the prompt.

## The analysis subagent

One per run, before any task exists. It does all the reading of the plan and the deep thinking; you act on what it returns.

When the plan already has ticked boxes (`- [x]`), an earlier session did that work: trust it, go on from the first open box, and verify earlier work only if something seems off. Ask the user if unclear: "I see Phases 1-2 are marked complete. Should I continue from Phase 3?"

Start a subagent with this prompt:

```
You are analyzing an approved implementation plan. Understand it deeply and return a structured task list.

PROJECT DIRECTORY: {dir}

## Step 1: Read everything

Read all of these completely:
1. {dir}/resources/implementation-plan-{NN}.md (the plan)
2. {dir}/resources/codebase-research.md. Read it BEFORE exploring the codebase: it has the enum names, column mappings, helper functions and existing patterns
3. {dir}/state.yaml. With a `ticket:` block, fetch the Linear ticket: linear issue get {ticket.identifier}. With a `unit:` block instead, its description and source there; no Linear call
4. {dir}/resources/user-context.md (if it exists)
5. Every file the plan mentions

Search the codebase only for what these documents lack.

## Step 2: Ultrathink

Use MAXIMUM reasoning effort on the whole plan:
- How do the phases connect end to end?
- What depends on what among the tasks of each phase?
- Which tasks of a phase touch DIFFERENT files and can safely run in parallel?
- Which change the SAME files, or need another task's output, and must run in sequence?
- Can a task be split, so that less has to wait for it?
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
BLOCKED_BY: {the subjects of the tasks of the same phase it must wait for, or 'None'}

Project conventions: {the project's own rules, copied from this session's context, where the project's plugin put them at its start; 'none' when the project has none}. Write the ones that apply to a task into its CONVENTIONS: the subagent that implements it sees nothing else.

IMPORTANT: Be thorough. Every checkbox item in the plan must become a task; one already ticked (- [x]) is done and gets none. A phase whose boxes are all ticked is done: no task for its changes either. A task waits only for a task whose output it needs, or for the earlier one of two that change the same file; each starts as soon as those are done, so name no other.
The plan's "Docs" section, or a phase that changes only docs, comes last: name its tasks "Docs: {subject}" instead of "Phase {N}: ...", and leave out the P0 tests. Both are done after the PR.
```

## Tasks from the analysis

First look at your task list: keep the tasks an earlier session left that match, create no second copy. Else one task per TASK:
- **Its title:** the task's subject, in the imperative ("Phase 1: Add the due date column to the schema").
- **Its description:** its FILES, CHANGES and CONVENTIONS, and the path `{dir}/resources/codebase-research.md`.

Then record on each task which others block it:
- Those its BLOCKED_BY names. Two tasks of a phase that change the same file and don't name each other: the later waits for the earlier.
- A task of phase N+1 is blocked by every task of phase N, and a "Docs" task by every other one.

A task an ended session left in progress: look at what of it is in the code, then have the rest done.

**The list in the plan file** (no task list, or one that ends with the session or holds only titles): a `/keel:create_plan` plan has boxes only on its success criteria and P0 tests, not on its changes. Add each TASK to the plan as a `- [ ]` line at the end of its phase, under `### Tasks`. Those boxes are the task list the next session finds; tick one when its phase is committed, not when its subagent reports.
