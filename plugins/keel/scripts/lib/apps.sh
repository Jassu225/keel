# apps.sh — which agent apps this Mac has; the shell twin of apps.mjs (the same folders,
# the same overrides; docs/app-neutral-setup-plan.md, "Step 5"). Source it; no dependencies.
#   keel_app_present claude|codex|grok   exit 0 when the app's command is found
#   keel_app_bin claude|codex|grok       its command on stdout (exit 1 when absent)
#   keel_apps_present                the ids present, one per line
# Claude Code also counts as present when it runs this (CLAUDECODE or CLAUDE_PROJECT_DIR set).
# Grok Build counts only once `keel setup grok` noted it (grok.on in ~/.keel/config/apps.json).
keel_app_bin() {
  local id="$1" forced d
  case "$id" in claude) forced="${KEEL_CLAUDE_BIN:-}" ;; codex) forced="${KEEL_CODEX_BIN:-}" ;; grok) forced="${KEEL_GROK_BIN:-}" ;; *) return 1 ;; esac
  if [ -n "${KEEL_APPS+x}" ]; then
    case ",${KEEL_APPS// /}," in *",$id,"*) printf '%s\n' "${forced:-$id}"; return 0 ;; esac
    return 1
  fi
  case "$id" in (grok) jq -e --arg id "$id" '.[$id].on == true' "${KEEL_CONFIG_DIR:-$HOME/.keel/config}/apps.json" >/dev/null 2>&1 || return 1 ;; esac
  if [ -n "$forced" ]; then
    case "$forced" in */*) [ -e "$forced" ] || return 1 ;; esac
    printf '%s\n' "$forced"; return 0
  fi
  local IFS=:
  for d in $PATH "$HOME/.local/bin" "$HOME/.claude/local" /opt/homebrew/bin /usr/local/bin; do
    [ -n "$d" ] && [ -e "$d/$id" ] && { printf '%s\n' "$d/$id"; return 0; }
  done
  # Run by Claude Code itself (its hooks, its Bash tool): present, CLI found or not (the desktop app, an IDE).
  [ "$id" = claude ] && [ -n "${CLAUDECODE:-}${CLAUDE_PROJECT_DIR:-}" ] && { printf 'claude\n'; return 0; }
  return 1
}
keel_app_present() { keel_app_bin "$1" >/dev/null; }
keel_apps_present() {
  local id
  for id in claude codex grok; do keel_app_present "$id" && printf '%s\n' "$id"; done
  return 0
}
