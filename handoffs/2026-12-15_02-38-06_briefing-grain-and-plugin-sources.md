---
date: 2026-12-15T02:38:06+05:30
git_commit: c04a856
branch: main
task: Briefing reads Grain calls; "Read from" per project; sources follow installed + enabled plugins
---

# Handoff: Briefing reads Grain; sources follow plugins (keel 2.16.0, keel-board 0.28.0, keel-master 0.6.0)

> CLAUDE.md has the updated rules (keel-board Desk, keel-master `briefing`, the source guard). The Briefing contract is `plugins/keel-board/docs/briefing.md`. The profile rule is in `docs/project-layers-contract.md` §4.

## What Happened
- **The gap:** karmasuite-master reported that Briefing never read Grain. The user's call with Jon on Fri 11 Dec never reached the Desk.
- **Shipped as c04a856, pushed to main.** The user approved it in Inbox thread "Briefing: read Grain calls".
- **Mac A:** updated, the doctor is all ok.
- **Mac B:** karmasuite-master confirmed keel 2.16.0, keel-board 0.28.0, and keel-master reloaded.
- **Also closed from the last handoff:** keel-board 0.27.1 reached Mac A, and the stale `keel-board:errors` entry cleared. `inquirer` stays, because `keel-start-ticket.ts` uses it.

## Key Decisions Made
The user went from "pluggable readers in plugins" to the simpler design below.

**Read from**
- Settings → Briefing → **Read from** has Slack and Grain checkboxes.
- It is per project: `projectSettings[<id>].briefing.sources`.
- Never saved, it means Slack only.
- The effective list is `briefingReads` (`src/lib/briefing/sources.ts`, twin in `web/lib/desk.ts`): Read from cut to the project's sources.
- `keel-board briefing context` prints it as `settings.sources`. Briefing applies only when that list is not empty.

**Installed and enabled plugins are the source of truth**
- The profile may name `linear`, `slack` or `grain` only while `keel-<name>` is installed (`keel root` finds it) and switched on in the project.
- **Read side:**
  - `scripts/project-context` filters them out.
  - `guardSource` refuses with a plugin-specific message.
  - So the status line, the pane, `projects/<id>.sources` and Briefing all follow.
- **Write side:**
  - `checkProfile` with `resolveRefs` reports `sources[i]` (`sourcePluginProblem`; `SOURCE_PLUGINS` in `lib/plugin-refs.ts`), so `keel project` refuses the write.
  - The doctor reports `plugin:keel-<name>`: not installed, or not switched on.
- `vercel` has no Keel plugin, so it is kept as the profile names it.

**Grain items**
- Each item's `source` has `kind: 'grain'` and fills the Slack fields: channel = recording id, ts = the action item's `timestamp` in ms, both URLs = the call. So an older board shows it, tagged Slack.
- Key is `grain:<rec>:<ts>`; group is `grain:<rec>`, one card per call.
- The timestamps were checked stable across two fetches.
- No `SCHEMA_VERSION` change. Settings writes merge (Firestore `set merge`), on the board and in the daemon, so an older Mac's save keeps `sources`.

**Skill** (`plugins/keel-master/skills/briefing/SKILL.md`)
- One reader subagent per source. The brief is a common part (A, D–I) plus "Reading Slack" and "Reading Grain".
- Each reader writes its own `<SOURCE>-items.json`.
- The Grain reader looks back 24 h before FROM, because AI action items arrive late.
- `--since` / `--only` make a back-fill, which closes with the new `briefing run finish --keep-cursor`.

## Deviations from Plan
The pluggable reader design (`keel-plugin.json` `briefing` entries) was dropped at the user's request. The readers live in keel-master's skill.

## Uncommitted Changes
None. This handoff file stays uncommitted and goes in with the next commit.

## Known Issues
- **Installed means found by `keel root`.** It can resolve a copy installed for another project or a clone, so "installed for this project" isn't strictly checked.
- **Macs whose plugins differ rewrite `projects/<id>.sources` back and forth.** It's in `docs/backlog.md` (top of ks-flow); the user will address it later.
- **The Grain reader has not run for real yet**, only the item check (`parseInput` on the 3 Jon items).

## Resume Point
1. **Pending on the user:** check **Grain** under the board's Settings → KarmaSuite → Briefing → Read from, then save. The Inbox thread has that action item.
2. **Then karmasuite-master (Mac B)** runs `/keel-master:briefing manual --since 2026-12-11 --only grain`. It said it will once `settings.sources` shows `grain`.
3. **Expected result:** the Jon call (recording `59abdb49-cc6c-4a73-b21a-98f801722847`, "Instant meeting") brings 3 promise items to the Desk on one card tagged Grain, the "Prepare Monday audit samples" item due Mon 14 Dec. If the run fails or the cards look wrong, read the master's report in the Inbox and fix the "Reading Grain" part of the skill.
4. **When done,** mark the last step in the Inbox thread "Briefing: read Grain calls" done.
5. **Tests:** run keel's tests from a copy, because the sandbox blocks here-docs in `plugins/keel`:
   ```
   rsync -a --exclude web/.next --exclude web/node_modules plugins $TMPDIR/k/
   ```
   Then `node --import tsx --test 'lib/**/*.spec.ts'` in `$TMPDIR/k/plugins/keel/scripts` (326/326). keel-board runs in place: `npm test` in `src` (842) and `web` (174).
