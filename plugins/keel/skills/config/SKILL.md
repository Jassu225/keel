---
name: config
description: Read or change the Keel plugins' configuration — the KarmaSuite project path, the Linear / Slack / Grain tokens, the backup bucket, keel-board's store and Briefing settings. Use when asked what is configured, to set, change, rotate or remove a token or setting, or runs /keel:config.
---

# Keel config

Tokens are secrets in the macOS Keychain (service `keel.<namespace>`); plain
settings are in `~/.keel/config/keel.env` and, for a plugin's own,
`~/.keel/plugins/<plugin>/config/<namespace>.env`. Both are read and written only
through `keel config` (first word of the command). The real environment wins over
the store, and the store over the old `plugins/keel/scripts/.env`.

## Show

```bash
keel config list            # or: keel config list <namespace>, keel config list --json
```

Columns: namespace, key, secret/plain, source (`env`, `keychain`, `config`,
`legacy`, `unset`), value (secrets show only `(set)`). Present it grouped by
namespace. `legacy` means it still comes from the old file: suggest
`! keel config import-legacy`.

## Change

- Plain value: `keel config set <ns>.<KEY> <value>`; remove: `keel config unset <ns>.<KEY>`.
  Run these.
- Secret: never ask for the value in chat and never pass it as an argument.
  Give the user `! keel config secret <ns>.<KEY>` (hidden input), then run
  `keel config list <ns>` to confirm it shows `(set)`.
- Unknown keys are refused; the list of keys is `keel config list`.

## keel-board settings (per project)

- The store: `! keel setup store pocketbase` or
  `! keel setup store firestore --project <gcp id> --credentials <key.json>`.
- The Briefing schedule, names and the other board settings: the board's
  `/settings` page (each section has its own Save).

## After a change

- CLIs (`linear`, `slack`, `grain`): the next command uses it.
- keel-board daemon and board: `! keel-board restart` (`keel-board open` opens the board).
- Hooks and the session's PATH: a new Claude session.
