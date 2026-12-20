import type { CaseFacts, LogLine } from "../log-model.js";
import { StopButton } from "../ui/StopButton.js";

/**
 * Guard, budget, sandbox and audit at a glance. Only what the night log shows is counted; what lives elsewhere
 * (the audit ledger, the budget limit in nightcrawler.yml) is named, not guessed.
 */
export function SafetyStrip({ ws, facts, lines }: { readonly ws: string; readonly facts: CaseFacts | undefined; readonly lines: readonly LogLine[] }) {
  const blocked = lines.filter((l) => l.detail.includes("guard refused")).length;
  return (
    <section className="safety" aria-label="Safety">
      <div><span className="safety-k">Guard</span> <span className="num">{blocked}</span> blocked in the log; every check is in the audit ledger</div>
      <div><span className="safety-k">Budget</span> <span className="num">{facts?.steps ?? 0}</span> steps, <span className="num">${(facts?.costUsd ?? 0).toFixed(2)}</span> used of the case limit</div>
      <div><span className="safety-k">Sandbox</span> Docker, no network</div>
      <div><span className="safety-k">Audit trail</span> <code>state/audit/{ws}.ledger</code></div>
      <div><StopButton ws={ws} label="Stop" /></div>
    </section>
  );
}
