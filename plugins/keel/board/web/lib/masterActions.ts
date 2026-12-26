// lib/masterActions.ts — the board's writes to a project's master setting
// (Settings → Masters and the Desk master card): POST /api/settings with a
// master action, which writes meta/settings.masters[projectId] (lib/devicesdb.ts).
// The live subscription brings the new value back; nothing is returned.

async function post(body: Record<string, unknown>): Promise<void> {
  const r = await fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const d: { error?: string } = await r.json().catch(() => ({}));
    throw new Error(d.error ?? `save failed (${r.status})`);
  }
}

/** The device that runs the project's master; null = the project has none. */
export const setMasterDevice = (projectId: string, deviceId: string | null): Promise<void> =>
  post({ action: 'masterDevice', projectId, deviceId });

/** The app the project's master runs in, from its next start on. */
export const setMasterApp = (projectId: string, app: string): Promise<void> => post({ action: 'masterApp', projectId, app });

/** Stop the project's master (no restarts, no scheduled runs), or start it again. */
export const setMasterStopped = (projectId: string, stopped: boolean): Promise<void> =>
  post({ action: 'masterStop', projectId, stopped });
