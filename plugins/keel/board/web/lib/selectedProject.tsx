'use client';
// lib/selectedProject.tsx — which project the board shows, shared by every page
// (the switcher in the header, the board, Activity, Commands, Errors).
//
// Order (lib/projects.ts selectProject): `?project=<id>` in the address, else
// the last one chosen in this browser (localStorage `keel.project`; every
// access in try/catch: a private window or blocked site data throws), else the
// first project this Mac follows, by name, else the first `projects` row.
// Choosing one updates both (router.replace, no reload). The choice is also
// kept in memory, so a page that rewrites the query (Activity's filter chips)
// does not lose it when storage is blocked.
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useShared } from './boardData';
import { liveCardTest } from './liveunits';
import { needsYouByProject } from './needsYou';
import { readStoredProject, writeStoredProject } from './projectStorage';
import { masterView, type MasterView } from './masterView';
import { projectBlock } from './projectSettings';
import { colourOf, effectiveMasterProject, followedIds, masterSettingOf, selectProject, type NamedProject } from './projects';
import type { MasterSetting, MasterStatus, ProjectDoc } from './types';
import { isDone } from './units';

/** One entry of the switcher's menu. */
export interface ProjectChoice {
  id: string;
  name: string;
  colour: string;
  /** Cards of this project that need you. */
  needsYou: number;
  /** Some device follows it (a project no device follows is dimmed, at the end). */
  followed: boolean;
}

export interface SelectedProject {
  /** The project shown, or null while there is none (no `projects` row yet). */
  id: string | null;
  project: ProjectDoc | null;
  /** The switcher's entries: followed projects by name, then the ones no device follows. */
  choices: ProjectChoice[];
  /** Cards needing you in projects other than the selected one (the button's badge). */
  otherNeedsYou: number;
  /** The project's master (one per project): its device, whether it is stopped, and the status to show. */
  master: MasterView;
  /** Re-read the master's status now (after a request, say). */
  refreshMaster: () => Promise<void>;
  /** The project the old single master (and every briefing run from before `projectId` was stamped) belongs to. */
  legacyMasterProject: string | null;
  /** Any project's master as the settings name it (Settings → Masters). */
  masterOf: (projectId: string) => MasterSetting;
  select: (id: string) => void;
}

const Ctx = createContext<SelectedProject | null>(null);

export function SelectedProjectProvider({ children }: { children: React.ReactNode }) {
  const { config, board, now } = useShared();
  const router = useRouter();
  const pathname = usePathname() ?? '/';
  const params = useSearchParams();
  const urlId = params?.get('project') ?? null;
  const [stored, setStored] = useState<string | null>(null);
  // Read after mount: the server render has no storage, and the first client render must match it.
  useEffect(() => setStored(readStoredProject()), []);

  const { devices, projects, settings, self, workUnits, reminders } = board;
  // What this Mac follows: tracked.json (read per page load) and this device's own record (live).
  const mine = useMemo<NamedProject[]>(() => {
    const names = new Map<string, string>(projects.map((p) => [p.uid, p.name]));
    const ids = new Set<string>(config.tracked.map((t) => t.id));
    const me = devices.find((d) => d.deviceId === self);
    for (const id of Object.keys(me?.projects ?? {})) ids.add(id);
    const tracked = new Map(config.tracked.map((t) => [t.id, t.name]));
    return [...ids].map((id) => ({ id, name: names.get(id) ?? tracked.get(id) ?? id }));
  }, [config.tracked, devices, self, projects]);

  const id = useMemo(
    () => selectProject({ url: urlId, stored, followed: mine, projects }),
    [urlId, stored, mine, projects],
  );

  const choices = useMemo<ProjectChoice[]>(() => {
    const isLive = liveCardTest(devices, !!settings, self);
    const needs = needsYouByProject(
      workUnits.filter((u) => isLive(u) && !isDone(u)),
      reminders,
      now,
    );
    const anyFollowed = followedIds(devices, config.tracked.map((t) => t.id));
    const list = projects.map((p) => ({
      id: p.uid,
      name: p.name,
      colour: colourOf(p),
      needsYou: needs.get(p.uid) ?? 0,
      followed: anyFollowed.has(p.uid),
    }));
    const byName = (a: ProjectChoice, b: ProjectChoice): number => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
    return [...list.filter((c) => c.followed).sort(byName), ...list.filter((c) => !c.followed).sort(byName)];
  }, [devices, settings, self, workUnits, reminders, now, projects, config.tracked]);

  const otherNeedsYou = useMemo(() => choices.filter((c) => c.id !== id).reduce((n, c) => n + c.needsYou, 0), [choices, id]);
  const project = useMemo(() => projects.find((p) => p.uid === id) ?? null, [projects, id]);

  // A store from before data format 4 has one master (masterDeviceId) for one project: the fallback until `masters` is filled in.
  const legacyMasterId = useMemo(
    () =>
      effectiveMasterProject({
        masterProjectId: settings?.masterProjectId,
        rootPath: config.projectRootPath,
        tracked: config.tracked,
        followed: mine,
        projects,
      }),
    [settings?.masterProjectId, config.projectRootPath, config.tracked, mine, projects],
  );
  const masterOf = useCallback((projectId: string): MasterSetting => masterSettingOf(settings, projectId, legacyMasterId), [settings, legacyMasterId]);

  // The selected project's master status, from this board's server (this device's files, or what the master device published).
  const [served, setServed] = useState<{ projectId: string; status: MasterStatus } | null>(null);
  const refreshMaster = useCallback(async (): Promise<void> => {
    if (!id) return;
    try {
      const r = await fetch(`/api/briefing/master?project=${encodeURIComponent(id)}`, { cache: 'no-store' });
      if (r.ok) setServed({ projectId: id, status: (await r.json()) as MasterStatus });
    } catch {
      // board server restarting — keep the last status
    }
  }, [id]);
  useEffect(() => {
    void refreshMaster();
    const t = setInterval(() => void refreshMaster(), 15_000);
    return () => clearInterval(t);
  }, [refreshMaster]);
  const setting = useMemo(() => masterOf(id ?? ''), [masterOf, id]);
  const master = useMemo(
    () =>
      masterView({
        setting,
        projectId: id,
        self,
        devices,
        // Never another project's answer.
        served: served && served.projectId === id ? served.status : null,
        now,
        // The project's own Briefing settings (lib/projectSettings.ts).
        settingsBriefing: settings ? (projectBlock(settings as unknown as Record<string, unknown>, id, 'briefing') ?? null) : null,
      }),
    [setting, id, self, devices, served, now, settings],
  );

  const select = useCallback(
    (next: string): void => {
      setStored(next);
      writeStoredProject(next);
      const q = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search);
      q.set('project', next);
      router.replace(`${pathname}?${q.toString()}`, { scroll: false });
    },
    [router, pathname],
  );

  const value = useMemo<SelectedProject>(
    () => ({ id, project, choices, otherNeedsYou, master, refreshMaster, legacyMasterProject: legacyMasterId, masterOf, select }),
    [id, project, choices, otherNeedsYou, master, refreshMaster, legacyMasterId, masterOf, select],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSelectedProject(): SelectedProject {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSelectedProject outside SelectedProjectProvider');
  return v;
}
