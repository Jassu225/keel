---
date: 2026-11-30T18:30:00+05:30
git_commit: the branch's single commit (git log --oneline main..multi-project)
branch: multi-project
task: ks-flow (decision 12 of the multi-project design). The owner decided that more than one Mac means one shared Firestore (spec section 39): no links, no Tailscale, no note syncing. Next: design that (section 40), remove what it makes unnecessary, rebuild. All work so far is one commit on top of main (3baac1a), pushed to the jassu remote only.
---

# Handoff: one shared Firestore for more than one Mac

> **Read first, in this order:**
> 1. This file.
> 2. `docs/ks-flow-links-spec.md` **section 39** (the owner's decision, in their words, and what is left to decide). Section 38 is replaced by it; sections 17 to 38 are history you are mostly removing.
> 3. The spec's "State" block at the top for the shape of what was built (older than this file: trust this file).
> 4. `docs/multi-project-design.md`: decision 12 in the table (it says "devices talk over Tailscale; the store is each Mac's own": section 39 reverses that for multi-Mac).
>
> This replaces `2026-11-30_18-00-00_ks-flow-notes-not-synced-rebuild-next.md` (written an hour earlier, before the owner chose shared Firestore). Older handoffs' working rules still hold (short form below).

## Where things stand

- **The whole branch is one commit** on top of `main` (`3baac1a`): "feat: multi-project KS step 1, and ks-flow links / store move / note sync (variant kept for reference)". The owner asked (2026-11-30) to squash everything into one commit and will **merge the branch without squashing**, so this variant stays in history and can be looked up later. It holds step 1 (project list, profiles, units, `ks-karmasuite`), all of ks-flow 0.10 so far, the 11 failing tests below, and this handoff. Find it with `git log --oneline main..multi-project`.
- **Keep it that way for this variant:** the rebuild goes on top as new commits (do not squash the rebuild into this commit; the owner's point is that this variant stays readable on its own).
- **The branch `multi-project` is pushed to the `jassu` remote only** (`git@github.com:Jassu225/ks.git`), at the owner's instruction. **Not pushed to `origin`** (karmasuite/ks); do not push there unless the owner asks. (The usual rule, "jassu first, then the same state to origin", is set aside for this branch until the owner says otherwise.) `main` is untouched.
- The other Mac can now get the branch from `jassu` for the two-Mac try, once the rebuild is done.
- **The tree is mid-change.** Slice U (a merge model for synced notes, section 37) was stopped after it reported; **`src` has 11 failing tests**: 10 in `src/lib/port-store.test.ts` and `src/lib/master-takeover.test.ts` assert merge rules that the redesign removes anyway, 1 is `net.test.ts` (reconnect, under full-suite load). `web` 92 pass, `next build` ok; `plugins/ks/scripts` 166 of 167 (the old shim test). Last fully green state (before U): `src` 1132 tests, 1131 pass, 1 skipped.
- **Never tried on real hardware:** two Macs, a real Firestore, a real store move.

## What the owner decided this session

1. **More than one Mac = one shared Firestore** (section 39). One Mac: PocketBase (default) or Firestore. Notes, reminders and the Briefing are shared rows, last write wins; cards and sessions are each Mac's own rows, read by every Mac; commands are rows with listeners; the master Mac only runs the master session; ks-flow drops Tailscale and the link layer.
2. **Implementation subagents: Sonnet high, unless complicated** (then Opus, and say why). Memory: `feedback_subagent_model_sonnet.md`.
3. **Docs are paused** until everything works; they will be rewritten then. No docs passes; reviews skip docs. The spec still records decisions. Memory: `feedback_no_docs_passes_until_working.md`.
4. Still standing: a store move is one command a person runs per Mac (never automatic); `ks-flow store-switch --go` is not run on real data before it was tried on a Mac whose data can be lost.

## Next steps

1. **Design (spec section 40).** Settle section 39's "for the next session to decide" list. Start with **the layout**: if 0.10 on Firestore can use 0.9's flat layout, the first-start copy, the mark, `unmark`/`mark`, `recopy`, the copy gate and the trial root may all go, which would be the largest simplification. Then: how a second Mac joins and how a PocketBase Mac is told to move; the command board's hand-over rule under Firestore; versioning between Macs; what of the store move and the take-over stays. Ask the owner in the Inbox only what they would recognise from using the product.
2. **Remove** what section 39 makes unnecessary (`src/lib/peer/` and its board side, the person-level sync, the doctor's Tailscale/door/links checks, and whatever the layout decision frees), confirming each against the code. Then build what is missing, in slices. Rerun every suite after each slice.
3. **One check round** by the checking session (`ks-7c`, a peer on this Mac; told of section 39), code only, from a frozen snapshot (`git diff <the variant commit> --binary --output=<file>`, or against `main` for the whole branch, plus a tar of `git ls-files --others --exclude-standard`, in the scratchpad). After it, fix Highs only; log the rest.
4. **Commit the rebuild** (ask the owner first; commit and push only on their word; push to `jassu` only unless they say otherwise), then the two-Mac try: both Macs on the branch from `jassu`, both on Firestore.

## Open with the owner

Inbox thread **"Multi-project KS"** (thread id `msg_01M8HA6X37PCPSXJQCMJ3Y0KKD`).

1. The commit question `msg_01M8NPZMG3J4NWW0WYAV6E669D/q-8764cad7` was answered in the chat (commit everything, push to `jassu` only); mark it answered in the Inbox if it still shows open.
2. The read-only Neon role (`msg_01M8K1SGQQMVQXVJC08Q5KPZ2A/q-8df27154`), from earlier.

## Lessons from this session

- Rounds 17 to 22 each found a new order or loss case in syncing notes between Macs, and each fix added a rule the next round broke. The owner then asked why notes were synced at all, and finally chose one shared database. Before adding machinery for a sync edge case, ask whether the data needs to move between Macs at all, or whether one shared place is simpler.
- The two-Mac try was said to be ready three times while all the code was uncommitted and could not reach the other Mac. A trial on another Mac needs a commit and push first; say so.

## Working rules (short)

- This session designs; subagents write code; the designer reruns every suite after each slice and writes an "as built" block into the spec.
- Never run a daemon, a board, a real store, `bootstrap.sh` or `tailscale` from a session. Tests that spawn a process set `KS_MEMORY_DIR=` empty and throwaway `HOME`, `KS_CONFIG_DIR`, data folder (a subagent once ran the shared-memory sync on the owner's real `~/git/claude-memory`).
- Bare git commands (start with `git`, one per call). Commit and push only on the owner's word.
- Reports to the owner in the Inbox thread in plain words; a decision in the Inbox stays there. Caveman mode for chat only.
- Checks: `cd plugins/ks-flow/src && KS_MEMORY_DIR= npm test` and `npx tsc --noEmit -p .`; `cd plugins/ks-flow/web && npm run typecheck && npm test && npx next build`; `cd plugins/ks/scripts && npm test`; `/bin/bash -n` on `plugins/ks-flow/bin/ks-flow`, `plugins/ks-flow/scripts/bootstrap.sh`, `plugins/ks/scripts/ks-setup`, `plugins/ks/scripts/lib/ks-config.sh`. npm may need `--cache "$TMPDIR/npm-cache"`. One test (the real-`ps` case in `bootstrap-store-env.test.ts`) skips inside the sandbox; the owner ran it outside: 19 of 19.
