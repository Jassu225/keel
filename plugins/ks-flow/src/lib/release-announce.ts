// lib/release-announce.ts — a pushed KS release reaches every device within
// a minute or two, not at its hourly release check.
//
// Since the links (docs/ks-flow-links-spec.md section 6, "Versions"): a daemon
// running from a clone that is on `main`, clean and pushed puts the clone's
// marketplace.json versions into its own device record (`releases`, its
// `device` topic); every linked device reads them (`linkedReleases`) and runs
// its release check at once when one is newer than its install.
//
// Before the links, meta/settings.releases = { <plugin>: <version> } held the newest pushed
// version of each KS plugin (ks, ks-flow, ks-master, …). Raised only upward,
// in a transaction, by a daemon running from a clone that is on `main`, clean,
// and level with its upstream (pushed): it reads the clone's
// .claude-plugin/marketplace.json once a minute. A clone that isn't pushed
// never announces, so nothing unpublished is ever announced.
//
// Every daemon watches meta/settings (onSnapshot). When it announces a plugin
// newer than the one installed here, the daemon runs its release check at once
// (`ks-setup update --check`, which reads GitHub), and an available release
// starts the update as usual (a new target is not held by the hourly limit).
import { compareVersions } from './ksroot.js';

export type Releases = Record<string, string>;

/** marketplace.json's plugins → { name: version } (entries without both are left out). */
export function marketplaceVersions(json: string): Releases {
  const out: Releases = {};
  try {
    const m = JSON.parse(json) as { plugins?: { name?: unknown; version?: unknown }[] };
    for (const p of m.plugins ?? []) {
      if (typeof p.name === 'string' && p.name && typeof p.version === 'string' && p.version) out[p.name] = p.version;
    }
  } catch {
    /* unreadable: nothing to announce */
  }
  return out;
}

/** The announced map raised by `mine`, only upward; null when nothing goes up. */
export function announcePatch(current: Releases | null | undefined, mine: Releases): Releases | null {
  const next: Releases = { ...(current ?? {}) };
  let raised = false;
  for (const [plugin, v] of Object.entries(mine)) {
    const cur = next[plugin];
    if (!cur || compareVersions(v, cur) > 0) {
      next[plugin] = v;
      raised = true;
    }
  }
  return raised ? next : null;
}

export interface NewerRelease {
  plugin: string;
  installed: string;
  announced: string;
}

/** Announced plugins newer than the installed ones (a plugin not installed here is left out). */
export function newerAnnounced(
  announced: Releases | null | undefined,
  installed: Record<string, string | null>,
): NewerRelease[] {
  const out: NewerRelease[] = [];
  for (const [plugin, v] of Object.entries(announced ?? {})) {
    const have = installed[plugin];
    if (have && compareVersions(v, have) > 0) out.push({ plugin, installed: have, announced: v });
  }
  return out;
}

/** The fields of a device `linkedReleases` reads (a DeviceDoc fits). */
export interface AnnouncingDevice {
  deviceId: string;
  releases?: Releases | null;
  forgotten?: boolean | null;
}

/** The newest version of each plugin the linked devices announce (this device and forgotten ones left out). */
export function linkedReleases(devices: readonly AnnouncingDevice[], self: string): Releases {
  let out: Releases = {};
  for (const d of devices) {
    if (d.deviceId === self || d.forgotten === true || !d.releases || typeof d.releases !== 'object') continue;
    const clean: Releases = {};
    for (const [p, v] of Object.entries(d.releases)) if (typeof v === 'string' && v) clean[p] = v;
    out = announcePatch(out, clean) ?? out;
  }
  return out;
}
