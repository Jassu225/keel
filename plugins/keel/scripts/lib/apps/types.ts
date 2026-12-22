/**
 * What `keel setup sync` asks of an app (docs/app-neutral-setup-plan.md, "Step 7"): one adapter per app, with only
 * the verbs sync calls. `install`, `marketplace` and `switch` run one planned action and return the line that says
 * what was done, or throw why not.
 */
import type { Action } from '../plugin-sync-plan.js';

export type AppName = Action['app'];
export type ActionOf<A extends AppName, K extends Action['kind']> = Extract<Action, { app: A; kind: K }>;

export interface AppAdapter<A extends AppName, State> {
  /** The app's command is on this Mac. */
  present(): boolean;
  /** What the app has here (installs, switches) for these folders; null when there is nothing to do in it. */
  loaded(folders: string[]): State | null;
  /** Add a marketplace the app doesn't know (an app that fetches its own needs none). */
  marketplace?(action: ActionOf<A, 'marketplace'>): string;
  install(action: ActionOf<A, 'install'>): string;
  switch(action: ActionOf<A, 'switch'>): string;
}
