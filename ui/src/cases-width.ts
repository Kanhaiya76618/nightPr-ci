/**
 * The width of the Cases column, in CSS pixels. Pure: the separator component and the layout read these and decide
 * nothing on their own. At least 14rem, at most half the window (never below the minimum), 19rem by default.
 */
export const CASES_WIDTH_KEY = "nc-cases-width";
export const CASES_MIN_REM = 14;
export const CASES_DEFAULT_REM = 19;
/** How far one arrow key press moves the separator. */
export const CASES_WIDTH_STEP_PX = 16;

export interface CasesBounds {
  readonly min: number;
  readonly max: number;
  /** The default width, kept within the limits. */
  readonly initial: number;
}

export function casesBounds(windowPx: number, remPx: number): CasesBounds {
  const min = Math.round(CASES_MIN_REM * remPx);
  const max = Math.max(min, Math.floor(windowPx / 2));
  return { min, max, initial: Math.min(max, Math.round(CASES_DEFAULT_REM * remPx)) };
}

export function clampWidth(px: number, b: CasesBounds): number {
  return Math.round(Math.min(b.max, Math.max(b.min, px)));
}

/** A stored width: a plain non-negative number, else the default. Clamped to the window it is read in. */
export function readWidth(raw: string | null, b: CasesBounds): number {
  const text = raw?.trim() ?? "";
  const n = /^\d{1,6}(\.\d+)?$/.test(text) ? Number(text) : Number.NaN;
  return Number.isFinite(n) ? clampWidth(n, b) : b.initial;
}

/** The width while dragging: the width at the start plus how far the pointer moved. */
export function dragWidth(start: { readonly width: number; readonly x: number }, x: number, b: CasesBounds): number {
  return clampWidth(start.width + (x - start.x), b);
}

/** The width a key gives, or undefined for a key the separator does not use. */
export function keyWidth(key: string, width: number, b: CasesBounds): number | undefined {
  switch (key) {
    case "ArrowLeft":
      return clampWidth(width - CASES_WIDTH_STEP_PX, b);
    case "ArrowRight":
      return clampWidth(width + CASES_WIDTH_STEP_PX, b);
    case "Home":
      return b.min;
    case "End":
      return b.max;
    case "Enter":
      return b.initial;
    default:
      return undefined;
  }
}
