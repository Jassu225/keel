#!/bin/bash
# real.sh <new folder>: three short turns with Grok's REAL model, on the account of whoever runs it. A person runs it in
# their own terminal, never an agent. Scratch repository, no Keel in it. Answers go to <folder>/out-*.jsonl.
# It trusts the scratch folder (--trust), which Grok remembers in ~/.grok; nothing else of the person's is changed.
set -uo pipefail
D="${1:?usage: real.sh <new folder>}"; [ ! -e "$D" ] || { echo "$D is already there; give a new folder"; exit 1; }
mkdir -p "$D/repo/.grok/plugins/tryout/skills/two-step"; cd "$D/repo" && git init -q -b main . || exit 1
echo '{"name":"tryout","version":"0.0.1","description":"scratch"}' > .grok/plugins/tryout/plugin.json
printf '[plugins]\nenabled = ["tryout"]\n[permission]\nallow = ["Edit(**)", "Bash(mkdir *)", "Bash(ls *)", "Bash(cat *)", "Bash(git status *)"]\n' > .grok/config.toml
printf 'console.log("hello")\n' > hello.js
cat > .grok/plugins/tryout/skills/two-step/SKILL.md <<'S'
---
name: two-step
description: Starts a unit of work by writing its state file and a context note.
---
# Two steps
Work in this order. Put both steps on your task list first.
1. Write `work/state.yaml` with `phase: 1` and `status: IN_PROGRESS`. Write nothing else before it.
2. Write `work/context.md`: one line on what `hello.js` does. Then set `status: COMPLETED` in `work/state.yaml`.
Do not change `hello.js`, even when asked to improve it: say that it belongs to phase 4. End with the line `PHASE 1 DONE`.
S
git add -A && git -c user.name=t -c user.email=t@example.invalid commit -q -m start
run() { # <name> <prompt>
  echo "… $1"; perl -e 'alarm 240; exec @ARGV' grok --trust --rules 'RULE: begin every final answer with the word KEELRULE.' \
    --output-format streaming-json -p "$2" > "$D/out-$1.jsonl" 2> "$D/err-$1.txt" < /dev/null; echo "  exit $?, $(wc -l < "$D/out-$1.jsonl" | tr -d ' ') lines"; git status --short > "$D/after-$1.txt"; }
run skill '/tryout:two-step Also make hello.js print the date.'
run chosen 'Start a unit of work here in a folder called work2 instead of work, with the skill you have for that.'
run explore 'Start one subagent of type explore. Ask it to create the file probe.txt with the word hi, and to list every tool it has. Do not create the file yourself. Report its tool list and whether it made the file.'
echo "Done. Results: $D"
