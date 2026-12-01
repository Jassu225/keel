#!/bin/bash

# SessionStart hook of the ks-karmasuite plugin (hooks/hooks.json): adds the
# plugin's own Neon rules (rules/neon.md) to the session's context.
#
# The two Neon connections and their guard come with this plugin wherever it is
# switched on, so the rule for using them comes the same way, from the plugin
# itself. It does not go through the profile's `rules` (which the keel plugin adds
# for a project on its list): that would add it a second time there, and not at
# all in a session the keel plugin does not serve.

cat >/dev/null # the hook's input is not needed
RULES="${CLAUDE_PLUGIN_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}/rules/neon.md"
[ -f "$RULES" ] || exit 0

jq -Rs '{hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: .}}' "$RULES" 2>/dev/null \
  || cat "$RULES" # without jq: a SessionStart hook's plain output is added as context too
exit 0
