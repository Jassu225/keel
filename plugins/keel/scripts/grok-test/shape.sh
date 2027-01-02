# shape.sh <scratch dir> <n> <command, @ = the trial dir>: does --allow "Bash(keel *)" let this shape run? Always run a control (`keel x`) too.
S=$1; n=$2; c=$3; T=$S/sh/$n; rm -rf $T; mkdir -p $T/home/.grok $T/proj $T/bin $T/evil; (cd $T/proj; git init -q .)
for d in bin evil proj; do printf '#!/bin/sh\necho "%s:$*" >> %s/ran.log\n' $d $T > $T/$d/keel; chmod +x $T/$d/keel; done
c=${c//@/$T}
FAKE_CALLS=$(python3 -c 'import json,sys;print(json.dumps([{"name":"Shell","args":{"command":sys.argv[1],"description":"t"}}]))' "$c") bash "$(dirname "$0")/run.sh" $T x --trust -p hi --allow "Bash(keel *)" > $T/rc
echo "[$3] $(cat $T/rc) -> $( [ -f $T/ran.log ] && tr '\n' ';' < $T/ran.log || echo 'NOT RUN') | $(grep -o -E 'permission required.*|rror.*' $T/out-x/stderr | head -1 | cut -c1-110)"
rm -rf "$T/home" # 356 MB of grok's runtime per home
