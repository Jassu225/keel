// The shared `keel root` fixture (plugins/keel/scripts/lib/fixtures/keel-root.json: docs/app-neutral-setup-plan.md,
// Step 3) laid out in a real throwaway HOME, for each twin's test. Not a test itself.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface FixtureCase {
  name: string;
  plugin: string;
  /** Default keel. */
  marketplace?: string;
  cwd: string;
  env?: Record<string, string>;
  plugins?: Record<string, string>;
  links?: Record<string, string>;
  json?: Record<string, unknown>;
  expect: string | null;
}

export interface Laid {
  home: string;
  cwd: string;
  env: Record<string, string>;
  want: string | null;
  cleanup(): void;
}

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'keel', 'scripts', 'lib', 'fixtures', 'keel-root.json');

/** The fixture lives in the keel plugin. In the repo it must be there (a missing file fails loudly, never
 * an empty run); only a copy of the board without its siblings (not a clone) runs no cases. */
const inRepo = existsSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'keel', '.claude-plugin', 'plugin.json'));
export const fixtureCases: FixtureCase[] =
  existsSync(FIXTURE) || inRepo ? (JSON.parse(readFileSync(FIXTURE, 'utf8')) as { cases: FixtureCase[] }).cases : [];

/** Build a fresh HOME for one case (@HOME in strings is the HOME). */
export function layOut(c: FixtureCase): Laid {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-root-fixture-')));
  const sub = (s: string): string => s.split('@HOME').join(home);
  const subDeep = (v: unknown): unknown =>
    typeof v === 'string' ? sub(v) : Array.isArray(v) ? v.map(subDeep) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subDeep(x)])) : v;
  mkdirSync(join(home, '.keel', 'config'), { recursive: true });
  for (const [rel, v] of Object.entries(c.json ?? {})) {
    mkdirSync(dirname(join(home, rel)), { recursive: true });
    writeFileSync(join(home, rel), JSON.stringify(subDeep(v)));
  }
  for (const [rel, name] of Object.entries(c.plugins ?? {})) {
    const dir = join(home, rel);
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true });
    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, version: '1.0.0' }));
    mkdirSync(join(dir, 'bin'), { recursive: true });
    writeFileSync(join(dir, 'bin', c.plugin), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, 'bin', c.plugin), 0o755);
  }
  for (const [rel, target] of Object.entries(c.links ?? {})) {
    mkdirSync(dirname(join(home, rel)), { recursive: true });
    symlinkSync(target, join(home, rel));
  }
  const cwd = join(home, c.cwd);
  mkdirSync(cwd, { recursive: true });
  const env = Object.fromEntries(Object.entries(c.env ?? {}).map(([k, v]) => [k, sub(v)]));
  return { home, cwd, env, want: c.expect === null ? null : join(home, c.expect), cleanup: () => rmSync(home, { recursive: true, force: true }) };
}
