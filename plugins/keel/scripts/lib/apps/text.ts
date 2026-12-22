/** The wording the adapters and plugin-sync.ts share. */
import type { SpawnSyncReturns } from 'child_process';
import { homedir } from 'os';

export const tail = (r: SpawnSyncReturns<string>) =>
  (r.error ? String(r.error.message) : `${r.stderr || ''}\n${r.stdout || ''}`).trim().split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300);
export const describe = (set: Record<string, boolean>) =>
  Object.entries(set)
    .map(([k, v]) => `${k} ${v ? 'on' : 'off'}`)
    .join(', ');
export const tilde = (p: string) => {
  const home = process.env.HOME || homedir();
  return p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
};
