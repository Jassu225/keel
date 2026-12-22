// master-pid.mjs <session.json> — the pid of the master that file records, while it runs
// (lib/master-live.mjs), else nothing. For the shell launchers; always exits 0.
import { readFileSync } from 'node:fs';
import { masterProcess } from './lib/master-live.mjs';

try {
  const live = masterProcess(JSON.parse(readFileSync(process.argv[2] ?? '', 'utf8')));
  if (live) console.log(live.pid);
} catch {
  // no record, or not one
}
