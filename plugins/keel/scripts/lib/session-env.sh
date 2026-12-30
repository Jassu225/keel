# lib/session-env.sh — what a session Keel starts must not inherit (sourced).
#
#   kse_unset_args   → KSE_UNSET=(-u NAME …), for `env`
#   kse_clean        → unset the same names in this shell
#   kse_secret_names → the names, one per line
#
# Keel's design: its CLIs fetch their tokens themselves (lib/keel-config.sh, lib/env.ts),
# so an agent never holds one. A sandbox hides files, not environment variables, so a
# token that reaches a session's environment is readable by every command it runs.
# Whatever starts a session (the keel-board daemon, a person's shell) can have some in its
# own environment, so these go: every `secret` key of lib/keel-config-keys.txt (read at run time, never a
# copied list), every key of its `gcs` namespace (the backup service account), and the
# names keel-board's own .env sets for its store (FIRESTORE_*, FIREBASE_*, POCKETBASE_*
# prefixes only: GCP_*, PB_*, DB_PROVIDER and GOOGLE_APPLICATION_CREDENTIALS stay, they
# can be a person's own variables for project work; keel-board's daemon, which knows
# exactly what its loaders set, drops those in child-env.ts). A person who exports one
# of the removed names in their own shell on purpose loses it in a Keel session:
# intended, since the rules say never to supply a token.
#
# bash 3.2 (macOS): no ${v,,}, no associative arrays.

_KSE_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KSE_KEYS_FILE="${KSE_KEYS_FILE:-$_KSE_LIB/keel-config-keys.txt}"
_KSE_BOARD_SECRET_RE='^(FIRESTORE_|FIREBASE_|POCKETBASE_)'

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

# KSE_UNSET=(-u NAME …): the names above, each once, for `env`.
kse_unset_args() {
  local n seen=" "
  KSE_UNSET=()
  while read -r n; do
    [ -n "$n" ] || continue
    case "$seen" in *" $n "*) continue ;; esac
    seen="$seen$n "
    KSE_UNSET+=(-u "$n")
  done < <(kse_secret_names)
  return 0
}

# Unset the same names in this shell (a launcher, before anything else runs).
kse_clean() {
  local n
  kse_unset_args
  for n in ${KSE_UNSET[@]+"${KSE_UNSET[@]}"}; do
    [ "$n" = -u ] || unset "$n"
  done
  return 0
}
