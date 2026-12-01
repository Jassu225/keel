// scripts/one-off/notes-to-desk.ts — ONE-TIME: move the old Notes onto Desk
// (docs/desk-plan.md item 15), and give the Briefing items that have no
// `projectId` the project named by --project.
//
//   cd plugins/keel-board/src && node --import tsx ../scripts/one-off/notes-to-desk.ts --project <project id> --dry-run
//   cd plugins/keel-board/src && node --import tsx ../scripts/one-off/notes-to-desk.ts --project <project id>
//
// Options:
//   --project <id>     the project everything goes to (a `projects` row; required)
//   --dry-run          list what it would change, write nothing
//   --data-dir <dir>   the keel-board data dir (default: as `keel-board` picks it)
//
// Run it once, from your own terminal outside Claude's sandbox, after every Mac
// runs keel-board 0.14.0. What it does (lib/briefing/notes-to-desk.ts):
//   - Slack notes (not personal, not in Trash) → Slack items, one card per thread;
//   - plain notes (not personal, not in Trash) → typed items; no due time = fyi;
//   - archived notes → archived items (resolution done);
//   - personal notes, notes in Trash and `linear` notes stay where they are;
//   - Briefing items without a `projectId` get --project.
// It only adds: an item whose id the store has is left as it is, and a
// reminders row is never edited or deleted, so a second run does nothing new.
// Exit: 0 done (or dry run), 1 refused, 2 error.

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const has = (name: string): boolean => process.argv.includes(name);

async function main(): Promise<number> {
  const project = arg('--project');
  if (!project) {
    console.error('usage: notes-to-desk.ts --project <project id> [--dry-run] [--data-dir D]');
    return 2;
  }
  const { pickDataDir } = await import('../../src/lib/pick-datadir.js');
  const picked = pickDataDir({ flag: arg('--data-dir') });
  if (picked.ambiguous) console.error(`several keel-board projects are configured: using ${picked.dir}. Pass --data-dir <dir> to choose.`);
  process.env.KEEL_BOARD_DATA = picked.dir;
  const { loadConfig } = await import('../../src/lib/config.js');
  const { createProvider } = await import('../../src/lib/db/index.js');
  const { MAX_CHUNK } = await import('../../src/lib/device-backfill.js');
  const { PROJECTS } = await import('../../src/lib/db/devicestore.js');
  const { notesToDesk, untagged } = await import('../../src/lib/briefing/notes-to-desk.js');

  // A sandboxed shell (a Claude session, its `!` commands) can't read .env files
  // and would quietly fall back to PocketBase: say so instead.
  const envPath = `${picked.dir}/.env`;
  try {
    (await import('node:fs')).readFileSync(envPath);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      console.error(`refused: can't read ${envPath} (${code}). Run this in your own terminal, outside Claude's sandbox.`);
      return 1;
    }
  }
  const cfg = loadConfig();
  if (cfg.dbProvider !== 'firestore') {
    console.error(`the store is ${cfg.dbProvider}: this script is for the shared Firestore store`);
    return 1;
  }
  const provider = createProvider(cfg);
  const db = provider.docDb?.();
  if (!db) throw new Error('this store has no path-level access');

  // A project is a row with uid, name and colour (the legacy pre-devices doc is none).
  const known = new Set(
    (await db.list(PROJECTS, ['uid', 'name', 'colour']))
      .filter((r) => r.data.uid === r.id && typeof r.data.name === 'string' && r.data.name && typeof r.data.colour === 'string' && r.data.colour)
      .map((r) => r.id),
  );
  if (!known.has(project)) {
    console.error(`refused: ${project} is not a project of the store (known: ${[...known].sort().join(', ') || 'none'})`);
    return 1;
  }

  const reminders = (await db.list('reminders')).map((r) => ({ ...r.data, uid: String(r.data.uid ?? r.id) }) as unknown as import('../../src/lib/db/types.js').ReminderDoc);
  const items = await db.list('briefingItems', ['projectId', 'title', 'groupKey', 'evidence', 'status']);
  const plan = notesToDesk({ reminders, existingItems: items.map((i) => ({ uid: i.id, groupKey: i.data.groupKey as string | undefined, evidence: Array.isArray(i.data.evidence) ? (i.data.evidence as never) : [], status: i.data.status as string | undefined })), now: new Date(), projectId: project });
  const toTag = untagged(items);

  const oneLine = (s: string) => s.replace(/\s+/g, ' ').slice(0, 60);
  for (const it of plan.create) {
    const kind = it.source ? 'slack' : 'typed';
    console.log(`  + ${it.uid}  ${kind} ${it.kind}${it.status === 'archived' ? ' [archived]' : ''}${it.evidence.length ? ` (+${it.evidence.length} evidence)` : ''}  ${oneLine(it.title)}`);
  }
  for (const s of plan.skipped) if (s.reason !== 'exists') console.log(`  - note ${s.uid}: ${s.reason}`);
  for (const id of toTag) console.log(`  ~ ${id}: projectId → ${project}`);
  const notes = reminders.filter((r) => r.kind === 'note').length;
  const kept = plan.skipped.filter((s) => s.reason === 'exists').length;
  console.log(`${notes} note(s): ${plan.create.length} to add, ${kept} already on Desk, ${plan.skipped.length - kept} not moved; ${toTag.length} item(s) without a project`);
  for (const e of plan.evidenceOps) console.log(`  + ${e.uid}: evidence now ${e.evidence.length} line(s)`);
  if (has('--dry-run') || (plan.create.length === 0 && toTag.length === 0 && plan.evidenceOps.length === 0)) {
    console.log(has('--dry-run') ? 'dry run: nothing written' : 'nothing to do');
    return 0;
  }

  const ops = [
    ...plan.create.map((it) => ({ op: 'set' as const, path: `briefingItems/${it.uid}`, data: JSON.parse(JSON.stringify(it)) as Record<string, unknown> })),
    ...plan.evidenceOps.map((e) => ({ op: 'merge' as const, path: `briefingItems/${e.uid}`, data: { evidence: e.evidence } as Record<string, unknown>, replace: ['evidence'] })),
    ...toTag.map((id) => ({ op: 'merge' as const, path: `briefingItems/${id}`, data: { projectId: project } })),
  ];
  for (let i = 0; i < ops.length; i += MAX_CHUNK) await db.write(ops.slice(i, i + MAX_CHUNK));
  const pending = provider.outbox?.().pending() ?? 0;
  console.log(`done: ${plan.create.length} item(s) added, ${toTag.length} tagged with ${project}${pending ? ` (${pending} write(s) wait in the offline outbox)` : ''}`);
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(`notes-to-desk: ${(e as Error).message}`);
    process.exit(2);
  });
