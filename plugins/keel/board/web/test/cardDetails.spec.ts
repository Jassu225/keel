// A card's details panel reads its state.yaml (lib/cardDetails.ts) as the keel pane does.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { cardDetails, formatMinutes, resumeLatest, workflowLabel } from '@/lib/cardDetails';

const ticket = {
  ticket: {
    identifier: 'TAL-930',
    url: 'https://linear.app/acme/issue/TAL-930/late-fee',
    assignee: { name: 'Priya' },
    dates: { due_date: '2026-12-12' },
    labels: [{ name: 'bug' }, { name: 'invoices' }],
    parent_project: { name: 'Invoice reliability', url: 'https://linear.app/acme/project/x' },
    prd_ticket_id: 'TAL-12',
  },
  phases: [
    { number: 0, name: 'project-initialization', status: 'COMPLETED' },
    { number: 1, name: 'context-creation', status: 'COMPLETED', started_at: '2026-12-02T09:10:00Z', ended_at: '2026-12-02T09:52:00Z', engaged_minutes: 38 },
    { number: 9, name: 'implementation-plan-creation', status: 'COMPLETED', iterations: [{ started_at: 'a', ended_at: 'b' }, { started_at: 'c', ended_at: 'd' }] },
    { number: 10, name: 'implementation', status: 'IN_PROGRESS', started_at: '2026-12-08T09:30:00Z' },
  ],
  time_spent: { engaged_minutes: 340 },
  slack: { project_thread: { channel_name: 'billing-bugs', url: 'https://s/1' }, other_thread: { url: 'https://s/2' } },
  prs: [{ url: 'https://github.com/o/r/pull/868', branch: 'tal-930', review_thread: { channel_name: '#eng-reviews', url: 'https://s/3' } }, { branch: 'no-url' }],
};

test('cardDetails: the ticket block, phases (no phase 0), time, threads and PRs', () => {
  const d = cardDetails(ticket)!;
  assert.equal(d.kind, 'ticket');
  assert.deepEqual(d.owner, { role: 'Assignee', name: 'Priya' });
  assert.equal(d.dueDate, '2026-12-12');
  assert.deepEqual(d.labels, ['bug', 'invoices']);
  assert.deepEqual(d.relatedTickets, [{ label: 'PRD', identifier: 'TAL-12', url: 'https://linear.app/acme/issue/TAL-12' }]);
  assert.deepEqual(d.phases.map((p) => [p.number, p.label, p.engagedMinutes, p.iterations]), [
    [1, 'Context', 38, 0],
    [9, 'Plan', null, 2],
    [10, 'Implement', null, 0],
  ]);
  assert.equal(d.phases[1].startedAt, 'a');
  assert.equal(d.phases[1].endedAt, 'd');
  assert.equal(d.engagedMinutes, 340);
  assert.deepEqual(d.threads, [
    { label: 'Project thread', channel: '#billing-bugs', url: 'https://s/1' },
    { label: 'Other thread', channel: null, url: 'https://s/2' },
  ]);
  assert.equal(d.prs.length, 1);
  assert.equal(d.prs[0].number, '868');
  assert.deepEqual(d.prs[0].reviewThread, { label: 'Review', channel: '#eng-reviews', url: 'https://s/3' });
});

test("cardDetails: a phase's sessions, with their app; one without an id is left out, and an older file has none", () => {
  const d = cardDetails({
    unit: { identifier: 'u-1' },
    phases: [
      { number: 1, name: 'context-creation', status: 'COMPLETED' },
      {
        number: 4,
        name: 'implementation',
        status: 'IN_PROGRESS',
        sessions: [
          { id: 'c-1', started_at: '2026-12-23T09:10:00Z', ended_at: '2026-12-23T11:40:00Z' },
          { id: 'x-2', app: 'codex', started_at: '2026-12-23T12:00:00Z', ended_at: null },
          { app: 'claude', started_at: 'no id' },
          'junk',
        ],
      },
    ],
  })!;
  assert.deepEqual(d.phases[0].sessions, []);
  assert.deepEqual(d.phases[1].sessions, [
    { id: 'c-1', app: null, startedAt: '2026-12-23T09:10:00Z', endedAt: '2026-12-23T11:40:00Z' },
    { id: 'x-2', app: 'codex', startedAt: '2026-12-23T12:00:00Z', endedAt: null },
  ]);
});

test('resumeLatest: one line for the card, on its latest session, in its app and worktree', () => {
  const phases = (last: object) =>
    cardDetails({
      unit: { identifier: 'u-1' },
      phases: [
        { number: 1, sessions: [{ id: 'c-1', app: 'claude', started_at: '2026-12-23T09:00:00Z', ended_at: '2026-12-23T10:00:00Z' }] },
        { number: 2, sessions: [{ id: 'c-1', app: 'claude', started_at: '2026-12-23T10:00:00Z', ended_at: '2026-12-23T11:00:00Z' }, last] },
      ],
    })!.phases;
  const codex = { id: 'x-2', app: 'codex', started_at: '2026-12-23T12:00:00Z', ended_at: null };
  const o = { worktreeDir: "/w/it's u-1", isRunning: false, lastActivity: new Map<string, string | null>() };

  assert.deepEqual(resumeLatest(phases(codex), o), { phase: 2, id: 'x-2', command: "cd '/w/it'\\''s u-1' && keel session start --app codex -- resume x-2" });
  // An earlier session gone on with since: the board's last activity decides, and its later phase has the line.
  assert.deepEqual(resumeLatest(phases(codex), { ...o, worktreeDir: '/w/u-1', lastActivity: new Map([['c-1', '2026-12-23T15:00:00Z']]) }), {
    phase: 2,
    id: 'c-1',
    command: "cd '/w/u-1' && keel session start --app claude -- --resume c-1",
  });

  assert.equal(resumeLatest(phases(codex), { ...o, isRunning: true }), null, 'one runs: none, not the one before');
  assert.equal(resumeLatest(phases(codex), { ...o, worktreeDir: null }), null);
  assert.equal(resumeLatest(phases({ ...codex, app: undefined }), o), null, 'its app was not recorded: none, not the one before');
  assert.equal(resumeLatest(phases({ ...codex, id: 'x; rm -rf ~' }), o), null);
  assert.equal(resumeLatest([], o), null);
});

test('cardDetails: a project names its lead; a unit reads as a ticket; anything else is null', () => {
  assert.deepEqual(cardDetails({ project: { lead: { name: 'Sam' } } })!.owner, { role: 'Lead', name: 'Sam' });
  assert.equal(cardDetails({ unit: { identifier: 'u-1' } })!.kind, 'ticket');
  assert.equal(cardDetails(null), null);
  assert.equal(cardDetails({ phases: [] }), null);
});

test('formatMinutes and workflowLabel', () => {
  assert.equal(formatMinutes(38), '38m');
  assert.equal(formatMinutes(125), '2h 05m');
  assert.equal(workflowLabel('/Users/x/repo/workflow/me/tickets/tal-930'), 'workflow/me/tickets/tal-930');
});
