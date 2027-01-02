# plannotator.sh — sourced: where Plannotator's command is on this Mac (docs/grok-v1-plan.md, "The plan's review").
# An app's commands may run with a PATH that lacks ~/.local/bin, where its installer puts it.
kpl_bin() { command -v plannotator 2>/dev/null || { [ -x "$HOME/.local/bin/plannotator" ] && printf '%s\n' "$HOME/.local/bin/plannotator"; }; }
