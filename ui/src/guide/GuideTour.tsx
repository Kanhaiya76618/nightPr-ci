import { useEffect, useReducer, useRef } from "react";
import { GlimFigure } from "./Glim.js";
import { TOUR_SEEN_KEY, TOUR_STOPS, initialTour, tourReducer } from "./tour.js";

const HIGHLIGHT = "tour-highlight";

/**
 * The five-stop first-visit tour, said by Glim in its own speech bubble. Each stop highlights its element; Next,
 * Skip and Esc always work. Closing it, however, marks it seen in this browser.
 */
export function Tour() {
  const [state, dispatch] = useReducer(tourReducer, localStorage.getItem(TOUR_SEEN_KEY) === "1", initialTour);
  const next = useRef<HTMLButtonElement>(null);
  const stop = TOUR_STOPS[state.index];

  useEffect(() => {
    if (!state.open) {
      localStorage.setItem(TOUR_SEEN_KEY, "1");
      return undefined;
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        dispatch("escape");
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [state.open]);

  useEffect(() => {
    if (!state.open || stop === undefined) {
      return undefined;
    }
    next.current?.focus();
    const el = document.querySelector(stop.target);
    el?.classList.add(HIGHLIGHT);
    el?.scrollIntoView({ block: "nearest" });
    return () => el?.classList.remove(HIGHLIGHT);
  }, [state.open, stop]);

  if (!state.open || stop === undefined) {
    return null;
  }
  const last = state.index === TOUR_STOPS.length - 1;
  return (
    <div className="tour" role="dialog" aria-modal="false" aria-label={`Tour, stop ${state.index + 1} of ${TOUR_STOPS.length}`}>
      <GlimFigure action="stand" />
      <div className="speech speech-tour">
        <p><small className="num">{state.index + 1} / {TOUR_STOPS.length}</small> {stop.text}</p>
        <button type="button" className="btn" ref={next} onClick={() => dispatch("next")}>{last ? "Done" : "Next"}</button>{" "}
        <button type="button" className="btn btn-quiet" onClick={() => dispatch("skip")}>Skip</button>
      </div>
    </div>
  );
}
