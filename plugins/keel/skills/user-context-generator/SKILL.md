---
name: user-context-generator
description: Generate user context document for a feature or problem
argument-hint: [project-directory-path]
allowed-tools: Write, Read, Edit, Bash, AskUserQuestion, Skill
---

# User Context Generator

You are helping the user create a comprehensive context document for a feature or problem they want to work on.

> **Unit workflow:** when `state.yaml` has a top-level `unit:` block (work started with `keel start`, not from a Linear ticket), read "Unit Workflow" in `/keel:project-manager` first. Its rules replace this command's Linear and Slack steps.

> **Auto-mode:** this phase always stays with the user, even when the ticket's auto-mode is on: run every step as written, with the user. Auto-mode takes over after this phase (`/keel:project-manager`, "Auto-mode"), so make the document complete enough that later phases need no one: no loose ends in the assumptions.

> **Phase record:** this is Phase 1, `context-creation`. Before anything else, record its start, and after Step 8 its end, as "A phase's command run by itself" says (`skills/project-manager/references/state.md` in the folder `keel root keel` prints).

## Input
The user has provided a project directory path: `{project-directory-path}`
This will be used to create the file at: `{project-directory-path}/resources/user-context.md`

Example: `workflow/sam/tickets/abc-123` → `workflow/sam/tickets/abc-123/resources/user-context.md`

## Process

Follow these steps in order. **Each step is iterative** - keep asking clarifying questions until the user explicitly says they are satisfied or asks to move to the next step.

**Show where we are.** The user sees Steps 1 to 6 (7 and 8 only write the file). Start every message in them with a heading, `### Step N of 6: <name>`, with the names Customer Problem, Current Workflow, Solution, Key Assumptions, Final Summary and Preview. Ask about one step at a time. When a step is settled, say in one line what you noted for it, then open the next one: "Customer problem is clear: new contributors can't get set up from the README. Next, how they manage today." When the request already answers a step, still show the step: say what you understood and ask whether it is right.

**Pull the knowledge base first:** `{kb}` is `knowledge.path` in the project's profile (`keel project profile --json`); none: skip this and the next paragraph. Before Step 1, if `{kb}` exists, run `git -C {kb} pull --ff-only origin main` as its own Bash command, so the concepts pushed from other devices are here. It runs inside the sandbox (`-C` skips the `git` exclusion), which works through the checkout's write grant for `{kb}`. If it fails (offline, not on `main`, can't fast-forward, or `Operation not permitted`: that grant is missing), tell the user in one line, with `! git -C {kb} pull --ff-only origin main` to run themselves, and carry on with the local copy.

**Business context:** when the user names a feature, page, term, rule or integration, look it up in the knowledge base (grep `{kb}/content/`, read the matching concepts; its glossary, if it has one, has the acronyms). Use it to understand what they mean and ask sharper questions, for example who uses the page or which rule applies. The document records what the user says: don't copy concepts into it, and ask rather than assume when a concept and the user disagree.

### Step 1: Gather Customer Problem
Ask: "What problem are customers facing? Describe the pain point or frustration."

After the user responds, ask follow-up questions to clarify:
- Who specifically is affected?
- How often does this problem occur?
- What is the impact when this happens?

Continue asking clarifying questions until the user says they're satisfied or asks to move on.

### Step 2: Gather Current Workflow
Ask: "How do users currently solve or work around this problem? What's their current workflow?"

After the user responds, ask follow-up questions to clarify:
- What tools or steps are involved?
- Where does the friction occur?
- What's most time-consuming about the current approach?

Continue asking clarifying questions until the user says they're satisfied or asks to move on.

### Step 3: Gather Solution
Ask: "What feature or solution are we building to solve this problem? Be specific about functionality and scope."

After the user responds, ask follow-up questions to clarify:
- What are the key user interactions?
- What should happen in edge cases?
- What's explicitly out of scope?

Continue asking clarifying questions until the user says they're satisfied or asks to move on.

### Step 4: Gather Key Assumptions
Ask: "What are the key assumptions or constraints for this solution? Consider technical limitations, user permissions, scope boundaries, etc."

After the user responds, ask follow-up questions to clarify:
- Are there permission or access requirements?
- What dependencies exist?
- What technical constraints should we be aware of?

Continue asking clarifying questions until the user says they're satisfied or asks to move on.

### Step 5: Gather Final Summary
Ask: "Provide a final impact statement (1-2 sentences) that captures the value this feature delivers."

After the user responds, confirm the statement captures the core value. Refine together if needed.

Continue until the user says they're satisfied or asks to move on.

### Step 6: Show Preview and Confirm
Format the gathered information into the following structure:

```
Customer Problem:

  [Customer Problem content, indented with 2 spaces]

Current Workflow:

  [Current Workflow content, indented with 2 spaces]

Solution:

  [Solution content, indented with 2 spaces]

Key Assumptions:

  [Key Assumptions content, indented with 2 spaces]

---
[Final Summary]
```

Show this preview to the user and ask: "Here's the preview of your context document. Does this look good, or would you like to make any changes?"

If the user wants changes, ask what they'd like to modify and repeat the preview.

If the user approves, proceed to Step 7.

### Step 7: Check for Existing File
Check if `{project-directory-path}/resources/user-context.md` already exists.

If it exists, ask the user: "A context file already exists at this location. Would you like to overwrite it?"
- If yes, proceed to Step 8
- If no, stop and inform the user that no changes were made

### Step 8: Create Directory and Write File
1. Create the directory: `mkdir -p {project-directory-path}/resources`
2. Save the formatted content to `{project-directory-path}/resources/user-context.md`
3. Confirm to the user: "✓ Context document created at {project-directory-path}/resources/user-context.md"
4. Record the end of the phase ("Phase record" above)

## Important Notes
- Be conversational and helpful during the gathering process
- **Each step is iterative** - keep asking clarifying questions until the user explicitly says they're satisfied or asks to move on
- The example follow-up questions are suggestions; adapt based on the user's responses
- If the user says "next", "move on", "that's enough", "I'm satisfied", etc., proceed to the next step
- Ensure proper indentation (2 spaces) for all section content
- The horizontal rule (---) before the final summary is important for visual separation
