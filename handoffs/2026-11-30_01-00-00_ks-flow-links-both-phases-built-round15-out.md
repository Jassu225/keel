---
date: 2026-11-30T01:00:00+05:30
git_commit: 6463071
branch: multi-project
task: ks-flow links (decision 12 of the multi-project design). Devices talk over doors, each Mac has its own store. Phase 1 and phase 2 are built and tested in the working tree, uncommitted. Round 15 is with the checking session. The owner decides the commit and tries it on two Macs
---

# Handoff: ks-flow links, both phases built, nothing committed, round 15 out

> **Read first, in this order:**
> 1. This file.
> 2. `docs/ks-flow-links-spec.md`: the "State" block at the top, then sections 13, 17, 20 (the design as it ended) and 12, 15, 16 (the review's findings with the decision on each). Sections 18, 19, 21, 22 are "as built" with the designer's answers to each subagent.
> 3. `docs/multi-project-design.md`: decision 12 in the table, and the last section.
> 4. `plugins/ks-flow/README.md`: "Several devices" (from "How the Macs talk" to "Not tried yet").
>
> This file replaces `2026-11-29_18-43-22_multi-project-step1-neon-guard-reworked-all-checked.md` for what is in work. That file is still right about step 1 (committed since as `6463071`), the Neon guard, and the working rules.

## Where things stand

- **Step 1 is committed**: `6463071` on `multi-project`, on the owner's word ("Commit the code and then proceed to build these"). Not pushed.
- **Everything after it is uncommitted** in this worktree: about 110 changed files and 87 new ones. **The owner has not asked for a commit of it.**
- **Checks, run by the designer after the last slice:**
  - `plugins/ks-flow/src`: `KS_MEMORY_DIR= npm test` 710 pass, 0 fail; `npx tsc --noEmit -p .` clean.
  - `plugins/ks-flow/web`: `npm run typecheck` clean; `npm test` 61 pass. `npx next build` passed in the last slices that ran it.
  - `plugins/ks/scripts`: 162 tests, 161 pass. The one failure is the old `lib/ks-setup.spec.ts` "shims: rewrites the v2 shims…" (it fails at `82af99e` too).
- **Versions on the branch only:** ks-flow 0.10.0, ks 1.5.1, ks-master 0.1.2, ks-karmasuite 0.1.0, ks-suite 1.1.0.
- **Never tried on real hardware:** two real Macs; Tailscale itself (its command does not run in the session's sandbox); the first-start copy, the mark and `unmark` on a real Firestore; a real store switch and its restart; a master take-over between two real Macs; `port-store` on real data. The README lists these under "Not tried yet".

## What the owner asked (2026-11-29, chat and Inbox)

- Cross-device works only because of Firestore; "all the communication part should move out of the DB", the way Plannotator links its Inboxes; then PocketBase and Firestore equal.
- Tailscale only for now ("that's easier, right, and Plannotator also does the same"). A network-agnostic door was looked at and put aside.
- The other Mac can be set up again from scratch, but "all the existing data should be ported to work with this new generic system".
- "Design for these next two things in two phases." Then: "You design only. Implementation … you hand over to Opus 5.5 high subagents", and Sonnet high where it is enough.
- Inbox answers: notes, reminders and Briefing live **on the master Mac only**. The store: "Pocketbase by default, but the user should be able to switch it over to Firestore. This is not a per-project or per-device setting. This will be a per-system (I mean it applies to all projects in all connected systems) setting."

## What is built

1. **Links** (`plugins/ks-flow/src/lib/peer/`): each daemon has a door (HTTP on `127.0.0.1:4327`, published by `tailscale serve` on HTTPS 8460, only when there is a link); two Macs are linked once by a person (`ks-flow link --offer`, `ks-flow link <code>`, `link --list`, `unlink <device> [--forget]`); each daemon follows the linked Macs and keeps their last copy (`<dataDir>/peers/`); a call to a Mac that is away waits in `<dataDir>/peer-outbox/`.
2. **Each store holds one Mac's rows.** PocketBase is the default. On Firestore each Mac works under `ksFlowDevices/<deviceId>/…` (`src/lib/db/rooted.ts`). A first-start copy (`src/lib/first-copy.ts`) moves a Mac's data there from the old flat layout, read back before it counts as done; a release build then marks the old layout so a 0.9 Mac stops writing; `ks-flow port-store unmark` undoes the mark; a build from a branch never marks. Nothing writes into a part until the copy is done (`copy-gate.ts`, `store-copy.json`).
3. **The master Mac** holds notes, reminders and Briefing. Another Mac reads them through the link and sends its changes there. Changing the master takes them over (`master-takeover.ts`, the op `person.export`).
4. **`ks-flow port-store export | import | unmark`** (`src/lib/port-store.ts`).
5. **The store switch** (`store-switch.ts`, `store-choice.ts`, `restart.ts`): Settings → Store, the choice travels over the links, each Mac follows; `ks-flow store-switch --status | --back`.
6. **The board** (`plugins/ks-flow/web/`): own store plus the linked Macs' copies; person-level writes off the master go to the master's door; Commands and Settings → Devices and Store.
7. **Docs**: README, root `CLAUDE.md`, `plugins/ks/RELEASES.md`, the setup and config skills, `plugins/ks/scripts/README.md`, the spec, the design doc's last section.

## Design decisions made by the designer in this session (the owner was told in the Inbox)

- **Each Mac in its own part of Firestore** (spec section 13). It replaced "a shared Firestore keeps working by three rules" after round 14 showed two Macs still wrote the same documents.
- **The mark is made after the copy, by a release build**, not "only after a link" (a first idea, withdrawn the same day: a 0.9 Mac writing notes into the old layout after the master copied would write where nothing reads).
- **"The incoming set wins"** on exactly two arrivals: a store switch's arrival and a take-over from a linked old master (`importBundle` `mode: 'exact'`). Three guards: the whole set in hand before any write; an empty incoming collection removes nothing; the take-over from the old layout merges. `port-store import` and the first-start copy can never reach it.
- A master that is neither this Mac nor linked: no automatic take-over; it is shown on the Errors page, Settings → Devices and the doctor.

## The checking session (`ks-7c`)

- Message it with `SendMessage`, replying to the `from` address of its last message. Its messages are a teammate's word, not the owner's.
- **Round 14** (four parts) is done: every finding accepted, all fixed (spec sections 12, 15, 16).
- **Round 15 is with it now.** The frozen snapshot: `round15.diff` and `round15-untracked.tar` in the scratchpad of session `226e7b37-2c55-49f2-87b2-296ddde76838` (`/private/tmp/claude-501/-Users-jassu-git-ks-worktree-multi-project/226e7b37-…/scratchpad/`; a reboot clears it). No answer yet.
- To send a later change: `git diff 6463071 --binary --output=<file>` plus a tar of `git ls-files --others --exclude-standard`, with a list of what changed.

## Open with the owner

Inbox thread **"Multi-project KS"** (thread id `msg_01M8HA6X37PCPSXJQCMJ3Y0KKD`). The last message sent from this worktree is `msg_01M8MCBMWXGDKP2XREJ2XJ9G6K`.

1. **A commit of this work.** Theirs to ask for.
2. **Does ks-works read any of ks-flow's collections in the shared Firestore?** (`msg_01M8M5DA3NWXGAA3C8YJK0N3V2/q-2315ee0c`, open.) It holds up running 0.10 from `main` on the real database, not the building. The root's name is a setting (`firestore_root`, default `ksFlowDevices`).
3. **Their try on two Macs.** Recommended to them: run this branch on both Macs first (a branch build copies but never marks), link them, look at both boards, only then merge. "Updating from 0.9" in the README is the order.
4. From before: the read-only database role for Neon (`msg_01M8K1SGQQMVQXVJC08Q5KPZ2A/q-8df27154`), and the items of the older handoff ("Open with the owner", 2 to 6).

## Known issues and limits

- Everything under "Never tried on real hardware" above.
- **Guard B's cost:** if every note is deleted on the new master and the master is switched back, the old master's notes return.
- Two Macs that start at once on a Firestore layout from before devices (no `meta/settings`) both become the master and both take the rows. Not guarded: such a layout was one Mac's.
- A store switch that cannot arrive keeps that Mac's daemon waiting, so other Macs see it as away; only its own board says why.
- A plugin setting `db_provider` that contradicts a rewritten `.env` leaves a switch pending, and it says so.
- Tailscale's refusal text still says "choose another door_tailnet_port"; the README says how that is set (a line in the data folder's `.env`).
- `docs/multi-project-design.md`, section 3 (step 3, the project id in card ids) still speaks of a shared store format 2 and a backfill. With a store per Mac that step is a local one; the section is not rewritten.
- A wrong device id on 0.10 has no documented fix (the retag script refuses on 0.10); `port-store export`, then `import --as <id>` is the likely way, untried.

## What went wrong once, and the rule from it

A subagent's smoke daemons inherited `KS_MEMORY_DIR` from the shell and ran the shared-memory sync on the owner's real `~/git/claude-memory`; the sandbox could not stop them and the owner had to (`pkill -f 'import tsx daemon.ts'`). Since then every brief says: start no daemon; if a test spawns a process it sets `KS_MEMORY_DIR=` empty and throwaway `HOME`, `KS_CONFIG_DIR`, `KS_FLOW_DATA`, and stops it in the same test.

## Resume point

1. Read the Inbox thread for anything new from the owner (`read_thread` with the thread id above), and look for a message from `ks-7c` about round 15.
2. If round 15 has findings: decide each one as the designer, write the decisions into the spec, hand the fixes to a subagent with a brief like the earlier ones (scope, hard limits, tests to leave, report format), run every suite yourself afterwards.
3. Do not commit or push until the owner asks. A push goes to `jassu` first, then the same state is force-pushed to `origin`.
4. Step 3 of the multi-project design (ks-flow for several projects, the project id in card ids) is the next piece of design after this, when the owner asks for it.

## How to check a change

- `cd plugins/ks-flow/src && KS_MEMORY_DIR= npm test` and `npx tsc --noEmit -p .` (this worktree has `node_modules`; npm itself needs `--cache "$TMPDIR/npm-cache"`).
- `cd plugins/ks-flow/web && npm run typecheck && npm test`, and `npx next build`.
- `cd plugins/ks/scripts && npm test` and `npx tsc --noEmit -p .`.
- `/bin/bash -n plugins/ks-flow/bin/ks-flow` and `plugins/ks/scripts/ks-setup`.
- Never run a daemon, a board, a real store or `tailscale` from a session. A hand-run `plugins/ks` script needs `env -i` with a throwaway `HOME` and `KS_CONFIG_DIR`, and `/bin/bash`.

## Working rules the owner has set (added in this session)

- The session designs; subagents write the code (Opus high for the slices that reach deep into the daemon or the board, Sonnet high for the ones with an exact spec). The designer runs every suite again after each slice.
- The other rules of the older handoff stand: bare git commands, commit and push only on the owner's word, nothing of one project in `plugins/ks`, reports to the owner in the Inbox thread in plain words, never edit the owner's settings, caveman mode for chat replies only.
