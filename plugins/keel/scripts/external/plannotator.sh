#!/bin/bash
# Plannotator for `keel setup external` (docs/keel-plugins.md, "Programs with their own installer").
#   install   whatever is missing: its own installer, as its README has it; its Inbox turned on (a browser window
#             opens) and connected to Codex; then on in every Keel project here. Only this one adds anything to
#             the Mac: Keel runs it after the person's yes
#   update    its own update
#   enable    switches on, in every Keel project here, what is installed
#   status    version=, claude=, codex= (ok; off: enable does it; missing <what>: install does it)
# KEEL_APPS: the apps here ("claude codex"); KEEL_PROJECTS: the projects' main checkouts, one per line.
set -uo pipefail

PLUGIN=plannotator@plannotator
BIN="$HOME/.local/bin/plannotator" # where its installer puts it
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
CODEX_DIR="${CODEX_HOME:-$HOME/.codex}"

has() { case " ${KEEL_APPS:-} " in *" $1 "*) return 0 ;; esac; return 1; }

# The installer finds the agents here itself and sets up Codex's hook and skills.
run_installer() { curl -fsSL https://plannotator.ai/install.sh | bash -s -- --non-interactive; }

claude_installed() { jq -e --arg k "$PLUGIN" '(.plugins[$k] // []) | length > 0' "$CLAUDE_DIR/plugins/installed_plugins.json" >/dev/null 2>&1; }
# On in a project: its own files first, then the person's, as Claude Code reads them.
claude_on() { # checkout
  local f v
  for f in "$1/.claude/settings.local.json" "$1/.claude/settings.json" "$CLAUDE_DIR/settings.json"; do
    v="$(jq -r --arg k "$PLUGIN" '.enabledPlugins[$k] | select(type == "boolean")' "$f" 2>/dev/null)"
    [ -z "$v" ] || { [ "$v" = true ]; return; }
  done
  return 1
}
codex_on() { grep -q '/plannotator' "$CODEX_DIR/hooks.json" 2>/dev/null; }
# Claude Code's part of the Inbox comes with the plugin; Codex reaches it as an MCP server.
codex_inbox() { grep -Eq '^[[:space:]]*\[mcp_servers\."?plannotator' "$CODEX_DIR/config.toml" 2>/dev/null; }
# Agents can't use the Inbox before it was turned on once on this Mac.
inbox_on() { local s; s="$("$BIN" inbox status --json 2>/dev/null | jq -r '.state // empty' 2>/dev/null)"; [ -n "$s" ] && [ "$s" != never_started ]; }

enable() {
  local dir rc=0
  if has claude && claude_installed; then
    while IFS= read -r dir; do
      [ -d "$dir" ] || continue
      claude_on "$dir" || (cd "$dir" && claude plugin enable "$PLUGIN" --scope local) || rc=1
    done <<<"${KEEL_PROJECTS:-}"
  fi
  return "$rc"
}
install() {
  if [ ! -x "$BIN" ] || { has codex && ! codex_on; }; then run_installer || return 1; fi
  if has claude && ! claude_installed; then
    claude plugin marketplace add backnotprop/plannotator && claude plugin install "$PLUGIN" --scope user || return 1
  fi
  # Returns at once. Without the setting it would connect every other agent it finds here too.
  if ! inbox_on; then PLANNOTATOR_INBOX_CONNECT=0 "$BIN" inbox --open || { echo "Plannotator's Inbox could not be turned on" >&2; return 1; }; fi
  if has codex && ! codex_inbox; then codex mcp add plannotator-inbox -- "$BIN" inbox mcp || return 1; fi
  enable || return 1
  if has codex && ! codex_on; then
    echo "Plannotator's installer did not set up Codex (an earlier install may have been told to skip it)" >&2
    return 1
  fi
}

status() {
  local dir state inbox=""
  [ -x "$BIN" ] || { echo "version="; return 0; }
  echo "version=$("$BIN" --version 2>/dev/null | awk '{print $NF}')"
  inbox_on || inbox="its Inbox is off"
  if has claude; then
    if ! claude_installed; then state="missing its plugin is not installed"
    else
      state="${inbox:+missing $inbox}"; state="${state:-ok}"
      while IFS= read -r dir; do [ ! -d "$dir" ] || claude_on "$dir" || state=off; done <<<"${KEEL_PROJECTS:-}"
    fi
    echo "claude=$state"
  fi
  if has codex; then
    if ! codex_on; then echo "codex=missing its plan review is not set up"
    elif [ -n "$inbox" ]; then echo "codex=missing $inbox"
    elif ! codex_inbox; then echo "codex=missing its Inbox is not connected"
    else echo "codex=ok"; fi
  fi
}

case "${1:-}" in
  install) install ;;
  update) "$BIN" update ;;
  enable) enable ;;
  status) status ;;
  *) echo "usage: plannotator.sh install|update|enable|status" >&2; exit 2 ;;
esac
