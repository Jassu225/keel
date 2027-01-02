# run.sh <trial dir> <out name> <grok args…>; env FAKE_CALLS, FAKE_SUB_CALLS, CWD, PASS ("A=1 B=2", variables for grok). Fake model, throwaway home.
# The exit code proves nothing: grok gives 0 for a refused command and an untrusted folder too. Read stderr and the requests.
# hooks.jsonl starts empty at each run. extra.toml is the USER's config; a project's goes in its own .grok/config.toml.
T=$1; O=$T/out-$2; shift 2; rm -rf "$O"; mkdir -p "$O" "$T/home/.grok" "$T/tmp"; rm -f "$T/home/hooks.jsonl"
node "$(dirname "$0")/fake-model.mjs" "$O" & M=$!; trap 'kill $M' EXIT
until [ -s "$O/port" ]; do sleep 0.1; done
cat > "$T/home/.grok/config.toml" <<C
[cli]
auto_update = false
[features]
telemetry = false
[models]
default = "fake"
[model.fake]
model = "fake"
base_url = "http://127.0.0.1:$(cat "$O/port")/v1"
api_key = "x"
context_window = 200000
$(cat "$T/extra.toml" 2>/dev/null)
C
cd "${CWD:-$T/proj}" && env -i HOME="$T/home" GROK_HOME="$T/home/.grok" PATH="$T/bin:$(dirname "$(command -v node)"):/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" TMPDIR="$T/tmp" TERM=dumb $PASS perl -e 'alarm 90; exec @ARGV' $HOME/.grok/bin/grok "$@" > "$O/stdout" 2> "$O/stderr" < /dev/null; echo "exit $?"
