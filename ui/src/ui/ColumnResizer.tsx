import { useEffect, useRef, useState, type CSSProperties } from "react";
import { casesBounds, CASES_WIDTH_KEY, clampWidth, dragWidth, keyWidth, readWidth, type CasesBounds } from "../cases-width.js";

export interface ColumnResizerProps {
  readonly width: number;
  readonly bounds: CasesBounds;
  /** While it moves. */
  readonly onWidth: (px: number) => void;
  /** A move is over (pointer up, a key, a double-click): the width to keep. */
  readonly onDone: (px: number) => void;
  readonly onDragging?: (dragging: boolean) => void;
}

/** The line between the Cases column and the page: drag it with a mouse or a finger, or move it with the keyboard. */
export function ColumnResizer({ width, bounds, onWidth, onDone, onDragging }: ColumnResizerProps) {
  const start = useRef<{ width: number; x: number } | undefined>(undefined);
  const [dragging, setDragging] = useState(false);
  const drag = (on: boolean): void => {
    setDragging(on);
    onDragging?.(on);
  };
  const end = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (start.current === undefined) {
      return;
    }
    const px = dragWidth(start.current, e.clientX, bounds);
    start.current = undefined;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    drag(false);
    onDone(px);
  };
  return (
    <div
      className="col-resizer" role="separator" aria-orientation="vertical" aria-label="Resize the Cases column"
      aria-valuenow={width} aria-valuemin={bounds.min} aria-valuemax={bounds.max} tabIndex={0} data-dragging={dragging ? "true" : undefined}
      onPointerDown={(e) => {
        if (e.button !== 0) {
          return;
        }
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = { width, x: e.clientX };
        drag(true);
      }}
      onPointerMove={(e) => {
        if (start.current !== undefined) {
          onWidth(dragWidth(start.current, e.clientX, bounds));
        }
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => onDone(bounds.initial)}
      onKeyDown={(e) => {
        const px = keyWidth(e.key, width, bounds);
        if (px !== undefined) {
          e.preventDefault();
          onDone(px);
        }
      }}
    />
  );
}

function stored(): string | null {
  try {
    return localStorage.getItem(CASES_WIDTH_KEY);
  } catch {
    return null;
  }
}

function boundsNow(): CasesBounds {
  const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  return casesBounds(window.innerWidth, rem);
}

/** The Cases column's width: remembered in this browser, and clamped again when the window changes size. */
export function useCasesWidth(): {
  readonly width: number;
  readonly bounds: CasesBounds;
  readonly resizing: boolean;
  readonly style: CSSProperties;
  readonly props: ColumnResizerProps;
} {
  const [bounds, setBounds] = useState(boundsNow);
  const [width, setWidth] = useState(() => readWidth(stored(), bounds));
  const [resizing, setResizing] = useState(false);
  useEffect(() => {
    const on = (): void => {
      const b = boundsNow();
      setBounds(b);
      setWidth((w) => clampWidth(w, b));
    };
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const keep = (px: number): void => {
    setWidth(px);
    try {
      localStorage.setItem(CASES_WIDTH_KEY, String(px));
    } catch {
      // Storage full or blocked: the width still applies to this page.
    }
  };
  return {
    width, bounds, resizing,
    style: { "--cases-w": `${width}px` } as CSSProperties,
    props: { width, bounds, onWidth: setWidth, onDone: keep, onDragging: setResizing },
  };
}
