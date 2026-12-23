# A phase: prompt, checks and forms

For steps 4-5 of SKILL.md. Contents: the implementation subagent, the checks, the phase summary, the commit message, mismatch or stuck.

## The implementation subagent

One per task. Fill in `{dir}`, the task (`[...]`) and the project conventions. Every subagent works in the current folder: the project already runs in a worktree.

Start a subagent with this prompt:

```
You are implementing one task of an approved implementation plan.

PROJECT DIRECTORY: {dir}

YOUR TASK:
[The task's full description: files, changes, conventions]

IMPORTANT INSTRUCTIONS:
1. Read the research document FIRST: {dir}/resources/codebase-research.md
2. Read ALL files you will modify completely
3. Make the specified changes, following the project conventions below
4. Do NOT commit: the lead agent commits after verification
5. Do NOT ask questions: if something is unclear, describe the issue in your response
6. Report back: the files you modified and a summary of the changes

Project conventions: {the project's own rules that apply to this task, copied from this session's context, where the project's plugin put them at its start; 'none' when the project has none. The subagent does not get that context by itself.}
```

## The checks

After all tasks of a phase are done, and before the summary. Everything must pass before the user is asked to verify.

- **Type check:** once per phase. Run `quality-typecheck.sh` (it checks only the changed files) and fix what it reports. Where it is not on PATH, find the project's own type check (its README, package scripts, Makefile, CI config).
- **Tests:** run the existing tests yourself; hooks never run them. They must all still pass.
- **Format and lint:** only where the project's rules, the plan or the user ask for them.
- **No regressions:** related features still work.
- **Again after every later fix,** before its commit: a P0 that failed, the code review's issues, a change asked for before the release.
- Checks that still fail after several attempts: stop and tell the user.

## The phase summary

```
Phase [N] Complete

Tasks completed:
- [Task 1]: [files modified, summary]
- [Task 2]: [files modified, summary]

Automated verification:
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

1. For a quick check, read the specific files yourself. For a deep one, spawn a research subagent. Use one to debug a reported issue, to explore code the research doesn't cover, or to find similar patterns: "Use the skill `keel:codebase-pattern-finder`. Find examples of drag-and-drop implementation in the codebase."
2. Consider whether the codebase changed since the plan was written.
3. Put it to the user in this form (auto-mode: to the master as `question`, in the same form), and say what you tried and what went wrong:

```
Issue in Phase [N] (reported by subagent):
Expected: [what the plan says]
Found: [actual situation]
Why this matters: [explanation]

How should I proceed?
```
