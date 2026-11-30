// lib/job-titles.ts — each periodic job's name on the Errors page and in
// notices. A Mac with no link has nobody to talk about: no title says "linked".
export const JOB_TITLES: Record<string, string> = {
  worktrees: 'Worktree scan',
  liveSessions: 'Live session scan',
  stateYaml: 'Workflow (state.yaml) scan',
  reminders: 'Reminders',
  backup: 'Daily backup check',
  backupStatus: 'Backup status',
  rotateLogs: 'Log rotation',
  linear: 'Linear refresh',
  inbox: 'Plannotator Inbox read',
  briefingNotices: 'Briefing notices',
  briefingSchedule: 'Briefing schedule',
  master: 'Master supervisor',
  masterStatus: 'Master status',
  devices: 'Device heartbeat',
  commands: 'Commands for this device',
  person: 'Notes and Briefing data',
  takeover: 'Taking over the notes and Briefing',
  personHand: 'Pulling the notes and Briefing from other Macs',
  door: 'Door on the tailnet',
  memory: 'Shared memory sync',
};
