# Move the KarmaSuite leftovers out of Keel

Asked for by the user on 2026-12-30 (backlog item "Move the KarmaSuite leftovers out of the Keel
plugins"). Status: **steps 1 to 3 made on 2026-12-30, not pushed; step 4 open.**

Goal: Keel knows no project. What is KarmaSuite's own is in KarmaSuite's plugins (the KS repo) and
its profile. KarmaSuite tickets keep working as today; other projects stop getting KarmaSuite text.

## What there is

About 85 files under `plugins/` name KarmaSuite, tests, release notes and `stash/` not counted.
Most only mention it. By what they do:

### A. KarmaSuite's own content inside Keel's skills

Every project gets these, AgentWorks included. Nearly all of it is already in the KarmaSuite
repository's own `CLAUDE.md`, which every session there reads: the folder tree, the stack, the
conventions, the test and migration commands.

| Where | What |
|---|---|
| `create_plan/references/karmasuite.md` | a whole page: Prisma, tRPC and `packages/…` paths, commands, conventions, commit examples. Read only in the KarmaSuite repo |
| `codebase-locator` | the folder tree of the KarmaSuite monorepo |
| `web-search-researcher` | KarmaSuite's tech stack: Prisma, tRPC, Inngest, QuickBooks, NetSuite, … |
| `codebase-pattern-finder` | three long examples of real KarmaSuite code (about 220 of 363 lines) |
| `codebase-analyzer` | an example from its QuickBooks code |
| `create_pr` | a PR template with `KAR-`, Vercel and KarmaSuite's Notion page: the same as the repo's own `.github/pull-request-template.md` |
| `implement-plan/references/phase.md` and others | `KAR-…` in commit and state examples |

### B. The knowledge base written as `~/git/ks-docs`

`project-manager`, `create_plan`, `implement-plan`, `research_codebase`, `user-context-generator`
and `create_pr` name `~/git/ks-docs` for every ticket. The profile already has the path
(`knowledge.path`), but only units read it.

### C. `docs-review` works only for ks-docs

`keel-master/skills/docs-review` (three files): the strict review of a knowledge base's uncommitted
changes. Useful for any project with a knowledge base, but it names `~/git/ks-docs` and KarmaSuite
throughout, and its examples are KarmaSuite's.

### D. "The KarmaSuite checkout" in the code: `KEEL_PROJECT_ROOT_PATH`

A setting from when Keel had one project, still read in about 30 files: `keel setup` and the
doctor, the plugin finder (`keel-root.sh` and its twins), the board's daemon, web pages and
`update.ts`, `register.tsx`. The project list replaced it. It still decides which checkout setup
works on by default, where a project's own plugin is looked for when the folder doesn't say, and
which project owned the old single master.

### E. Names

- keel-browser saves every project's sign-in under the name `karmasuite`.
- The state files' schemas have KarmaSuite titles and `karmasuite.com` ids.
- Help texts, comments and the `config` skill's description say "KarmaSuite project" where any
  project is meant.

### Not leftovers: these stay

- `ks-flow` (the store's Google Cloud project) and the `ks-browser` namespace and Keychain item:
  real names of things that exist.
- `KAR-123` as an example ticket in help texts and in `keel-linear`; test fixtures; release notes;
  `stash/`; `migrate-from-ks*`.
- `docs` in `state.yaml`: a neutral name, and older files have it.

## How it is done

No new command, no new profile field, no KarmaSuite page (user, 2026-12-30). Steps 1 to 3 are made,
not pushed.

### Step 1: the skills (A, B)

- **`create_plan` is generic:** `plan-template.md` already was, so `references/karmasuite.md` is
  deleted. Each fact on it was in the KarmaSuite repository's `CLAUDE.md` or in `ks-karmasuite`'s
  rules, so nothing moved. (Its place for tests was out of date.)
- **The subagent skills** take the layout and the stack from the project; their examples are short
  and about a made-up product.
- **`create_pr`** uses the repository's own PR template, a plain one where there is none.
- **Knowledge base:** `knowledge.path` of the profile, for tickets and units; none: those steps and
  the wait for the release are skipped. The step is now "Update the knowledge base".

### Step 2: `docs-review` for every project (C)

Stays `/keel-master:docs-review`. The folder is the profile's, the standard is that base's own
`CLAUDE.md`, which wins over Keel's brief. KarmaSuite's examples are now `review-examples.md` in
the ks-docs repository.

### Step 3: names (E)

keel-browser's saved sign-in, the schemas, help texts. A test fails when a project's name comes back
into any plugin's skills or rules. Comments that say "the KarmaSuite checkout" go with step 4.

### Step 4: `KEEL_PROJECT_ROOT_PATH` (D), as its own release

The riskiest part: it touches the plugin finder, setup, the updater and the daemon.

- A command works on the current folder's project; outside any project, setup and the doctor go
  through every project on the list.
- The plugin finder looks at the current project's install, then at the other listed projects'.
- The code for the old single master goes, once checked that both projects have their own entry in
  `meta/settings.masters`.
- The one-time import of the setting onto the list goes: both Macs did it. The setting is then
  ignored, and `keel doctor` says it can be unset.
- The shims get a new revision, as in 2.56.0.

## Releases and order

| | Repo | What |
|---|---|---|
| 1 | ks-docs | the review examples |
| 2 | Keel | steps 1 to 3 |
| 3 | Keel | step 4, after release 2 has run a few days on both Macs |

The KS repo needs no change. ks-docs is committed only with the user's go-ahead, as always.

**Going back:** each is an ordinary release. Nothing in the store or in any `state.yaml` changes.

## Checks

- Every KarmaSuite fact taken out of a skill is in the repository's `CLAUDE.md`, the PR template,
  `ks-karmasuite` or ks-docs: a list, fact by fact.
- `docs-review` on ks-docs before and after, on the same sample changes: the same verdicts.
- An AgentWorks session gets no KarmaSuite text from any skill.
- All suites, the Codex tests, and the 8,000-byte limit on the three phase skills
  (`lib/shared-texts.spec.ts` checks it).
- For real: one KarmaSuite ticket through Phases 2 and 3, one AgentWorks unit, each once in Codex
  too.

## Decided (user, 2026-12-30)

1. The KS repo's uncommitted changes (`ks-master`, `docs/`) stay out of these commits.
2. `docs-review` stays in keel-master and becomes neutral; KarmaSuite's own rules move to its repos.
3. No new subcommand. `create_plan` stays in Keel, generic; only what is truly missing elsewhere would
   go to KarmaSuite's rules, and nothing was.
4. Step 4 is a later release of its own.
