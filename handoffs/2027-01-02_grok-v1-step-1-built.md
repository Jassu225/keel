# Handoff: Keel in the Grok Build CLI, step 1 built

Led by the skill `add-new-app`, stage 5 (build). The user approved the plan on 2027-01-02, after a Fable check. Inbox thread "Keel in Grok Build": `msg_01MB9ZY1526FBWVYH7Q5WKCWQJ`.

- **Read:** `docs/grok-v1-plan.md` (steps, then "As built"), and the Status and "What shapes the work" of `docs/grok-support.md`.
- **Where:** branch `grok-v1`, step 1 committed there, not pushed (each commit and push needs the user's word). Nothing is released before the real try (step 8), and no version is raised until step 9.
- **Done:** step 1, three apps instead of two. All suites pass.
- **Next:** step 2, the shared hook script (`scripts/lib/hook-apps.sh`): the same recorded events must give the same output before and after. The entries of `plugins/keel/codex/hooks.json` stay as they are.
- **Design:** Keel is no plugin in Grok; its skills and hooks go into the worktree's `.grok/`. Every test home needs Claude Code's files as on a real Mac.
- **Limits that stay:** never read `~/.grok/auth.json`; never run Keel's real hooks or setup inside Grok; real-model runs are the user's, in their own terminal; `~/git/ks` is another session's.
- **Test time:** `npm run test:codex` takes 5 to 6 minutes as one command; run its four files side by side or in the background.
- **Ask again at stage 7:** which external marketplaces depend on Keel ("not now" on 2027-01-01).
- **Leftovers:** two test files in the first session's scratch folder; a deletion was denied, they were left.
