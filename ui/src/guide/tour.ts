/**
 * The first-visit tour (docs/architecture.md §20.4): five stops, each highlighting its element with one fixed
 * sentence of product copy (not a crew claim). Skip and Esc always close it; the seen flag is kept per browser.
 */
export interface TourStop {
  readonly id: string;
  /** CSS selector of the element to highlight (the card still shows when the page has no such element). */
  readonly target: string;
  readonly text: string;
}

export const TOUR_STOPS: readonly TourStop[] = [
  { id: "queue", target: "[data-tour='queue']", text: "These are the crew's cases, newest first. Filter them by CI failures, PRs or bug hunts." },
  { id: "pipeline", target: "[data-tour='pipeline']", text: "A case runs seven stages, from Trigger to Deliver. I stand on the one it is at, and hop on when it passes." },
  { id: "theatre", target: "[data-tour='theatre']", text: "The Night Theatre shows each step the crew took, why, and the source it acted on." },
  { id: "report", target: "[data-tour='report']", text: "Each morning the crew writes a report of what it fixed, proved and parked." },
  { id: "needs-you", target: "[data-tour='needs-you']", text: "Anything that needs a person waits under Needs you. The crew never blocks on it." },
];

export const TOUR_SEEN_KEY = "nc-tour-seen";

export interface TourState {
  readonly open: boolean;
  readonly index: number;
}

export type TourAction = "next" | "skip" | "escape";

export function initialTour(seen: boolean): TourState {
  return { open: !seen, index: 0 };
}

export function tourReducer(s: TourState, action: TourAction): TourState {
  if (!s.open) {
    return s;
  }
  if (action !== "next") {
    return { ...s, open: false };
  }
  return s.index >= TOUR_STOPS.length - 1 ? { ...s, open: false } : { ...s, index: s.index + 1 };
}
