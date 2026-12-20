import { STATUS_META, toStatus } from "./stage-cell.js";

/** Status chip: colour plus an icon and a text label, never colour alone. */
export function Status({ status }: { readonly status: string }) {
  const s = toStatus(status);
  return (
    <span className={`chip chip-${s}`}>
      <span aria-hidden="true">{STATUS_META[s].icon}</span> {STATUS_META[s].label}
    </span>
  );
}
