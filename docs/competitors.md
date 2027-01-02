# Competitors

Products that do part of what Keel does: what they are, where they are ahead, where Keel is, and what is worth taking from them.
Facts come from the product's own pages, with the link and the day they were read. Anything else says so.

| Product | In one line | Closest to Keel in | Read on |
|---|---|---|---|
| [SuperPlane](#superplane) | An open source "software factory": coding agents take tasks to pull requests, in the cloud | Tickets through stages, several agent apps, a board of tasks | 2027-01-02 |

Not written up here yet: OpenAI's Symphony, looked at in `symphony-claude-feasibility.md` (2026-06-01).

**To add one:** a row above, and a section with the same headings as SuperPlane's.

## SuperPlane

https://superplane.com · [docs](https://docs.superplane.com/) · [code](https://github.com/superplanehq/superplane)

### What it is

"SuperPlane is an open source automation engine with built-in runners for coding agents. Define how they plan, build, verify, fix and ship the work your team can't get to." ([home page](https://superplane.com/))

- **Who it is for:** engineering teams. Its examples are security patches, dependency updates, flaky tests and requests passed on by a product manager.
- **Who makes it:** "Marko and Darko", who built the CI/CD company Semaphore before ([Show HN](https://news.ycombinator.com/item?id=46793814)). No funding found.
- **History:** open-sourced on [2026-01-28](https://superplane.com/blog/introducing-superplane/) as a "DevOps control plane", called "n8n/Zapier for DevOps" by its makers and then an alpha. It has since moved to coding agents. Version 1.0 on 2026-10-27, by a [third party's page](https://tomrochette.com/agents/software-factory/superplane/) that says it is AI-generated: not checked.
- **Size:** about 11,400 stars on GitHub.

### How it works

- **A task's way:** [Backlog, Implement, Verify, Done](https://docs.superplane.com/get-started/how-superplane-works/). Teams can [add stages](https://docs.superplane.com/workspaces/stages/), such as a spec before the code.
- **Where tasks come from:** issues, a webhook or a schedule. It scores how likely an agent is to finish each one; unclear work stays with the team.
- **Where agents run:** each run in a [fresh sandbox](https://docs.superplane.com/concepts/agents/), on its runners or the team's own machines. Claude Code, Codex or OpenCode; its [pricing page](https://superplane.com/pricing) also names Grok Build.
- **The person's part:** by default one review, of the pull request, after the checks pass. In its quickstart the agent [plans and codes in the same stage](https://docs.superplane.com/get-started/quickstart/).
- **Checks:** CI, previews and security scans; a failure goes back to an agent.
- **Setup as code:** YAML in the repository, changed through pull requests and applied with its command line.
- **Hosting:** its cloud, or self-hosted: the open source engine on one Linux machine, the Enterprise edition on Kubernetes.

**Price** ([page](https://superplane.com/pricing)): open source free (Apache 2.0); pay as you go $0 a month plus usage, up to 10 seats; Team $20 a seat a month plus usage; Enterprise on request (single sign-on, audit logs). Models it manages cost 10% on top; your own subscription or keys have no fee.

### Beside Keel

| | SuperPlane | Keel |
|---|---|---|
| Idea | A factory: work goes in, pull requests come out | A workflow for a person and an agent on each ticket |
| Runs | In sandboxes, in the cloud or on servers; your laptop can be off | On your Macs, in terminal windows you can see and type in |
| The person steps in | At the pull request; more stages if the team adds them | At the context, the plan and the release; auto-mode hands these to the project's master, except the release |
| Plan reviewed before code | Not built in, as far as its docs say; a custom stage can wait | Always, unless skipped |
| Joining a running agent | Messages through its [MCP server](https://docs.superplane.com/agents/mcp/); no takeover found | It is your own session |
| Knowledge between tasks | None found beyond the repository's own files; the [task is the shared memory](https://docs.superplane.com/concepts/agents/) of its runs | A knowledge base, read in every phase and updated after a release, where the project has one |
| Work starts by itself | Yes: issues, webhooks, schedules | No: a person or the master starts it |
| Integrations | About 25, among them GitHub, GitLab, Jira, Linear, Slack, Sentry, PagerDuty | Linear, Slack, Grain, and GitHub through its own command; more as plugins |
| Cost per task | Kept on the task, with budgets | Time per phase; no cost |
| Users | Teams, with seats and roles | One person across their Macs |
| Open source | Yes, except Enterprise | No licence stated |

**Where SuperPlane is ahead:** it works while nobody is there, starts work by itself, scales beyond one machine, is made for teams, and shows what a task cost.

**Where Keel is ahead:** the plan is agreed before code is written, you can talk to the agent at any point, what was learned is kept, and it needs no server or extra bill.

### Worth taking (ideas, none decided)

- **Score a ticket before starting it:** is it clear enough for auto-mode?
- **Cost per ticket,** beside the time Keel already shows.
- **Start auto-mode tickets from a source:** a label in Linear, or a schedule.

### Not found

Where its cloud stores data, how secrets are encrypted, and limits on how long or how many runs. Nothing was tried out: this is from reading only.
