# A phase: prompt, checks and forms

For steps 4-5 of SKILL.md. Contents: the implementation subagent, the checks, the phase summary, the commit message, mismatch or stuck.

## The implementation subagent

One per task. Fill in `{dir}`, the task (`[...]`) and the project conventions. Every subagent works in the current folder: the project already runs in a worktree.

```
Agent(
  subagent_type: "general-purpose",
  name: "impl-phase{N}-task{M}",
  description: "Implement [task subject]",
  prompt: "You are implementing one task of an approved implementation plan.

PROJECT DIRECTORY: {dir}

YOUR TASK:
[The task's full description: files, changes, conventions]

IMPORTANT INSTRUCTIONS:
1. Read the research document FIRST: {dir}/resources/codebase-research.md
2. Read ALL files you will modify completely (no limit/offset)
3. Make the specified changes, following the project conventions below
4. Do NOT commit: the lead agent commits after verification
5. Do NOT ask questions: if something is unclear, describe the issue in your response
6. Report back: the files you modified and a summary of the changes

Project conventions: {the project's own rules that apply to this task, copied from this session's context, where the project's plugin put them at its start; 'none' when the project has none. The subagent does not get that context by itself.}"
)
```

## The checks

After all tasks of a phase are done, and before the summary. Everything must pass before the user is asked to verify.

- **Format and lint** are the project's own, not this workflow's. Where the project's plugin brings them, its hooks format and lint at the end of every turn: no command to run.
- **Type check:** run the plugin's `quality-typecheck.sh` once per phase (it is not a hook; it checks only the changed files) and fix what it reports.
- **No `quality-typecheck.sh` on PATH:** the project has no such plugin, and no hook formats or lints. Find the project's own checks (its README, package scripts, Makefile, CI config), run them once and fix what they report.
- **Tests:** run the existing tests yourself; hooks never run them. They must all still pass.
- **No regressions:** related features still work.
- Checks that still fail after several attempts: stop and tell the user.

## The phase summary

```
Phase [N] Complete

Tasks completed:
- [Task 1]: [files modified, summary]
- [Task 2]: [files modified, summary]

Automated verification:
- Formatting/Linting: [handled by the project's hooks / PASS or FAIL of the project's own commands / the project has none]
- Typecheck: [PASS/FAIL, or "the project has none"]
- Tests: [PASS/FAIL]

Please verify the implementation. Once verified, I'll commit and proceed to Phase [N+1].
```

In auto-mode it is a progress note: leave out the last line.

## The commit message

One commit per phase. The id is the ticket's, from `state.yaml` (it is also in its Linear URL).

```
type(scope): (KAR-XXXX) description

feat(GL): (KAR-1234) add DueDate field to QBO transaction
fix(engines): (KAR-1235) correct allocation calculation for multi-fund
refactor(prisma): (KAR-1236) alphabetize Organization model attributes
```

## Mismatch or stuck

A subagent reports that the code differs from the plan, or something isn't working:

1. For a quick check, read the specific files yourself. For a deep one, spawn a research subagent. Use one to debug a reported issue, to explore code the research doesn't cover, or to find similar patterns: `Agent(subagent_type: "keel:codebase-pattern-finder", prompt: "Find examples of drag-and-drop implementation in the codebase")`.
2. Consider whether the codebase changed since the plan was written.
3. Put it to the user in this form (auto-mode: to the master as `question`, in the same form), and say what you tried and what went wrong:

```
Issue in Phase [N] (reported by subagent):
Expected: [what the plan says]
Found: [actual situation]
Why this matters: [explanation]

How should I proceed?
```
