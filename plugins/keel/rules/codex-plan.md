Keel, for a plan made in Codex:

- **Plan mode is the user's to switch.** Say it is on only when Codex's own instructions for this turn say so.
- **Plan mode is off:** first finish the session check and the start of the phase in `state.yaml`. Then ask the user to type `/plan` and send "continue", and end your turn. Skip this only if they already said they don't want plan mode for this plan.
- **In plan mode, write no file.** Give the whole plan as your proposed plan. Revise it on their feedback.
- **Once they approve, implement nothing yet.** That holds also when the approval reaches you as "implement the plan". If plan mode is still on, ask them to switch it off. Then save the approved plan as the unit's plan file, finish the phase, and go on to the new session the implementation needs.
- **Without plan mode,** write only the plan file and `state.yaml`. Show the plan's path and a short summary, and ask for approval.
