/**
 * Status vocabulary for every pill, dot and Stage View cell. Each status has its own colour (CSS class), icon and
 * text label, so no state is told by colour alone.
 */
/** How a case can end without a fix while needing nobody: each says so in its own neutral words, never Passed. */
export const ENDED_WITHOUT_FIX = ["not_reproduced", "nothing_to_fix", "no_leads", "reviewed", "report_only"] as const;
export type EndedStatus = (typeof ENDED_WITHOUT_FIX)[number];
export const isEndedWithoutFix = (status: string): boolean => (ENDED_WITHOUT_FIX as readonly string[]).includes(status);

export type StageStatus = "done" | "running" | "needs_person" | "failed" | "skipped" | "pending" | "cancelled" | EndedStatus;

export interface StatusMeta {
  readonly icon: string;
  /** One word, as a CI tool says it. */
  readonly label: string;
}

export const STATUS_META: Readonly<Record<StageStatus, StatusMeta>> = {
  done: { icon: "✓", label: "Passed" },
  running: { icon: "●", label: "Running" },
  needs_person: { icon: "!", label: "Needs you" },
  failed: { icon: "✕", label: "Failed" },
  skipped: { icon: "–", label: "Skipped" },
  pending: { icon: "○", label: "Waiting" },
  cancelled: { icon: "⊘", label: "Cancelled" },
  not_reproduced: { icon: "↻", label: "Not reproduced" },
  nothing_to_fix: { icon: "∅", label: "Nothing to fix" },
  no_leads: { icon: "◌", label: "Nothing to hunt" },
  reviewed: { icon: "✎", label: "Reviewed" },
  report_only: { icon: "≡", label: "Report only" },
};

/** A status from the read model; anything unknown counts as not run (never as success). */
export function toStatus(status: string): StageStatus {
  return Object.hasOwn(STATUS_META, status) ? (status as StageStatus) : "pending";
}

/** Case statuses after which no stage starts again by itself. */
const isOver = (status: string): boolean => status === "done" || status === "failed" || isEndedWithoutFix(status);

/** The stages of a case as the page shows them: once the case is over, a stage that never ran was skipped, not waiting. */
export function settledStages<T extends { readonly status: string }>(stages: readonly T[], caseStatus: string): readonly T[] {
  return isOver(caseStatus) ? stages.map((s) => (toStatus(s.status) === "pending" ? { ...s, status: "skipped" } : s)) : stages;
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
    duration,
    pulse: s === "running",
    title: `${titleCase(stage)}: ${meta.label}${duration === "—" ? "" : `, ${duration}`}`,
  };
}
