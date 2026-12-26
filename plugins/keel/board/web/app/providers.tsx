'use client';
// app/providers.tsx — client-side context shared by every page. The root layout
// renders it, so what it holds survives a move between pages: the action
// streams and their panels (a backup started on the board keeps streaming on
// /activity), the one live store subscription (board + briefing + activity + master)
// that the shared header and the pages read, and the selected project
// (lib/selectedProject.tsx: `?project=`, else the browser's last choice).
import { Suspense } from 'react';
import { StreamPanelProvider } from '@/components/StreamPanel';
import { BoardDataProvider } from '@/lib/boardData';
import { SelectedProjectProvider } from '@/lib/selectedProject';
import type { BoardConfig } from '@/lib/types';

export function Providers({ config, children }: { config: BoardConfig; children: React.ReactNode }) {
  return (
    <StreamPanelProvider>
      <BoardDataProvider config={config}>
        {/* useSearchParams (the selected project) needs a Suspense boundary above it. */}
        <Suspense fallback={null}>
          <SelectedProjectProvider>{children}</SelectedProjectProvider>
        </Suspense>
      </BoardDataProvider>
    </StreamPanelProvider>
  );
}
