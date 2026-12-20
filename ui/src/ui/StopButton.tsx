import { useState } from "react";
import { stopEverything, type StopResult } from "../stop.js";

const SAID: Readonly<Record<Exclude<StopResult, "cancelled">, string>> = {
  requested: "Stop requested: the crew finishes its current step, then stops.",
  refused: "The API refused the stop request; use nightcrawler stop on the crew host.",
};

/** The red Stop button: asks "Stop all work now?" and only then writes the stop control request. */
export function StopButton({ ws, label = "Stop everything" }: { readonly ws: string; readonly label?: string }) {
  const [result, setResult] = useState<StopResult>();
  const onClick = (): void => {
    stopEverything(ws, (q) => window.confirm(q)).then(setResult, () => setResult("refused"));
  };
  return (
    <>
      <button type="button" className="btn btn-danger" onClick={onClick}><span aria-hidden="true">■</span> {label}</button>
      {result === undefined || result === "cancelled" ? null : <span className="stop-said" role="status">{SAID[result]}</span>}
    </>
  );
}
