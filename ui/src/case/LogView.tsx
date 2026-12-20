import { useEffect, useRef, useState, type ReactNode } from "react";
import { isErrorLine } from "./case-model.js";

export interface LogLineIn {
  readonly text: string;
  readonly ts?: string;
}

export interface AnsiSegment {
  readonly text: string;
  readonly classes: string;
}

const ESC = String.fromCharCode(27);
const SGR = new RegExp(`${ESC}\\[([0-9;]*)m`, "g");
const COLOURS: Readonly<Record<string, string>> = {
  "31": "ansi-red", "91": "ansi-red", "32": "ansi-green", "92": "ansi-green", "33": "ansi-yellow", "93": "ansi-yellow",
};

/** ANSI colour codes as CSS classes (red, green, yellow, bold, dim); any other code is dropped, never shown raw. */
export function ansiSegments(text: string): AnsiSegment[] {
  const out: AnsiSegment[] = [];
  let bold = false;
  let dim = false;
  let colour = "";
  let last = 0;
  const push = (chunk: string): void => {
    if (chunk !== "") {
      out.push({ text: chunk, classes: [bold ? "ansi-bold" : "", dim ? "ansi-dim" : "", colour].filter((c) => c !== "").join(" ") });
    }
  };
  for (const m of text.matchAll(SGR)) {
    push(text.slice(last, m.index));
    last = m.index + m[0].length;
    for (const code of (m[1] === "" ? "0" : m[1] ?? "0").split(";")) {
      if (code === "0") {
        bold = false;
        dim = false;
        colour = "";
      } else if (code === "1") {
        bold = true;
      } else if (code === "2" || code === "90") {
        dim = true;
      } else if (code === "22") {
        bold = false;
        dim = false;
      } else if (code === "39") {
        colour = "";
      } else {
        colour = COLOURS[code] ?? colour;
      }
    }
  }
  push(text.slice(last));
  return out;
}

const plain = (text: string): string => text.replaceAll(SGR, "");

function Highlight({ text, query }: { readonly text: string; readonly query: string }): ReactNode {
  const segments = ansiSegments(text);
  return segments.map((s, i) => {
    const at = query === "" ? -1 : s.text.toLowerCase().indexOf(query.toLowerCase());
    const body = at < 0 ? s.text : <>{s.text.slice(0, at)}<mark>{s.text.slice(at, at + query.length)}</mark>{s.text.slice(at + query.length)}</>;
    return s.classes === "" ? <span key={i}>{body}</span> : <span key={i} className={s.classes}>{body}</span>;
  });
}

export interface LogViewProps {
  readonly lines: readonly LogLineIn[];
  /** The download's file name. */
  readonly fileName: string;
  /** A link to one line (copied and followed when its number is clicked). */
  readonly lineHref: (n: number) => string;
  /** A line asked for in the URL; else the first error line is scrolled to. */
  readonly targetLine?: number;
  readonly firstError?: number;
}

/** A step's log, like a CI tool shows it: monospace, numbered, coloured, searchable, linkable and downloadable. */
export function LogView(p: LogViewProps) {
  const [query, setQuery] = useState("");
  const [showTs, setShowTs] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const hasTs = p.lines.some((l) => l.ts !== undefined);
  const scrollTo = p.targetLine ?? p.firstError;
  useEffect(() => {
    if (scrollTo !== undefined) {
      box.current?.querySelector(`#L${scrollTo}`)?.scrollIntoView({ block: "center" });
    }
  }, [scrollTo, p.fileName]);
  const matches = query === "" ? 0 : p.lines.filter((l) => plain(l.text).toLowerCase().includes(query.toLowerCase())).length;
  const download = (): void => {
    const url = URL.createObjectURL(new Blob([p.lines.map((l) => plain(l.text)).join("\n")], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = p.fileName;
    a.click();
    URL.revokeObjectURL(url);
  };
  const copy = (n: number): void => {
    void navigator.clipboard?.writeText(`${location.origin}${location.pathname}${p.lineHref(n)}`).catch(() => undefined);
  };
  return (
    <div className="logview" ref={box}>
      <div className="log-tools">
        <label className="log-search"><span className="sr-only">Search the log</span>
          <input type="search" placeholder="Search log" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        {query === "" ? null : <span className="muted num">{matches} {matches === 1 ? "match" : "matches"}</span>}
        {hasTs ? <label className="log-toggle"><input type="checkbox" checked={showTs} onChange={(e) => setShowTs(e.target.checked)} /> Timestamps</label> : null}
        <button type="button" className="btn btn-quiet" onClick={download}>Download</button>
        <button type="button" className="btn btn-quiet" onClick={() => void box.current?.requestFullscreen?.()}>Full screen</button>
      </div>
      <div className="log" role="region" aria-label={`Log: ${p.fileName}`} tabIndex={0}>
        {p.lines.map((l, i) => {
          const n = i + 1;
          return (
            <div key={n} className={isErrorLine(plain(l.text)) ? "log-line log-error" : "log-line"} id={`L${n}`} data-first-error={n === p.firstError ? "true" : undefined}>
              <a className="log-num" href={p.lineHref(n)} onClick={() => copy(n)} aria-label={`Line ${n}, copy a link`}>{n}</a>
              {showTs && l.ts !== undefined ? <span className="log-ts">{l.ts.slice(11, 23)}</span> : null}
              <span className="log-text"><Highlight text={l.text} query={query} /></span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
