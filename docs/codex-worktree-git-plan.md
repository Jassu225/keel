# Codex: git add and git commit in a ticket worktree, inside the sandbox

Status: approved by the user 2026-12-20, revised after review and a second measurement. Follows
`docs/codex-sandbox-fixes-plan.md`.

## Why

A deny entry in the person's Codex permission profile keeps every command sandboxed, allowed or approved
(that plan's "Why"); an allow rule can't lift it. In a ticket worktree, `git add` and `git commit` write the
main checkout's `.git`: the worktree's index and HEAD in `.git/worktrees/<name>/`, objects in `.git/objects`,
the branch in `.git/refs` and `.git/logs`. That is outside the worktree, so the write fails (`Unable to
create '…/.git/worktrees/<name>/index.lock': Operation not permitted`) and Codex asks, for every add and
commit.

## Measured (codex.test.mjs, "a ticket worktree: …"; Codex 0.179.0, macOS)

Codex protects each writable root's own git dir (`.git/worktrees/<name>` for a worktree), and only an entry
naming that exact folder lifts it; `<main>/.git` or `<main>/.git/worktrees` write doesn't. A glob with
`write` makes Codex refuse the whole config ("filesystem glob path … only supports `deny` access"). A project
`.codex/config.toml`'s `[permissions.<name>.filesystem]` merges with the global profile of that name; one
naming a profile the global config doesn't define is ignored without an error. Codex keeps `<worktree>/.codex/`
read-only in the sandbox.

Second worktree `other` present; W = an append (or create) from the sandbox:

| Entries | add/commit | hooks, config | new `.git/config.worktree`, `info/attributes` | `worktrees/other/commondir` | own `commondir`, `gitdir`, new `config.worktree` | `<tree>/.codex/config.toml` | mv over `.git/config` |
|---|---|---|---|---|---|---|---|
| none | fail | NO | NO | NO | NO | NO | NO |
| `.git` write, hooks + config read; own git dir write (rejected design) | OK | NO | **OK** | **OK** | **OK** | NO | NO |
| **narrow** (below), own entries in the worktree's config | **OK** | NO | NO | NO | NO | NO | NO |
| narrow, all in the global profile | OK | NO | NO | NO | NO | NO | NO |
| narrow, worktree config names an undefined profile | fail | NO | NO | NO | NO | NO | NO |

The rejected design let one worktree's session point another worktree's `commondir` at a git dir of its own,
whose config (`core.fsmonitor`, `core.hooksPath`) runs the next time anything runs git there outside the
sandbox (status line, keel-board, Claude Code, the person's shell).

## Design

### 1. Global profile: each project's main checkout (keel setup codex's sandbox offer)

`sandboxNeeds()` adds, for each listed project's main checkout, once per git common dir, where it is a
directory: `<common>/objects`, `<common>/refs`, `<common>/logs` = `write` (why: "<label>'s worktrees: git add
and git commit write the objects and the branch there"). Use the git common dir itself
(`git rev-parse --path-format=absolute --git-common-dir`, realpath), not `join(mainOf(root), '.git')`: a
separate git dir doesn't end in `/.git` and `mainOf` falls back. Nothing else under `.git` becomes writable:
hooks, config, `info`, `config.worktree`, `worktrees/*` stay as they are. Same add-only `planSandbox`, backup
and rollback. Never a glob with `write` (a unit test checks the offered folders have no `*`).

The knowledge base keeps its form from the first plan (it is a writable root: its `.git` write, hooks and
config read), plus `<kb>/.git/config.worktree` = `read` (a read entry for a path that doesn't exist is
accepted: measured).

### 2. Per worktree: its own `.codex/config.toml` (codex-setup.mjs `worktree`, run by keel-codex at every launch)

When `dir` is a linked worktree (realpath of `git rev-parse --absolute-git-dir` differs from realpath of
`--path-format=absolute --git-common-dir`) and the person's config names a profile (`default_permissions` a
plain string not starting with `:`; read it from the top-level keys like `profileOf` does, but don't require
the profile to be "plain": an inline-table profile still gets its worktree entry), `worktreeConfig` gets:

```toml
[permissions."<P>".filesystem]
"<git dir>" = "write"
"<git dir>/commondir" = "read"
"<git dir>/gitdir" = "read"
"<git dir>/config.worktree" = "read"
```

(`tomlKey(P)` for the name; absolute realpath'd paths, so `/var` vs `/private/var` don't differ.) Codex keeps
`.codex/` read-only in the sandbox (measured), so a session can't widen this. No profile, a built-in one, or
the main checkout itself: no block. The file is Keel's (MARK), rewritten at each launch, gone with the
worktree; a renamed profile gets the new name at the next launch (an old name is ignored without an error:
measured).

### 3. Doctor and autoStops

- `sandboxLine` (`codex:sandbox`) covers the new global entries through `sandboxNeeds`; it says when it
  skipped a project (no git common dir).
- `autoStops` (codex-setup.mjs ~455): under a permission profile (`default_permissions` set), the git
  add/commit stop is there unless the profile has `objects`, `refs` and `logs` write for **every** main
  checkout `sandboxNeeds` would offer (not "any one": review #5), and the cwd's repo only when it is one of
  them (review #8); an allow rule doesn't clear it there (review #4). Advice: `keel setup codex` (its sandbox
  offer). Without a profile (the legacy sandbox), keep today's logic and text.
- `mainGitWritable` becomes "has these three entries for this common dir", used per main.

### 4. Tests

- `lib/codex-sandbox.spec.ts`: `sandboxNeeds` lists `objects`, `refs`, `logs` (write) once per common dir and
  the kb `config.worktree` read; no `*` in any offered path; `worktreeConfig` with and without the
  permissions block; `worktree` in a linked worktree writes the block with its realpath'd git dir, in the main
  checkout none, with no `default_permissions` none, with `:workspace` none, with an inline-table profile
  still the block; a profile name needing quotes; `autoStops` per the new rule, two projects with only one
  covered → stop.
- `codex-test/codex.test.mjs`: keep the probe's report lines, and add an assertion for the shipped form: the
  global entries as `sandboxNeeds` would offer them for that main checkout, the worktree's config written by
  `keel setup codex worktree` itself (the real function, profile name in the global config), then ADD-OK,
  COMMIT-OK and W-NO for every other check (hooks, config, new config.worktree and info/attributes, the other
  worktree's commondir, own commondir/gitdir/config.worktree, `.codex/config.toml`, MV-NO).

### 5. Docs, versions

- CLAUDE.md Codex paragraph ("Inside the sandbox"): the main checkout's `objects`, `refs`, `logs` in the
  offer, the worktree's own git dir in its `.codex/config.toml` (its `commondir`, `gitdir`, `config.worktree`
  read-only).
- README "Permissions in Codex"; docs/keel-plugins.md if it lists the folders.
- keel 2.25.0 (feature). keel-board 0.37.1 (the scripts-folder fix, already made) ships in the same commit.

## Out of scope, residuals

- The worktree's own git dir is writable: `rebase-merge/git-rebase-todo` there could get an `exec` line that
  runs when the person types `git rebase --continue` outside the sandbox. It comes with any writable git dir;
  the person sees the todo when the rebase stops.
- A nested repository: a session makes `nest/` with `git init`, sets `core.fsmonitor` (or a filter) in its
  config and stages it (`git add nest`, a gitlink). The next `git status` outside the sandbox can run that
  command. The worktree is writable and the sandbox allows all of it (measured), so section 6's guard
  unstages it; its residuals are listed there and stay there.
- An inline-table global profile together with the worktree's own `[permissions.<name>.filesystem]` table:
  how Codex merges the two is not measured. Keel writes only into a plain profile, and the doctor and
  `autoStops` name the lines to add by hand for any other.
- `git gc --auto` after a commit may want `packed-refs` or `objects/pack` locks; objects is writable, a
  failing `packed-refs.lock` only warns.
- `git fetch`/`pull`/`push` in the worktree need the network and credentials: they stay questions.
- Hooks inside the worktree (`core.hooksPath` to a tracked folder, husky) are tracked files the session can
  already edit, in Claude Code too.
- Claude Code: git runs outside its sandbox there (excludedCommands); no such ask.

## 6. The nested-repo guard (added 2026-12-20, user: "build the guard into this release")

Measured (real Codex, shipped form): a sandboxed session can `git init` a nested repo inside its worktree,
set `core.fsmonitor` (or a filter, `core.hooksPath`) in that repo's own `.git/config`, commit there and
`git add` it: the worktree's index gets a gitlink (mode 160000). The next `git status`/`git diff` in the
worktree outside the sandbox (Codex's own git calls, Claude Code's start-up status, the person's shell prompt,
`keel worktree remove`) recurses into it and runs that command. The person's projects use no submodules, but
Keel knows no project, so the rule is not "no gitlinks" but "no gitlink this branch added".

### Check: `lib/gitlink-guard.sh`, `kgg_bad_gitlinks <checkout>` (revised after review)

- Prints the paths (one per line) of the checkout's index entries with mode `160000` that are not allowed. A
  gitlink is allowed only when (a) the **main checkout's index** has a gitlink at the same path
  (`git --git-dir=<common> --work-tree=<main> ls-files -s`: `<common>/index` is not writable from the sandbox,
  unlike the refs, so a moved `refs/heads/main` can't fake it), and (b) `<path>/.git` is missing, or is a
  gitfile whose target's realpath is under `<common>/modules` (a real submodule; a session's own repo put in
  its place has a `.git` dir). Match path and mode together. Repos with no submodules: any gitlink is bad.
- Reads only: `ls-files --stage -z` (both indexes), a `.git` stat per gitlink. Never `status`/`diff`.
- Every git call: run from `rev-parse --show-toplevel` (ls-files lists only below the cwd), with
  `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_WORK_TREE`, `GIT_COMMON_DIR` unset, `GIT_OPTIONAL_LOCKS=0`, and
  `-c core.fsmonitor=false -c core.hooksPath=/dev/null -c submodule.recurse=false` (measured by the review:
  `update-index` runs `post-index-change` from a hooks folder in the tree otherwise).
- `kgg_nested_repos <checkout>` (Stop and SessionStart only, it walks the tree): untracked folders holding a
  `.git` (`ls-files --others --directory --no-empty-directory -z`, then a `.git` test per folder, depth as
  listed). Reported, never removed: anything that runs git inside one (an editor's repository scan, a shell
  prompt after `cd`) reads its config.
- bash 3.2, no node.

### Act: `kgg_unstage <checkout> <path>…`

- `git … update-index --force-remove -- <path>` (same flags). The folder and any commit that holds it stay.
  The message warns that `git restore --staged`, `reset` or `checkout` puts the gitlink back from a commit
  that has it, so drop it from the commit first.

### Where it runs

1. `scripts/keel-hook` (Codex): PostToolUse, Stop, UserPromptSubmit and SessionStart (the unstage check);
   Stop and SessionStart also the untracked-repo report. A subagent's events included. Its text merges into
   the one JSON object each event prints: the nudge's (PostToolUse, Stop: at a blocked Stop the guard's text
   goes into the `reason`) and SessionStart's context; UserPromptSubmit/Stop without other output print their
   own. Plus a macOS notice (Keel's notifier if one exists, else stderr). Text: "Keel unstaged a nested git
   repository at <path>: its own config could run commands outside the sandbox the next time git looks at
   this checkout. Delete the folder and drop it from any commit that has it (git restore/reset would stage it
   again)."
2. `scripts/remove_worktree`: before its `cd`/`git restore` (~145), any bad gitlink → unstage and stop with
   that message.
3. Launchers, before the app starts in a checkout: `keel-codex` and the Claude Code launcher
   (`keel-claude`, which `keel session start` and restart use): unstage, say so on stderr, go on. The
   untracked-repo report too.

### Residuals (add to "Out of scope, residuals")

- A background command that stages one after the turn's last hook lives until the next event or launch.
- `codex resume` / a plain `codex` or `claude` in the folder: only their own SessionStart hook runs the
  guard, possibly after the app's own git call.
- The board's per-project `removeCommands` run without the guard (plain `git worktree remove` refuses a
  worktree with a gitlink without running it: measured by the review).
- Whether Codex fires PostToolUse for `apply_patch`, MCP tools and `write_stdin` is unmeasured; Stop covers
  the end of each turn.

### Tests

- `lib/gitlink-guard.spec.ts` (temp repos, real git; a nested `core.fsmonitor` and a tree `core.hooksPath`
  `post-index-change` that each write a marker): no gitlink → nothing; a real submodule (gitfile under
  `<common>/modules`, gitlink in the main index) → nothing; the same path replaced by a repo with a `.git` dir
  → listed; `refs/heads/main` moved to HEAD → still listed; a gitlink where the base has a file → listed; run
  from a subfolder → still listed; `GIT_INDEX_FILE` set in the env → ignored; no marker after check or
  unstage; a new staged one → listed, unstaged, the folder kept, `git status` after it
  runs no fsmonitor (a marker file the fsmonitor command would create stays absent); a committed one → listed
  (index has it), unstaged; the check itself doesn't run the nested fsmonitor (marker absent after the check);
  path with spaces; the main checkout.
- `keel-hook`: PostToolUse JSON in a worktree with a staged nested repo → one JSON object with the guard's
  context; with the nudge due as well → both texts in one object.
- `codex.test.mjs` shipped variant: after NEST-ADD-OK, the real Codex PostToolUse hook unstages it (assert
  the index has no 160000 entry after the run) — only if the test's Codex runs Keel's hooks there; otherwise
  leave a note.

### Docs, versions

CLAUDE.md Codex paragraph (one clause), README residual sentence updated (the guard), plan residuals. keel
2.25.0 already.

### As built (deviations from the text above)

- No macOS notice: plugins/keel has no notifier (nothing in it posts one; keel-board does, and keel must not
  depend on it). The text goes to stderr and into the hook's JSON.
- Stop: only an unstaged repository blocks the stop (`{decision: "block", reason}`, the one Stop output Keel's
  hook already uses), and never while `stop_hook_active` or for a subagent's Stop (stderr only there). The
  untracked-repo report never blocks: it would force an extra turn after every turn while the folder exists.
  At Stop it rides in the nudge's `reason` when there is one, else stderr; at SessionStart it is in the context.
  A blocked Stop is not logged as a stop, like the nudge's.
- UserPromptSubmit: merged into the phase guard's output when it prints one (its `reason` when it blocks), else
  its own `additionalContext` object.
- The allowed-submodule rule (b) needs the gitfile under `<common>/modules`. A submodule initialised inside a
  linked worktree keeps its git folder in `<common>/worktrees/<name>/modules` (measured, git 2.50), which the
  sandbox can write, so it is not trusted: such a gitlink is unstaged like any other. Keel's projects use no
  submodules; an uninitialised one, or one whose `.git` points under `<common>/modules`, is allowed.
- `kgg_nested_repos` lists the folders git shows as untracked directories, so a repository inside an untracked
  folder (`junk/deep/inner`) is not seen until it is staged (then the gitlink check catches it).
- `kgg_guard` and `kgg_report` are separate; `kgg_bad_gitlinks` and `kgg_nested_repos` take `-z` (a path with a
  newline), and a path in a message has its control characters replaced.
- codex.test.mjs: a note, no assertion (its Codex runs no Keel hooks); `lib/keel-hook-guard.spec.ts` runs
  keel-hook for real in a git worktree instead.
- `remove_worktree` unstages and stops (exit 1; "run this again" only when the unstage worked); `keel-codex` and
  `keel-claude` unstage and report on stderr, then start the app, unless a path stays staged (below).
- The worktree's own git dir is writable from the sandbox, so a session can hold `index.lock` there or `chmod a-w`
  it. When `update-index` fails, `kgg_unstage` (outside the sandbox) makes the dir writable, runs `update-index` on a
  copy of the index (`GIT_INDEX_FILE`, in `${TMPDIR:-/tmp}`) and moves it over `index`; a session's `index.lock` is
  left and named in the message (removing it is the person's call). `kgg_guard` returns 1 when a path is still
  staged after that (`KGG_STUCK`), and `keel-codex` / `keel-claude` then exit 1 without starting the app.
- `kgg__where` walks up out of a nested repository (a start folder inside it) to the outer checkout, but only
  where the outer index holds that folder as a gitlink, so a home folder that is a repository is never taken for it.
- codex.test.mjs probes `mv -f` over and `rm -f` of the worktree's `.git` file (asserted refused in the shipped
  variant; the file is put back after each variant).

## A profile without deny entries (keel 2.25.1)

The person may remove every `deny` entry from the Codex permission profile on purpose (accepting that sandboxed commands can
then read `.env` and `~/.ssh`), so that the commands their rules allow (`git`, `gh` in `~/.codex/rules/default.rules`) run
outside the sandbox, as Claude Code's `sandbox.excludedCommands` do: git push and gh pr create then work with the GitHub
sign-in (Keychain, unreadable inside the sandbox) and an auto run reaches the PR.

**What Keel keeps.** Every git folder entry stays: the main checkouts' objects, refs and logs, the worktree's own git dir
(`worktreeConfig`) and the knowledge base's `.git` set. They are harmless when git leaves the sandbox, and needed whenever a
git call falls back into it: a heredoc `-m "$(cat <<EOF …)"`, `cd x && git …`, `VAR=x git …`, git inside lint-staged or an
npm script, a rule that matches only some subcommands. So `sandboxNeeds`, `worktree()`, `worktreeConfig` and the setup offer do
not change, and the git add/commit stop logic of `autoStops` does not either.

**What changes.** The auto-mode messages, the git add/commit stop's wording, and the Codex rules page. `profileDenies(toml)`
(codex-setup.mjs) says whether the default profile may keep an allowed command in the sandbox. It fails closed (true unless
proven otherwise): false only for no profile at all (the legacy sandbox), or a plain profile that has `extends = ":workspace"`
(the one built-in measured: a missing `extends`, another built-in or a profile of the person's own is true), only
`write`/`allow`/`read` string values (plus booleans and numbers in `network`), no top-level `profile = "…"`, no `[profiles.<x>]`
table or `profiles` key that sets `default_permissions` (a `codex -p x` run could pick it), and no array table (`[[…]]`) under
`permissions` or `profiles`. Under a profile for which it is true, `autoStops` says all four of `git push`, `gh pr create`,
`gh pr comment`, `gh api` ask whatever the rules say (an allow rule can't take them out), only as a "by design" line
(`staying`), and the doctor's `codex:auto` says the same; the wording says "has deny entries, or a shape Keel can't read so it
assumes it does", since true can be either. For a profile for which it is false the messages name only the push/gh lines no rule
allows, and nothing about push/gh when the rules allow them. The git add/commit stop keeps its logic and fix field; its text says
every command stays sandboxed only when `profileDenies`, else that a rule allowing git takes plain `git -C <dir> add|commit -m "…"`
out of the sandbox but a heredoc or `$(…)` message, `cd x && git` and `VAR=x git` stay in, so the profile still needs the main
checkouts' objects, refs and logs. `rules/codex.md` tells a Codex session to write the shapes a rule takes out (`git -C <dir> …`,
the message from a file). Push and gh never become a set-up gap Keel tells the person to fix with a rule: the stance of the
"Network and credentials" comment in `autoStops` is unchanged. Managed layers (`/etc/codex/…`, `managed_config.toml`,
`requirements.toml`) and a worktree's own `.codex/config.toml` are not read by `profileDenies` (residual: such a layer could add a
deny entry this check does not see, so it can under-report there).

**Measured** (a real-Codex run, `codex-test/codex.test.mjs` "which part of a permission profile keeps an allowed command …", 48/48
pass; a control, the same probe with no rule, must show the sandbox hiding its parent, else the test is skipped with the reason).
An allowed command LEFT the sandbox under: no entries, a write entry, write entries plus read entries (hooks, config,
config.worktree, as the knowledge base gets), read entries only (several or one, global), write and/or read entries in the
project layer (a worktree's `.codex/config.toml`, as `worktreeConfig` writes them), and localhost/127.0.0.1 domains allowed. It
STAYED IN under: a deny entry for a folder, a deny glob in `":workspace_roots"`, `"none"` for a folder or a glob, and all of them.
So `read` is in `KEEPS_OUT`. Command shapes (report-only test "git command shapes …"; deny-free profile, a rule allowing git):
`git -C <repo> add f` and `git -C <repo> commit -m "two words"` ran outside (committed); `git -C <repo> commit -F - <<'EOF'`,
`git -C <repo> commit -m "$(cat <<'EOF' …)"`, `cd <repo> && git commit …` and `GIT_AUTHOR_NAME=x git -C <repo> commit …` stayed in
(index.lock: Operation not permitted). `-F <file>` is the same plain shape as `-m` but was not measured itself.

**What it gives up.** With `git` allowed outside the sandbox, any git command line a session writes (`-c alias.x='!cmd'`,
`-c core.fsmonitor=…`) runs anything outside the sandbox, and an unpinned rule also runs a planted `./git`. This document's
threat model (hooks and config read-only, commondir, the gitlink guard) only holds under a profile with deny entries. It is the
same as Claude Code with git in `excludedCommands`. Pin both programs: `host_executable(name = "git", paths = ["/usr/bin/git"])`
and the same for `gh`.
