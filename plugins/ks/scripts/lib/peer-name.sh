# lib/peer-name.sh — the session (peer) name the KS launchers give Claude. Source
# it after lib/ks-config.sh and lib/ks-root.sh (it sources lib/project.sh itself):
#   name="$(ks_peer_name "$(session-title.sh --print)")"
#
# The name is the one ListAgents prints and SendMessage takes. When two or more
# Macs are linked on the ks-flow board and this one has a label, it is prefixed with the
# label so agents on different Macs can be told apart: `B:KAR-123`, or with no
# workflow unit `B:<git toplevel or cwd folder name>`. Otherwise it is the unit
# alone (KAR-123), or nothing outside a workflow checkout.
#
# The label comes from <ks-flow dataDir>/device.json ({ deviceId, defaultName,
# label, name, deviceCount }), which ks-flow's daemon writes (deviceCount: this
# Mac and the Macs linked with it). The data dir is
# KS_FLOW_DATA, else ks-flow's datadir.mjs for the project the current folder is
# in (lib/project.sh). ks-flow still keeps its data per project and tracks only
# the checkout named by KS_PROJECT_ROOT_PATH, so when the current project's
# folder has no device.json, that checkout's is read: the label is about the
# Mac, not the project. Silent and empty when ks-flow isn't there.

declare -F ksp_project_root >/dev/null || . "$(dirname "${BASH_SOURCE[0]}")/project.sh"

# This device's label, only while 2+ Macs are linked on the board; else nothing.
ks_device_label() {
  local dd="${KS_FLOW_DATA:-}" flow proj legacy
  if [ -z "$dd" ]; then
    flow="$(ksr_live_root ks-flow 2>/dev/null)" || return 0
    [ -f "$flow/src/lib/datadir.mjs" ] || return 0
    if proj="$(ksp_project_root 2>/dev/null)"; then
      dd="$(node "$flow/src/lib/datadir.mjs" --project "$proj" 2>/dev/null)"
    fi
    # TODO(multi-project): one data folder per Mac (step 3) ends this fallback.
    if [ -z "$dd" ] || [ ! -f "$dd/device.json" ]; then
      if legacy="$(ksc_project_root 2>/dev/null)" && [ -d "$legacy" ]; then
        dd="$(node "$flow/src/lib/datadir.mjs" --project "$legacy" 2>/dev/null)"
      else
        dd="$(node "$flow/src/lib/datadir.mjs" --cwd "$PWD" 2>/dev/null)"
      fi
    fi
  fi
  [ -n "$dd" ] && [ -f "$dd/device.json" ] || return 0
  jq -r 'select((.deviceCount // 0) >= 2) | .label // empty | strings | gsub("\\s"; "")' \
    "$dd/device.json" 2>/dev/null || true
}

# The name a claude-ks session started in folder $1 gets (ks-claude names it
# there): its peer name, else the folder's name. For window titles.
ks_peer_name_in() {
  local name
  name="$(cd "$1" && ks_peer_name "$("$(dirname "${BASH_SOURCE[0]}")/../session-title.sh" --print 2>/dev/null)" || true)"
  printf '%s\n' "${name:-$(basename "$1")}"
}

# The peer name for this checkout: [<label>:]<unit>. $1 = the workflow unit's
# name (session-title.sh --print), or empty.
ks_peer_name() {
  local base="${1:-}" label
  label="$(ks_device_label)"
  if [ -n "$label" ]; then
    [ -n "$base" ] || base="$(basename "$(git rev-parse --show-toplevel 2>/dev/null || pwd)")"
    printf '%s:%s\n' "$label" "$base"
  elif [ -n "$base" ]; then
    printf '%s\n' "$base"
  fi
}
