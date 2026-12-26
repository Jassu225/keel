# launchd-home.sh — sourced by bootstrap.sh and bin/keel-board.
# launchd knows a job by its name for the whole account, whatever HOME says. Under another HOME (a test's
# throwaway home) loading or stopping "our" job would replace or stop the person's real daemon.
# A stand-in `launchctl` on PATH (the tests' own) is not launchd: nothing to protect.
kb_other_home() {
  local real
  [ "$(command -v launchctl)" = /bin/launchctl ] || return 1
  real="$(eval "printf '%s' ~$(id -un)")"
  [ -d "$real" ] && ! [ "$HOME" -ef "$real" ]
}
