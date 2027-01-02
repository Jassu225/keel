# lib/launch.sh — what the launchers of the apps that aren't Claude Code do alike (keel-codex, keel-grok). Source
# it with SCRIPT_DIR set.
#   kl_guard <app name>   a nested git repository a session staged (its own config would run outside the
#                         sandbox) is unstaged and said (lib/gitlink-guard.sh); exits 1 when one stays staged
#   kl_sync_list          this project's shared plugin list, applied here before the app starts (keel setup sync;
#                         quick when it is applied already; a list that failed waits its turn). A failure is one
#                         line; the session starts anyway
kl_guard() {
  . "$SCRIPT_DIR/lib/gitlink-guard.sh" || return 0
  if ! kgg_guard "$PWD" >&2; then
    echo "Keel did not start $1: a nested git repository at ${KGG_STUCK:-?} is staged in this checkout and could not be unstaged (its own config would run commands outside the sandbox). Fix it by hand (clear any index.lock, then git rm --cached -- <path>) and start again." >&2
    exit 1
  fi
  kgg_report "$PWD" >&2
}
kl_sync_list() {
  "$SCRIPT_DIR/keel-setup" sync --project "$PWD" --if-changed </dev/null >&2 \
    || echo "keel: this project's shared plugin list was not applied here (keel setup sync to see why); starting anyway" >&2
}
