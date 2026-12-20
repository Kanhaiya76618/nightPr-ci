import { useContext, useEffect, useRef, useState, type CSSProperties } from "react";
import { api, streamWitness } from "../api.js";
import { GlimFigure, figureFor } from "../guide/Glim.js";
import { GlimContext } from "../guide/glim-context.js";
import { useReducedMotion } from "../layout.js";
import {
  actionSentence, applyLive, emptyRun, frameFor, pairedStep, stepReducer, whyLines, whyNoFrames,
  type Build, type StepAction, type StepState, type WhyNarration, type WitnessAction, type WitnessRunData,
} from "./witness-model.js";

type Stage = { readonly stage: string; readonly status: string };
type Resolve = (url: string) => string | undefined;

export interface WitnessBrowserViewProps {
  readonly run: WitnessRunData;
  readonly live: boolean;
  readonly stages: readonly Stage[];
  readonly narration: readonly WhyNarration[];
  readonly reducedMotion: boolean;
  /** A frame URL as an image source (with the token); undefined while it loads. */
  readonly resolve?: Resolve;
}

const identity: Resolve = (u) => u;

/** Typed text, letter by letter (all at once with reduced motion). */
function TypedCaption({ text, animate }: { readonly text: string; readonly animate: boolean }) {
  const [shown, setShown] = useState(animate ? 0 : text.length);
  useEffect(() => {
    if (!animate) {
      setShown(text.length);
      return undefined;
    }
    setShown(0);
    const timer = setInterval(() => setShown((n) => Math.min(n + 1, text.length)), 70);
    return () => clearInterval(timer);
  }, [text, animate]);
  return <p className="wb-typing">Typing: <span className="wb-typed">{text.slice(0, shown)}</span><span className="wb-caret" aria-hidden="true">▍</span></p>;
}

function Screen(p: { readonly run: WitnessRunData; readonly current: WitnessAction | undefined; readonly src: string | undefined; readonly hasFrame: boolean; readonly empty: string; readonly animate: boolean }) {
  const { current, run } = p;
  if (!p.hasFrame) {
    return <div className="wb-screen wb-screen-empty"><p>{p.empty}</p></div>;
  }
  const pos = current?.x === undefined || current.y === undefined ? undefined
    : { left: `${(current.x / run.viewport.width) * 100}%`, top: `${(current.y / run.viewport.height) * 100}%` } as CSSProperties;
  return (
    <div className="wb-screen">
      {p.src === undefined ? <p className="wb-loading">Loading the frame…</p> : <img src={p.src} alt={current === undefined ? "Chromium" : `Chromium: ${actionSentence(current)}`} />}
      {pos === undefined ? null : <span className="wb-cursor" style={pos} aria-hidden="true"><span key={current?.step} className="wb-ripple" /></span>}
      {current?.action === "type" && current.value !== undefined ? <TypedCaption text={current.value} animate={p.animate} /> : null}
    </div>
  );
}

function ActionList(p: { readonly actions: readonly WitnessAction[]; readonly index: number; readonly run: WitnessRunData; readonly resolve: Resolve; readonly onJump: (i: number) => void }) {
  if (p.actions.length === 0) {
    return <p className="muted">No browser steps yet.</p>;
  }
  return (
    <ol className="wb-actions" aria-label="Browser steps">
      {p.actions.map((a, i) => {
        const thumb = frameFor(p.run.frames, a);
        const src = thumb === undefined ? undefined : p.resolve(thumb.url);
        return (
          <li key={`${a.label}-${a.journey}-${a.step}`}>
            <button type="button" className={`wb-action wb-${a.result}${i === p.index ? " wb-current" : ""}`} aria-current={i === p.index ? "step" : undefined} onClick={() => p.onJump(i)}>
              {src === undefined ? <span className="wb-thumb" aria-hidden="true" /> : <img className="wb-thumb" src={src} alt="" />}
              <span className="wb-icon" aria-hidden="true">{a.result === "pass" ? "✓" : "✕"}</span>
              <span className="wb-text">{actionSentence(a)}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

function Why({ narration }: { readonly narration: readonly WhyNarration[] }) {
  const why = whyLines(narration);
  return (
    <section className="wb-why" aria-label="Why">
      <h4>Why</h4>
      {why.changes.length === 0 ? <p className="muted">No code change has been made for this case yet.</p> : why.changes.map((c, i) => (
        <div key={`${c.text}-${i}`} className="wb-change">
          <p>{c.text}{c.file === undefined ? null : <> <code>{c.file}</code></>}</p>
          {c.diff === undefined ? null : <pre className="wb-diff">{c.diff}</pre>}
        </div>
      ))}
      {why.prUrl === undefined ? null : <a href={why.prUrl} target="_blank" rel="noreferrer">Open the pull request</a>}
    </section>
  );
}

/** The Witness browser: a browser window with the latest (or chosen) frame, the steps in plain words, and why. */
export function WitnessBrowserView(p: WitnessBrowserViewProps) {
  const { run } = p;
  const resolve = p.resolve ?? identity;
  const { hidden } = useContext(GlimContext);
  const [pos, setPos] = useState<StepState>();
  const label: Build = pos?.label ?? run.actions.at(-1)?.label ?? run.frames.at(-1)?.label ?? "after";
  const shown = run.actions.filter((a) => a.label === label);
  const index = pos === undefined ? shown.length - 1 : Math.min(pos.index, shown.length - 1);
  const current = shown[index];
  const followLatest = p.live && pos === undefined;
  const frame = current === undefined || followLatest ? run.frames.filter((f) => f.label === label).at(-1) : frameFor(run.frames, current);
  const pageTitle = shown.slice(0, index + 1).reverse().find((a) => a.title !== undefined)?.title ?? "New tab";
  const step = (a: StepAction): void => setPos(stepReducer({ index: Math.max(index, 0), label }, a, shown.length));
  const builds = new Set(run.actions.map((a) => a.label));
  const show = (other: Build): void => {
    const paired = current === undefined ? undefined : pairedStep(run.actions, current, other);
    const target = paired === undefined ? undefined : run.actions[paired];
    step({ type: "show", label: other, index: target === undefined ? 0 : run.actions.filter((a) => a.label === other).indexOf(target) });
  };
  const sentence = current === undefined ? undefined : actionSentence(current);
  const say = sentence === undefined ? "Waiting for the browser check to start." : p.live ? `Checking now: ${sentence}` : `Step ${index + 1} of ${shown.length}: ${sentence}`;
  return (
    <section className="wb" aria-label="Witness browser">
      <div className="wb-glim">
        {hidden ? null : <GlimFigure {...figureFor(current?.result === "fail" ? "sign" : "stand")} size={44} />}
        <p className="speech wb-say" aria-live="polite">{say}</p>
      </div>
      <div className="wb-body">
        <div className="wb-window">
          <div className="wb-chrome">
            <span className="wb-dots" aria-hidden="true"><span className="wb-dot wb-dot-close" /><span className="wb-dot wb-dot-min" /><span className="wb-dot wb-dot-max" /></span>
            <span className="wb-tab"><span className="wb-tab-title">{pageTitle}</span></span>
            <span className={p.live ? "wb-badge wb-live" : "wb-badge"}>{`${p.live ? "LIVE" : "Replay"} · Chromium (Playwright)`}</span>
          </div>
          <div className="wb-address" aria-label="Address">{current?.url ?? "about:blank"}</div>
          <Screen run={run} current={current} src={frame === undefined ? undefined : resolve(frame.url)} hasFrame={frame !== undefined} empty={whyNoFrames(p.stages)} animate={!p.reducedMotion} />
          {p.live || shown.length === 0 ? null : (
            <div className="wb-controls">
              <button type="button" className="btn" onClick={() => step({ type: "back" })} disabled={index <= 0}>Step back</button>
              <span className="num muted">{index + 1} / {shown.length}</span>
              <button type="button" className="btn" onClick={() => step({ type: "forward" })} disabled={index >= shown.length - 1}>Step forward</button>
              {builds.size > 1 ? (
                <span className="wb-builds" role="group" aria-label="Build">
                  <button type="button" className="filter" aria-pressed={label === "before"} onClick={() => show("before")}>Broken build (before)</button>
                  <button type="button" className="filter" aria-pressed={label === "after"} onClick={() => show("after")}>Fixed build (after)</button>
                </span>
              ) : null}
            </div>
          )}
        </div>
        <ActionList actions={shown} index={index} run={run} resolve={resolve} onJump={(i) => step({ type: "jump", index: i })} />
      </div>
      <Why narration={p.narration} />
    </section>
  );
}

/** Frame URLs as object URLs fetched with the token; each is loaded once. */
function useFrameSources(): Resolve {
  const [urls, setUrls] = useState<Readonly<Record<string, string>>>({});
  const pending = useRef(new Set<string>());
  return (url) => {
    const got = urls[url];
    if (got === undefined && !pending.current.has(url)) {
      pending.current.add(url);
      api.objectUrl(url).then((o) => setUrls((m) => ({ ...m, [url]: o })), () => pending.current.delete(url));
    }
    return got;
  };
}

/** The panel for one case: the saved run for replay, or the live stream while Verify runs. */
export function WitnessBrowser(p: { readonly ws: string; readonly caseId: string; readonly stages: readonly Stage[]; readonly narration: readonly WhyNarration[]; readonly tick: number }) {
  const live = p.stages.find((s) => s.stage === "verify")?.status === "running";
  const [run, setRun] = useState<WitnessRunData>(emptyRun);
  const reducedMotion = useReducedMotion();
  const resolve = useFrameSources();
  useEffect(() => {
    setRun(emptyRun());
    if (live) {
      // The live stream starts with the whole run so far, then each record as it is written.
      return streamWitness(p.ws, p.caseId, (r) => setRun((old) => applyLive(old, r)));
    }
    let current = true;
    api.witness(p.ws, p.caseId).then((r) => current && setRun(r), () => current && setRun(emptyRun()));
    return () => {
      current = false;
    };
  }, [p.ws, p.caseId, live, live ? 0 : p.tick]);
  return <WitnessBrowserView run={run} live={live} stages={p.stages} narration={p.narration} reducedMotion={reducedMotion} resolve={resolve} />;
}
