import { workflowVersion } from '@/lib/phasemodel';
import type { WorkUnitDoc } from '@/lib/types';

/** V1 or V2: the workflow version the card's ticket or unit is in; nothing for a card without a state.yaml. */
export function VersionLabel({ unit }: { unit: WorkUnitDoc }) {
  const version = workflowVersion(unit.state);
  if (version === null) return null;
  return (
    <span className="rounded-sm bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium text-slate-400" title={`Workflow version ${version}`}>
      V{version}
    </span>
  );
}
