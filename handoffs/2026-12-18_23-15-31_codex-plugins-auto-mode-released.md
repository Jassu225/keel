---
date: 2026-12-18T23:15:31+05:30
git_commit: 885a3e6
branch: main
task: keel-messaging finished, Slack/Grain/browser and auto-mode in Codex, Codex allow-rule hole closed; all released; next the user's real tries
---

# Handoff: Codex plugins and auto-mode released; Codex rules pinned

> See CLAUDE.md, `docs/codex-plugins-plan.md`, `docs/codex-auto-mode-plan.md`, `docs/keel-setup-plan.md`, `docs/codex-support.md`, `docs/backlog.md` (top entries). The previous handoff: `2026-12-18_15-51-12_keel-messaging-built-next-setup-plan.md`.

## What Happened
Everything below is committed and pushed (origin/main = 885a3e6) and installed on both Macs.
- **keel-messaging rules** (146b6bb, 74d1161): Keel's texts don't name it; its one rule is `plugins/keel-messaging/rules/messaging.md` (Claude SessionStart hook, Codex `keel hook event`); its Codex command rules are its own `codex/keel-messaging.rules`, written by `keel setup codex` only while Claude Code has it installed.
- **Doctor** (d39269b): `messaging:<project id>` warns where a project runs Keel in both apps without keel-messaging on in both.
- **Codex plugins** (7570552): keel-slack (command → skill), keel-grain, keel-browser have Codex manifests; Codex gets keel + every Keel plugin Claude Code has installed (from `codex plugin list -m keel`), removed when Claude Code drops it; a plugin's `.mcp.json` stdio servers are written into each Codex worktree's `.codex/config.toml` (cwd = worktree, `keel root` at start, tools pre-approved); agent-browser installed once into keel-browser's data folder.
- **Auto-mode in Codex** (7570552): `keel auto-ready`, `keel-messaging ask-master` (the only unasked action; checks unit, auto.on, form, file; arms the 20-min timer; `note` kind arms none), master-address verdict, 50% nudge (PostToolUse/Stop), `/keel:auto` is a skill, board AUTO switch shows refusals, setup offers the Inbox (`--inbox`). Shared texts name no app or plugin (`shared-texts.spec.ts`).
- **Security**: Codex matched allow rules by name at any path → rules now rendered per Mac with `host_executable` pins (7570552); allowed commands that write to a flag-given path now prompt and the CLIs refuse out-of-checkout paths under Codex (8851b15); `keel session restart --master…` asks / is refused from agent sessions.
- **Hotfix** b55692d (keel 2.23.1): `codex plugin list` without `-m keel` hung on Codex's remote catalog under keel-board's daemon.
- **Final versions**: keel 2.23.2, keel-board 0.36.0, keel-master 0.8.0, keel-messaging 0.1.2, keel-slack/linear/grain 0.2.1, keel-browser 0.8.1; ks-suite 1.4.2 (KS repo 2d48c32, adds keel-messaging; pushed by session ks-1: jassu remote first, then origin).
- **Mac A setup done**: ks-suite 1.4.2 in KarmaSuite, keel-messaging in agent-works and KarmaSuite, shims, sandbox exclude, Codex moved to the GitHub release (was the clone), Inbox pre-approved in Codex. Doctor clean except the expected agent-works warning (restart its Codex sessions).
- **Mac B** (via karmasuite-master): Keel/Codex setup fine; the user's hand-made Codex config (permission profile, approval_policy, agents, features.network_proxy, the three model_* keys) is missing there — the master gave exact text; the user applies it by hand (master can't write ~/.codex).

## Key Decisions Made
- Process (user): every plan and build reviewed by a Fable high agent, one fix round; Sonnet 5.5 high builds. After 9 pm: one final review (done), then release.
- No shared text hardcodes "Codex uses keel-messaging instead of Remote Control"; Codex falls back via keel-messaging's own rule (user).
- Setup plan answers (user): nothing new stored (Claude's per-project switches are the record); one plugin choice per project, apps kept in sync; agent runs installs itself, else hands commands; ks-suite stays.
- Codex's KarmaSuite git add/commit stop in auto: leave until it's actually hit (user); options are a writable main `.git` (recommended) or a pinned allow rule.
- Grain's watcher agent stays Claude-only; browser tools and Inbox tools pre-approved in Codex.

## Deviations from Plan
- The keel-setup plan (`docs/keel-setup-plan.md`) is revised but not built; the codex-plugins work took over its Codex-list change.
- Codex plugins and auto-mode were committed together (shared files), not separately.

## Uncommitted Changes
This handoff only (rides the next commit).

## Known Issues
- `keel setup update` doesn't update project bundles (ks-suite) nor align a bundle's worktree records (Mac B has 10 worktrees on 1.4.0/1.4.1). Not in the backlog yet — the user hasn't answered whether to add it.
- Claude Code sessions still run `slack`/`linear` unsandboxed with `--out` unchecked (the CLI guard covers Codex only); open question to the user.
- Backlog (top): the user's own `~/.codex/rules/default.rules` is unpinned (Mac A); reloaded sessions keep old plugin `bin/` folders first on PATH; updating belongs to keel, not keel-board.
- Not run for real: auto-mode in Codex end to end, ask-master over a real store, agent-browser under Codex, the 60 s MCP start window, test-video in auto.

## Resume Point
1. Ask the user how their real tries went (auto-mode in a Codex ticket; Slack/Grain/browser skills in Codex; messaging Claude ↔ Codex). Fix what they hit (one Fable review per fix set).
2. Mac B: confirm the user applied the master's config text (and restart that master: its PATH holds old plugin folders).
3. Answer pending: backlog item for `keel setup update` updating bundles like ks-suite; extend the `--out` guard to Claude Code or backlog it.
4. Then `docs/keel-setup-plan.md` (build after the tries), and the backlog's top entries.
