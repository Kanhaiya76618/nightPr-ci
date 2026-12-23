import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { canRestart, restartFrom } from "../restart.js";
import type { CaseDetail } from "../api.js";
import { GlimDesk } from "../guide/GlimDesk.js";
import { GlimContext } from "../guide/glim-context.js";
import { currentStageIndex } from "../guide/glim-pose.js";
import { caseFacts, stageDurations, type LogLine } from "../log-model.js";
import { plainText } from "../plain-text.js";
import { href } from "../route.js";
import { STATUS_META, formatDuration, isEndedWithoutFix, settledStages, titleCase, toStatus } from "../stage-cell.js";
import { WitnessBrowser } from "../witness/WitnessBrowser.js";
import {
  activeTime, caseTitle, defaultSelection, failureSummary, firstErrorLine, resumeRow, stageSteps, stepLogLines, statusWord,
  type FailureSummary, type Step,
} from "./case-model.js";
import { LogView, type LogLineIn } from "./LogView.js";
import { StageGraph } from "./StageGraph.js";

export interface CaseScreenProps {
  readonly ws: string;
  readonly c: CaseDetail;
  /** The workspace's night log (from the stream). */
  readonly lines: readonly LogLine[];
  /** The case's saved failing test output, when there is one. */
  readonly output?: string;
  readonly selection: { readonly stage?: string; readonly step?: string; readonly line?: number };
  readonly reducedMotion: boolean;
  readonly now: number;
  readonly asleep?: boolean;
  readonly tick?: number;
}

/** A status icon whose word is for screen readers and tooltips only: the page says the word once, in the header. */
export function StatusIcon({ status }: { readonly status: string }) {
  const s = toStatus(status);
  return <span className={`st-icon st-${s}`} role="img" aria-label={STATUS_META[s].label} title={STATUS_META[s].label}>{STATUS_META[s].icon}</span>;
}

/** The case's status: a case the worker stopped mid-run (and has not resumed) is Cancelled. */
function caseStatus(c: CaseDetail, lines: readonly LogLine[]): string {
  const last = [...lines].reverse().find((l) => l.caseId === c.caseId && (l.event.startsWith("case.") && l.event !== "case.meta"));
  return c.status === "running" && last?.event === "case.stopped" ? "cancelled" : c.status;
}

const GITHUB = "https://github.com/";

function MetaLine({ c, lines, now }: { readonly c: CaseDetail; readonly lines: readonly LogLine[]; readonly now: number }) {
  const { ms, attempts } = activeTime(lines, c.caseId, now);
  const investigated = c.stages.some((s) => s.stage === "investigate" && s.status !== "pending");
  const repoUrl = c.github === undefined ? undefined : `${GITHUB}${c.github}`;
  const parts: ReactNode[] = [];
  if (c.repo !== undefined) {
    parts.push(repoUrl === undefined ? c.repo : <a href={repoUrl}>{c.repo}</a>);
  }
  if (c.ref !== undefined) {
    parts.push(c.ref);
  }
  if (c.sha !== undefined) {
    const short = c.sha.slice(0, 7);
    parts.push(<>{repoUrl === undefined ? short : <a href={`${repoUrl}/commit/${c.sha}`}>{short}</a>}{c.subject === undefined ? null : ` ${c.subject}`}</>);
  }
  if (c.classifiedAs !== undefined && c.classifiedAs !== c.kind) {
    parts.push(`kind: ${c.kind ?? "unknown"} → ${c.classifiedAs} (from the Detective)`);
  }
  if (c.ciRunId !== undefined) {
    const label = `from CI run #${c.ciRunId} ↗`;
    parts.push(c.ciRunUrl?.startsWith(GITHUB) === true ? <a href={c.ciRunUrl} target="_blank" rel="noreferrer">{label}</a> : label);
  }
  const attempt = c.attempt ?? (attempts > 0 ? attempts : undefined);
  if (attempt !== undefined) {
    parts.push(c.maxAttempts === undefined ? `attempt ${attempt}` : `attempt ${attempt} of ${c.maxAttempts}`);
  }
  if (ms > 0) {
    parts.push(`active ${formatDuration(ms)}${attempts > 1 ? ` over ${attempts} attempts` : ""}`);
  }
  parts.push(investigated && c.model !== undefined ? c.model : "no model used yet");
  return <p className="case-meta">{parts.map((p, i) => <span key={i}>{i === 0 ? null : <span className="sep" aria-hidden="true"> · </span>}{p}</span>)}</p>;
}

/** "Restart from stage": for a failed, Needs-you or finished case, any stage it reached; asks first, then writes the request. */
function RestartMenu({ ws, c }: { readonly ws: string; readonly c: CaseDetail }) {
  const [said, setSaid] = useState<string>();
  const allowed = canRestart(c.status);
  const restart = (stage: string): void => {
    restartFrom(ws, c.caseId, stage, (q) => window.confirm(q)).then(
      (r) => setSaid(r.status === "requested" ? `Restart from ${titleCase(stage)} requested: the crew picks it up in a few seconds.` : r.status === "refused" ? r.message : undefined),
      () => setSaid("The API did not answer; use nightcrawler restart-from on the crew host."),
    );
  };
  return (
    <details className="menu">
      <summary className="btn">Restart from stage ▾</summary>
      <div className="menu-list">
        <p className="muted">{allowed
          ? "The stage you pick and every later one run again. Steps that change GitHub check first, so nothing is done twice."
          : "A queued or running case can't restart; wait until it ends."}</p>
        <ul>{c.stages.map((s) => (
          <li key={s.stage}><button type="button" className="btn btn-quiet" disabled={!allowed || s.status === "pending"} onClick={() => restart(s.stage)}>{titleCase(s.stage)}</button></li>
        ))}</ul>
        {said === undefined ? null : <p className="restart-said" role="status">{said}</p>}
      </div>
    </details>
  );
}

function Actions({ ws, c }: { readonly ws: string; readonly c: CaseDetail }) {
  const pr = c.pullRequest ?? c.prNumber ?? undefined;
  const prUrl = pr === undefined || c.github === undefined ? undefined : `${GITHUB}${c.github}/pull/${pr}`;
  return (
    <div className="case-actions">
      <RestartMenu ws={ws} c={c} />
      <a className="btn" href={href.theatre(ws, c.caseId)}>Replay</a>
      {prUrl === undefined
        ? <span title="No pull request yet: the crew opens a draft PR in Verify, once the fix passes its checks."><button type="button" className="btn" disabled>Open PR</button></span>
        : <a className="btn" href={prUrl} target="_blank" rel="noreferrer">Open PR</a>}
    </div>
  );
}

function StageList(p: { readonly ws: string; readonly c: CaseDetail; readonly stages: readonly { stage: string; status: string; durationMs?: number }[]; readonly steps: (stage: string) => readonly Step[]; readonly selected: { stage: string; step?: string }; readonly resumed?: string }) {
  return (
    <nav className="stage-list" aria-label="Stages and steps">
      <ul>
        {p.resumed === undefined ? null : <li className="info-row">{p.resumed}</li>}
        {p.stages.map((s) => {
          const on = s.stage === p.selected.stage;
          return (
            <li key={s.stage}>
              <a className={`stage-row stage-${toStatus(s.status)}`} href={href.case(p.ws, p.c.caseId, s.stage)} aria-current={on ? "true" : undefined}>
                <StatusIcon status={s.status} /><span className="row-name">{titleCase(s.stage)}</span><span className="row-time num">{s.durationMs === undefined ? "" : formatDuration(s.durationMs)}</span>
              </a>
              {on && p.steps(s.stage).length > 0 ? (
                <ul className="steps">
                  {p.steps(s.stage).map((st) => (
                    <li key={st.id}>
                      <a className={`step-row step-${st.status}`} href={href.case(p.ws, p.c.caseId, s.stage, st.id)} aria-current={st.id === p.selected.step ? "step" : undefined}>
                        <StatusIcon status={st.status === "done" ? "done" : st.status} /><span className="row-name">{st.id}</span><span className="row-time num">{st.durationMs === undefined ? "" : formatDuration(st.durationMs)}</span>
                      </a>
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function FailureCard({ summary, output, lineHref }: { readonly summary: FailureSummary | undefined; readonly output: string; readonly lineHref: (n: number) => string }) {
  if (summary === undefined) {
    const lines = output.split("\n");
    return (
      <section className="failure-card" aria-label="Failure">
        <h2>Last 30 lines</h2>
        <pre className="failure-tail">{lines.slice(-30).join("\n")}</pre>
      </section>
    );
  }
  return (
    <section className="failure-card" aria-label="Failure">
      <h2>{summary.headline}</h2>
      <ul>{summary.tests.map((t) => <li key={t.name}><a href={lineHref(t.line)}>{t.name}</a></li>)}</ul>
    </section>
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

/** The case page, read like a CI tool: header (status said once), stage graph, stage and step list, the step's log. */
export function CaseScreen(p: CaseScreenProps) {
  const { c, ws } = p;
  const { hidden, desk } = useContext(GlimContext);
  const facts = caseFacts(p.lines.filter((l) => l.caseId === c.caseId)).get(c.caseId);
  const durations = stageDurations(facts, p.now);
  const stages = settledStages(c.stages, c.status).map((s) => ({ ...s, ...(durations[s.stage] === undefined ? {} : { durationMs: durations[s.stage] }) }));
  const steps = (stage: string): readonly Step[] => stageSteps(p.lines, c.caseId, stage, c.stages.find((s) => s.stage === stage)?.status ?? "pending", p.now);
  const asked = p.selection.stage;
  let selected: { stage: string; step?: string } = defaultSelection(stages, steps);
  if (asked !== undefined) {
    // A stage from the URL: its step from the URL, else that stage's failed (or last) step.
    selected = p.selection.step === undefined ? defaultSelection(stages.filter((s) => s.stage === asked), steps) : { stage: asked, step: p.selection.step };
  }
  const stage = stages.find((s) => s.stage === selected.stage);
  const step = steps(selected.stage).find((s) => s.id === selected.step);
  const summary = p.output === undefined ? undefined : failureSummary(p.output);
  const testFailed = step?.status === "failed" && step.exitCode !== undefined && p.output !== undefined;
  const logLines: LogLineIn[] = testFailed
    ? (p.output ?? "").split("\n").map((text) => ({ text }))
    : stepLogLines(p.lines, c.caseId, selected.stage, selected.step).map((l) => ({ text: l.text, ts: l.ts }));
  const lineHref = (n: number): string => href.case(ws, c.caseId, selected.stage, selected.step ?? "log", n);
  const status = caseStatus(c, p.lines);
  const previousAt = usePreviousAt(c.caseId, currentStageIndex(stages.map((s) => s.status)));
  const firstError = firstErrorLine(logLines.map((l) => l.text));
  return (
    <article className="case">
      <header className="case-header">
        <div className="case-heading">
          <p className={`case-status case-status-${toStatus(status)}`}><StatusIcon status={status} /> <span className="status-word">{statusWord(status)}</span></p>
          {c.endingWhy !== undefined && isEndedWithoutFix(status) ? <p className="case-ending-why" title={c.endingWhy}>{plainText(c.endingWhy)}</p> : null}
          <h1 className="case-title" title={c.title}>{plainText(caseTitle(c, summary))}</h1>
          <MetaLine c={c} lines={p.lines} now={p.now} />
        </div>
        <Actions ws={ws} c={c} />
      </header>
      <StageGraph stages={stages} caseStatus={status} selected={selected.stage} hrefFor={(s) => href.case(ws, c.caseId, s)} reducedMotion={p.reducedMotion} previousAt={previousAt} {...(p.asleep === undefined ? {} : { asleep: p.asleep })} />
      <div className="case-body">
        <div className="case-left">
          <StageList ws={ws} c={c} stages={stages} steps={steps} selected={selected} {...(c.resumed ? { resumed: resumeRow(p.lines, c.caseId) ?? "Resumed after restart" } : {})} />
          {hidden || desk === undefined ? null : <section className="desk-box" aria-label="Glim's desk"><h2 className="col-title">Glim's desk</h2><GlimDesk size="small" /></section>}
        </div>
        <div className="case-right">
          {stage === undefined || stage.why === "" ? null : <p className="stage-why" title={stage.why}><strong>{titleCase(stage.stage)}</strong> {plainText(stage.why)}</p>}
          {testFailed ? <FailureCard summary={summary} output={p.output ?? ""} lineHref={lineHref} /> : null}
          {logLines.length === 0 ? null : (
            <LogView lines={logLines} fileName={`${c.caseId}-${selected.stage}${selected.step === undefined ? "" : `-${selected.step}`}.log`} lineHref={lineHref}
              {...(p.selection.line === undefined ? {} : { targetLine: p.selection.line })} {...(firstError === undefined ? {} : { firstError })} />
          )}
          {selected.stage === "verify" ? <WitnessBrowser ws={ws} caseId={c.caseId} stages={stages} narration={c.narration} tick={p.tick ?? 0} /> : null}
        </div>
      </div>
    </article>
  );
}
