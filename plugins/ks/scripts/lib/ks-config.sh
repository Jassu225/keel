# lib/ks-config.sh — the KS config reader for shell scripts. Source it:
#   . "<scripts>/lib/ks-config.sh"
#   root="$(ksc_get KS_PROJECT_ROOT_PATH)"
#
# Lookup order, the same as lib/env.ts:
#   1. the real environment
#   2. the KS store: secrets in the macOS Keychain (service ks.<namespace>,
#      account <KEY>), plain values in ${KS_CONFIG_DIR:-~/.config/ks}/<ns>.env
#   3. the legacy files: scripts/.env, then the plugin's .config (read only;
#      `ks-config import-legacy` moves them into the store)
# Keys and their namespaces: lib/ks-config-keys.txt.
# KS_SECURITY_BIN overrides the `security` binary (tests use a fake).

_KSC_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KSC_SCRIPTS_DIR="$(cd "$_KSC_LIB/.." && pwd)"
KSC_PLUGIN_DIR="$(cd "$KSC_SCRIPTS_DIR/.." && pwd)"
KSC_KEYS_FILE="$_KSC_LIB/ks-config-keys.txt"

ksc_dir() { printf '%s' "${KS_CONFIG_DIR:-$HOME/.config/ks}"; }
ksc_security() { printf '%s' "${KS_SECURITY_BIN:-/usr/bin/security}"; }

# Legacy files, in order. KSC_LEGACY_FILES (space-separated) overrides, for tests.
ksc_legacy_files() {
  if [ -n "${KSC_LEGACY_FILES+x}" ]; then printf '%s\n' $KSC_LEGACY_FILES; return; fi
  printf '%s\n' "$KSC_SCRIPTS_DIR/.env" "$KSC_PLUGIN_DIR/.config"
}

# "<ns> <secret|plain>" for a known key; nothing for an unknown one.
ksc_meta() {
  awk -v k="$1" '!/^#/ && $2 == k { print $1, $3; exit }' "$KSC_KEYS_FILE"
}
ksc_ns() { ksc_meta "$1" | cut -d' ' -f1; }
ksc_is_secret() { [ "$(ksc_meta "$1" | cut -d' ' -f2)" = "secret" ]; }

# Value of KEY in a KEY=VALUE file (last one wins, quotes stripped).
ksc_file_value() {
  [ -f "$2" ] || return 1
  local v
  v="$(sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$1[[:space:]]*=[[:space:]]*//p" "$2" 2>/dev/null | tail -1)"
  [ -n "$v" ] || return 1
  v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"
  printf '%s' "$v"
}

ksc_keychain_value() {
  "$(ksc_security)" find-generic-password -s "ks.$1" -a "$2" -w 2>/dev/null
}

# Where KEY comes from: env | keychain | config | legacy | unset (never the value).
ksc_source() {
  local key="$1" ns f
  if [ -n "${!key:-}" ]; then echo env; return; fi
  ns="$(ksc_ns "$key")"
  if [ -n "$ns" ]; then
    if ksc_is_secret "$key"; then
      [ -n "$(ksc_keychain_value "$ns" "$key")" ] && { echo keychain; return; }
    else
      ksc_file_value "$key" "$(ksc_dir)/$ns.env" >/dev/null && { echo config; return; }
    fi
  fi
  while read -r f; do
    ksc_file_value "$key" "$f" >/dev/null && { echo legacy; return; }
  done < <(ksc_legacy_files)
  echo unset
}

# A path in the home folder may be stored as ~/…, $HOME/… or ${HOME}/… (the same
# on every machine whatever the user name): expanded here. Other values unchanged.
ksc_expand_home() {
  case "$1" in
    '~' | '$HOME' | '${HOME}') printf '%s' "$HOME" ;;
    '~/'*) printf '%s/%s' "$HOME" "${1#\~/}" ;;
    '$HOME/'*) printf '%s/%s' "$HOME" "${1#\$HOME/}" ;;
    '${HOME}/'*) printf '%s/%s' "$HOME" "${1#\$\{HOME\}/}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# The value of KEY by the lookup order (a plain value's home folder expanded:
# ksc_expand_home); exit 1 when unset.
ksc_get() {
  local key="$1" ns v f
  if [ -n "${!key:-}" ]; then ksc_expand_home "${!key}"; return 0; fi
  ns="$(ksc_ns "$key")"
  if [ -n "$ns" ]; then
    if ksc_is_secret "$key"; then
      v="$(ksc_keychain_value "$ns" "$key")" && [ -n "$v" ] && { printf '%s' "$v"; return 0; }
    else
      v="$(ksc_file_value "$key" "$(ksc_dir)/$ns.env")" && { ksc_expand_home "$v"; return 0; }
    fi
  fi
  while read -r f; do
    v="$(ksc_file_value "$key" "$f")" && { ksc_expand_home "$v"; return 0; }
  done < <(ksc_legacy_files)
  return 1
}

# Export every PLAIN key that is set somewhere and not in the env yet (for
# launchers). Secrets are never exported: each CLI reads its own from the Keychain.
ksc_export_plain() {
  local key v
  while read -r key; do
    [ -n "${!key:-}" ] && continue
    v="$(ksc_get "$key")" && export "$key=$v"
  done < <(awk '!/^#/ && NF >= 3 && $3 == "plain" { print $2 }' "$KSC_KEYS_FILE")
}

# The KarmaSuite checkout: KS_PROJECT_ROOT_PATH by the lookup order, then the
# legacy PROJECT_ROOT_PATH key of old .config files. Exit 1 when unset.
ksc_project_root() {
  local v f
  v="$(ksc_get KS_PROJECT_ROOT_PATH)" && { printf '%s' "$v"; return 0; }
  while read -r f; do
    v="$(ksc_file_value PROJECT_ROOT_PATH "$f")" && { printf '%s' "$v"; return 0; }
  done < <(ksc_legacy_files)
  return 1
}

# ── ks-flow's data folder .env, read the way ks-flow reads it ──────────────────
# One rule in every reader of the store lines (ks-flow src/lib/envfile.ts, its
# board twin, bootstrap.sh; one table of cases tests them all,
# ks-flow src/lib/env-cases.json): the first line of a key counts; a line
# starting with `export ` is ignored; the value is trimmed, a trailing
# ` # comment` of an unquoted value is dropped, quotes are taken off; for the
# provider (DB_PROVIDER, CLAUDE_PLUGIN_OPTION_db_provider) the value is
# lower-cased, a line whose value is empty is no line (the first line of the key
# still decides: a later line of it does not count), and anything else but
# pocketbase or firestore is refused with one sentence that names the file and
# the line. Every other store name keeps an empty value as a value.

# The value of a line's text after `=`, by that rule (not lower-cased, empty kept).
ksc_env_value() { # text after =
  local val q rest
  val="$(printf '%s' "$1" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  case "$val" in
    (\"*) q='"' ;;
    (\'*) q="'" ;;
    (*) q='' ;;
  esac
  if [ -n "$q" ]; then
    rest="${val#?}"
    case "$rest" in
      (*"$q"*) printf '%s' "${rest%%"$q"*}"; return 0 ;;
    esac
  fi
  case "$val" in
    ('#'*) return 0 ;;
  esac
  printf '%s' "$val" | sed -e 's/[[:space:]]#.*$//' -e 's/[[:space:]]*$//'
}

# The first value of KEY in FILE by that rule; exit 1 when there is no line (for
# the provider's two names, an empty first line is no line).
ksc_env_first() { # key file
  local line val bom
  [ -f "$2" ] || return 1
  # A line may start with a UTF-8 byte-order mark (the TypeScript readers trim it off with the spaces).
  bom="$(printf '\357\273\277')"
  line="$(grep -m1 -E "^(${bom})?[[:space:]]*$1[[:space:]]*=" "$2" 2>/dev/null)" || return 1
  val="$(ksc_env_value "${line#*=}")"
  case "$1" in
    (DB_PROVIDER | CLAUDE_PLUGIN_OPTION_db_provider) [ -n "$val" ] || return 1 ;;
  esac
  printf '%s' "$val"
}

# A store name of ks-flow as its config takes it: the CLAUDE_PLUGIN_OPTION_<opt>
# line when it has a value, else the plain one; exit 1 when neither is there.
ksc_flow_env() { # file opt raw
  local v
  v="$(ksc_env_first "CLAUDE_PLUGIN_OPTION_$2" "$1")" && [ -n "$v" ] && { printf '%s' "$v"; return 0; }
  ksc_env_first "$3" "$1"
}

# The refusal of a provider line in FILE that names no store ks-flow knows
# (one sentence on stdout), or nothing when every provider line is right.
ksc_flow_provider_problem() { # file
  local k v n raw
  for k in DB_PROVIDER CLAUDE_PLUGIN_OPTION_db_provider; do
    v="$(ksc_env_first "$k" "$1")" || continue
    v="$(printf '%s' "$v" | tr '[:upper:]' '[:lower:]')"
    case "$v" in
      (pocketbase | firestore) continue ;;
    esac
    n="$(grep -n -m1 -E "^[[:space:]]*$k[[:space:]]*=" "$1" 2>/dev/null)"
    raw="${n#*:}"; raw="${raw#*=}"
    raw="$(printf '%s' "$raw" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    printf 'Line %s of %s (%s=%s) names no store ks-flow knows: write %s=pocketbase or %s=firestore there, then run ks-flow restart.\n' "${n%%:*}" "$1" "$k" "$raw" "$k" "$k"
    return 0
  done
}

# ks-flow's provider as .env names it, lower-cased (empty when no line names
# one); exit 2 when a line names no store ks-flow knows (the sentence:
# ksc_flow_provider_problem).
ksc_flow_provider() { # file
  local v
  [ -z "$(ksc_flow_provider_problem "$1")" ] || return 2
  v="$(ksc_flow_env "$1" db_provider DB_PROVIDER)" || return 0
  printf '%s' "$v" | tr '[:upper:]' '[:lower:]'
}
