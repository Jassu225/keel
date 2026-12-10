// A stand-in Keel CLI for lib/source-guard.spec.ts (the real linear, slack and
// grain CLIs live in their own plugins): it loads the config like they do and
// stops at the source guard for $GUARD_SOURCE. Past the guard it exits 3, or 1
// when the --outside-profile flag was left in its arguments for it to choke on.
import { loadEnv, restoreCallerCwd } from './env.js';
import { guardSource, OUTSIDE_PROFILE_FLAG } from './source-guard.js';

loadEnv();
restoreCallerCwd();
guardSource(process.env.GUARD_SOURCE ?? '');
if (process.argv.includes('--help')) {
  console.log('usage: guard-fixture <args>');
  process.exit(0);
}
if (process.argv.includes(OUTSIDE_PROFILE_FLAG)) {
  console.error(`unknown option '${OUTSIDE_PROFILE_FLAG}'`);
  process.exit(1);
}
process.exit(3);
