/**
 * Keel's own plugins a project can add: what each is for, the source it brings to the project's profile, and what a
 * person still does on each Mac after it is added. Shown by `keel project plugins` and the board's Settings → Plugins.
 *
 * Every plugin of Keel's marketplace is here or never listed (lib/plugin-list-edit.ts NEVER_LISTED): optional-plugins.spec.ts.
 */
import type { KeelProfile } from './project.js';

type Source = NonNullable<KeelProfile['sources']>[number];

/** One thing to do after an add: words, with a page to open or a command to type in a terminal. */
export interface SetupStep {
  say: string;
  /** What tells whether it is done on a Mac (lib/setup-done.ts): `<kind>:<name>`. */
  check: string;
  link?: string;
  run?: string;
  /** Only where the Mac or the person wants what `say` names. */
  optional?: boolean;
}
export interface OptionalPlugin {
  key: string;
  title: string;
  does: string;
  /** The entry its add puts in the profile's `sources`. */
  source?: Source;
  /** Said before the add: a Mac has one token per service, and naming the source lets this project's agents use it (lib/source-guard.ts). */
  account?: string;
  /** Once on each Mac, in this order. */
  steps: SetupStep[];
}

const account = (service: string, can: string): string =>
  `Uses the one ${service} account each Mac is signed in to, the same for every project there: agents in this project can then ${can} it.`;

/** For a plugin with a command of its own: on PATH, and allowed out of Claude Code's sandbox. */
const command = (name: string): SetupStep[] => [
  { say: `Put the ${name} command on this Mac's PATH`, check: `shim:${name}`, run: 'keel setup shims' },
  { say: `Let Claude Code run ${name} outside its sandbox`, check: `sandbox:${name}`, run: 'keel setup claude-settings', optional: true },
];

export const OPTIONAL_PLUGINS: readonly OptionalPlugin[] = [
  {
    key: 'keel-browser@keel',
    title: 'Browser testing',
    does: 'Agents test in a Chrome of their own and record the run as a short video.',
    steps: [{ say: 'Install ffmpeg: test runs are recorded with it', check: 'tool:ffmpeg', run: 'keel setup tools ffmpeg' }],
  },
  {
    key: 'keel-grain@keel',
    title: 'Grain',
    does: 'Meeting recordings, transcripts and summaries.',
    source: { name: 'grain', can: ['context'] },
    account: account('Grain', 'read'),
    steps: [
      { say: 'Make a Personal or Workspace access token', check: 'token:grain.GRAIN_API_TOKEN', link: 'https://grain.com/app/settings/integrations?tab=api' },
      { say: 'Save it in the Keychain (it asks; what you paste stays hidden)', check: 'token:grain.GRAIN_API_TOKEN', run: 'keel config secret grain.GRAIN_API_TOKEN' },
      ...command('grain'),
      { say: 'Let agents watch what was on screen in a recording', check: 'tool:crv', run: 'keel setup tools crv', optional: true },
    ],
  },
  {
    key: 'keel-linear@keel',
    title: 'Linear',
    does: 'Start tickets from Linear, and read and update its issues, projects and comments.',
    source: {
      name: 'linear',
      can: ['start', 'context', 'status', 'updates'],
      recognises: '^([A-Za-z]+-[0-9]+|https://linear\\.app/[^/]+/issue/[A-Za-z]+-[0-9]+(/.*)?)$',
      start: 'keel:start-ticket',
    },
    account: account('Linear', 'read and change'),
    steps: [
      { say: 'Make a personal API key', check: 'token:linear.LINEAR_API_KEY', link: 'https://linear.app/settings/api' },
      { say: 'Save it in the Keychain (it asks; what you paste stays hidden)', check: 'token:linear.LINEAR_API_KEY', run: 'keel config secret linear.LINEAR_API_KEY' },
      ...command('linear'),
    ],
  },
  {
    key: 'keel-messaging@keel',
    title: 'Messaging',
    does: 'Messages between Claude Code and Codex sessions, and between Macs.',
    steps: [...command('keel-messaging'), { say: 'Let Codex sessions send without asking', check: 'codex-rules:keel-messaging', run: 'keel setup codex', optional: true }],
  },
  {
    key: 'keel-slack@keel',
    title: 'Slack',
    does: 'Read and write Slack messages and threads; the master\'s Briefing reads Slack through it.',
    source: { name: 'slack', can: ['context', 'updates'] },
    account: account('Slack', 'read and post in'),
    steps: [
      { say: 'Make a user token (xoxp-) in a Slack app of your workspace', check: 'token:slack.SLACK_TOKEN', link: 'https://api.slack.com/apps' },
      { say: 'Save it in the Keychain (it asks; what you paste stays hidden)', check: 'token:slack.SLACK_TOKEN', run: 'keel config secret slack.SLACK_TOKEN' },
      ...command('slack'),
    ],
  },
  {
    key: 'keel-tasks@keel',
    title: 'Task list',
    does: 'For Codex: a task list that lasts through a restart, with what each task waits for, shown on the card. Claude Code has its own. Keel adds it by itself where Codex is used.',
    steps: [],
  },
];

export const optionalPlugin = (nameOrKey: string): OptionalPlugin | undefined =>
  OPTIONAL_PLUGINS.find((p) => p.key === nameOrKey || p.key === `${nameOrKey}@keel`);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nameOf = (s: unknown): unknown => (isObj(s) ? s.name : s);

/** The profile with `source` among its sources: null when it names it already (as the project wrote it). */
export function withSource(profile: unknown, source: Source): KeelProfile | null {
  const p = isObj(profile) ? profile : {};
  const sources = Array.isArray(p.sources) ? p.sources : [];
  if (sources.some((s) => nameOf(s) === source.name)) return null;
  return { ...p, sources: [...sources, structuredClone(source)] } as KeelProfile;
}

/** The profile without source `name`: null when it doesn't name it. An empty list stays, so the store takes it. */
export function withoutSource(profile: unknown, name: string): KeelProfile | null {
  if (!isObj(profile) || !Array.isArray(profile.sources)) return null;
  const next = profile.sources.filter((s) => nameOf(s) !== name);
  return next.length === profile.sources.length ? null : ({ ...profile, sources: next } as KeelProfile);
}

/** The steps not known to be done here (lib/setup-done.ts), as lines for a terminal. */
export const stepLines = (p: OptionalPlugin, done: Record<string, boolean>): string[] =>
  p.steps.filter((s) => done[s.check] !== true).map((s) => `  - ${s.say}${s.optional ? ' (optional)' : ''}${s.link ? `: ${s.link}` : ''}${s.run ? `: ${s.run}` : ''}`);
