# Testing

Four kinds of test, from cheapest to dearest. A new app needs all four; which rung carries most depends on one question you answer in stage 1: **can the app be pointed at a model that isn't its maker's?**

## 1. What exists for Codex

`plugins/keel/scripts/codex-test/`, run with `npm run test:codex` in `plugins/keel/scripts` (73 tests, about 6 minutes, on 2027-01-01):

| File | What it proves |
|---|---|
| `fake-model.mjs` | A local stand-in for the model's API. It asks the app for one command (`FAKE_CMD`), an edit (`FAKE_EDIT`), a tool call (`FAKE_ASK_TOOL`, `FAKE_ASK`, `FAKE_ARGS`), reports a token count (`FAKE_TOKENS`), can fail (`FAKE_FAIL`), and records every request it got, so a test can read **what the model was sent** |
| `codex.test.mjs` | The real Codex with the fake model in a throwaway `HOME` and `CODEX_HOME`: setup twice changes nothing; hooks unapproved, approved, changed; the plugin on in one worktree only; the rules and the project's instructions reach the model; the session rule refuses a phase's skill in the wrong session; the question tool; the task list through keel-tasks; session names and a queued message; the live record; the 50% nudge; rules pinned to a path; what leaves the sandbox under which profile and which command shape |
| `codex-master.test.mjs` | A master in the app: start, its instructions and skill, a request arriving as a turn, restart, stop. One stand-in turns the full-screen start into the headless one, since a test has no terminal |
| `codex-only.test.ts` | A Mac with only this app: no other app's folder, first install through `init`, a project, a unit started, a session with the rules, `keel update`. Asserts the other app's folder is never created |
| `codex-backup.test.mjs` | A session backed up, deleted, restored and continued by the real app |
| `cloud-check.sh` | Not a test: a script for a person's terminal that starts one real cloud session |

Beside them, with no app at all: `npm test` in `plugins/keel/scripts` (`lib/*.spec.ts`), the board's tests, each plugin's tests, `claude plugin validate plugins/keel`.

How the harness gets round the app's safety questions, in the throwaway home only: the folder is marked trusted in its config; hooks are approved by asking the app's server for each hook's current hash and writing it where the app keeps approvals. Never do either in the person's home.

## 2. The ladder for a new app

### Rung 1: no app at all

Covers everything that is Keel's own logic. Build it first; it runs anywhere, your sandbox included.

- **Presence faked:** `KEEL_APPS=<app>` (and `KEEL_APPS=<app>,claude`, and every other mix). Every call to an app's CLI in setup must go through the presence answer, or a test on a developer's Mac drives the real app and changes real installs.
- **A stand-in binary** named like the app's command, on a temp `PATH`, that records its arguments: for the launcher (`--dry-run` where it has one), setup, update, the doctor.
- **Rendering:** the config, rules and hook entries Keel writes for the app, compared as text. Setup run twice changes nothing.
- **Recorded hook inputs, replayed.** Record each event's real input once (stage 1's trial plugin logs them), strip anything private, keep them as fixtures, and feed them to Keel's hook script. This covers the session rule, the time log, the nudge, the live and wait records and the notices, with no app and no account. Note the app's version in the fixture; record again after an update.
- **The registry spec** (`registry.md`): every list has every app.
- **A Mac one release behind:** the previous release's readers against records the new code writes.

### Rung 2: the real app with a fake model

What `codex-test/` is. It is the only rung that proves what the app does with Keel's files and what the model is sent, without an account or cost. To build it for another app, in `plugins/keel/scripts/<app>-test/` with a script `test:<app>` in `plugins/keel/scripts/package.json`:

1. Find how the app is pointed at another model endpoint (a provider setting, a base URL, an environment variable) and which API shape it speaks. Write the smallest server that answers it: a turn that asks for one tool call, then one that says "done".
2. Give the app the tools a real model gets. Codex's real models call commands through a different tool than a plain fake model was offered, so the first tests exercised the wrong path. Dump what a real session offers and imitate that.
3. A throwaway home per run, deleted after; the scratch project inside it; nothing outside temp, **except** folders used to prove a sandbox: temp is always writable, so a sandbox proof needs a folder elsewhere.
4. Drive the app headless. Where only the full-screen app can do something, look for the app's server or protocol and drive that.
5. One assertion style: read back what the fake model received, and the files Keel wrote.
6. Keep the port and anything else you print free of colour codes, and delete the test runner's colour variable at the top of each test file.
7. Nothing in a test may reach what a throwaway home doesn't isolate: launchd jobs, the Keychain, fixed ports, the real board. Gate the board's start in tests, and after a run check the real launchd job is untouched.

**If the app can't take another model** (no endpoint setting, or sign-in required before anything runs), this rung shrinks to what the app does before it calls a model: loading a plugin, listing skills, hooks and MCP servers, rendering its prompt if it has a command for that, running a hook you trigger by hand. Say so in the plan, and move the weight to rungs 1 and 3. Don't build a relay or patch the app to get a fake model without asking the user.

### Rung 3: the real app with its real model, headless

A short, fixed list of smoke runs, each one prompt that makes the agent do one thing and leaves a file Keel or the test reads: a session starts with the rules (ask it to repeat a code word that only the rules hold); a named skill arrives whole (a code word at its end); a subagent starts clean; the question tool; the task list; a hook blocks; a queued message wakes it.

- These need the person's sign-in and cost usage. **Ask once, in the stage 3 message:** how many runs, which model and effort (pass them explicitly), which project.
- A sign-in and a throwaway home: sign in inside the throwaway home if the app allows a second home; else copy only the app's sign-in file into it, with the user's yes, and delete it after. If neither works, the runs happen in the person's real home on a scratch project, read-only for Keel: say exactly what will be written there first.
- Cheap models refuse odd requests (one would not repeat a code word from a bare skill). Word the prompts as ordinary work.
- The person's own global instructions for the app can redirect a trial (a question went to the Inbox instead of the screen, so that run tested nothing). Tell the session where to answer.

### Rung 4: a person at a window

What only the user can run, and why:

| What | Why not you |
|---|---|
| The full-screen app: plan mode, the question dialog, the status line, what a notice looks like | No terminal in your sandbox |
| Anything that proves the app's sandbox | A sandbox can't start inside yours; such a test fails or, worse, passes for the wrong reason |
| `ps` of another process, a local socket, `launchctl`, opening a window or an app | Blocked in your sandbox |
| Writes to the app's own folder, `~/.keel`, `~/.claude` | Outside your writable folders |
| Approving hooks, trusting a folder, signing in, a token | The person's own |
| The full app suite once from a real terminal | Your sandbox hides what a terminal shows (colours, a TTY, the real PATH) |
| Anything on another Mac | Ask through that project's master; it will want the user's own yes for a change |

Give them one script with numbered checks that prints a verdict per check, kept in the repo (copies in a temp folder vanished).

**A try from the clone, before a release.** The installed Keel is what a plain `keel` runs, so a try of unreleased code needs pointing at the clone: `KEEL_ROOT_KEEL` and `KEEL_ROOT_KEEL_BOARD` exported to the clone's `plugins/keel` and `plugins/keel/board` in the window where the session starts (a script to `source` that sets them and runs the new setup), and for the board `plugins/keel/board/bin/keel-board-dev on`, typed by the person. Codex could be tried this way. Claude Code can't while Keel is installed there (the installed plugin wins over a folder given on the command line), so a change to shared code is tried in Claude Code after the push: keep such changes small. Before the first try, the user checks in their own terminal which Keel a plain `keel` runs (`keel root keel`); a first try once ran the old installed one.

## 3. Rules for the tests themselves

Each comes from a test that passed for the wrong reason while Codex was added.

- **A test of "this must not happen" has a control that makes it happen.** Assert on the proof (a file written outside), not on the attempt (the fake program ran).
- **No test only reports.** A probe that can't measure skips, loudly.
- **Build objects through the real writer**, never by hand.
- **Each test makes its own state.** None depends on an earlier one.
- **The oldest released code** plays the other side of any upgrade, rollback or shared-record test.
- **Don't change versions, and don't run several suites, while one runs.**
- **Before blaming the sandbox, run the same test on the untouched tree.** Know which tests fail in your sandbox (for Codex: three, the ones that need its own sandbox or `git init` inside the repo) and say so in every report.
- **After an update of the app**, run the app's suite before anything else. It exists to notice behaviour Keel relies on that the app's makers never promised.

## 4. What to say in a report

For each claim: tried in the real app with a real model, with a fake model, with no app, or not at all. "Not measured" is a result. List what only the user ran, and what nobody could.
