import { useEffect, useReducer, useState } from "react";
import { api, isAuthError, streamEvents, type CaseRow } from "./api.js";
import { CaseView } from "./case/CaseView.js";
import { CasesColumn } from "./case/CasesColumn.js";
import { Tour } from "./guide/GuideTour.js";
import { INITIAL_GUIDE_STATE, guideState } from "./guide/guideState.js";
import { Tabs, TopBar, useGlimHidden, useReducedMotion, useTheme, type Theme } from "./layout.js";
import { crew, crewSentence, crewStatus, type LogLine } from "./log-model.js";
import { LiveConsole } from "./pages/Console.js";
import { ReportTab } from "./pages/Report.js";
import { StageViewTab } from "./pages/StageView.js";
import { TheatreTab } from "./pages/Theatre.js";
import { parseRoute, type Route } from "./route.js";
import { logout } from "./login.js";
import { clearToken, getToken, setToken } from "./token.js";
import { EmptyState, NO_CASES, Skeleton } from "./ui/EmptyState.js";
import { GlimLedge } from "./guide/GlimDesk.js";
import { crewStateOf } from "./guide/glim-pose.js";
import { logoState } from "./brand/LogoMark.js";
import { href } from "./route.js";
import { GlimContext, type DeskSource } from "./guide/glim-context.js";
import { ColumnResizer, useCasesWidth } from "./ui/ColumnResizer.js";
import { SignIn, type SignInFailure } from "./ui/SignIn.js";
import { useLoad } from "./ui/useLoad.js";

/** After this long with no event, Glim settles back to idle. */
const IDLE_AFTER_MS = 8_000;
/** Most night-log lines kept in the browser (oldest dropped). */
const MAX_LINES = 5_000;
/** Events that change what the read model shows: views reload on these only. */
const RELOAD_PREFIXES = ["case.", "stage.", "narrate"];

function useHash(): string {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = (): void => setHash(location.hash);
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return hash;
}

type Auth = { readonly state: "checking" } | { readonly state: "signin"; readonly failure?: SignInFailure } | { readonly state: "ok"; readonly workspaces: readonly string[] };

/** Which workspaces the token (or the public demo) can read; a refused or missing token means the sign-in page. */
function useAuth(attempt: number): Auth {
  const [auth, setAuth] = useState<Auth>({ state: "checking" });
  useEffect(() => {
    let live = true;
    const hadToken = getToken() !== "";
    api.workspaces().then(
      (workspaces) => {
        if (live) {
          const empty = hadToken ? { state: "signin" as const, failure: { message: "That sign-in has ended, or its token can't read any workspace." } } : { state: "signin" as const };
          setAuth(workspaces.length > 0 ? { state: "ok", workspaces } : empty);
        }
      },
      (error: unknown) => {
        if (live) {
          const refused = isAuthError(error);
          setAuth({ state: "signin", ...(hadToken || !refused ? { failure: { message: refused ? "That token was refused." : `The API did not answer: ${String(error)}` } } : {}) });
        }
      },
    );
    return () => {
      live = false;
    };
  }, [attempt]);
  return auth;
}

interface NightLog {
  readonly lines: readonly LogLine[];
  readonly tick: number;
  readonly connected: boolean;
}

/** The workspace's night log over SSE, feeding Glim, the console and the derived durations. `onLost` runs when it drops. */
function useNightLog(ws: string, dispatch: (e: Parameters<typeof guideState>[1]) => void, onLost: () => void): NightLog {
  const [lines, setLines] = useState<readonly LogLine[]>([]);
  const [tick, setTick] = useState(0);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    setLines([]);
    if (ws === "") {
      return undefined;
    }
    let idle: ReturnType<typeof setTimeout> | undefined;
    const stop = streamEvents(ws, (e) => {
      dispatch(e);
      setConnected(true);
      setLines((old) => [...old.slice(-(MAX_LINES - 1)), e]);
      if (RELOAD_PREFIXES.some((p) => e.event.startsWith(p))) {
        setTick((t) => t + 1);
      }
      clearTimeout(idle);
      idle = setTimeout(() => dispatch({ event: "idle" }), IDLE_AFTER_MS);
    }, () => {
      setConnected(false);
      dispatch({ event: "stream.lost" });
      onLost();
    });
    return () => {
      clearTimeout(idle);
      stop();
    };
  }, [ws]);
  return { lines, tick, connected };
}

export function App() {
  const route = parseRoute(useHash());
  const [attempt, setAttempt] = useState(0);
  const auth = useAuth(attempt);
  const [theme, toggleTheme] = useTheme();
  const [glimHidden, toggleGlim] = useGlimHidden();
  const recheck = (): void => setAttempt((a) => a + 1);
  if (auth.state === "checking") {
    return <div className="signin-page"><Skeleton rows={3} /></div>;
  }
  if (auth.state === "signin") {
    return (
      <GlimContext.Provider value={{ hidden: glimHidden }}>
        <SignIn
          onSignIn={(token) => { setToken(token); recheck(); }} theme={theme} onTheme={toggleTheme}
          {...(auth.failure === undefined ? {} : { failure: auth.failure })}
        />
      </GlimContext.Provider>
    );
  }
  const signOut = (): void => {
    const token = getToken();
    clearToken();
    void logout(token);
    recheck();
  };
  return (
    <Console
      route={route} workspaces={auth.workspaces} onSignOut={signOut} onAccessEnded={recheck}
      theme={theme} onTheme={toggleTheme} glimHidden={glimHidden} onGlim={toggleGlim}
    />
  );
}

/** The crew state Glim's desk reads: the stream, the cases, the stop request and whether the night's report exists. */
function useDeskSource(ws: string, cases: readonly CaseRow[] | undefined, log: NightLog, reducedMotion: boolean): DeskSource {
  const night = [...new Set((cases ?? []).map((c) => c.night))].sort((a, b) => b.localeCompare(a))[0];
  const { data: crewInfo } = useLoad(() => api.crew(), `crew:${log.tick}`);
  const { data: reportReady } = useLoad(
    () => (night === undefined ? Promise.resolve(false) : api.report(ws, night).then(() => true, () => false)),
    `${ws}:${night ?? ""}:${log.tick}`,
  );
  return {
    state: crewStateOf({ lines: log.lines, cases: cases ?? [], stopping: crewInfo?.stopping ?? false, reportReady: reportReady === true }),
    reportHref: href.report(ws, night),
    reducedMotion,
  };
}

interface ConsoleProps {
  readonly route: Route;
  readonly workspaces: readonly string[];
  readonly onSignOut: () => void;
  /** The session is over, or may no longer read this workspace. */
  readonly onAccessEnded: () => void;
  readonly theme: Theme;
  readonly onTheme: () => void;
  readonly glimHidden: boolean;
  readonly onGlim: () => void;
}

function Console({ route, workspaces, onSignOut, onAccessEnded, theme, onTheme, glimHidden, onGlim }: ConsoleProps) {
  const reducedMotion = useReducedMotion();
  const [glim, dispatch] = useReducer(guideState, INITIAL_GUIDE_STATE);
  const ws = route.ws !== undefined && workspaces.includes(route.ws) ? route.ws : workspaces[0] ?? "";
  // A dropped stream is either an API that is away (keep the page) or a session that ended (sign in again).
  const log = useNightLog(ws, dispatch, () => {
    api.workspaces().then((now) => (now.includes(ws) ? undefined : onAccessEnded()), () => undefined);
  });
  const { data: cases } = useLoad(() => api.cases(ws), `${ws}:${log.tick}`);
  const executors = crew(log.lines);
  const caseId = route.tab === "case" || route.tab === "theatre" ? route.id ?? cases?.[0]?.caseId : undefined;
  const repos = [...new Set((cases ?? []).flatMap((c) => (c.repo === undefined ? [] : [c.repo])))];
  const noCaseOpen = route.tab === "stages" || route.tab === "console" || route.tab === "report";
  const desk = useDeskSource(ws, cases, log, reducedMotion);
  const casesWidth = useCasesWidth();
  return (
    <GlimContext.Provider value={{ hidden: glimHidden, desk }}>
    <div className="app">
      <a className="skip-link" href="#main">Skip to content</a>
      <TopBar
        ws={ws} workspaces={workspaces} watching={repos.length > 0 ? repos.join(", ") : `all repos of ${ws}`}
        crewStatus={crewStatus(executors)} busy={executors.some((e) => e.busy)}
        logoCrew={logoState({ busy: executors.some((e) => e.busy), stopping: desk.state.stopping, needsYou: desk.state.needsYou })} needsYou={desk.state.needsYou}
        theme={theme} onTheme={onTheme} glimHidden={glimHidden} onGlim={onGlim} onSignOut={onSignOut}
      />
      <div className={casesWidth.resizing ? "layout layout-resizing" : "layout"} style={casesWidth.style}>
        <CasesColumn ws={ws} cases={cases} lines={log.lines} {...(caseId === undefined ? {} : { selected: caseId })} />
        <ColumnResizer {...casesWidth.props} />
        <main id="main" className="main">
          <Tabs route={route} ws={ws} {...(caseId === undefined ? {} : { caseId })} />
          <div className="view">
            <View
              route={route} ws={ws} workspaces={workspaces} cases={cases} caseId={caseId} log={log}
              reducedMotion={reducedMotion} glimHidden={glimHidden} asleep={glim.mood === "asleep"}
            />
          </div>
          {noCaseOpen ? <GlimLedge text={crewSentence(executors, ws)} /> : null}
        </main>
      </div>
      <Tour />
    </div>
    </GlimContext.Provider>
  );
}

interface ViewProps {
  readonly route: Route;
  readonly ws: string;
  readonly workspaces: readonly string[];
  readonly cases: readonly CaseRow[] | undefined;
  readonly caseId: string | undefined;
  readonly log: NightLog;
  readonly reducedMotion: boolean;
  readonly glimHidden: boolean;
  readonly asleep: boolean;
}

function View(p: ViewProps) {
  const { lines, tick } = p.log;
  if (p.route.tab === "console") {
    return <LiveConsole ws={p.ws} workspaces={p.workspaces} lines={lines} connected={p.log.connected} />;
  }
  if (p.cases === undefined) {
    return <Skeleton rows={6} />;
  }
  switch (p.route.tab) {
    case "stages":
      return <StageViewTab ws={p.ws} cases={p.cases} tick={tick} lines={lines} />;
    case "report":
      return <ReportTab ws={p.ws} cases={p.cases} {...(p.route.id === undefined ? {} : { night: p.route.id })} />;
    case "theatre":
      return <TheatreTab ws={p.ws} id={p.caseId} tick={tick} />;
    default:
      return p.caseId === undefined
        ? <EmptyState text={NO_CASES} action={{ href: `#/${encodeURIComponent(p.ws)}/console`, label: "Watch the live console" }} />
        : (
          <CaseView
            ws={p.ws} id={p.caseId} tick={tick} lines={lines} reducedMotion={p.reducedMotion} asleep={p.asleep}
            {...(p.route.stage === undefined ? {} : { stage: p.route.stage })} {...(p.route.step === undefined ? {} : { step: p.route.step })}
            {...(p.route.line === undefined ? {} : { line: p.route.line })}
          />
        );
  }
}
