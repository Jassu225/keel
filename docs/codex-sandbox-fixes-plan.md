# Keel inside Codex's sandbox: plan (2026-12-19)

## Why

A person's Codex permission profile (`default_permissions = "<name>"`,
`[permissions.<name>]`) with any `deny` or `none` entry keeps every command under a
sandbox: those an `allow` rule names, and those the person approves. Measured with
the real Codex (0.178, 0.179) and the fake model (`codex.test.mjs`, "which part of a
real permission profile …"): with a deny entry an allowed command can't see its
parent process (`ps`) or listen on a local socket; without one it can. Both Macs'
profiles have deny entries (`~/.ssh`, `~/Documents`, `**/.env`) and keep them.

This is Codex's intended behaviour, not a bug a release will fix: openai/codex PRs
#15977 and #23943 (merged May 2026) keep allowed and escalated commands sandboxed
whenever deny-read entries are active, "dropping the sandbox would also drop
deny-read constraints such as `**/*.env`". Issue #49344 (open, no maintainer
reply) asks for a way out; Codex 0.179.0 has none. So Keel works inside the sandbox.

What breaks, and why:

| Symptom | Cause |
|---|---|
| `linear`, `slack`, `grain`: `listen EPERM … tsx-501/<pid>.pipe` | the `tsx` command opens an IPC socket before the script runs |
| `keel session restart` in Codex: empty chain, "Keel can't replace this Codex session itself" | `ps` is blocked, so the codex process above is not found; opening a window and stopping the old process would be blocked too |
| `keel-board`, `keel-messaging`: "Network access to firestore.googleapis.com was blocked" | the profile's network allowlist (proxy) lacks the host; it applies to allowed commands too |
| `git -C ~/git/ks-docs pull` asks every time | Codex keeps `.git` read-only inside a writable folder |

Checked so far: `node --import <tsx>/dist/loader.mjs linear-cli.ts issue list --limit 1`
ran in a real Codex session under the deny profile and printed an issue (Keychain
token, network to `api.linear.app` once allowed, config all fine). A profile entry
`"<kb>/.git" = "write"` plus `"<kb>/.git/hooks" = "read"` and `"<kb>/.git/config" =
"read"` lets a sandboxed `git pull` through and keeps hooks and config read-only
(asserted in `codex.test.mjs`).

Done already (keel-messaging 0.1.3, 8766778): `keel-messaging send` is allowed.

Reviewed once (Fable, 2026-12-19); its findings are folded in below.

## 0. The live record exists under a deny profile (checked)

Section 2 finds a Codex session from Keel's live record
(`~/.keel/plugins/keel/data/codex-sessions/<session id>.live.json`), which
`keel hook event` writes with its own `ps`. Checked on Mac B (deny profile,
2026-12-19): the record is there with `pid` and `procStart` filled in, so Codex runs
hooks outside the deny sandbox. Its pid belonged to a codex process started at
06:25:52Z, not the one of the session's first start: the record follows the newest
process of the thread (a resume replaces it), which is the one to replace. The
daemon still checks it (section 2) before stopping anything.

## 1. The CLIs start without the `tsx` command

- `plugins/keel-linear/scripts/linear`, `plugins/keel-slack/scripts/slack`,
  `plugins/keel-grain/scripts/grain`: replace
  `exec node_modules/.bin/tsx <cli>.ts "$@"` with
  `exec node --import "$SCRIPT_DIR/node_modules/tsx/dist/loader.mjs" <cli>.ts "$@"`
  (the form `keel project|time|start` and `keel codex-statusline` already use), the
  guard testing `node_modules/tsx/dist/loader.mjs`, not `.bin/tsx`. Keep the
  `npx tsx` fallback for a copy without `node_modules`.
- Reviewed: same `--help` output and exit codes; no tsconfig `paths`; an installed
  copy's linked `node_modules` resolves the same; no other launcher an agent reaches
  uses the `tsx` command (keel-board runs compiled `dist/*.js`, keel-messaging is
  `.mjs`; `keel-start-ticket`'s `npx tsx` is run only by the daemon or a person).
- Update the texts that explain the old failure: CLAUDE.md's Slack rule ("die on
  `listen EPERM` in the `tsx` wrapper"), `plugins/keel-slack/skills/slack/SKILL.md`
  (~line 259), and the `npx tsx` fallback in
  `plugins/keel-grain/agents/grain-recording-watcher.md` (~line 22). In Claude Code the
  leading-token rule still holds (outside the exclusion the command runs sandboxed
  and fails on the network or Keychain), so only the reason changes.
- The lasting form (compiled JavaScript) is in the backlog.

## 2. Restart from inside Codex: the daemon when the session can't do it itself

In `claude-keel-restart`, `IN_CODEX`:

- **Direct path first, unchanged.** Where `kcx_above` finds the `codex --no-daemon`
  process (no deny profile), do what it does today: no keel-board, no network.
- **Daemon path** only when the direct path can't see it (empty chain, or the
  `ps -p 1` probe fails): run
  `keel-board device-run self restart-session <unit> --session "$CODEX_THREAD_ID" --wait`
  with a short limit (about 30 s). On any non-zero exit (a PocketBase store, which
  `device-run` refuses; Firestore not reachable; the daemon refusing) print
  `kcx_next_line` and exit 1, so an auto-mode session knows it failed. On success
  print that the window will be replaced.
- **`--dry-run`** keeps its meaning (exit 1 when the restart can't happen;
  `keel-rules.md` ~line 86): it prints which path would run and the device-run line,
  and checks what it can without sending (keel-board installed, store is Firestore,
  `CODEX_THREAD_ID` set).
- `--stop-shells` stays a no-op in Codex.

keel-board (`src/lib/device-commands.ts`):

- `restart-session` takes an optional `session` argument (Codex thread id, checked
  `^[A-Za-z0-9_-]+$`) and accepts the `UNIT` id pattern as well as `TICKET` (a slug
  unit id is refused today by the `TICKET` regex). Additive: an older daemon refuses
  the unknown argument, which the caller reports as a failure. Raise keel-board's
  version.
- With `session`, it runs `claude-keel-restart <unit> --codex-session <id>`.

`claude-keel-restart` run by the daemon with `--codex-session <id>`:

- Takes the Codex branch whenever `--codex-session` is given, never the live
  Claude session in that worktree (the named-ticket path at ~396-402 takes a Claude
  session first; that must not replace a Claude session for a Codex request).
- Reads exactly `<id>.live.json`; requires its `cwd` to be the unit's worktree
  (realpath compare) and its pid to still be that process (`ps` `lstart` =
  `procStart`, command `codex --no-daemon …`). Any mismatch: refuse, exit 1.
- Gets `DIR` and `WF` from `keel-board session <unit> --json` (the daemon has none of
  the session's `KEEL_ROOT_*` and can't run `workflow-unit` in the worktree), builds
  the prompt as the existing code does (~419-421), then runs the same
  `--apply <pid> <top> <prompt> codex` stage the in-session path uses. One code path,
  no copy.
- The new window's stage waits before stopping the old process (`sleep 2`, ~128);
  lengthen it for this path so the device command's outcome is written back before
  the session that asked is stopped.

Tests (stubs, no real window): direct path unchanged; daemon path sends the right
device-run line and exits 1 with the next line when it fails; the daemon side reads
the named record, refuses a wrong cwd or a pid whose start time differs, never picks
a Claude session; a slug unit id passes `restart-session`.

## 3. Setup offers what Keel needs to Codex; Claude Code gets the writable folders

**Since keel 2.49.0 the hosts are out of this:** Keel no longer offers, checks or declares any (`sandbox.hosts`);
only the folders are left. What this section says about hosts and `network_proxy` is history.

### What Keel needs

- **Hosts**, each declared by the plugin that needs it in its `keel-plugin.json`
  (`"sandbox": { "hosts": [...] }`; readers ignore unknown top-level keys; a new file
  where a plugin has none). Only plain host names (`^[a-z0-9.-]+$`, no wildcards).
  Known: `firestore.googleapis.com` (keel-board, keel-messaging);
  `storage.googleapis.com` (keel-board backups); `api.linear.app`,
  `uploads.linear.app` (keel-linear); `slack.com`, `files.slack.com` (keel-slack).
  To measure before writing them down (run the command in a deny-profile Codex
  session, read which host the proxy blocks): Google's token host for the store and
  backups, where Slack file downloads redirect, Grain's API and its media
  download/upload hosts (URLs its API returns). The knowledge base's pull needs its
  remote's host: take it from `git remote get-url origin` (https or ssh form).
- **Writable folders**: each listed project's `knowledge.path` (after this Mac's
  override) where it exists, and the shared memory clone (`keel.KEEL_MEMORY_DIR`)
  where it exists.
- **The knowledge base's `.git`** (Codex only): `"<kb>/.git" = "write"`,
  `"<kb>/.git/hooks" = "read"`, `"<kb>/.git/config" = "read"`.
- Projects: every listed project, as `autoProjects` does; plugins switched on there
  (`on()` in `codex-setup.mjs`, `ksp_plugin_on`).

### Codex (`keel setup codex`)

The profile is Mac-wide, for every Codex session, and the README says Keel never
writes it. So:

- **Ask, separately**, as `offerInbox` does: list each host with the plugin that
  declared it, and each folder with why; write only on yes. Never from `update()`
  (the daemon runs it unattended). Update the README section (~176-178).
- **Only into a plain profile**: `default_permissions = "<name>"` and plain
  `[permissions.<name>.filesystem]` / `[permissions.<name>.network.domains]` headers
  (or none yet: append the table after that profile's last table). Inline tables,
  dotted keys or no `[permissions.<name>]` table → write nothing; the doctor prints the
  lines to add by hand.
- Back up `config.toml`, write, run `configError()`; if Codex can't read it, restore
  the backup and say so.
- Only add a missing key. An existing key with another value is left alone and
  reported. Paths as `~/…` under the home folder.
- No `default_permissions`: write nothing; the doctor says what a profile would need.
- Hosts take effect only with `features.network_proxy`; don't switch it on; the doctor
  notes it when off.
- `[sandbox_workspace_write] writable_roots` in a worktree's own config
  (`worktreeConfig`): test whether Codex reads it under a permission profile; if not,
  keep it only for the no-profile case.
- **Doctor** (`codex-setup.mjs doctor`): a `codex:sandbox` line naming each missing
  host or folder and the fix.
- **`autoStops`** (~439): its `.git" = "write"` match must look for the main
  checkout's `.git` only, so the knowledge base's line doesn't hide the "git commit in
  a worktree" stop.

### Claude Code (`keel setup claude-settings`)

- Keel's CLIs are sandbox-excluded there, so no host is needed: no
  `sandbox.network.allowedDomains`.
- `sandbox.filesystem.allowWrite` for each listed project's `knowledge.path`, in that
  project's main checkout `.claude/settings.local.json` (its worktrees read it), where
  the ks-docs entry lives today; the memory clone stays where `claude-settings`
  already writes it (`~/.claude/settings.json`). Merge, never rewrite other keys; no
  duplicates across the two files.
- Doctor line `claude:sandbox` the same way.

### Tests

A config with the person's comments, a deny entry and a partial host list gets only
the missing lines, the rest byte-for-byte; a second run changes nothing; a key with
another value is kept and reported; an inline-table profile or no profile → no write,
doctor prints lines; a write Codex can't read is rolled back; `update()` never writes;
`autoStops` still reports the worktree git stop with a knowledge-base `.git` line.
Claude Code: the settings file gains only the missing `allowWrite` entries.

## Versions and docs

Raise every plugin changed (`.claude-plugin/plugin.json`, root `plugin.json`,
marketplace entry): keel (minor), keel-board (minor: `restart-session` argument and
`keel-plugin.json`), keel-linear, keel-slack, keel-grain (patch), keel-messaging
(patch, `keel-plugin.json`). Update CLAUDE.md (Codex paragraph; Slack rule wording),
`plugins/keel/rules/codex.md`, `docs/keel-plugins.md` (`sandbox.hosts`),
`plugins/keel/README.md` (what `keel setup codex` writes), `docs/codex-support.md` if
it lists these. `npm run test:codex` is run by the user (outside Claude Code's
sandbox), and each plugin's own tests.

## Out of scope

- Changing the person's deny entries.
- Reporting to Codex (the user decides; issue #49344 already asks).
- Compiling the CLIs to JavaScript (backlog).
