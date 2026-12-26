// /desk — what needs you, per project: Slack asks the master found and items
// you typed, escalating to their due time. Data comes from the layout's shared
// subscription (lib/boardData.tsx). /briefing, /daily and /notes redirect here
// (next.config.js).
import { DeskPage } from '@/components/briefing/DeskPage';

export const dynamic = 'force-dynamic';

export default function Page() {
  return <DeskPage />;
}
