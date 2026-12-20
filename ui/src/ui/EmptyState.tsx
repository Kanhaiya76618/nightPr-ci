export interface EmptyAction {
  readonly href: string;
  readonly label: string;
}

/** An empty state: one plain sentence and what to do next. */
export function EmptyState({ text, action }: { readonly text: string; readonly action?: EmptyAction }) {
  return (
    <div className="empty" role="status">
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
