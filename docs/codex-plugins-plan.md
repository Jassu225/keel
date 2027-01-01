# keel-slack, keel-grain and keel-browser in Codex

Proposed 2026-12-18 (user: "Let's do it", after asking whether Linear, Slack and keel-browser
work in Codex as they are). Revised after a Fable review that ran the real Codex 0.178.0 in a
throwaway `CODEX_HOME`. Built since; what holds today is in `apps-compared.md`.

## Today

- **keel-linear:** works (root `plugin.json`, an entry in `.agents/plugins/marketplace.json`,
  installed by `keel setup codex`, switched on per worktree).
- **keel-slack, keel-grain:** only their commands (`slack`, `grain` on PATH, rules in
  `codex/keel.rules`); no skill in Codex.
- **keel-browser:** nothing.

## Goal

The same project behaves the same in both apps (the user's rule): a plugin installed and
switched on for Claude Code in a project is installed and on in that project's Codex
worktrees too, where it has a Codex part.

## Decisions (2026-12-18, each reversible)

- **The browser server goes in the worktree's config,** not in the plugin (Codex starts a
  plugin's server in the plugin cache folder, so every checkout would share one browser, and
  passes it no env from the session). Keel writes it from the plugin's own `.mcp.json`, so
  Keel names no plugin and stores no cache path (below).
- **Browser tools are pre-approved in Codex,** as they are in Claude Code in KarmaSuite
  (its settings allow every agent-browser tool): `default_tools_approval_mode = "approve"`
  on that server.
- **Grain's watcher stays Claude-only for now** (a skill for both apps since keel-grain 0.3.0)**:** `grain-cli` in Codex says so in one line;
  the rest of the skill works.
- **Codex's set of plugins follows Claude Code's installs,** keel-linear included (today it
  only needs a folder): a plugin Claude Code no longer has installed is removed from Codex
  (`codex plugin remove`), not left behind stale.
- **This work owns the change to `codex-setup.mjs`'s list;** `docs/keel-setup-plan.md`'s Codex
  section then only calls it.

## Steps

1. **Manifests.** Root `plugin.json` for keel-slack, keel-grain and keel-browser, shaped like
   keel-linear's (`hooks: {}` on purpose: their Claude hooks only install CLI dependencies,
   which `keel setup deps` does). Entries in `.agents/plugins/marketplace.json`.
2. **keel-slack's skill.** `commands/slack.md` → `skills/slack/SKILL.md` (same frontmatter
   shape as keel-linear's skill; `/keel-slack:slack` unchanged in Claude Code). Its
   "run unsandboxed / dangerouslyDisableSandbox" paragraph is reworded like linear's skill.
3. **MCP servers of a plugin, in a Codex worktree** (`codex-setup.mjs worktree`): for each
   plugin switched on there whose `.mcp.json` has a stdio server with a command under
   `${CLAUDE_PLUGIN_ROOT}/`, write a plain `[mcp_servers.<name>]` table:
   - `command = "/bin/bash"`, `args = ["-c", "exec \"$(\"$HOME/.local/bin/keel\" root <plugin>)/<rest>\""]`:
     the plugin's folder is found live at each start, never stored;
   - `cwd = "<the worktree>"` (the launcher names one browser per checkout from it);
   - `default_tools_approval_mode = "approve"`, `startup_timeout_sec = 60`;
   - the env the launcher reads (`KEEL_BROWSER_*`, `KEEL_AGENT_BROWSER_VERSION`) is not
     passed by Codex: `env_vars` lists them, if Codex accepts it in a plain table (verify;
     else left out).
   The plugin itself ships no `mcp.json` for Codex, so Codex never starts a second copy.
4. **Cold start.** The launcher runs `npx -y agent-browser@latest` each time; a start over
   Codex's window loses the tools for the whole session without a word. `keel setup deps`
   is not involved: the launcher's first run installs agent-browser once into the plugin's
   data folder, and the launcher runs the version the registry last named `latest`, asking
   again in the background (every 6 h; a copy is deleted only after 14 days unused).
   Not done: a pre-install by `keel setup deps`. Verify the start time in Codex after.
5. **codex-setup.mjs, no fixed list.** The plugins Codex should have = keel plus each plugin
   Codex's keel marketplace offers (`codex plugin list --json --available -m keel`, which
   works for an installed copy as for a clone) that Claude Code has installed. Changes:
   - install a newly listed plugin through `updatePlugin` (a git marketplace has to be
     upgraded first, or `codex plugin add` says "not found");
   - remove from Codex a plugin Claude Code no longer has installed;
   - `worktree()` switches on only plugins in that set (never a stale copy);
   - `ready` warns about a plugin switched on in the worktree config that Codex lacks;
   - `isStale` compares the whole plugin folder, not only `skills/`.
6. **Codex texts, none naming an optional plugin** (Keel's Codex page goes to every session):
   - `rules/codex.md`: `/<plugin>:<name>` is `$<plugin>:<name>` for any plugin; any skill
     may arrive cut off at 8,000 bytes, so read the whole `SKILL.md` before following a long
     one (no list of names); drop the Slack/Grain line.
   - `keel-codex`: map `^/keel(-[a-z]+)?:[a-z_-]+` to `$…`, not only keel and keel-linear.
   - `test-video/SKILL.md`: the tool names in Codex (`mcp__agent_browser…`) beside Claude
     Code's.
   - `grain-cli/SKILL.md`: the watcher agent is Claude Code's only; in Codex, say so.
7. **Tests** (`npm run test:codex`): the harness takes the plugin list from the marketplace
   file, not three names; a worktree with slack/grain/browser on lists their skills, and its
   config has the browser server table (with a stub launcher: never the real npx or
   Keychain); off → nothing; a plugin uninstalled in Claude Code is removed from Codex. The
   MCP check reads `codex mcp list` in the worktree (`mcpServerStatus/list` returns `[]`).
   `plugin-files.spec.ts`: the 8,000-byte rule no longer lists skills by name.
8. **Docs and versions.** `docs/codex-support.md`, CLAUDE.md's Codex section, the three
   READMEs, keel's `scripts/README.md`. keel-slack 0.2.0, keel-grain 0.2.0, keel-browser
   0.8.0; keel stays 2.23.0 (committed, not pushed), raised again only if pushed before this.
9. **Try,** in a real Codex session in a worktree: `$keel-slack:slack` reads a channel;
   `$keel-grain:grain-cli` lists recordings; the browser opens a local page with no question
   and `test-video` records one check; a second worktree gets its own browser.

## Not in this

KarmaSuite's own hooks (format, lint, Neon guard) in Codex; `/keel:architect`,
`/keel:demo-video`; Grain's watcher agent in Codex.
