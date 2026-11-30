// test/register.mjs — lets `node --test` run the board's TypeScript without a
// bundler: `@/…` is the board's root (as tsconfig's paths), and an import
// without an extension (`./peers`), or with `.js` where only a `.ts` file is
// there (the daemon's own imports, for the format cross-checks), finds the
// `.ts` file. Node itself strips the types (--experimental-transform-types).
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function find(base) {
  if (/\.[cm]?[jt]sx?$/.test(base) && existsSync(base)) return base;
  const noJs = base.replace(/\.js$/, '');
  for (const cand of [`${noJs}.ts`, `${noJs}.tsx`, join(noJs, 'index.ts')]) if (existsSync(cand)) return cand;
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    let base = null;
    if (specifier.startsWith('@/')) base = join(root, specifier.slice(2));
    else if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
      base = resolve(dirname(fileURLToPath(context.parentURL)), specifier);
    }
    const hit = base && find(base);
    if (hit) return nextResolve(pathToFileURL(hit).href, context);
    try {
      return nextResolve(specifier, context);
    } catch (e) {
      // A package's subpath without its extension (`next/server`), as a bundler takes it.
      if (e?.code === 'ERR_MODULE_NOT_FOUND' && !base && !/\.[cm]?js$/.test(specifier)) return nextResolve(`${specifier}.js`, context);
      throw e;
    }
  },
});
