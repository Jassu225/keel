// lib/child-env.ts — what a child of keel-board must not inherit.
//
// The daemon and the board's server load <dataDir>/.env and the Keel store (Keychain
// tokens, ~/.keel/config) into their own process.env (lib/envfile.ts, lib/ksconfig.ts), so
// that they can use them. Every child inherited them too: the device commands that open a
// Claude Code or Codex session, the master, the board's actions. A sandbox hides files, not
// environment variables, so every command that session ran could read the tokens. Keel's
// design is that its CLIs fetch their tokens themselves and an agent never holds one.
//
// The two loaders record each name they set (`noteLoaded`; a name the real environment
// already had is not recorded: the real environment wins and is kept), and every spawn
// passes `childEnv()` as its environment. What a child script needs it loads itself
// (loadDataEnv). The daemon's own process.env is not changed.
//
// web/lib/child-env.ts is the board server's copy (web can't import src/); a test keeps
// the two files identical, so this file imports nothing.

// On globalThis: the board's server (Next) can hold this module more than once (one copy per route
// bundle), and the loaders and the spawn sites must share one record.
const KEY = Symbol.for('keel-board.loadedEnvNames');
const holder = globalThis as unknown as Record<symbol, Set<string> | undefined>;
const loaded: Set<string> = (holder[KEY] ??= new Set<string>());

/** Record that this process put `name` into its own environment (not one it already had). */
export function noteLoaded(name: string): void {
  loaded.add(name);
}

/** The recorded names, sorted (tests and diagnostics: never a value). */
export function loadedNames(): string[] {
  return [...loaded].sort();
}

/** `base` (default: this process's environment) as a new object, without any name recorded by `noteLoaded`. */
export function childEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // `as`: Next's types make NODE_ENV a required key of ProcessEnv, which a copy built key by key cannot show.
  const out = {} as NodeJS.ProcessEnv;
  for (const [k, v] of Object.entries(base)) if (!loaded.has(k)) out[k] = v;
  return out;
}
