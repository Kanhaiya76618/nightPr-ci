import { useEffect, useRef } from "react";
import { api, isNotFound, type CaseDetail } from "../api.js";
import { currentStageIndex, glimBubble } from "../guide/glim-pose.js";
import { GROUP_LABEL, caseFacts, caseGroup, stageDurations, tookMs, type CaseFacts, type LogLine } from "../log-model.js";
import { href } from "../route.js";
import { formatDuration, titleCase } from "../stage-cell.js";
import { Status } from "../status.js";
import { EmptyState, Skeleton } from "../ui/EmptyState.js";
import { errorText, useLoad } from "../ui/useLoad.js";
import { WitnessBrowser } from "../witness/WitnessBrowser.js";
import { RunTimeline } from "./RunTimeline.js";
import { SafetyStrip } from "./SafetyStrip.js";
import { StagePanel } from "./StagePanel.js";

export interface CaseViewProps {
  readonly ws: string;
  readonly id: string;
  readonly stage?: string;
  readonly tick: number;
  readonly lines: readonly LogLine[];
  readonly reducedMotion: boolean;
  readonly glimHidden: boolean;
  readonly asleep: boolean;
}

export function CaseView(p: CaseViewProps) {
  const { data, error } = useLoad(() => api.case(p.ws, p.id), `${p.ws}:${p.id}:${p.tick}`);
  if (error !== undefined && data === undefined) {
    return isNotFound(error)
      ? <EmptyState text={`There is no case ${p.id} in ${p.ws}.`} action={{ href: href.home(p.ws), label: "Open the newest case" }} />
      : <p className="alert" role="alert">Could not load case {p.id}: {errorText(error)}</p>;
  }
  if (data === undefined) {
    return <Skeleton rows={7} />;
  }
  const lines = p.lines.filter((l) => l.caseId === p.id);
  return <CaseCard {...p} c={data} lines={lines} facts={caseFacts(lines).get(p.id)} />;
}

/** One line of where the case is now. */
export function whereNow(c: Pick<CaseDetail, "status" | "stages">): string {
  const at = c.stages[currentStageIndex(c.stages.map((s) => s.status))];
  const stage = titleCase(at?.stage ?? "trigger");
  switch (c.status) {
    case "done":
      return "Finished: every stage it needed is done";
    case "needs_person":
      return `Waiting for you, at the ${stage} stage`;
    case "failed":
      return `Stopped at the ${stage} stage`;
    case "running":
      return `Working on it now, at the ${stage} stage`;
    default:
      return "Waiting in the night queue";
  }
}

/** How the case started: a person's run-now request, or the crew on its own (and from what). */
export function howItStarted(c: Pick<CaseDetail, "title" | "narration"> & { readonly kind?: string }): string {
  const first = c.narration[0];
  if (first?.why?.includes("run-now") === true) {
    return "Started by a person, with a run-now request";
  }
  const from: Record<string, string> = {
    ci: "from the failed CI run", pr: "from a pull request to review", hunt: "from the nightly bug hunt", other: "from what the Watchman saw",
  };
  return `Picked up on its own, ${from[caseGroup(c)] ?? ""}`;
}

function MetaRow({ c, facts }: { readonly c: CaseDetail; readonly facts: CaseFacts | undefined }) {
  const started = facts?.startedAt;
  const items: readonly [string, string][] = [
    ["Type", GROUP_LABEL[caseGroup(c)]],
    ["Repository", c.repo ?? "all repos"],
    ["Started", started === undefined ? "—" : `${started.slice(0, 10)} ${started.slice(11, 16)}`],
    ["Took", formatDuration(tookMs(facts, Date.now()))],
    ["Steps", String(facts?.steps ?? 0)],
    ["Cost", `$${(facts?.costUsd ?? 0).toFixed(2)}`],
    ["Model", "—"],
  ];
  return (
    <dl className="meta-row">
      {items.map(([k, v]) => <div key={k}><dt>{k}</dt><dd className="num">{v}</dd></div>)}
    </dl>
  );
}

/** Remembers where Glim stood for this case, so a stage change is a hop from there. */
function usePreviousAt(caseId: string, at: number): number | undefined {
  const ref = useRef<{ caseId: string; at: number }>(undefined);
  const previous = ref.current?.caseId === caseId ? ref.current.at : undefined;
  useEffect(() => {
    ref.current = { caseId, at };
  }, [caseId, at]);
  return previous;
}

function CaseCard(p: CaseViewProps & { readonly c: CaseDetail; readonly lines: readonly LogLine[]; readonly facts: CaseFacts | undefined }) {
  const { c, facts } = p;
  const durations = stageDurations(facts, Date.now());
  const stages = c.stages.map((s) => ({ ...s, ...(durations[s.stage] === undefined ? {} : { durationMs: durations[s.stage] }) }));
  const at = currentStageIndex(stages.map((s) => s.status));
  const previousAt = usePreviousAt(c.caseId, at);
  const selected = p.stage ?? stages[at]?.stage ?? "trigger";
  const open = (stage: string): void => {
    location.hash = href.case(p.ws, c.caseId, stage);
  };
  const panel = stages.find((s) => s.stage === selected);
  return (
    <article className="case-card">
      {c.resumed ? <p className="banner" role="status"><span aria-hidden="true">↻</span> {facts?.resumeLine ?? "Resumed after restart: finished stages and steps were not run again"}</p> : null}
      <header className="case-head">
        <Status status={c.status} />
        <h2 className="case-title">{c.title}</h2>
        <p className="case-now">{whereNow(c)}</p>
      </header>
      <p className="callout"><span aria-hidden="true">✦</span> {howItStarted(c)}</p>
      <MetaRow c={c} facts={facts} />
      <RunTimeline
        stages={stages} selected={selected} onSelect={open} reducedMotion={p.reducedMotion} previousAt={previousAt}
        bubble={glimBubble(stages)} onBubble={open} glimHidden={p.glimHidden} asleep={p.asleep}
      />
      {panel === undefined ? null : (
        <StagePanel
          stage={panel.stage} status={panel.status} why={panel.why} {...(panel.durationMs === undefined ? {} : { durationMs: panel.durationMs })}
          narration={c.narration.filter((n) => (n as { stage?: string | null }).stage === panel.stage)}
          lines={p.lines.filter((l) => l.stage === panel.stage)}
        />
      )}
      {panel?.stage === "verify" ? <WitnessBrowser ws={p.ws} caseId={c.caseId} stages={stages} narration={c.narration} tick={p.tick} /> : null}
      <SafetyStrip ws={p.ws} facts={facts} lines={p.lines} />
    </article>
  );
}
