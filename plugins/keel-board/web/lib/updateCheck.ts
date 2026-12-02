// lib/updateCheck.ts — what `keel-setup update --check --json` says, as the
// toolbar's "Check for updates" shows it. Pure: GET /api/update/check runs the
// command and hands its output here; the tests feed it samples.
//
// keel-setup prints its log lines and, last, one JSON line:
//   {"state":"current|available|updated|busy|refused|failed","mode":…,
//    "plugins":[{"plugin":"keel","from":"2.0.1","to":"2.1.0","projects":[…]}],
//    "reason":null,…}
// Without --json (an older keel) the same outcome is the log's last line:
//   "a new release: keel-board 0.14.0 → 0.15.0, keel 2.0.1 → 2.1.0 (install: keel-setup update)"
//   "every Keel plugin is the newest release"
// Both are read.

export interface UpdatePlugin {
  name: string;
  /** The version running now (what is installed). */
  installed: string | null;
  /** The newest release; the same as `installed` when up to date. */
  latest: string | null;
}

export interface UpdateCheckResult {
  /** The check itself worked (exit 0 with a state of current / available). */
  ok: boolean;
  /** Every plugin is at its newest release. Always false when !ok. */
  upToDate: boolean;
  plugins: UpdatePlugin[];
  /** Why the check failed (another update is running, offline…); absent when ok. */
  reason?: string;
  /** The command's output as it was. */
  raw: string;
}

/** The plugins whose newest release is not the installed one. */
export const newerPlugins = (plugins: readonly UpdatePlugin[]): UpdatePlugin[] =>
  plugins.filter((p) => !!p.latest && p.installed !== p.latest);

const arrow = /^\s*(\S+)\s+(\S+)\s*(?:→|->)\s*(\S+?)[,;)]?\s*$/;

/** Plugins from a "a new release: p from → to, q from → to (install: …)" line. */
function pluginsFromText(line: string): UpdatePlugin[] {
  const body = line.replace(/^.*?new release:\s*/, '').replace(/\s*\(install:.*$/, '');
  const out: UpdatePlugin[] = [];
  for (const part of body.split(',')) {
    const m = arrow.exec(part);
    if (m) out.push({ name: m[1]!, installed: m[2]!, latest: m[3]! });
  }
  return out;
}

export function parseUpdateCheck(stdout: string, stderr: string, exitCode: number | null): UpdateCheckResult {
  const raw = [stdout, stderr].filter((s) => s.trim()).join('\n').trim();
  const lines = raw.split('\n').map((l) => l.trim());

  // The JSON line, the last one that parses with a state.
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (!l.startsWith('{')) continue;
    let j: { state?: unknown; plugins?: unknown; reason?: unknown };
    try {
      j = JSON.parse(l) as typeof j;
    } catch {
      continue;
    }
    if (typeof j.state !== 'string') continue;
    const plugins: UpdatePlugin[] = (Array.isArray(j.plugins) ? j.plugins : []).flatMap((p: unknown) => {
      const e = p as { plugin?: unknown; from?: unknown; to?: unknown };
      if (typeof e?.plugin !== 'string') return [];
      return [{ name: e.plugin, installed: typeof e.from === 'string' ? e.from : null, latest: typeof e.to === 'string' ? e.to : null }];
    });
    const ok = exitCode === 0 && (j.state === 'current' || j.state === 'available');
    const reason = typeof j.reason === 'string' && j.reason ? j.reason : `keel-setup update --check: ${j.state}`;
    return ok
      ? { ok, upToDate: j.state === 'current' && newerPlugins(plugins).length === 0, plugins, raw }
      : { ok: false, upToDate: false, plugins, reason, raw };
  }

  // Plain text (no --json).
  const release = [...lines].reverse().find((l) => /new release:/.test(l));
  if (exitCode === 0 && release) {
    const plugins = pluginsFromText(release);
    return { ok: true, upToDate: false, plugins, raw };
  }
  if (exitCode === 0 && lines.some((l) => /every Keel plugin is the newest release/.test(l))) {
    return { ok: true, upToDate: true, plugins: [], raw };
  }
  const last = [...lines].reverse().find((l) => l && !l.startsWith('{')) ?? '';
  return { ok: false, upToDate: false, plugins: [], reason: last || `keel-setup update --check exited ${exitCode ?? 'abnormally'}`, raw };
}

/** What GET /api/version says of the board process: undefined while it does not answer. */
export type BoardIdentity = { instance: string | null; build: string | null } | undefined;

/**
 * After an update the page waits for the board it restarted: reload once it
 * answers and is not the process it started from (another `instance`, or another
 * build), or was seen down and is back. `before` is the identity read before
 * the update ran.
 */
export function boardCameBack(before: BoardIdentity, now: BoardIdentity, wasDown: boolean): boolean {
  if (!now) return false;
  if (wasDown) return true;
  if (!before) return false;
  return (
    (!!before.instance && !!now.instance && before.instance !== now.instance) ||
    (!!before.build && !!now.build && before.build !== now.build)
  );
}
