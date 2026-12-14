# lib/peer-name.sh — the session (peer) name the Keel launchers give Claude. Source
# it after lib/keel-config.sh (it sources lib/project.sh itself):
#   name="$(ks_peer_name "$(session-title.sh --print)")"
#
# The name is the one ListAgents prints and SendMessage takes. When two or more
# Macs share the keel-board board and this one has a label, it is prefixed with the
# label so agents on different Macs can be told apart: `B:KAR-123`, or with no
# workflow unit `B:<git toplevel or cwd folder name>`. When this Mac's keel-board
# follows two or more projects, the project's name goes before the unit:
# `B:karmasuite/KAR-123` (a session started after that; running ones keep their
# name). Otherwise it is the unit alone (KAR-123), or nothing outside a workflow
# checkout.
#
# Both come from keel-board's data folder, one per Mac (KEEL_BOARD_DATA, else
# ~/.claude/plugins/data/keel-board/mac; lib/project.sh ksp_flow_data_dir): the
# label from device.json ({ deviceId, defaultName, label, name, deviceCount }),
# the projects from tracked.json ({ "<commonDir>": {id, name, root, backup} }),
# both written by keel-board's daemon. jq only, no node. Silent and empty when
# keel-board isn't there.

declare -F ksp_project_root >/dev/null || . "$(dirname "${BASH_SOURCE[0]}")/project.sh"

# This device's label, only while 2+ devices share the board; else nothing.
ks_device_label() {
  local dd
  dd="$(ksp_flow_data_dir)"
  [ -f "$dd/device.json" ] || return 0
  jq -r 'select((.deviceCount // 0) >= 2) | .label // empty | strings | gsub("\\s"; "")' \
    "$dd/device.json" 2>/dev/null || true
}

# The current folder's project name, only while this Mac's keel-board follows 2+
# projects (the distinct ids in tracked.json) and the folder is in one of them;
# else nothing. Made safe for a name: anything but letters, digits, . _ - is -.
ks_peer_project() {
  local tracked n id name
  tracked="$(ksp_flow_data_dir)/tracked.json"
  [ -s "$tracked" ] || return 0
  n="$(jq -r '[.[]? | objects | .id // empty] | unique | length' "$tracked" 2>/dev/null)" || return 0
  [ "${n:-0}" -ge 2 ] 2>/dev/null || return 0
  id="$(ksp_project_id 2>/dev/null)" || return 0
  name="$(jq -r --arg id "$id" '[.[]? | objects | select(.id == $id) | .name | strings][0] // empty' "$tracked" 2>/dev/null)"
  [ -n "$name" ] || return 0
  printf '%s\n' "$name" | sed -e 's/[^A-Za-z0-9._-][^A-Za-z0-9._-]*/-/g' -e 's/^-*//' -e 's/-*$//'
}

# The name a keel session start session started in folder $1 gets (keel-claude names it
# there): its peer name, else the folder's name. For window titles.
ks_peer_name_in() {
  local name
  name="$(cd "$1" && ks_peer_name "$("$(dirname "${BASH_SOURCE[0]}")/../session-title.sh" --print 2>/dev/null)" || true)"
  printf '%s\n' "${name:-$(basename "$1")}"
}

# The peer name for this checkout: [<label>:][<project>/]<unit>. $1 = the
# workflow unit's name (session-title.sh --print), or empty.
ks_peer_name() {
  local base="${1:-}" label project
  label="$(ks_device_label)"
  project="$(ks_peer_project)"
  if [ -n "$label" ]; then
    [ -n "$base" ] || base="$(basename "$(git rev-parse --show-toplevel 2>/dev/null || pwd)")"
  fi
  [ -z "$base" ] || [ -z "$project" ] || base="$project/$base"
  if [ -n "$label" ]; then
    printf '%s:%s\n' "$label" "$base"
  elif [ -n "$base" ]; then
    printf '%s\n' "$base"
  fi
}
