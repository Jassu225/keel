// components/TakeoverLine.tsx — the one line the person-level pages (Notes,
// Briefing) show while this Mac, the new master device, takes the notes and
// Briefing over from the old one (src/lib/master-takeover.ts). Their changes
// are refused meanwhile with the same sentence.
export function TakeoverLine({ text }: { text: string }): React.JSX.Element {
  return (
    <div role="status" className="mb-4 rounded-md border border-amber-700/50 bg-amber-950/40 px-4 py-2 text-sm text-amber-200">
      {text}
    </div>
  );
}
