'use client';
// Briefing and Daily log belong to the master project (one master session per
// board; it reads that project's Slack). On any other project the page shows
// this notice instead of its content, with a button to switch to the master's
// project. The master's controls (Brief me, Restart master) live on the
// Briefing page, so they are not shown there either.
import { AppHeader } from '../AppHeader';
import { useSelectedProject } from '@/lib/selectedProject';

export function MasterProjectNotice({ page }: { page: 'Briefing' | 'Daily log' }) {
  const { masterId, masterName, select } = useSelectedProject();
  const name = masterName ?? 'the master project';
  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <AppHeader />
      <main className="mx-auto max-w-2xl px-6 py-16">
        <div className="rounded-[10px] border border-slate-800 bg-slate-900 p-6">
          <h1 className="m-0 text-lg font-semibold text-slate-100">
            {page} belongs to {name}
          </h1>
          <p className="mt-2 text-sm text-slate-400">
            There is one master session per board, and it reads {name}&apos;s Slack: the {page} is its. Switch to that
            project to see it.
          </p>
          {masterId && (
            <button
              type="button"
              onClick={() => select(masterId)}
              className="mt-4 rounded-md border border-indigo-700 bg-indigo-950 px-3 py-1.5 text-sm text-indigo-200 hover:bg-indigo-900"
            >
              Switch to {name}
            </button>
          )}
        </div>
      </main>
    </div>
  );
}
