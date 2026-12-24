/**
 * `keel setup sync --status`: what each app on this Mac has of each project's plugins. Reads only.
 * keel-board's daemon puts it on this Mac's own record, and the board's Settings shows every Mac's
 * in one table; nothing decides an install from it.
 *
 * No I/O here: plugin-sync.ts gathers `StatusInput`.
 */
import type { ExternalRow } from './external.js';
import { sameList } from './plugin-sync-plan.js';

/**
 * ok        installed and on (`why`: something about it could not be checked)
 * waiting   installed; its update waits (why)
 * pending   the shared list was changed and is not applied here yet
 * off       installed, switched off in the checkout
 * missing   not installed, though the list was applied
 * failed    not installed: the last try failed (why)
 * hooks     Codex skips its hooks until the person approves them
 * broken    its hooks don't load
 * none      it has no Codex form
 * ask       a program Keel needs, whose installer waits for the person's yes
 */
export type PluginState = 'ok' | 'waiting' | 'pending' | 'off' | 'missing' | 'failed' | 'hooks' | 'broken' | 'none' | 'ask';

export interface PluginCell {
  state: PluginState;
  version?: string;
  why?: string;
  /** The command or step that puts it right. */
  fix?: string;
}

export interface PluginRow {
  key: string;
  claude?: PluginCell;
  codex?: PluginCell;
}

export interface ProjectStatus {
  id: string;
  name: string;
  /** Whether the shared list is the one applied here; null: the project has no list. */
  applied: boolean | null;
  problem?: { why: string; fix?: string; nextTryAt?: number };
  plugins: PluginRow[];
  /** The plugins and programs that aren't Keel's (lib/external.ts). */
  external?: ExternalRow[];
}

export interface PluginStatus {
  /** The apps whose plugins Keel looks after here. */
  apps: ('claude' | 'codex')[];
  /** Codex is on this Mac and not set up for Keel, or it didn't say what it has. */
  codex?: 'not-set-up' | 'no-answer';
  projects: ProjectStatus[];
}

/** codex-setup.mjs `plugin-status`. */
export interface CodexStatus {
  codex: boolean;
  setUp: boolean;
  /** By id: the version Codex has (null: not installed), whether the plugin has a Codex form, an update that waits. */
  plugins: Record<string, { version: string | null; form: boolean; held?: string }>;
  /** Why a plugin's hooks don't all run, by project id, then plugin id; `unknown`: nothing could say whether they do. */
  hooks: Record<string, Record<string, { why: string; approve?: boolean; unknown?: boolean; fix?: string }>>;
  /** The person's own hooks (~/.codex/hooks.json), Keel's left out; absent when Codex didn't say. */
  userHooks?: { command: string; approved: boolean }[];
}

export interface StatusProject {
  id: string;
  name: string;
  /** settings.keelPlugins; null: no list. */
  list: string[] | null;
  applied: unknown;
  /** The last try to apply it, when it failed. */
  failed?: { problems?: string[]; nextTryAt?: number; list?: string[] };
  /** Claude Code in each checkout here: the installed version (null: not installed) and whether it is switched on. */
  claude: ((key: string) => { version: string | null; on: boolean })[];
}

const SYNC = 'keel setup sync';
/** Not a plugin in Codex, and at work there all the same: Keel's own hooks run its part (scripts/keel-hook). */
export const VIA_KEEL = ['keel-board@keel'];

export function pluginStatus(projects: StatusProject[], has: { claude: boolean; codex: CodexStatus | null | 'absent'; /** VIA_KEEL's versions here (null: not on this Mac). */ viaKeel?: Record<string, string | null> }): PluginStatus {
  const codex = has.codex !== 'absent' && has.codex?.codex && has.codex.setUp ? has.codex : null;
  const out: PluginStatus = { apps: [...(has.claude ? (['claude'] as const) : []), ...(codex ? (['codex'] as const) : [])], projects: [] };
  if (!codex && has.codex !== 'absent') {
    if (has.codex === null) out.codex = 'no-answer';
    else if (has.codex.codex) out.codex = 'not-set-up';
  }
  for (const p of projects) {
    const applied = p.list ? sameList(p.list, p.applied) : null;
    // A failure of an earlier list says nothing of this one.
    const failed = p.list && p.failed && (!p.failed.list || sameList(p.list, p.failed.list)) ? p.failed : null;
    const why = failed?.problems?.[0];
    const absent = (key: string, app: string): PluginCell => {
      if (failed) return { state: 'failed', why: failed.problems?.find((x) => x.includes(key)) ?? why ?? 'the last try to install it failed', fix: SYNC };
      if (applied === false) return { state: 'pending', why: 'the shared list has it, and it is not applied here yet' };
      return { state: 'missing', why: `${app} doesn't have it here`, fix: SYNC };
    };
    const claudeCell = (key: string): PluginCell => {
      let best: PluginCell | null = null;
      for (const read of p.claude) {
        const { version, on } = read(key);
        const cell: PluginCell =
          version === null ? absent(key, 'Claude Code')
          : on ? { state: 'ok', version }
          : applied === false && !failed ? { state: 'pending', version, why: 'installed, and not switched on in this project yet' }
          : { state: 'off', version, why: "installed, and switched off in this project's checkout", fix: SYNC };
        // Several checkouts: the first one with something wrong speaks for the Mac.
        if (!best || (best.state === 'ok' && cell.state !== 'ok')) best = cell;
      }
      return best ?? { state: 'missing' };
    };
    const codexCell = (key: string): PluginCell => {
      const c = codex!.plugins[key];
      const via = c?.version ? undefined : has.viaKeel?.[key];
      if (via === null) return absent(key, 'Keel');
      if (via && applied === false) return { state: 'pending', version: via, why: 'the shared list has it, and it is not applied here yet' };
      if (via) return { state: 'ok', version: via, why: "it works in Codex through Keel's own hooks, so Codex doesn't list it as a plugin" };
      if (c && c.version === null && !c.form) return { state: 'none', why: 'it has no Codex form: Codex loads nothing of it' };
      if (!c || c.version === null) return absent(key, 'Codex');
      const bad = codex!.hooks[p.id]?.[key];
      if (bad && !bad.unknown) return { state: bad.approve ? 'hooks' : 'broken', version: c.version, why: bad.why, ...(bad.fix ? { fix: bad.fix } : {}) };
      return c.held ? { state: 'waiting', version: c.version, why: c.held } : { state: 'ok', version: c.version, ...(bad ? { why: bad.why } : {}) };
    };
    const keys = ['keel@keel', ...[...new Set(p.list ?? [])].filter((k) => k !== 'keel@keel').sort()];
    out.projects.push({
      id: p.id,
      name: p.name,
      applied,
      ...(p.list === null
        ? { problem: { why: 'this project has no shared plugin list yet', fix: "keel project plugins seed (in the project's folder)" } }
        : failed
          ? { problem: { why: why ?? 'the shared plugin list was not applied', fix: SYNC, ...(failed.nextTryAt ? { nextTryAt: failed.nextTryAt } : {}) } }
          : {}),
      plugins: keys.map((key) => ({ key, ...(has.claude ? { claude: claudeCell(key) } : {}), ...(codex ? { codex: codexCell(key) } : {}) })),
    });
  }
  return out;
}

const WORDS: Record<PluginState, string> = {
  ok: '', waiting: 'update waits', pending: 'not applied yet', off: 'switched off', missing: 'not installed', failed: 'install failed', hooks: 'hooks need approval', broken: 'hooks not loaded', none: 'Claude Code only', ask: 'needs your yes',
};
/** The same for a person, a line each. */
export function statusLines(s: PluginStatus): string[] {
  const cell = (c: PluginCell) => [c.version, WORDS[c.state]].filter(Boolean).join(', ');
  const out: string[] = [];
  for (const p of s.projects) {
    out.push(p.name);
    if (p.problem) out.push(`  ${p.problem.why}${p.problem.fix ? ` → ${p.problem.fix}` : ''}`);
    for (const r of [...p.plugins, ...(p.external ?? [])]) {
      out.push(`  ${r.key}: ${[r.claude && `Claude Code ${cell(r.claude)}`, r.codex && `Codex ${cell(r.codex)}`].filter(Boolean).join(' · ')}`);
      for (const c of [r.claude, r.codex]) if (c?.why && c.state !== 'none' && c.state !== 'failed') out.push(`    ${c.why}${c.fix ? ` → ${c.fix}` : ''}`);
    }
  }
  if (s.codex === 'not-set-up') out.push('Codex is on this Mac and not set up for Keel: keel setup codex');
  if (s.codex === 'no-answer') out.push('Codex did not say which plugins it has: keel doctor');
  return out.length ? out : ['No project of this Mac to show.'];
}
