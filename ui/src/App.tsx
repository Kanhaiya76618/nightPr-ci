import { useEffect, useReducer, useState } from "react";
import { api, getToken, setToken, streamEvents } from "./api.js";
import { Glim } from "./guide/Glim.js";
import { Tour } from "./guide/GuideTour.js";
import { INITIAL_GUIDE_STATE, guideState } from "./guide/guideState.js";
import { CasePage, Dashboard, StageView } from "./pages.js";

/** After this long with no event, Glim settles back to idle. */
const IDLE_AFTER_MS = 8_000;

function useHash(): string {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = (): void => setHash(location.hash);
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return hash;
}

export function App() {
  const hash = useHash();
  const [workspaces, setWorkspaces] = useState<string[]>([]);
  const [tokenInput, setTokenInput] = useState(getToken());
  const [tick, setTick] = useState(0);
  const [glim, dispatch] = useReducer(guideState, INITIAL_GUIDE_STATE);
  const [, wsFromHash, page, id] = hash.split("/");
  const ws = wsFromHash ?? workspaces[0] ?? "";

  useEffect(() => {
    api.workspaces().then(setWorkspaces, () => setWorkspaces([]));
  }, [tick]);

  useEffect(() => {
    if (ws === "") {
      return undefined;
    }
    let idle: ReturnType<typeof setTimeout> | undefined;
    const stop = streamEvents(ws, (e) => {
      dispatch(e);
      setTick((t) => t + 1);
      clearTimeout(idle);
      idle = setTimeout(() => dispatch({ event: "idle" }), IDLE_AFTER_MS);
    }, () => dispatch({ event: "stream.lost" }));
    return () => {
      clearTimeout(idle);
      stop();
    };
  }, [ws]);

  return (
    <div className="app">
      <header>
        <h1>🌙 NightCrawler</h1>
        <nav aria-label="Workspace">
          <select value={ws} onChange={(e) => (location.hash = `#/${e.target.value}`)} aria-label="Workspace">
            {workspaces.map((w) => <option key={w} value={w}>{w}</option>)}
          </select>
          <a href={`#/${ws}`}>Dashboard</a> <a href={`#/${ws}/stages`}>Stage View</a>
        </nav>
        <form onSubmit={(e) => { e.preventDefault(); setToken(tokenInput); setTick((t) => t + 1); }}>
          <input type="password" value={tokenInput} onChange={(e) => setTokenInput(e.target.value)} placeholder="API token" aria-label="API token" />
          <button type="submit">Use token</button>
        </form>
      </header>
      <main>
        {ws === "" ? <p>No workspace visible. Enter an API token.</p> : null}
        {ws !== "" && page === "case" && id !== undefined ? <CasePage ws={ws} id={id} tick={tick} /> : null}
        {ws !== "" && page === "stages" ? <StageView ws={ws} tick={tick} /> : null}
        {ws !== "" && page !== "case" && page !== "stages" ? <Dashboard ws={ws} tick={tick} /> : null}
      </main>
      <Glim state={glim} />
      <Tour />
    </div>
  );
}
