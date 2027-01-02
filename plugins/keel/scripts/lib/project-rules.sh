# lib/project-rules.sh — the rules a project's profile adds to a session. Source it after lib/project.sh.
#   kpr_rules <cwd>   their text, a blank line between two files; a note on stderr for one that isn't there
# One reader for the SessionStart hook (ensure-setup.sh: Claude Code, Codex) and the launcher that gives
# the rules itself (keel-grok).
kpr_rules() {
  local cwd="$1" kind dir ref file text="" one
  _kpr_add() { one="$(cat "$1")"; text="${text:+$text

}$one"; }
  kind="$(ksp_profile_kind "$cwd" 2>/dev/null || true)"
  if [ "$kind" = new ]; then
    # The new shape (keelProfile in the list): each entry is a reference <plugin>:<path>.md into a plugin
    # switched on in the project. One that does not resolve on this Mac is skipped, with a note.
    while IFS= read -r ref; do
      [ -n "$ref" ] || continue
      if file="$(ksp_ref_file "$ref" "$cwd")"; then _kpr_add "$file"
      else echo "keel: the project's rules file $ref does not resolve here (its plugin is not switched on in this project, or the file is missing); not loaded." >&2; fi
    done < <(ksp_profile_json "$cwd" 2>/dev/null | jq -r '(.rules // [])[] | strings' 2>/dev/null)
  elif dir="$(ksp_profile_dir "$cwd")"; then
    while IFS= read -r ref; do
      case "$ref" in (''|/*|*..*) continue ;; esac
      [ ! -f "$dir/$ref" ] || _kpr_add "$dir/$ref"
    done < <(jq -r '(.rules // [])[] | strings' "$dir/profile.json" 2>/dev/null)
  fi
  [ -z "$text" ] || printf '%s\n' "$text"
}
