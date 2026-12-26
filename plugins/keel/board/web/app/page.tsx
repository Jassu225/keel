// Server component: resolves board config at request time (lib/boardConfig.ts)
// and hands it to the client board. The root layout resolves the same config
// for the shared header's data provider. The project shown is chosen on the
// client (lib/selectedProject.tsx); with none yet the board says so itself.
import { Board } from '@/components/Board';
import { loadBoardConfig } from '@/lib/boardConfig';

export const dynamic = 'force-dynamic';

export default function Page() {
  return <Board config={loadBoardConfig()} />;
}
