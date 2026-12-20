import { useContext } from "react";
import { GLIM_EMPTY_PX, GlimFigure } from "../guide/Glim.js";
import { GlimDesk } from "../guide/GlimDesk.js";
import { GlimContext } from "../guide/glim-context.js";

export interface EmptyAction {
  readonly href: string;
  readonly label: string;
}

/** What Glim says when a workspace has no case yet (the Watchman polls night-integration's CI). */
export const NO_CASES = "No cases yet. I'm watching night-integration; I'll pick up the next red CI run.";

/** An empty state: Glim with its lantern, and one plain sentence plus what to do next as its bubble. */
export function EmptyState({ text, action }: { readonly text: string; readonly action?: EmptyAction }) {
  const { hidden, desk } = useContext(GlimContext);
  const link = action === undefined ? null : <a className="btn" href={action.href}>{action.label}</a>;
  if (!hidden && desk !== undefined) {
    // Glim's desk scene says the sentence in its bubble (the only live region); the next action sits under it.
    return <div className="empty empty-desk"><GlimDesk say={text} />{link}</div>;
  }
  return (
    <div className="empty" role="status">
      {hidden ? null : <GlimFigure pose="stand" size={GLIM_EMPTY_PX} />}
      <div className="speech speech-empty">
        <p>{text}</p>
        {action === undefined ? null : <a className="btn" href={action.href}>{action.label}</a>}
      </div>
    </div>
  );
}

/** A skeleton while data loads, so a page is never blank. */
export function Skeleton({ rows = 4 }: { readonly rows?: number }) {
  return (
    <div className="skeleton" aria-busy="true" role="status">
      <span className="sr-only">Loading…</span>
      {Array.from({ length: rows }, (_, i) => <div key={i} className="skeleton-row" />)}
    </div>
  );
}
