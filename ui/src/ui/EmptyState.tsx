/** Glim, flat and still, pointing right at the next action (drawn here, no image file). */
function GlimPoint() {
  return (
    <svg className="glim-point" aria-hidden="true" viewBox="0 0 120 48" width="96" height="38">
      <circle cx="14" cy="30" r="7" className="gp-seg" />
      <circle cx="26" cy="27" r="8" className="gp-seg" />
      <circle cx="40" cy="25" r="9" className="gp-seg" />
      <circle cx="58" cy="22" r="13" className="gp-head" />
      <rect x="52" y="17" width="14" height="7" rx="3" className="gp-visor" />
      <path d="M78 22 H108 M100 15 L108 22 L100 29" className="gp-arrow" />
    </svg>
  );
}

export interface EmptyAction {
  readonly href: string;
  readonly label: string;
}

/** An empty state: one sentence, and Glim pointing at what to do next. */
export function EmptyState({ text, action }: { readonly text: string; readonly action?: EmptyAction }) {
  return (
    <div className="empty" role="status">
      <GlimPoint />
      <p>{text}</p>
      {action === undefined ? null : <a className="btn" href={action.href}>{action.label}</a>}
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
