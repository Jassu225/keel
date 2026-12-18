#!/bin/bash
# SessionStart: the one rule this plugin adds to a Claude Code session where it is on.
cat >/dev/null
cat <<'JSON'
{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"To message another session, of either app or on another Mac: run `keel-messaging peers --md`, then use the Recommended route of its row. That route replaces \"SendMessage to the peer\" in other instructions (the master's, for example). The `messaging` skill has the details."}}
JSON
