// LayerBadge — which layer a setting lives in (docs/project-layers.md): the profile (shared by every
// Mac, newest edit wins), the store (the shared settings: master, backup, Reminders, Briefing) or this
// device (this Mac's own values: its folders, overrides, worktree removal command). Shown beside each
// setting's name on Settings, so it is clear what an edit changes and for whom.
import type { Layer } from '@/lib/profileModel';

const STYLE: Record<Layer, { cls: string; title: string }> = {
  profile: {
    cls: 'border-indigo-800 bg-indigo-950 text-indigo-300',
    title: 'Profile: the project’s setup, the same on every Mac (the newest edit wins)',
  },
  store: {
    cls: 'border-sky-800 bg-sky-950 text-sky-300',
    title: 'Store: a shared setting, the same on every Mac',
  },
  device: {
    cls: 'border-amber-800 bg-amber-950 text-amber-300',
    title: 'Device: this Mac’s own value; it never leaves this Mac',
  },
};

export function LayerBadge({ layer, className = '' }: { layer: Layer; className?: string }) {
  const s = STYLE[layer];
  return (
    <span
      title={s.title}
      className={`inline-block shrink-0 rounded-sm border px-1.5 py-px align-middle text-[10px] font-medium uppercase tracking-wide ${s.cls} ${className}`}
    >
      {layer}
    </span>
  );
}
