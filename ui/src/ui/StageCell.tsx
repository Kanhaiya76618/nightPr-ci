import { stageCell } from "../stage-cell.js";

export function StageCellView({ stage, status, durationMs }: { readonly stage: string; readonly status: string; readonly durationMs?: number }) {
  const c = stageCell(stage, status, durationMs);
  return (
    <td className={c.pulse ? `${c.className} pulse` : c.className} title={c.title}>
      <span aria-hidden="true" className="cell-icon">{c.icon}</span>
      <span className="cell-label">{c.label}</span>
      <span className="cell-time">{c.duration}</span>
    </td>
  );
}
