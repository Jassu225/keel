---
date: 2026-12-21T22:35:48+05:30
git_commit: e743382
branch: main
task: App-neutral setup: steps 3 and 4 released; next step 5 (a Mac with only Codex or only Claude Code)
---

# Handoff: app-neutral setup, steps 3–4 released; next step 5

> The plan is `docs/app-neutral-setup-plan.md` (Design §1, §5, §6; Steps; the sections "Step 3: Keel's
> own copy" and step 4's entry, which record what was built). CLAUDE.md describes Keel's copy (Setup,
> "Updating"; "Keel's files on a Mac") and the hook trampoline ("Adding New Components" → Hooks).

## What Happened
- **Step 3 (keel 2.29.0, keel-board 0.40.0, keel-linear/slack/grain 0.2.3; `a47faf5`):** design note in
  the plan, Fable review (2 blockers + 9 should-fix, all folded in), built, Opus code review (1 blocker:
  keel-board re-checked releases nonstop when Claude Code's records and Keel's copy differed → Claude
  Code's records now go to `apps.claudeCode` in `keel setup update --json`; + 7 minor, all fixed).
  - `plugins/keel/scripts/keel-copies.mjs` (ensure | update [--check] | deps <copy> | status): bare
    clone `~/.keel/marketplaces/keel.git` (first from Claude Code's clone, no network; `ensure` never
    goes to the network, fast-forward-only fetch from Claude's clone), copies
    `~/.keel/plugins/<p>/code/<v>` + `.meta/<v>.json`, `current` per plugin (rename, only upward, after
    deps `deps/<lock hash>`), 14-day cleanup, `copies.lock`.
  - Lookup order everywhere: `KEEL_ROOT_<NAME>` → dev marker (`~/.keel/config/dev.json`) → directory
    marketplace → Keel's copy → installed_plugins → registry → sibling. Steps 2/4 in `keel-home.*`;
    shared fixture `plugins/keel/scripts/lib/fixtures/keel-root.json` run by every twin. Shims keep
    `# keel-shim v4` + `# keel-shim-rev 5`.
  - `keel setup update` modes by path: `keel` / `marketplace` / `clone`; `keel setup dev on|off|status`,
    `keel setup copies`, doctor `keel:copy`, `keel:dev`, `keel:copy:sandbox`. Hooks stop writing
    `plugins.json`. keel-board: build mode `keel`, cache copy hands bootstrap/open to Keel's copy.
- **Step 4 (keel 2.30.0, keel-board 0.41.0, keel-messaging 0.2.1; `e743382`):** every command hook of
  keel, keel-board, keel-messaging runs `"${CLAUDE_PLUGIN_ROOT}/hooks/run.sh" <plugin> <script>`
  (same file ×3, `hook-trampoline.spec.ts`): KEEL_ROOT → dev marker → Keel's copy (skipped when older
  than the loaded plugin, per a side agent's note) → loaded plugin; ~4 ms. `ensure-setup.sh` takes its
  code/rules from its own folder, installs deps for `CLAUDE_PLUGIN_ROOT`. Also fixed the plugin
  validator's 4 type warnings (the user asked).
- Inbox thread "App-neutral setup" has both reports; checklist 5 of 6 done.

## Key Decisions Made
- keel-board-dev keeps its own marker (doesn't write Keel's). Claude Code user-wide installs wait for
  the Claude Code adapter (to be asked in the Inbox). keel-master stays on Claude Code's marketplace clone
  (stage 1). Only the keel marketplace is copied; other marketplaces moved to step 5.
- No separate review for step 4 (small, tested); the user was told.

## Deviations from Plan
- See the plan's step 3 section header ("built … except") and the step 4 entry.

## Uncommitted Changes
This handoff only (rides the next commit, memory `feedback-handoff-only-no-commit`).

## Known Issues
- Not yet observed on a real Mac: the unattended switch-over to Keel's copy (daemons self-update within
  the hour). First thing: on this Mac, `keel setup copies status`, `keel setup doctor` (keel:copy lines),
  `readlink ~/.keel/plugins/keel/code/current`, `cat ~/.keel/plugins/keel-board/data/daemon-status.json`
  (version 0.41.0), and that `~/.local/bin/keel` has `# keel-shim-rev 5`. This session's sandbox can't
  run `keel setup update`; the user runs it in a terminal if needed.
- Real-Codex suite: 3 sandbox experiments fail inside a sandboxed session (environmental, known).
- Plugin-directory validator notes (no icon, no LICENSE): left; only for Anthropic's plugin directory.
- keel-board README's dev-mode paragraph says keel-board-dev is excluded "by its full path: one entry per
  keel-board clone in the Keel registry"; keel-setup has no such code (stale before this work).

## Resume Point
Step 5 of `docs/app-neutral-setup-plan.md` (Design §5 and §6; Steps 5 and 6). Scope as told to the user:
1. `lib/agents.mjs`: the built-in default is the one app present when only one is.
2. `keel setup doctor` and `init` per app (~25 `claude` touch points in `keel-setup`); no Claude Code
   check, no `~/.claude/settings.json` created, on a Mac without it.
3. First install with no `claude`, from a terminal: decide the clone (step 3 made
   `~/.keel/marketplaces/keel.git` bare; Design §5's command clones a work tree and runs its `init`) →
   first copy over the network (`keel-copies update`), shims, keel-board daemon built and loaded by
   `keel setup` (today only Claude Code's SessionStart `bootstrap.sh` does), projects registered.
4. Copies from other marketplaces (`ks-karmasuite`: private, HTTPS through `gh`; its dependent rules
   `autoUpdate`/`requires`), so a Codex-only Mac runs its daemon jobs; `findPluginFolder` keyed by
   `name@marketplace` must check the copy's marketplace.
5. `/keel:setup` to `plugins/keel/stash/` (user's decision, Design §5); doctor fix lines and READMEs
   (8 files mention it) say `keel setup`.
6. Tests: `npm run test:codex` gains a run with no `~/.claude` (fake HOME): first install, a hook, a
   ticket start, `keel setup update` from a local clone.
Process: short design note in the plan → Fable review (memory `feedback-reviewer-model`), one round →
build with tests in a fake HOME → Opus code review → keel minor + keel-board minor → push → Inbox
thread "App-neutral setup" (step 6 of its checklist).
