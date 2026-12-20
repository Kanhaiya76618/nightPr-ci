/**
 * Status vocabulary for every pill, dot and Stage View cell. Each status has its own colour (CSS class), icon and
 * text label, so no state is told by colour alone.
 */
export type StageStatus = "done" | "running" | "needs_person" | "failed" | "skipped" | "pending";

export interface StatusMeta {
  readonly icon: string;
  readonly label: string;
  /** The longer wording the run timeline's legend uses. */
  readonly legend: string;
}

export const STATUS_META: Readonly<Record<StageStatus, StatusMeta>> = {
  done: { icon: "✓", label: "Done", legend: "Done" },
  running: { icon: "●", label: "Working now", legend: "Working now" },
  needs_person: { icon: "!", label: "Needs you", legend: "Needs you" },
  failed: { icon: "✕", label: "Stopped or failed", legend: "Stopped or failed" },
  skipped: { icon: "–", label: "Not needed", legend: "Not needed for this case" },
  pending: { icon: "○", label: "Not run yet", legend: "Not run yet" },
};

/** The legend under the run timeline (not run yet is shown dimmed, not listed). */
export const LEGEND_ORDER: readonly StageStatus[] = ["done", "running", "needs_person", "failed", "skipped"];

/** A status from the read model; anything unknown counts as not run (never as success). */
export function toStatus(status: string): StageStatus {
  return Object.hasOwn(STATUS_META, status) ? (status as StageStatus) : "pending";
}

export const titleCase = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;

/** `450ms`, `9.5s`, `12s`, `1m 05s`, `1h 02m`; `—` when unknown. */
export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return "—";
  }
  if (ms < 1_000) {
    return `${Math.round(ms)}ms`;
  }
  if (ms < 10_000) {
    return `${(Math.floor(ms / 100) / 10).toString()}s`;
  }
  const s = Math.floor(ms / 1_000);
  if (s < 60) {
    return `${s}s`;
  }
  const m = Math.floor(s / 60);
  if (m < 60) {
    return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  }
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export interface StageCell extends StatusMeta {
  readonly status: StageStatus;
  readonly className: string;
  readonly duration: string;
  readonly pulse: boolean;
  readonly title: string;
}

/** One Stage View cell: colour class, icon, label and duration; a running cell pulses. */
export function stageCell(stage: string, status: string, durationMs?: number): StageCell {
  const s = toStatus(status);
  const meta = STATUS_META[s];
  const duration = formatDuration(durationMs);
  return {
    status: s,
    className: `cell cell-${s}`,
    icon: meta.icon,
    label: meta.label,
    legend: meta.legend,
    duration,
    pulse: s === "running",
    title: `${titleCase(stage)}: ${meta.label}${duration === "—" ? "" : `, ${duration}`}`,
  };
}
