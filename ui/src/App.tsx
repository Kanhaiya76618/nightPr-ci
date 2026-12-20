import { useEffect, useReducer, useState } from "react";
import { api, isAuthError, streamEvents } from "./api.js";
import { Glim } from "./guide/Glim.js";
import { Tour } from "./guide/GuideTour.js";
import { INITIAL_GUIDE_STATE, guideState } from "./guide/guideState.js";
import { Breadcrumb, Header, useTheme } from "./layout.js";
import { crew, crewStatus, type LogLine } from "./log-model.js";
import { CasePage } from "./pages/CasePage.js";
import { LiveConsole } from "./pages/Console.js";
import { Dashboard } from "./pages/Dashboard.js";
import { RepoPage } from "./pages/RepoPage.js";
import { ReportPage } from "./pages/Report.js";
import { parseRoute, type Route } from "./route.js";
import { clearToken, getToken, setToken } from "./token.js";
import { Skeleton } from "./ui/EmptyState.js";
import { SignIn } from "./ui/SignIn.js";
import { useLoad } from "./ui/useLoad.js";

/** After this long with no event, Glim settles back to idle. */
const IDLE_AFTER_MS = 8_000;
/** Most night-log lines kept in the browser (oldest dropped). */
const MAX_LINES = 5_000;
/** Events that change what the read model shows: pages reload on these only. */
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

type Auth = { readonly state: "checking" } | { readonly state: "signin"; readonly error?: string } | { readonly state: "ok"; readonly workspaces: readonly string[] };

/** Which workspaces the token (or the public demo) can read; a refused or missing token means the sign-in card. */
function useAuth(attempt: number): Auth {
  const [auth, setAuth] = useState<Auth>({ state: "checking" });
  useEffect(() => {
    let live = true;
    const hadToken = getToken() !== "";
    api.workspaces().then(
      (workspaces) => {
        if (!live) {
          return;
        }
        if (workspaces.length > 0) {
          setAuth({ state: "ok", workspaces });
        } else {
          setAuth(hadToken ? { state: "signin", error: "That token can't read any workspace." } : { state: "signin" });
        }
      },
      (error: unknown) => {
        if (live) {
          const refused = isAuthError(error);
          setAuth({ state: "signin", ...(hadToken || !refused ? { error: refused ? "That token was refused." : `The API did not answer: ${String(error)}` } : {}) });
        }
      },
    );
    return () => {
      live = false;
    };
  }, [attempt]);
  return auth;
}

/** The workspace's night log over SSE, feeding Glim, the console and the derived durations. */
function useNightLog(ws: string, dispatch: (e: Parameters<typeof guideState>[1]) => void) {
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
  const [glim, dispatch] = useReducer(guideState, INITIAL_GUIDE_STATE);
  const [query, setQuery] = useState("");
  const workspaces = auth.state === "ok" ? auth.workspaces : [];
  const ws = route.ws !== undefined && workspaces.includes(route.ws) ? route.ws : workspaces[0] ?? "";
  const log = useNightLog(ws, dispatch);

  if (auth.state !== "ok") {
    return auth.state === "checking"
      ? <div className="signin-page"><Skeleton rows={3} /></div>
      : <SignIn onSignIn={(token) => { setToken(token); setAttempt((a) => a + 1); }} {...(auth.error === undefined ? {} : { error: auth.error })} />;
  }
  const executors = crew(log.lines);
  const shown: Route = { ...route, ws };
  return (
    <div className="app">
      <a className="skip-link" href="#main">Skip to content</a>
      <Header
        ws={ws} workspaces={workspaces} crewStatus={crewStatus(executors)} busy={executors.some((e) => e.busy)}
        theme={theme} onTheme={toggleTheme}
        onSearch={(q) => { setQuery(q); location.hash = `#/${encodeURIComponent(ws)}`; }}
        onSignOut={() => { clearToken(); setAttempt((a) => a + 1); }}
      />
      <Breadcrumb route={shown} />
      <div className="app-body">
        <PageFor route={shown} ws={ws} workspaces={workspaces} query={query} log={log} />
      </div>
      <footer className="footer">
        <span className="muted">NightCrawler · read-only view of the night log</span>
        <Glim state={glim} />
      </footer>
      <Tour />
    </div>
  );
}

interface PageProps {
  readonly route: Route;
  readonly ws: string;
  readonly workspaces: readonly string[];
  readonly query: string;
  readonly log: { readonly lines: readonly LogLine[]; readonly tick: number; readonly connected: boolean };
}

function PageFor({ route, ws, workspaces, query, log }: PageProps) {
  const { lines, tick } = log;
  switch (route.page) {
    case "case":
      return <CasePage ws={ws} id={route.id ?? ""} tick={tick} lines={lines} {...(route.section === undefined ? {} : { section: route.section })} />;
    case "repo":
      return <RepoPage ws={ws} tick={tick} lines={lines} {...(route.section === undefined ? {} : { section: route.section })} />;
    case "console":
      return <LiveConsole ws={ws} workspaces={workspaces} lines={lines} connected={log.connected} />;
    case "report":
      return <ReportRoute ws={ws} tick={tick} {...(route.id === undefined ? {} : { night: route.id })} />;
    default:
      return <Dashboard ws={ws} tick={tick} lines={lines} query={query} />;
  }
}

function ReportRoute({ ws, night, tick }: { readonly ws: string; readonly night?: string; readonly tick: number }) {
  const { data } = useLoad(() => api.cases(ws), `${ws}:${tick}`);
  return data === undefined ? <Skeleton rows={4} /> : <ReportPage ws={ws} cases={data} {...(night === undefined ? {} : { night })} />;
}
