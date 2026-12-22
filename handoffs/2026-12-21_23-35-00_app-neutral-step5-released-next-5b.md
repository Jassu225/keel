---
date: 2026-12-21T23:35:00+05:30
git_commit: 5821e04
branch: main
task: App-neutral setup: step 5 released (a Mac with only one app, first install); next step 5b or 6
---

# Handoff: app-neutral setup, step 5 released; next 5b (other marketplaces' copies) or 6 (upgrade test)

> The plan is `docs/app-neutral-setup-plan.md`; its section "Step 5: a Mac with only one app" records
> what was built and why. CLAUDE.md's Setup paragraph has the short form.

## What Happened
- **Step 5 (keel 2.31.0, keel-board 0.41.1 texts only; `5821e04`):** design note → Fable review
  (3 blockers in first install, 7 should-fix, 6 nits; all taken) → built → Opus code review
  (2 blockers in `apply`'s questions: a `read` inside a `while … < <(jq)` loop, and a captured
  `keel project add` hiding its prompt; 5 minor; all fixed) → pushed.
  - `lib/apps.mjs` / `lib/apps.sh`: which apps a Mac has; also runs them. Claude Code counts as
    present when it is the caller (`CLAUDECODE` / `CLAUDE_PROJECT_DIR`).
  - `agents.mjs`: built-in = the one app present; absent `--app`/ticket app refused, absent default
    falls back with a note.
  - Doctor/apply per app; `apps`, `plugins:list:<id>`, `plugins:other:<id>`, `projects:none` checks;
    `setup_project_root`.
  - `plugins/keel/init` (first install) → `keel-copies update --with keel-board` → copy's
    `keel setup apply --first` (store question before projects, `keel project add`, `keel-board
    start`, apps, default agent, sync, optional list from the doctor's info lines).
  - `keel-copies`: shared lists' plugins copied (projects with a checkout here), `--with`; never
    keel-board for a board switch. `plugin-sync.ts` reads Keel's bare clone when no marketplace folder.
  - `/keel:setup` → `plugins/keel/stash/skills/setup`.
  - Tests: `lib/first-install.spec.ts` (this working tree as the remote, fake home, Codex only). Full
    suite 551 pass; `test:codex` only the 3 known sandbox experiments fail.
- Inbox thread "App-neutral setup": step reports, the `--stop-shells` explanation the person asked
  for, and an action item: this Mac's keel-board daemon wrote nothing after 21:42 (likely stopped or
  stuck; the sandbox hides it), so it hadn't taken the 22:35 release either.

## Key Decisions Made
- First install = clone anywhere (mktemp) + `init`; the starter clone is not used afterwards.
- Other marketplaces' copies split into step 5b (own review). `--stop-shells` in Codex → Later.
- `/keel:setup` stashed (the person's Design §5 decision); `apply` gained the store, default-agent and
  "optional" pieces the review said the skill still guided.

## Uncommitted Changes
This handoff only (rides the next commit, memory `feedback-handoff-only-no-commit`).

## Known Issues
- This Mac's keel-board daemon: see the Inbox action. Not yet observed: the unattended switch-over to
  Keel's copy (step 3) on any real Mac.
- The shims' not-found line still says `/keel:setup` (changing shim text needs a shim-rev raise; do it
  with the next shim change).
- The doctor's Linear/Slack token checks still assume a project that uses them.
- keel-board's Settings shows "Claude Code" for an unset default agent (the shared value; a Codex-only
  Mac's fallback is Codex).
- A Mac with only the Claude desktop app and no CLI: `keel setup` run from a terminal sees no Claude
  Code (only Claude Code's own hooks and Bash tool count it present).

## Resume Point
Ask nothing; pick the next step of `docs/app-neutral-setup-plan.md`:
- **5b:** copies from other marketplaces (`ks-karmasuite`, private: HTTPS through `gh`; URL from
  `settings.keelMarketplaces`), `~/.keel/marketplaces/<mk>.git`, `.meta` records the marketplace,
  `findPluginFolder` and the resolvers keyed by `name@marketplace`, dependents' `autoUpdate`/`requires`
  read from Keel's copies, `keel project plugins add <p>@<other>` without Claude Code's
  `known_marketplaces.json`; must not rely on `--if-changed` (such a list already counts as applied).
- **6 (second half):** the upgrade run from today's layout (shims, registry, keel-board self-update).
Process as before: design note → review (Fable for 5b) → build with tests in a fake HOME → Opus code
review → versions → push → Inbox.
