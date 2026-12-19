/** Status pill: colour plus an icon and a label, never colour alone. */
const ICON: Readonly<Record<string, string>> = {
  done: "✓",
  running: "●",
  needs_person: "!",
  failed: "✕",
  skipped: "–",
  pending: "○",
};

export function Status({ status }: { readonly status: string }) {
  return (
    <span className={`status status-${status}`}>
      <span aria-hidden="true">{ICON[status] ?? "?"}</span> {status === "skipped" ? "not needed" : status.replace("_", " ")}
    </span>
  );
}
