'use client';
// The project switcher in the header, where the project's folder name was: a
// button with the selected project's colour dot, its name and a ▾; its menu
// lists every project in the store (colour dot, name, how many of its cards
// need you), the ones no Mac follows any more dimmed at the end. A small badge
// on the button counts what needs you in the projects you are not looking at.
// With one project it is a plain label, as before.
import { useEffect, useRef, useState } from 'react';
import { colourOf } from '@/lib/projects';
import { useSelectedProject } from '@/lib/selectedProject';

function Dot({ colour }: { colour: string }) {
  return <span className="inline-block h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: colour }} aria-hidden="true" />;
}

function Count({ n, className = '' }: { n: number; className?: string }) {
  if (n <= 0) return null;
  return (
    <span className={`rounded-full bg-red-900/80 px-1.5 text-[10px] font-bold leading-4 text-red-100 ${className}`}>{n}</span>
  );
}

export function ProjectSwitcher() {
  const { id, project, choices, otherNeedsYou, select } = useSelectedProject();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const current = choices.find((c) => c.id === id);
  const name = project?.name ?? current?.name ?? id;
  if (!id || !name) return null;
  const colour = colourOf(project);

  // One project: a plain label.
  if (choices.length <= 1) {
    return (
      <span className="flex items-center gap-1.5 font-mono text-xs text-slate-400" title={`Project: ${name}`}>
        <Dot colour={colour} />
        {name}
      </span>
    );
  }

  return (
    <div ref={box} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={
          otherNeedsYou > 0
            ? `Project: ${name} — ${otherNeedsYou} card${otherNeedsYou === 1 ? '' : 's'} in other projects need you`
            : `Project: ${name} — switch project`
        }
        className="flex items-center gap-1.5 rounded-md border border-slate-700 px-2 py-0.5 font-mono text-xs text-slate-300 hover:bg-slate-800"
      >
        <Dot colour={colour} />
        <span className="max-w-[12rem] truncate">{name}</span>
        <span className="text-[9px] text-slate-500" aria-hidden="true">
          ▾
        </span>
        <Count n={otherNeedsYou} />
      </button>
      {open && (
        <ul
          role="listbox"
          aria-label="Projects"
          className="absolute left-0 top-full z-30 mt-1 min-w-[14rem] max-w-[22rem] rounded-md border border-slate-700 bg-slate-900 py-1 shadow-xl"
        >
          {choices.map((c) => (
            <li key={c.id} role="option" aria-selected={c.id === id}>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  if (c.id !== id) select(c.id);
                }}
                title={c.followed ? undefined : 'No Mac follows this project any more: its cards stay in the store'}
                className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-slate-800 ${
                  c.id === id ? 'bg-slate-800/70 text-slate-100' : 'text-slate-300'
                } ${c.followed ? '' : 'opacity-50'}`}
              >
                <Dot colour={c.colour} />
                <span className="min-w-0 flex-1 truncate font-mono">{c.name}</span>
                {c.id === id && <span className="text-[10px] text-slate-500">showing</span>}
                <Count n={c.needsYou} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
