# lib/codex.sh — what Keel's shell scripts know about Codex. Source it.

# The checkout's own switch: 0 when the nearest .codex/config.toml between <dir> and
# its checkout's root switches keel@keel on. Codex reads the same file. No git, no node:
# a hook asks this on every event.
kcx_on() { # dir
  local d="$1"
  while [ -n "$d" ] && [ "$d" != / ]; do
    if [ -f "$d/.codex/config.toml" ]; then kcx_config_on "$d/.codex/config.toml" && return 0; fi
    [ -e "$d/.git" ] && return 1
    d="$(dirname "$d")"
  done
  return 1
}

# 0 when this config.toml has [plugins."keel@keel"] with enabled = true.
kcx_config_on() { # file
  awk '
    /^[ \t]*\[/ { here = ($0 ~ /^[ \t]*\[plugins\."keel@keel"\][ \t]*(#.*)?$/) }
    here && /^[ \t]*enabled[ \t]*=[ \t]*true[ \t]*(#.*)?$/ { on = 1 }
    END { exit on ? 0 : 1 }
  ' "$1" 2>/dev/null
}

# 0 when the checkout's config.toml (found as kcx_on does) has [plugins."keel-messaging@<marketplace>"]
# with enabled = true: keel-messaging is on in this Codex session. Plain text, no process but awk.
kcx_messaging_on() { # dir
  local d="$1"
  while [ -n "$d" ] && [ "$d" != / ]; do
    if [ -f "$d/.codex/config.toml" ]; then
      awk '
        /^[ \t]*\[/ { here = ($0 ~ /^[ \t]*\[plugins\."keel-messaging@[^"]*"\][ \t]*(#.*)?$/) }
        here && /^[ \t]*enabled[ \t]*=[ \t]*true[ \t]*(#.*)?$/ { on = 1 }
        END { exit on ? 0 : 1 }
      ' "$d/.codex/config.toml" 2>/dev/null && return 0
    fi
    [ -e "$d/.git" ] && return 1
    d="$(dirname "$d")"
  done
  return 1
}

# ── keel session restart (claude-keel-restart) ───────────────────────────────
# The processes above this one, nearest first: "<pid> <command>" each.
kcx_above() {
  local p=$$ n
  for ((n = 0; n < 30; n++)); do
    p="$(ps -p "$p" -o ppid= 2>/dev/null | tr -d ' ' || true)"
    [ -n "$p" ] && [ "$p" -gt 1 ] || return 0
    echo "$p $(ps -p "$p" -o command= 2>/dev/null | head -1 || true)"
  done
}
# Of those (stdin), the Codex session Keel started: one that runs by itself. Never
# Codex's shared server or the ChatGPT app: ending that ends every session in it.
kcx_session_pid() { sed -nE 's#^([0-9]+) ([^ ]*/)?codex --no-daemon( .*)?$#\1#p' | tail -1; }
# The same for Grok Build: one scripts/keel-grok started, the nearest. One opened by hand has no --rules first.
kgk_session_pid() { sed -nE 's#^([0-9]+) ([^ ]*/)?grok --rules( .*)?$#\1#p' | head -1; }
kcx_next_line() { # worktree, workflow dir in it (relative to it, or absolute when it is outside), app (default codex)
  local rel="$2"
  case "$rel" in (/* | ./*) ;; (*) rel="./$rel" ;; esac
  echo "Keel can't replace this session itself. After the handoff, the user starts the next one with:"
  if [ "${3:-codex}" != claude ]; then
    echo "cd \"$1\" && keel session start --app ${3:-codex} \"/keel:project-manager Let's work on $rel/ project\""
  else
    echo "cd \"$1\" && keel session start \"/keel:project-manager Let's work on $rel/ project\""
  fi
  echo "Arguments for the app's own command (a model, resume <id>) go last, after --."
}
