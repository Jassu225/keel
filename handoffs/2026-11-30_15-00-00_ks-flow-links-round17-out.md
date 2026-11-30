---
date: 2026-11-30T15:00:00+05:30
git_commit: 6463071
branch: multi-project
task: ks-flow links (decision 12 of the multi-project design). Round 16's code, the two leftover code points (spec section 31) and docs pass 3 are done in the working tree, uncommitted. Round 17 is out to the checking session ks-7c; its findings are next
---

# Handoff: ks-flow links, round 17 is out

> **Read first, in this order:**
> 1. This file.
> 2. `docs/ks-flow-links-spec.md`: the "State" block at the top (current), then sections **30** and **31** (what was built last; 31 ends with "as built" and with six points where the code and the earlier spec differed). For the design as a whole: 13, 17, 25 with 30.
> 3. `docs/multi-project-design.md`: decision 12 in the table, and the last section.
> 4. `plugins/ks-flow/README.md`: "Several devices" (in line with the code since docs pass 3).
>
> This file replaces `2026-11-30_14-00-00_…round16-built-docs-and-round17-left.md`. That file's "What the owner decided", "What is built", "What went wrong once", "How a slice is handed to a subagent", "How to check a change" and "Working rules" still hold and are not repeated here.

## Where things stand

- **Step 1 is committed**: `6463071` on `multi-project`. Not pushed. **Everything after it is uncommitted** (110 changed files, 113 new). The owner has not asked for a commit.
- **Checks, run by the designer on the state sent to round 17:**
  - `plugins/ks-flow/src`: `KS_MEMORY_DIR= npm test` 913 pass, 0 fail; `npx tsc --noEmit -p .` clean.
  - `plugins/ks-flow/web`: `npm run typecheck` clean; `npm test` 72 pass. (`npx next build` was last run one slice earlier.)
  - `plugins/ks/scripts`: 167 tests, 166 pass (the old `lib/ks-setup.spec.ts` "shims: rewrites the v2 shims…"); tsc clean.
  - `/bin/bash -n` clean on the four shell files.
- **Never tried on real hardware:** unchanged from the earlier handoff.

## Done in this session

1. **Spec section 31**: the two points section 30 left open, decided and built by a Sonnet slice. An empty provider line (`DB_PROVIDER=`, or its option form) is no line; bootstrap leaves the PocketBase store alone while `store-move.lock` exists.
2. **Docs pass 3** (a Sonnet agent): README, `CLAUDE.md`, RELEASES, the setup and config skills, the scripts README, the master's instructions and README, `briefing.md`, the spec's State block, the design file's last section. Its report's conflicts are recorded at the end of spec section 31.
3. **Round 17 sent to `ks-7c`** (SendMessage, address `ks-7c`). The frozen snapshot is in this session's scratchpad, `…/2f990fdd-d8a2-4b8e-a80b-d3719225e5b3/scratchpad/round17/` (`round17-tracked.diff`, `round17-untracked.tar`); a reboot can clear it, and it can be made again with `git diff 6463071 --binary --output=<file>` and a tar of `git ls-files --others --exclude-standard`.
4. **The owner was told** in the Inbox thread "Multi-project KS" (a reply to `msg_01M8N2A0V07NQ0R0ZSJD7MEXFF`): the move is rebuilt and out for checking, still not to be run on real data, and how to try the branch on two Macs.

## Update, later the same day: round 17 fixed, round 18 out

- Round 17's findings are decided and built in five slices (spec section 32, with an "as built" block per slice). Checks by the designer: `src` 982 tests, 981 pass, 1 skipped (the real-`ps` case; the owner ran it outside the sandbox: 19 of 19); `web` 75, `next build` ok; `plugins/ks/scripts` 166 of 167.
- **Docs are paused by the owner** until everything works (they will be rewritten then). No docs passes; reviews skip docs. The README and `CLAUDE.md` describe the state before round 17. The spec still records decisions.
- Round 18 (code only) is out to `ks-7c`: snapshot in this session's scratchpad `…/scratchpad/round18/`. Next: its findings → spec section 33 → slices (Sonnet high by default; Opus only when complicated, say why) → rerun every suite.
- The owner was told in the Inbox (`msg_01M8N9KFYGZXGHB05PFQDKK4PT`).

## Update 2: round 18 answered with a redesign, round 19 out

- Round 18 found the master take-over could still remove notes (a Mac down across a master change, a lost data folder, queued writes). **Decided (spec section 33): a take-over never imports exactly.** Deletes of reminders/notes/pause rows are tombstones (`deletedAt`, hidden by every reader, purged by the master after 90 days); every take-over merges (newer `updatedAt` wins; `person.write` the same, applying an equal time); the complete/incomplete machinery is removed. `exact` stays only in the store move and recopy.
- Slices F (Opus, the redesign), G, H, I (Sonnet) built it; as-built blocks at the end of section 33.
- Checks by the designer: `src` 1000 tests, 999 pass, 1 skipped; `web` 79, `next build` ok (a harmless Next tracing warning in `app/api/run-command/route.ts`); `plugins/ks/scripts` 166 of 167.
- Round 19 (code only) is out to `ks-7c`: snapshot `…/scratchpad/round19/`. The owner was told (`msg_01M8NMSHQGWBPPD8WEC3BRCHW5`).
- Owner's rules this session: implementation agents Sonnet high unless complicated (say why for Opus); docs paused until everything works (memory files written).

## Update 3: round 19 answered, round 20 out

- Round 19: readers and deletes right; three gaps from old masters keeping rows (A: a purged delete comes back; B: a Mac that became master while off takes nothing; C: a run's update beats a person's queued archive), plus D–G and lows. **Decided (spec section 34):** person rows live on the master only — the master pulls from any linked Mac holding some (`personRows`, `stoppedMasterAt`, `pulledFrom` in device records) and that Mac drops them after (`port/handed-<time>.json` first); Briefing items have a person half (`updatedAt`) and a machine half (`machineAt`); patches inside `person.write`; drop reasons with a `future` retry; queue-time stamping; the daemon overlays its queued writes before firing.
- Slices J (Opus), K, L (Sonnet) built it; as-built blocks at the end of section 34.
- Checks by the designer: `src` 1055 tests, 1054 pass, 1 skipped; `web` 85, `next build` ok (5 harmless Turbopack tracing warnings); `plugins/ks/scripts` 166 of 167.
- Round 20 (code only) is out to `ks-7c`: snapshot `…/scratchpad/round20/`. Owner told (`msg_01M8NPT08FA2QBT600734JV0C3`).

## Update 4: round 20 answered with a simpler shape, round 21 out

- Round 20: the drop removed rows the master never got (A) and compared two clocks (B); patches judged by the whole row's time (C). **Decided (spec section 35):** no drop and no purge (tombstones kept for good; old copies stay inert), a clock-free digest pull (`person-digest.ts`, written by the designer, with `fieldAt` in the line), a time per field (`fieldAt`) for every person row, the board on the master using the door's apply, holds and problem entries.
- Slices M (Opus), N, O, P (Sonnet). O made load-sensitive tests deterministic and found a follower-kick livelock; P fixed it. Decided, not built yet: a 10 s connect timeout for a follower.
- Checks by the designer: `src` 1080 tests, 1079 pass, 1 skipped; `web` 88, `next build` ok; `plugins/ks/scripts` 166 of 167.
- Round 21 (code only) is out to `ks-7c`: snapshot `…/scratchpad/round21/`.
- **Open with the owner (Inbox):** `msg_01M8NPZMG3J4NWW0WYAV6E669D/q-8764cad7` — commit and push the branch so the other Mac can get it (the two-Mac try cannot start without it; I wrote three times it could, which was wrong). Also told them old copies of notes now stay inert on other Macs (`msg_01M8NQCEK5TASX2AZDK9TS6CQE`).

## Update 5: round 21 answered, round 22 out

- Round 21: nothing removes a person row outside the exact imports (clean). Fixed by slices R (Opus), Q, S (Opus), T (Sonnet), decisions in spec section 36 and its as-built blocks: digest staleness (`onExportDigest`, `{ export, record }`, `recountDue`), all four collections through `person.write`, ahead times never stored, a non-re-entrant write lock in the daemon (`src/lib/person-lock.ts`, written by the designer), deleted iff `deletedAt` ≥ `setAt`, single-row reads, `needs_update` stays queued, a 10 s connect timeout.
- Checks by the designer: `src` 1111 tests, 1110 pass, 1 skipped; `web` 90, `next build` ok; `plugins/ks/scripts` 166 of 167.
- Round 22 (code only) is out to `ks-7c`: snapshot `…/scratchpad/round22/`.
- Still open with the owner: the commit/push question (`msg_01M8NPZMG3J4NWW0WYAV6E669D/q-8764cad7`).

The list below is from before these updates; item 2 is obsolete (docs paused).

## Left to do, in this order

1. **Round 17's findings**, when `ks-7c` replies (to this session, or to whichever session holds the peer name `A:multi-project`). Decide each as the designer, write the decisions into the spec as section 32, hand the fixes to a subagent, run every suite again yourself, then the docs.
2. Not checked by the docs agent to the line (its own list): the board's 409 text for the move lock beyond `readonly.ts`; the sentence "A dev build moves like a release build" in the README; whether `--back` after a finished move asks the `y/N` of step 2.
3. `docs/multi-project-design.md` section 3 (step 3, the project id in card ids) still speaks of a shared store format and a backfill; not rewritten.

## Open with the owner

Inbox thread **"Multi-project KS"** (thread id `msg_01M8HA6X37PCPSXJQCMJ3Y0KKD`).

1. **A commit of this work.** Theirs to ask for.
2. **Their try on two Macs**, from the branch, with `FIRESTORE_ROOT=ksFlowTrial` in each Mac's ks-flow `.env`. "Updating from 0.9" in the README is the order.
3. The read-only database role for Neon (`msg_01M8K1SGQQMVQXVJC08Q5KPZ2A/q-8df27154`, open).

## Known issues and limits

As in the earlier handoff, plus:

- A clock problem (`clock:<deviceId>`) closes only when the two daemons connect again: the clocks are compared once per connection.
- SIGHUP is handled by the move like SIGINT and SIGTERM, but no test sends it.
- Bootstrap's check of the move's lock and its append to `.env` are a few milliseconds apart; the worst outcome is that the two PocketBase admin lines are lost and made again by the next bootstrap.
