import { api, isNotFound } from "../api.js";
import type { LogLine } from "../log-model.js";
import { href } from "../route.js";
import { EmptyState, Skeleton } from "../ui/EmptyState.js";
import { errorText, useLoad } from "../ui/useLoad.js";
import { CaseScreen } from "./CaseScreen.js";

export interface CaseViewProps {
  readonly ws: string;
  readonly id: string;
  readonly stage?: string;
  readonly step?: string;
  readonly line?: number;
  readonly tick: number;
  readonly lines: readonly LogLine[];
  readonly reducedMotion: boolean;
  readonly asleep: boolean;
}

/** Loads a case and its saved failing test output (when there is one), then shows the case page. */
export function CaseView(p: CaseViewProps) {
  const { data, error } = useLoad(() => api.case(p.ws, p.id), `${p.ws}:${p.id}:${p.tick}`);
  const { data: output } = useLoad(() => api.output(p.ws, p.id).catch(() => undefined), `${p.ws}:${p.id}:${p.tick}`);
  if (error !== undefined && data === undefined) {
    return isNotFound(error)
      ? <EmptyState text={`There is no case ${p.id} in ${p.ws}.`} action={{ href: href.home(p.ws), label: "Open the newest case" }} />
      : <p className="alert" role="alert">Could not load case {p.id}: {errorText(error)}</p>;
  }
  if (data === undefined) {
    return <Skeleton rows={7} />;
  }
  const selection = {
    ...(p.stage === undefined ? {} : { stage: p.stage }), ...(p.step === undefined ? {} : { step: p.step }), ...(p.line === undefined ? {} : { line: p.line }),
  };
  return (
    <CaseScreen
      ws={p.ws} c={data} lines={p.lines} selection={selection} reducedMotion={p.reducedMotion} now={Date.now()} asleep={p.asleep} tick={p.tick}
      {...(output === undefined ? {} : { output })}
    />
  );
}
