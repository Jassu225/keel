// lib/peer/tailscale.ts — publishing the door on the tailnet.
//
// The door listens on 127.0.0.1 only. `tailscale serve` publishes it inside the
// tailnet over HTTPS on a fixed port, so another device reaches it at
// https://<this device's tailnet name>:<port>. This file has two kinds of
// code: pure parsers of what the Tailscale CLI prints (tested with sample
// output), and commands that run through an injected `exec`, so a test never
// calls the real binary and the daemon passes the one that does (`execFor`).
//
// The mapping is fixed on purpose (see docs/ks-flow-links-spec.md section 5,
// "Ports"): Tailscale keeps a `serve` mapping across a reboot, and with a fixed
// target the kept mapping is still the right one. `KS_DOOR_ADDRESS` replaces the
// published address (tests, and any other network later).
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { loopbackPort, serveRoutes } from '../inbox-check.js';
import { normalAddress } from './links.js';

export const TAILSCALE_APP_BIN = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

export interface ExecResult {
  code: number;
  out: string;
}

/** Runs the Tailscale CLI with these arguments. Never throws: a failure is a non-zero code and the text. */
export type Exec = (args: string[]) => Promise<ExecResult>;

export interface TailscaleStatus {
  running: boolean;
  /** `BackendState` as Tailscale says it (Running, Stopped, NeedsLogin, …). */
  state: string;
  /** This device's tailnet name without the trailing dot, or null. */
  dnsName: string | null;
}

/** The CLI: `tailscale` on PATH, else the app's own copy. Both lookups can be replaced for a test. */
export function findTailscale(deps: { onPath?: () => string | null; exists?: (path: string) => boolean } = {}): string | null {
  const onPath =
    deps.onPath ??
    ((): string | null => {
      try {
        return execFileSync('/bin/sh', ['-c', 'command -v tailscale'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
      } catch {
        return null;
      }
    });
  const found = onPath();
  if (found) return found;
  return (deps.exists ?? existsSync)(TAILSCALE_APP_BIN) ? TAILSCALE_APP_BIN : null;
}

/** An `Exec` that runs the binary at `bin`. The daemon's; tests pass a fake instead. */
export function execFor(bin: string, timeoutMs = 15_000): Exec {
  return (args) =>
    new Promise<ExecResult>((resolve) => {
      execFile(bin, args, { encoding: 'utf8', timeout: timeoutMs }, (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, out: stdout });
        const code = typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1;
        resolve({ code, out: `${stdout ?? ''}${stderr ?? ''}` || err.message });
      });
    });
}

/** `tailscale status --json`; undefined when the text is not that. */
export function parseStatus(stdout: string): TailscaleStatus | undefined {
  let j: unknown;
  try {
    j = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!j || typeof j !== 'object') return undefined;
  const root = j as { BackendState?: unknown; Self?: { DNSName?: unknown } | null };
  const state = typeof root.BackendState === 'string' ? root.BackendState : '';
  const dns = typeof root.Self?.DNSName === 'string' ? root.Self.DNSName.replace(/\.$/, '') : '';
  return { running: state === 'Running', state, dnsName: dns || null };
}

/** Ask Tailscale: null when it did not answer with a status. */
export async function readStatus(exec: Exec): Promise<TailscaleStatus | null> {
  const r = await exec(['status', '--json']);
  // A stopped Tailscale still prints a status, with a non-zero exit code on some versions.
  return parseStatus(r.out) ?? null;
}

/** The URL other devices use for this device's door. Port 443 is HTTPS's own. */
export function doorUrl(dnsName: string, tailnetPort: number): string {
  return tailnetPort === 443 ? `https://${dnsName}` : `https://${dnsName}:${tailnetPort}`;
}

export interface DoorAddress {
  address: string | null;
  /** Why there is none, in a sentence for a person; null when there is one. */
  reason: string | null;
}

/**
 * The address this device's door is reached at: `KS_DOOR_ADDRESS` when set,
 * else the tailnet name. `installed` is whether the CLI was found, `status`
 * what it said (null: no answer).
 */
export function resolveDoorAddress(o: { override?: string | null; installed: boolean; status: TailscaleStatus | null; tailnetPort: number }): DoorAddress {
  const override = o.override?.trim();
  if (override) {
    const a = normalAddress(override, override);
    return a ? { address: a, reason: null } : { address: null, reason: `KS_DOOR_ADDRESS (${override}) is not an https:// address (http:// only for 127.0.0.1)` };
  }
  if (!o.installed) return { address: null, reason: 'Tailscale is not installed on this Mac (Mac App Store, tailscale.com/download, or brew install --cask tailscale)' };
  if (!o.status) return { address: null, reason: 'Tailscale did not answer: open the Tailscale app' };
  if (!o.status.running) return { address: null, reason: `Tailscale is not running (${o.status.state || 'no state'}): open Tailscale and log in` };
  if (!o.status.dnsName) return { address: null, reason: 'Tailscale gave this Mac no name: turn on MagicDNS and HTTPS certificates for the tailnet' };
  return { address: doorUrl(o.status.dnsName, o.tailnetPort), reason: null };
}

/** `tailscale serve status --json` as routes; "no config" is no routes; undefined when unreadable. */
export function parseServe(stdout: string): ReturnType<typeof serveRoutes> {
  if (/no serve config/i.test(stdout)) return [];
  return serveRoutes(stdout);
}

export type EnsureResult = { ok: true; action: 'kept' | 'published' | 'replaced' } | { ok: false; error: string };

/**
 * Make the tailnet's HTTPS `tailnetPort` point at this door (`http://127.0.0.1:<localPort>`).
 * A mapping already there for it is left alone. One that points at another loopback port
 * nothing listens on is a leftover and is turned off first. One that points anywhere else
 * is somebody else's: it is refused and the reason says so. `listening` tells whether
 * something answers on a loopback port.
 */
export async function ensureServe(exec: Exec, o: { tailnetPort: number; localPort: number; listening: (port: number) => Promise<boolean> }): Promise<EnsureResult> {
  const status = await exec(['serve', 'status', '--json']);
  const routes = status.code === 0 ? parseServe(status.out) : undefined;
  if (!routes) return { ok: false, error: `could not read \`tailscale serve status\`: ${status.out.trim().split('\n').pop() || `exit ${status.code}`}` };
  const target = `http://127.0.0.1:${o.localPort}`;
  const mine = routes.find((r) => r.port === o.tailnetPort);
  let replaced = false;
  if (mine) {
    const p = loopbackPort(mine.target);
    if (p === o.localPort) return { ok: true, action: 'kept' };
    if (p === null || (await o.listening(p))) {
      return { ok: false, error: `tailnet port ${o.tailnetPort} already carries another mapping (${mine.target || 'unknown target'}): choose another door_tailnet_port, or turn it off with \`tailscale serve --https=${o.tailnetPort} off\`` };
    }
    const off = await exec(['serve', `--https=${o.tailnetPort}`, 'off']);
    if (off.code !== 0) return { ok: false, error: `could not turn off the leftover mapping on port ${o.tailnetPort}: ${off.out.trim().split('\n').pop()}` };
    replaced = true;
  }
  const on = await exec(['serve', '--bg', `--https=${o.tailnetPort}`, target]);
  if (on.code !== 0) return { ok: false, error: `tailscale serve failed: ${on.out.trim().split('\n').pop() || `exit ${on.code}`}` };
  return { ok: true, action: replaced ? 'replaced' : 'published' };
}

export type UnpublishResult = { ok: true; action: 'turned-off' | 'none' | 'not-ours' } | { ok: false; error: string };

/**
 * Turn off this door's mapping on the tailnet: the HTTPS `tailnetPort`, but only
 * when it points at this door's own local port (`http://127.0.0.1:<localPort>`).
 * A mapping on that port that points anywhere else is somebody else's and is
 * left alone (`not-ours`); no mapping at all is `none`.
 */
export async function unpublishServe(exec: Exec, o: { tailnetPort: number; localPort: number }): Promise<UnpublishResult> {
  const status = await exec(['serve', 'status', '--json']);
  const routes = status.code === 0 ? parseServe(status.out) : undefined;
  if (!routes) return { ok: false, error: `could not read \`tailscale serve status\`: ${status.out.trim().split('\n').pop() || `exit ${status.code}`}` };
  const mine = routes.find((r) => r.port === o.tailnetPort);
  if (!mine) return { ok: true, action: 'none' };
  if (loopbackPort(mine.target) !== o.localPort) return { ok: true, action: 'not-ours' };
  const off = await exec(['serve', `--https=${o.tailnetPort}`, 'off']);
  if (off.code !== 0) return { ok: false, error: `could not turn off the mapping on tailnet port ${o.tailnetPort}: ${off.out.trim().split('\n').pop() || `exit ${off.code}`}` };
  return { ok: true, action: 'turned-off' };
}
