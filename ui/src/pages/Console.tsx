import { useState } from "react";
import { PageLayout, Sidebar } from "../layout.js";
import type { LogLine } from "../log-model.js";
import { href } from "../route.js";
import { EmptyState } from "../ui/EmptyState.js";

/** Most lines the console shows (newest kept). */
const CONSOLE_MAX_LINES = 500;

/** The night's log as it streams (SSE), filtered by workspace (the switcher) and by agent. */
export function LiveConsole({ ws, workspaces, lines, connected }: { readonly ws: string; readonly workspaces: readonly string[]; readonly lines: readonly LogLine[]; readonly connected: boolean }) {
  const [agent, setAgent] = useState("");
  const agents = [...new Set(lines.map((l) => l.agent))].sort((a, b) => a.localeCompare(b));
  const shown = lines.filter((l) => agent === "" || l.agent === agent).slice(-CONSOLE_MAX_LINES);
  const sidebar = (
    <Sidebar label="Console tasks" items={[
      { icon: "◂", label: "Back to Dashboard", href: href.dashboard(ws) },
      { icon: "▤", label: "Live console", href: href.console(ws), current: true },
      { icon: "✉", label: "Morning report", href: href.report(ws) },
    ]} />
  );
  return (
    <PageLayout sidebar={sidebar}>
      <h1 className="page-title">Live console <span className={connected ? "live live-on" : "live"}><span aria-hidden="true">{connected ? "●" : "○"}</span> {connected ? "streaming" : "reconnecting"}</span></h1>
      <div className="filters">
        <label>Workspace{" "}
          <select value={ws} onChange={(e) => (location.hash = href.console(e.target.value))}>
            {workspaces.map((w) => <option key={w} value={w}>{w}</option>)}
          </select>
        </label>
        <label>Agent{" "}
          <select value={agent} onChange={(e) => setAgent(e.target.value)}>
            <option value="">All agents</option>
            {agents.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
        </label>
        <span className="muted num">{shown.length} lines</span>
      </div>
      {shown.length === 0
        ? <EmptyState text={`No log lines from ${ws} yet tonight.`} action={{ href: href.dashboard(ws), label: "Back to the dashboard" }} />
        : (
          <table className="grid console-table" aria-live="polite" aria-relevant="additions">
            <thead><tr><th scope="col">Time</th><th scope="col">Agent</th><th scope="col">Case</th><th scope="col">Stage / step</th><th scope="col">Event</th><th scope="col">Detail</th></tr></thead>
            <tbody>
              {shown.map((l, i) => (
                <tr key={`${l.ts}-${i}`}>
                  <td className="num">{l.ts.slice(11, 19)}</td>
                  <td>{l.agent}</td>
                  <td>{l.caseId === null ? "" : <a href={href.case(l.ws, l.caseId)}>#{l.caseId}</a>}</td>
                  <td>{[l.stage, l.step].filter((s) => s !== null && s !== "").join(" / ")}</td>
                  <td><code>{l.event}</code></td>
                  <td className="detail">{l.what ?? l.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </PageLayout>
  );
}
