import type { Narration } from "../api.js";
import type { LogLine, LogSource } from "../log-model.js";

export function SourceLink({ source }: { readonly source: LogSource | undefined }) {
  if (source === undefined) {
    return null;
  }
  const label = `${source.type}: ${source.ref}`;
  return source.url === undefined
    ? <small className="source">{label}</small>
    : <a className="source" href={source.url} target="_blank" rel="noreferrer">{label}</a>;
}

/** Narrated steps: what, why and the source each one acted on. */
export function NarrationList({ items }: { readonly items: readonly Narration[] }) {
  return (
    <ol className="theatre">
      {items.map((n, i) => (
        <li key={`${n.ts}-${i}`}>
          <time className="num">{n.ts.slice(11, 19)}</time> <strong>{n.agent}</strong> {n.what}
          {n.why === undefined || n.why === "" ? null : <span className="why"> because {n.why}</span>} <SourceLink source={n.source} />
        </li>
      ))}
    </ol>
  );
}

/** Night-log lines as a console, oldest first. */
export function ConsoleLog({ lines }: { readonly lines: readonly LogLine[] }) {
  if (lines.length === 0) {
    return <p className="muted">No log lines for this yet.</p>;
  }
  return (
    <pre className="console" tabIndex={0} aria-label="Console output">
      {lines.map((l) => `${l.ts.slice(11, 23)}  ${l.agent.padEnd(12)} ${(l.step ?? l.stage ?? "").padEnd(16)} ${l.event}${l.detail === "" ? "" : `  ${l.detail}`}`).join("\n")}
    </pre>
  );
}
