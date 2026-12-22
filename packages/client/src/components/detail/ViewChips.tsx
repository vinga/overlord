import { useMemo } from 'react';
import { bashCommand, viewSetsInCommand, type ViewRef } from '../../lib/viewChips';

/** Chips under the tool rows that pushed views (`ovr view set`): a click shows
 *  the view in the right column, and brings it back if it was closed. The
 *  click is handled where `data-view-go` is (DetailPanel, phone feed). */
export function ViewChips({ tools }: { tools: ReadonlyArray<{ toolName?: string; inputJson?: string }> }) {
  const refs = useMemo(() => {
    const out: ViewRef[] = [];
    for (const t of tools) {
      for (const r of viewSetsInCommand(bashCommand(t))) {
        const at = out.findIndex(o => o.id === r.id);
        if (at >= 0) out[at] = r; else out.push(r);
      }
    }
    return out;
  }, [tools]);
  if (!refs.length) return null;
  return (
    <div className="viewChips">
      {refs.map(r => (
        <button key={r.id} type="button" className="viewChip" data-view-go={r.id} data-view-chip=""
          title="Show this view in the panel (its latest version); brings it back if it was closed">
          <span className="viewStubArrow" aria-hidden="true">→</span>
          <span className="viewChipTitle">{r.title ?? r.id}</span>
          <span className="viewChipGo">show</span>
        </button>
      ))}
    </div>
  );
}
