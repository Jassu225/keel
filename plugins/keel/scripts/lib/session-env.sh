# lib/session-env.sh — what a session Keel starts must not inherit (sourced).
#
#   kse_unset_args [--no-secrets] [--window]   → KSE_UNSET=(-u NAME …), for `env`
#   kse_clean      [--no-secrets]              → unset the same names in this shell
#   kse_secret_names | kse_codex_proxy_names [--window]   → the names, one per line
#
# Keel's design: its CLIs fetch their tokens themselves (lib/keel-config.sh, lib/env.ts),
# so an agent never holds one. A sandbox hides files, not environment variables, so a
# token that reaches a session's environment is readable by every command it runs. Two
# things leaked into sessions through the environment of whatever started them (the
# keel-board daemon, a Codex session running `keel session restart`):
#
# 1. Tokens. Every `secret` key of lib/keel-config-keys.txt (read at run time, never a
#    copied list), every key of its `gcs` namespace (the backup service account), and the
#    names keel-board's own .env sets for its store (FIRESTORE_*, FIREBASE_*, POCKETBASE_*
#    prefixes only: GCP_*, PB_*, DB_PROVIDER and GOOGLE_APPLICATION_CREDENTIALS stay, they
#    can be a person's own variables for project work; keel-board's daemon, which knows
#    exactly what its loaders set, drops those in child-env.ts). A person who exports one
#    of the removed names in their own shell on purpose loses it in a Keel session:
#    intended, since the rules say never to supply a token.
# 2. A dead Codex proxy. With `network_proxy = true` Codex gives the commands it runs a
#    family of proxy variables that point at its per-session proxy on 127.0.0.1 (HTTP port
#    P, SOCKS port P+1), and a GIT_SSH_COMMAND that starts with the marker
#    CODEX_PROXY_GIT_SSH_COMMAND=1 and names the SOCKS port. A session started from there
#    carries them on after the old session's proxy has died. Only Codex's own proxy is
#    removed (never "any loopback proxy": cntlm, px, Zscaler or Charles listen there too and
#    must keep working): read the SOCKS port Q from that GIT_SSH_COMMAND, P = Q-1, and drop
#    each proxy-named variable whose value points at 127.0.0.1, localhost or [::1] on P or
#    Q, with GIT_SSH_COMMAND, NODE_USE_ENV_PROXY and ELECTRON_GET_USE_PROXY. The no-proxy
#    lists (NO_PROXY, no_proxy, *_NOPROXY, anything with NO_PROXY in its name) are never
#    removed and never count as the match that removes the two switches. No marker, no
#    proxy change. --window (a window opened from a session, lib/terminal.sh): when the
#    caller is a Codex session (CODEX_THREAD_ID or CODEX_CI), every loopback proxy
#    variable is Codex's, so the port need not be known.
#
# bash 3.2 (macOS): no ${v,,}, no associative arrays.

_KSE_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KSE_KEYS_FILE="${KSE_KEYS_FILE:-$_KSE_LIB/keel-config-keys.txt}"
_KSE_BOARD_SECRET_RE='^(FIRESTORE_|FIREBASE_|POCKETBASE_)'
_KSE_LOOPBACK='(127\.0\.0\.1|[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt]|\[::1\])'

# The exported secret names, one per line.
kse_secret_names() {
  local keys=" " k v
  if [ -r "$KSE_KEYS_FILE" ]; then
    while read -r k; do
      [ -n "$k" ] && keys="$keys$k "
    done < <(awk '!/^#/ && ($3 == "secret" || $1 == "gcs") { print $2 }' "$KSE_KEYS_FILE")
  fi
  for v in $(compgen -e); do
    case "$keys" in *" $v "*) echo "$v"; continue ;; esac
    [[ $v =~ $_KSE_BOARD_SECRET_RE ]] && echo "$v"
  done
  return 0
}

# A no-proxy list (NO_PROXY, no_proxy, npm_config_noproxy, FOO_NOPROXY, …): a list of hosts
# to skip, never a proxy; it stays whatever it holds.
_kse_is_noproxy() {
  case "$1" in
    *[Nn][Oo]_[Pp][Rr][Oo][Xx][Yy]* | *[Nn][Oo][Pp][Rr][Oo][Xx][Yy]*) return 0 ;;
  esac
  return 1
}

# The names of a Codex proxy left over, one per line (nothing without Codex's marker, or with
# --window the Codex session's own variables).
kse_codex_proxy_names() {
  local window=0 marker=0 codex=0 q="" p="" re v val any=0
  [ "${1:-}" != --window ] || window=1
  case "${GIT_SSH_COMMAND:-}" in 'CODEX_PROXY_GIT_SSH_COMMAND=1'*) marker=1 ;; esac
  [ "$window" = 1 ] && [ -n "${CODEX_THREAD_ID:-}${CODEX_CI:-}" ] && codex=1
  [ "$marker" = 1 ] || [ "$codex" = 1 ] || return 0
  if [ "$marker" = 1 ]; then
    re="-x $_KSE_LOOPBACK:([0-9]+)"
    if [[ ${GIT_SSH_COMMAND:-} =~ $re ]]; then
      q="${BASH_REMATCH[2]}"
      p=$((10#$q - 1))
    fi
  fi
  if [ "$codex" = 1 ]; then
    re="$_KSE_LOOPBACK"
  elif [ -n "$q" ]; then
    re="$_KSE_LOOPBACK:($p|$q)([^0-9]|\$)"
  else
    re=""
  fi
  if [ -n "$re" ]; then
    for v in $(compgen -e); do
      case "$v" in *[Pp][Rr][Oo][Xx][Yy]*) ;; *) continue ;; esac
      _kse_is_noproxy "$v" && continue
      val="${!v}"
      if [[ $val =~ $re ]]; then echo "$v"; any=1; fi
    done
  fi
  [ "$marker" = 1 ] && echo GIT_SSH_COMMAND
  if [ "$any" = 1 ]; then
    for v in NODE_USE_ENV_PROXY ELECTRON_GET_USE_PROXY; do
      [ -n "${!v+x}" ] && echo "$v"
    done
  fi
  return 0
}

# KSE_UNSET=(-u NAME …): the names above, each once, for `env`.
kse_unset_args() {
  local secrets=1 window="" a n seen=" "
  for a in "$@"; do
    case "$a" in --no-secrets) secrets=0 ;; --window) window=--window ;; esac
  done
  KSE_UNSET=()
  while read -r n; do
    [ -n "$n" ] || continue
    case "$seen" in *" $n "*) continue ;; esac
    seen="$seen$n "
    KSE_UNSET+=(-u "$n")
  done < <({ [ "$secrets" = 0 ] || kse_secret_names; kse_codex_proxy_names $window; })
  return 0
}

# Unset the same names in this shell (a launcher, before anything else runs).
kse_clean() {
  local n
  kse_unset_args "$@"
  for n in ${KSE_UNSET[@]+"${KSE_UNSET[@]}"}; do
    [ "$n" = -u ] || unset "$n"
  done
  return 0
}
