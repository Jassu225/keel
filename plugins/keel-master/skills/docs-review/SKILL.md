---
name: docs-review
description: Strictly review the pending (uncommitted) changes in the project's knowledge base - its own rules and format, product knowledge vs code detail, the three gotcha checks, size and duplication - and report a per-file verdict (keep, trim, discard) with scores. Report only - never edits, deletes, verifies or commits. Use when the user says "review the docs", asks what's pending in the knowledge base, or is about to commit it. Arguments - optional content/-relative paths to review only those files.
argument-hint: "[content/-relative paths]"
---

# Review the knowledge base's pending changes

Review the uncommitted changes in the project's knowledge base and report a
verdict per file. **A subagent does the review**, so the diffs, the rubric
and the examples stay out of your context.

This is a report only. Never edit, delete, rename, mark `verified` or commit
anything in the knowledge base, and never offer to.

## 1. See what's pending (you)

`{kb}` is the knowledge base's folder: `knowledge.path` in the project's
profile (`keel project profile --json`). None: say "This project has no
knowledge base." and stop. Its knowledge is in `{kb}/content`.

```bash
git -C {kb} status --porcelain -- content
```

This is local and read-only, so it's safe in the sandbox. Never fetch, pull,
push or commit in `{kb}`.

- Empty output: say "Nothing pending in the knowledge base." and stop.
- `$ARGUMENTS` names files: review only those. Paths are relative to
  `content/`; a path not in the pending list is still reviewed as it stands.

## 2. Delegate the review (subagent)

Start **one** subagent with this brief.
Fill in `{kb}`, `<SKILL_DIR>` (the base directory shown when this skill
loaded), `<CHECKOUT>` (the project's main checkout) and `<SCOPE>` (the files
from step 1, or "every pending file"):

> You are the strict reviewer of pending changes in the knowledge base at
> {kb}. Read `<SKILL_DIR>/references/reviewer.md` and follow it exactly. It
> tells you what to read, how to judge each file and the report format. The
> product's code is in `<CHECKOUT>`. Scope: `<SCOPE>`. You only read: never
> edit, delete, verify or commit anything, and don't run git commands that
> change state.

Wait for its report. Don't review the files yourself and don't start a second
reviewer.

## 3. Report (you)

Give the user the subagent's report as it is: the table, the trimmed text for
each "trim", the format fixes and the overall recommendation. Add nothing of
your own beyond one line if the subagent failed or couldn't read a file.
