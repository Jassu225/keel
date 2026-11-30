// lib/projectStorage.ts — the browser's last chosen project (localStorage
// `ksflow.project`). Every access is in try/catch: in a private window, with
// blocked site data, in a preview or while a thumbnail is taken, even reading
// `window.localStorage` can throw. The page renders correctly without it.

export const PROJECT_STORAGE_KEY = 'ksflow.project';

type Store = Pick<Storage, 'getItem' | 'setItem'>;

const browserStore = (): Store | null => window.localStorage;

/** The stored project id, or null when there is none or storage cannot be used. */
export function readStoredProject(store: () => Store | null = browserStore): string | null {
  try {
    return store()?.getItem(PROJECT_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

/** Remember the choice; false when storage cannot be used (the address and the in-memory choice still carry it). */
export function writeStoredProject(id: string, store: () => Store | null = browserStore): boolean {
  try {
    const s = store();
    if (!s) return false;
    s.setItem(PROJECT_STORAGE_KEY, id);
    return true;
  } catch {
    return false;
  }
}
