---
date: 2026-11-30T18:00:00+05:30
git_commit: 6463071
branch: multi-project
task: ks-flow links (decision 12 of the multi-project design). The owner decided that notes and the Briefing are NOT synced between Macs (spec section 38). Next: design and build that rebuild, removing the person-level sync of the last six review rounds. Nothing after step 1 is committed.
---

# Handoff: notes are not synced; rebuild next

> **Read first, in this order:**
> 1. This file.
> 2. `docs/ks-flow-links-spec.md` **section 38** (the owner's decision, the read-back, what goes, what stays, what is left to decide). Then the "State" block at the top for the shape of the whole work (its counts and some claims are older than this file: trust this file).
> 3. Only if you need the history of the person-level sync you are removing: sections 33 to 37 (review rounds 18 to 22 and their "as built" blocks). You should not need them to design the rebuild.
> 4. `docs/multi-project-design.md`: decision 12 in the table.
>
> This replaces `2026-11-30_15-00-00_ks-flow-links-round17-out.md` (whose "updates" 1 to 5 record rounds 17 to 22) and `2026-11-30_14-00-00_…`. Their "What went wrong once", "How a slice is handed to a subagent", "How to check a change" and "Working rules" still hold and are repeated below in short.

## Where things stand

- **Step 1 is committed** as `6463071` on `multi-project`. Not pushed.
- **Everything after it is uncommitted** in this worktree: about 208 tracked files changed or deleted, 139 new. **Not committed, not pushed.** The owner has an open Inbox question on committing (see "Open with the owner").
- **The tree is mid-change:** slice U (the commutative merge model, section 37) was stopped after it reported. **`src` has 11 failing tests:** 10 in `src/lib/port-store.test.ts` and `src/lib/master-takeover.test.ts` assert the merge rules slice U replaced (they go with the rebuild), 1 is the `net.test.ts` reconnect test under full-suite load (passes alone). `web` 92 pass, `next build` ok; `plugins/ks/scripts` 166 of 167 (the old shim test). Last fully green state (before U): `src` 1132 tests, 1131 pass, 1 skipped.
- **Never tried on real hardware:** two Macs, Tailscale, a real Firestore, a real store move. The two-Mac try needs a commit and push first (the other Mac gets code through git).

## What the owner decided this session

1. **Notes and the Briefing are not synced** (spec section 38, the owner's words there). Each Mac keeps what it creates; other Macs show and change it only while that Mac is connected; the master Mac only runs the master session.
2. **Implementation subagents: Sonnet high, unless complicated** (then Opus, and say why). Memory: `feedback_subagent_model_sonnet.md`.
3. **Docs are paused** until everything works; they will be rewritten then. No docs passes, and reviews skip docs. The spec still records decisions. Memory: `feedback_no_docs_passes_until_working.md`. The README and `CLAUDE.md` describe the state before round 17.
4. Earlier, still standing: one command per Mac for a store move (never automatic); `ks-flow store-switch --go` is not to be run on real data before it was tried on a Mac whose data can be lost.

## Next steps

1. **Design the rebuild** from section 38: settle its "for the next session to decide" list (owner field on person rows, which door op carries an edit to the owner without growing the door's table, notices, what the pages show for an away Mac, the shared Notes/Briefing settings, rows in a trial part). Write the design into the spec as section 39. Ask the owner only what they would recognise from using the product (in the Inbox).
2. **Remove the person-level sync** listed in section 38 and build the device-owned version, in slices. Confirm each removal against the code (grep the names in section 38). Rerun every suite after each slice.
3. **One check round** by the checking session (`ks-7c`, peer on this Mac; it is told round 23 is cancelled), code only, from a frozen snapshot (`git diff 6463071 --binary --output=<file>` plus a tar of `git ls-files --others --exclude-standard`, in the scratchpad). Fix Highs only after that; log the rest.
4. **The commit**, when the owner answers, then the two-Mac try.

## Open with the owner

Inbox thread **"Multi-project KS"** (thread id `msg_01M8HA6X37PCPSXJQCMJ3Y0KKD`).

1. **Commit and push the branch** so the other Mac can get it: `msg_01M8NPZMG3J4NWW0WYAV6E669D/q-8764cad7` (recommended: commit and push now). A push goes to `jassu` first, then the same state force-pushed to `origin`.
2. The read-only Neon role (`msg_01M8K1SGQQMVQXVJC08Q5KPZ2A/q-8df27154`), from earlier.

## Lessons from this session (why it took six rounds)

- Rounds 17 to 22 each found an order dependence or a lost-note path in the person-level sync, and each fix added a rule the next round broke. The owner asked why notes are synced at all; the answer was "they don't need to be". Before adding machinery to fix a sync edge case, ask whether the sync is needed.
- The two-Mac try was said to be ready three times while all the code was uncommitted and could not reach the other Mac. A trial on another Mac needs a commit and push first; say so.

## Working rules (short)

- This session designs; subagents write code; the designer reruns every suite after each slice and writes an "as built" block into the spec.
- Never run a daemon, a board, a real store, `bootstrap.sh` or `tailscale` from a session. Tests that spawn a process set `KS_MEMORY_DIR=` empty and throwaway `HOME`, `KS_CONFIG_DIR`, data folder (a subagent once ran the shared-memory sync on the owner's real `~/git/claude-memory`).
- Bare git commands (start with `git`, one per call). Commit and push only on the owner's word.
- Reports to the owner in the Inbox thread in plain words; a decision in the Inbox stays there. Caveman mode for chat only.
- Checks: `cd plugins/ks-flow/src && KS_MEMORY_DIR= npm test` and `npx tsc --noEmit -p .`; `cd plugins/ks-flow/web && npm run typecheck && npm test && npx next build`; `cd plugins/ks/scripts && npm test`; `/bin/bash -n` on `plugins/ks-flow/bin/ks-flow`, `plugins/ks-flow/scripts/bootstrap.sh`, `plugins/ks/scripts/ks-setup`, `plugins/ks/scripts/lib/ks-config.sh`. npm may need `--cache "$TMPDIR/npm-cache"`. One test (the real-`ps` case in `bootstrap-store-env.test.ts`) skips inside the sandbox; the owner ran it outside: 19 of 19.
