'use client';
// components/ui/ModalDialog.tsx — the board's confirm dialogs (Remove, Restore) on
// UI SDK's Dialog (@ui-sdk/react, docs in node_modules/@ui-sdk/react/docs).
//
// It renders in the browser's top layer, so it sits above the card details
// drawer (also top layer) and works from inside it; the drawer's inert page
// would make a dialog portalled to <body> unclickable. The dialog brings the
// backdrop, focus kept inside, the page's scroll locked, Escape and an outside
// press (each calls onCancel), and focus back to what opened it.
//
// Mounted open (the callers mount it only while confirming), so it skips its
// entrance; and it unmounts as it closes, before the dialog can hand focus back,
// so it does that itself: to what had focus when it opened (the button that
// opened it), when focus is left on nothing. Clicks stop here: the dialog renders in place, so a click inside
// would otherwise bubble to the card around the button that opened it.
import { useEffect, useState } from 'react';
import { Dialog, DialogBackdrop, DialogContent, DialogTitle } from '@ui-sdk/react/dialog';

export function ModalDialog({
  title,
  onCancel,
  children,
}: {
  title: React.ReactNode;
  onCancel: () => void;
  children: React.ReactNode;
}) {
  // Read during the first render: before the dialog's own effects move focus into it.
  const [opener] = useState(() => (typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)));
  useEffect(
    () => () => {
      requestAnimationFrame(() => {
        const lost = !document.activeElement || document.activeElement === document.body;
        if (lost && opener?.isConnected) opener.focus();
      });
    },
    [opener],
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogBackdrop className="bg-black/60" onClick={(e) => e.stopPropagation()} />
      <DialogContent
        className="fixed left-1/2 top-24 m-0 w-[min(32rem,calc(100%-2rem))] -translate-x-1/2 rounded-lg border border-slate-700 bg-slate-900 p-5 text-left text-sm text-slate-200 shadow-xl outline-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <DialogTitle className="mb-2 text-sm font-semibold text-slate-100">{title}</DialogTitle>
        {children}
      </DialogContent>
    </Dialog>
  );
}
