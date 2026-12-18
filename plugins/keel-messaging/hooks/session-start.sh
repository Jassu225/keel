#!/bin/bash
# SessionStart: the rule this plugin adds to a Claude Code session where it is on, from
# rules/messaging.md (Codex gets the same file through `keel hook event`).
cat >/dev/null
jq -n --rawfile r "${BASH_SOURCE[0]%/*}/../rules/messaging.md" '{hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: ($r | rtrimstr("\n"))}}'
