import { useState } from "react";
import { api, isNotFound, type CaseDetail, type Narration } from "../api.js";
import { PageLayout, Sidebar } from "../layout.js";
import { caseFacts, stageDurations, tookMs, type CaseFacts, type LogLine } from "../log-model.js";
import { ALL_REPOS_LABEL, href } from "../route.js";
import { formatDuration } from "../stage-cell.js";
import { Status } from "../status.js";
import { Player } from "../theatre/ReplayPlayer.js";
import { EmptyState, Skeleton } from "../ui/EmptyState.js";
import { errorText, useLoad } from "../ui/useLoad.js";
import { ConsoleLog, NarrationList, NarrationPanel, PipelineGraph, StagePanel, resultHeadline } from "./case-panels.js";

const SECTIONS: readonly { readonly id?: string; readonly icon: string; readonly label: string; readonly anchor?: string }[] = [
  { icon: "◉", label: "Status" },
  { id: "changes", icon: "↯", label: "Changes" },
  { id: "console", icon: "▤", label: "Console Output" },
  { icon: "⇢", label: "Pipeline Graph", anchor: "pipeline" },
  { id: "restart", icon: "↻", label: "Restart from Stage" },
  { id: "replay", icon: "▶", label: "Replay" },
  { id: "evidence", icon: "❏", label: "Evidence" },
  { id: "proof", icon: "✓", label: "Proof receipt" },
  { id: "sonar", icon: "◎", label: "Sonar" },
  { id: "tirion", icon: "✎", label: "Tirion" },
  { id: "eval", icon: "★", label: "Eval" },
  { id: "sentinel", icon: "⛨", label: "Sentinel" },
  { id: "learned", icon: "✦", label: "Learned from" },
  { id: "witness", icon: "◐", label: "Witness" },
];

export function CasePage({ ws, id, section, tick, lines }: { readonly ws: string; readonly id: string; readonly section?: string; readonly tick: number; readonly lines: readonly LogLine[] }) {
  const { data, error } = useLoad(() => api.case(ws, id), `${ws}:${id}:${tick}`);
  const items = SECTIONS.map((s) => ({
    icon: s.icon, label: s.label,
    href: s.anchor === undefined ? href.case(ws, id, s.id) : `${href.case(ws, id)}`,
    current: s.anchor === undefined && s.id === section,
  }));
  const caseLines = lines.filter((l) => l.caseId === id);
  let body;
  if (error !== undefined && data === undefined) {
    body = isNotFound(error)
      ? <EmptyState text={`There is no case ${id} in ${ws}.`} action={{ href: href.dashboard(ws), label: "Back to the dashboard" }} />
      : <p className="alert" role="alert">Could not load case {id}: {errorText(error)}</p>;
  } else if (data === undefined) {
    body = <Skeleton rows={6} />;
  } else {
    body = <CaseBody ws={ws} c={data} section={section} lines={caseLines} facts={caseFacts(caseLines).get(id)} />;
  }
  return <PageLayout sidebar={<Sidebar label="Case tasks" items={items} />}>{body}</PageLayout>;
}

interface BodyProps {
  readonly ws: string;
  readonly c: CaseDetail;
  readonly section: string | undefined;
  readonly lines: readonly LogLine[];
  readonly facts: CaseFacts | undefined;
}

function CaseBody(p: BodyProps) {
  const { c } = p;
  const result = resultHeadline(c);
  return (
    <>
      <h1 className="page-title">{c.title} <Status status={c.status} /></h1>
      {c.resumed ? <p className="banner" role="status"><span aria-hidden="true">↻</span> {p.facts?.resumeLine ?? "Resumed after restart: finished stages and steps were not run again."}</p> : null}
      <div className={`result-card result-${result.status}`}><Status status={result.status} /> <span className="result-text">{result.text}</span></div>
      <MetaRow ws={p.ws} c={c} facts={p.facts} />
      <Section {...p} />
    </>
  );
}

function MetaRow({ c, facts }: { readonly ws: string; readonly c: CaseDetail; readonly facts: CaseFacts | undefined }) {
  const notInModel = <span className="muted" title="not in the read model">—</span>;
  const started = facts?.startedAt;
  return (
    <dl className="meta-row">
      <div><dt>Type</dt><dd>{notInModel}</dd></div>
      <div><dt>Repo</dt><dd>{c.repo ?? ALL_REPOS_LABEL}</dd></div>
      <div><dt>Started</dt><dd className="num">{started === undefined ? "—" : `${started.slice(0, 10)} ${started.slice(11, 19)}`}</dd></div>
      <div><dt>Took</dt><dd className="num">{formatDuration(tookMs(facts, Date.now()))}</dd></div>
      <div><dt>Steps</dt><dd className="num">{facts?.steps ?? 0}</dd></div>
      <div><dt>Cost</dt><dd className="num">${(facts?.costUsd ?? 0).toFixed(2)}</dd></div>
      <div><dt>Model</dt><dd>{notInModel}</dd></div>
      {c.prNumber === null ? null : <div><dt>PR</dt><dd className="num">#{c.prNumber}</dd></div>}
    </dl>
  );
}

const has = (pattern: RegExp) => (n: Narration): boolean => pattern.test(`${n.what ?? ""} ${n.why ?? ""}`);
const atStage = (stage: string) => (n: Narration): boolean => (n as Narration & { stage?: string | null }).stage === stage;

function Section(p: BodyProps) {
  const n = p.c.narration;
  const back = { href: href.case(p.ws, p.c.caseId), label: "Back to the pipeline" };
  switch (p.section) {
    case "changes":
      return <NarrationPanel title="Changes" items={n.filter(has(/Night Bisect/))} empty="Night Bisect has not named a culprit commit for this case." action={back} />;
    case "console":
      return <section><h2>Console Output</h2><ConsoleLog lines={p.lines} /></section>;
    case "restart":
      return <section><h2>Restart from Stage</h2><EmptyState text="This page is read-only: a stopped case resumes from its last checkpoint when the crew picks it up again." action={back} /></section>;
    case "replay":
    case "witness":
      return <TheatreSection c={p.c} witness={p.section === "witness"} />;
    case "evidence":
      return <NarrationPanel title="Evidence" items={n.filter((x) => x.source !== undefined)} empty="No evidence with a source yet." action={back} />;
    case "proof":
      return <NarrationPanel title="Proof receipt" items={n.filter(atStage("verify"))} empty="Verify has not written its proof yet." action={back} />;
    case "sonar":
      return <NarrationPanel title="Sonar" items={n.filter((x) => x.source?.type === "sonar" || has(/sonar/i)(x))} empty="No SonarQube result for this case yet." action={back} />;
    case "tirion":
      return <NarrationPanel title="Tirion" items={n.filter(atStage("change"))} empty="Tirion has not run for this case." action={back} />;
    case "eval":
      return <NarrationPanel title="Eval" items={n.filter(has(/\beval/i))} empty="No eval score for this case yet." action={back} />;
    case "sentinel":
      return <NarrationPanel title="Sentinel" items={n.filter(atStage("screen"))} empty="Screen has not given a verdict yet." action={back} />;
    case "learned":
      return <NarrationPanel title="Learned from" items={n.filter((x) => x.source?.type === "lesson")} empty="No Historian lesson was used for this case." action={back} />;
    default:
      return <StatusSection {...p} />;
  }
}

function StatusSection({ c, lines, facts }: BodyProps) {
  const durations = stageDurations(facts, Date.now());
  const [picked, setPicked] = useState<string>();
  const selected = picked ?? c.stage ?? [...c.stages].reverse().find((s) => s.status !== "pending")?.stage ?? "trigger";
  const stage = c.stages.find((s) => s.stage === selected);
  return (
    <>
      <PipelineGraph stages={c.stages.map((s) => ({ ...s, ...(durations[s.stage] === undefined ? {} : { durationMs: durations[s.stage] }) }))} selected={selected} onSelect={setPicked} />
      {stage === undefined ? null : (
        <StagePanel
          stage={stage.stage} status={stage.status} why={stage.why}
          {...(durations[stage.stage] === undefined ? {} : { durationMs: durations[stage.stage] })}
          narration={c.narration.filter(atStage(stage.stage))}
          lines={lines.filter((l) => l.stage === stage.stage)}
        />
      )}
    </>
  );
}

function TheatreSection({ c, witness }: { readonly c: CaseDetail; readonly witness: boolean }) {
  return (
    <section>
      <h2>{witness ? "Witness" : "Night Theatre"}</h2>
      <div className="theatre-columns" data-tour="theatre">
        {c.narration.length === 0 ? <EmptyState text="Nothing narrated for this case yet." /> : <NarrationList items={witness ? c.narration.filter(has(/witness/i)) : c.narration} />}
        <div>
          <h3>Chromium player</h3>
          <Player narration={c.narration} frames={c.frames ?? []} />
        </div>
      </div>
    </section>
  );
}
