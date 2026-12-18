# Update ks-docs

For "Update ks-docs" of SKILL.md: the user said the change is released. Five sections, in order. `{kb}` is the knowledge base's folder (`~/git/ks-docs` unless SKILL.md gave another): knowledge in `content/`, the rules for agents in its `CLAUDE.md`. Phase 2 reads it; this step writes back what the work taught. Its questions go to the user, in auto-mode too.

## 1. Check it is released

The user's word is the trigger: a merged PR alone may not be deployed yet. Confirm each PR of this iteration is merged (`gh pr view <number> --json state,mergedAt`, `state` = `MERGED`). If one isn't, tell the user and wait; write nothing. Then `git fetch origin`: the released code is `origin/main`.

## 2. Check it is there and clear

- **Missing:** no `{kb}/content/index.md`. Skip the step and record `status: "unavailable"`.
- **Unreviewed changes:** `git status --porcelain -- content` in `{kb}` (only `content/` counts: the user's own edits to the tooling don't block). Any output (modified, staged or untracked files) means earlier changes still wait for the user's review, and `{kb}/CLAUDE.md` ("Before writing: no unreviewed changes") forbids new writes. Don't spawn the writer. List the files and ask the user: commit and push them as they are (section 4's rules), or wait for their review? If they wait, record `status: "skipped"` with `note: "ks-docs has unreviewed changes"`, and run this step again once the files are committed.
- **Pull:** `git -C {kb} pull --ff-only origin main`, as its own Bash command, so the writer works on top of what other devices and people pushed, and section 4's push isn't rejected. It runs inside the sandbox (`-C` skips the `git` exclusion), through the checkout's write grant for `{kb}`. If it fails (offline, not on `main`, can't fast-forward, or `Operation not permitted`: that grant is missing, see section 4), don't spawn the writer: show the user the error and `! git -C {kb} pull --ff-only origin main` to run themselves. Go on once they have, or once they say to use the local copy.

## 3. Spawn the writer

Fill in `{kb}`, the paths, and the PR numbers and URLs from `state.yaml` `prs[]`.

```
Agent(
  subagent_type: "general-purpose",
  name: "ks-docs-writer",
  description: "Update ks-docs from this work",
  prompt: "Update the knowledge base at {kb} with what this change taught. Read {kb}/CLAUDE.md fully first and follow it exactly: it is the rulebook (concept format, frontmatter, never set `verified`, timestamps from `date -u`, index.md and log.md updates). Do not commit or push in {kb}: the orchestrator does, after the user's go-ahead.

INPUTS
- Implementation plan: {dir}/resources/implementation-plan-{NN}.md
- Codebase research: {dir}/resources/codebase-research.md
- The change, as released: `gh pr diff {PR number}` for each PR: {PR URLs}. (After a merge, a branch diff against main is empty or wrong.)
- The code as released: `origin/main` (read a file with `git show origin/main:<path>` in {worktree path}). The worktree holds the merged branch, which may lack later changes on main.

WHAT TO WRITE
The knowledge base is mostly product knowledge and must stay small in detail, but most of the product isn't covered yet. {kb}/CLAUDE.md, \"What belongs here\" and \"Filling gaps: cover the whole flow\", is the standard: follow it strictly.
1. Grep {kb}/content/ for concepts on what this change touches. Update them first: fix a fact the change made false, or give the concept `status: deprecated` with what replaced it.
1a. If no concept covers the feature, page or flow this change touched, write that whole flow at product level, though the change touched only part of it: what it does, who uses it, its main business rules, how its key numbers are meant to be derived. Read the parts of the flow the change didn't touch before describing them; never infer them from names or from the changed part. What you couldn't confirm goes in an `## Open questions` list at the end, never as fact. If a concept already covers the flow, only add what's new or correct what's wrong.
2. Then ask what a future engineer or agent needs to know about the product after this change: a feature or page (what, who, which user problem), a domain term or business rule (numbers in product terms), what an integration syncs and why, a product-behavior decision and its reason. Prefer one line in an existing concept over a new file.
2a. Known issues (a concept's `## Known issues` section; {kb}/CLAUDE.md, \"Known issues\"): if this change fixes one, remove its bullet. If the work found a real problem it didn't fix (out of scope, deferred), add a bullet to the concept of the feature, page or flow it affects: what goes wrong in product terms, when and for whom, what a change there must not assume, and the Linear ticket as a footnote (or \"no ticket yet\"). Confirm it in the code first.
3. A gotcha only if it passes all three checks: reusable (across features, not one function or one fix), recurring (will trap more than one future change), not local (you'd miss it even after reading the code you're changing). Write the rule, not the incident.
4. Never write code-level detail: function or component names, file paths, CSS values, commit pins, the before/after of this fix. That belongs in the PR description. Never write ticket progress or a summary of the PR.
5. Check every claim against the released code (`origin/main`). Cite a source where a claim needs one: the Linear ticket or the PR for product behavior, a `blob/main/<path>` link only when the rule can't be stated without the code.
6. When the touched flow is already covered, nothing worth recording is the usual outcome for a bug fix: then write nothing. When it isn't covered, 1a applies to bug fixes too.

REPORT BACK
Either every file you created, updated or deprecated under content/ (path + one line each), or `none needed: <one-line reason>`."
)
```

## 4. Offer the review, then commit and push

Before the implementation phase closes. Show the writer's report and offer the user a review of the changes in `{kb}` (`git status`, `git diff`). They may mark the concepts they checked `verified: { by: human:<name>, at: ... }`, and may run `/keel-master:docs-review` in the master session for a strict second opinion. Then, with the user's go-ahead, commit and push yourself, also when they don't review now: a concept without `verified` already tells every reader it is unchecked.

- **Stage** only the `content/` files this step created or changed, by path (never `git add .` or `-A`): the user's own edits to the tooling stay out.
- **Message:** `docs: (KAR-XXXX) <what was added or updated>`, ending with the session's attribution lines.
- **Push:** `git -C {kb} push origin main`, as its own Bash command.
- **Never** set `verified` yourself. Never commit while the user said to hold the changes: leave them uncommitted and say so in the `docs` note.
- **A write refused** (`Operation not permitted`, in the writer's report): the checkout's `.claude/settings.local.json` lacks the sandbox grant (`"sandbox": { "filesystem": { "allowWrite": ["{kb}"] } }`). Tell the user; don't work around it. Record `status: "skipped"` with that reason.
- **The user says to skip the step:** record `status: "skipped"`.

## 5. Record it in state.yaml

On the last iteration of the phase named `implementation`:

```yaml
docs:
  status: "updated"        # updated | none-needed | skipped | unavailable
  files:                   # content/-relative paths; omit when none
    - "codebase/allocation-engine.md"
  note: "Refunds now re-run allocation; added gotcha"   # one line: the writer's reason or the skip reason
  commit: "bdeee34"        # the pushed commit in the knowledge base; omit when nothing was committed
  at: "2026-01-28T13:55:00Z"
```
