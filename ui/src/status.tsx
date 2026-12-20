import { STATUS_META, toStatus } from "./stage-cell.js";

/** Status pill: colour plus an icon and a label, never colour alone. */
export function Status({ status }: { readonly status: string }) {
  const s = toStatus(status);
  return (
    <span className={`status status-${s}`}>
      <span aria-hidden="true">{STATUS_META[s].icon}</span> {STATUS_META[s].label}
    </span>
  );
}

/** A status dot for dense tables; the label stays readable for screen readers and on hover. */
export function StatusDot({ status }: { readonly status: string }) {
  const s = toStatus(status);
  return (
    <span className={`dot dot-${s}`} title={STATUS_META[s].label}>
      <span aria-hidden="true">{STATUS_META[s].icon}</span>
      <span className="sr-only">{STATUS_META[s].label}</span>
    </span>
  );
}
