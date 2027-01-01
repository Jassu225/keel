---
date: 2027-01-01T23:15:00+05:30
git_commit: 43556e17a7c86bb2ac909e239f06a2adf91351b0
branch: main
task: Codex wrapped up (keel 2.61.0); next, add the Grok Build CLI with the skill add-new-app
---

# Handoff: start on the Grok Build CLI, led by the skill `add-new-app`

> See `.claude/skills/add-new-app/SKILL.md` for how the work goes, `docs/apps-compared.md` for every feature and how each app does it, `docs/backlog.md` for what is open, and CLAUDE.md for dev guidance. This replaces `2027-01-01_22-50-00_next-grok-build-cli-with-add-new-app.md`.

## What Happened

- **keel 2.61.0** (`ae1aa43`, pushed): a plugin names the entry it needs in the person's own `~/.codex/hooks.json` (`keel-plugin.json` `userHooks.codex`), and Keel starts no Codex session while it is missing, not approved or switched off (`docs/keel-plugins.md`, "Hooks that keep their approval").
- **`ks-karmasuite` 0.15.0** uses it, released by the session `ks-1`, which tested it against 2.61.0 in real Codex.
- **Mac A checked:** keel 2.61.0, daemon and board running, doctor clean, the hook installed and an approval saved for it. Mac B: the user says its steps are done; its daemon runs, its version wasn't checked.
- **`grok` 2.0.31 is installed on Mac A**, with its whole guide in `~/.grok/docs/user-guide`. The skill's start page says so now.
- **Backlog:** a new last item, `keel doctor` covers other marketplaces' plugins that work with Keel.

## Key Decisions Made

- **The app is the Grok Build CLI, command `grok`** (user). Call it that, not "Cursor CLI". Not the editor, not the legacy `cursor-agent`.
- **Not started on purpose** (user): the work begins in the next session.

## Deviations from Plan

None.

## Uncommitted Changes

None once this handoff and the skill's update are committed. `~/git/ks` belongs to the session `ks-1`: don't touch it.

## Known Issues

- **The skill has never been tried on a real app;** this is its first use. Correct it where it is wrong.
- **KarmaSuite's guard on a real Codex ticket** is the user's test, still open. Until then, no database tickets in Codex.
- **Not tried for real:** `keel session restart <ticket>` on an open Codex session from outside (`--dry-run` first), and a ticket from start to finish on a Firenook board.
- **`npm run test:codex` needs the user's own terminal** for three permission-profile tests, which fail inside Claude Code's sandbox.
- **Bash can't write `.claude/skills`** in this sandbox; the Edit tool can.

## Resume Point

1. Load the skill `add-new-app` and follow it for the Grok Build CLI. Read `references/cursor-start.md` first. Don't ask which app is meant.
2. Stage 1, from the guide on disk first, then the web. First measurements: a fake model through `[model.<name>]` `base_url` (`11-custom-models.md`), what `grok` loads from a checkout already set up for Claude Code and Codex, and whether Keel's root `plugin.json` loads as it is.
3. Write to `docs/grok-support.md` and a third column in `docs/apps-compared.md`.
4. Every trial in a throwaway home and a scratch repository. Never read `~/.grok/auth.json`. Nothing is built before the user approved the plan (stage 4).
