#!/bin/bash

# SessionStart hook: name the session after the keel workflow unit that owns this
# checkout: the unit's id (KAR-123, or a short slug for a unit that did not come
# from a tracker), or for a Linear project its workflow folder name.
# The name is also the peer name ListAgents prints and SendMessage takes, so it
# is kept short and space-free; the statusline's ticket pill carries the ticket.
# Outside a workflow checkout, and in a folder that is not a project on this
# Mac's list (`keel project add`; lib/project.sh), it prints nothing and the name
# is left alone.
#
# `sessionTitle` only reaches the transcript. The live peer registry
# (~/.claude/sessions/<pid>.json) takes its name at startup, before this hook
# runs, so a new session keeps its derived <cwd>-<xx> name until resumed.
# keel session start therefore also names the session at launch:
# `claude --name "$(session-title.sh --print)"`; --print writes the bare title.

[ "$1" = "--print" ] || cat > /dev/null # the hook's stdin is not needed

scripts="$(cd "$(dirname "$0")" && pwd)"
. "$scripts/lib/keel-config.sh" 2>/dev/null && . "$scripts/lib/project.sh" 2>/dev/null || exit 0
ksp_project_root >/dev/null || exit 0

IFS=$'\t' read -r state_file kind identifier _ _ < <("$scripts/workflow-unit" 2>/dev/null)
[ -n "$kind" ] || exit 0

if { [ "$kind" = "ticket" ] || [ "$kind" = "unit" ]; } && [ "$identifier" != "-" ]; then
  title="$identifier"
else
  title=$(basename "$(dirname "$state_file")")
fi

if [ "$1" = "--print" ]; then
  printf '%s\n' "$title"
  exit 0
fi

jq -n --arg title "$title" '{
  hookSpecificOutput: {
    hookEventName: "SessionStart",
    sessionTitle: $title
  }
}'
exit 0
