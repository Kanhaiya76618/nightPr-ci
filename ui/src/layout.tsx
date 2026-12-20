import { useEffect, useState } from "react";
import { href, type Route, type Tab } from "./route.js";
import { Brand, type LogoCrew } from "./brand/LogoMark.js";
import { StopButton } from "./ui/StopButton.js";

export type Theme = "light" | "dark";
const THEME_KEY = "nc-theme";
const GLIM_HIDDEN_KEY = "nc-glim-hidden";

/** Dark by default; a choice of light is remembered in this browser. */
export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark"));
  useEffect(() => {
    document.documentElement.dataset["theme"] = theme;
    localStorage.setItem(THEME_KEY, theme);
  }, [theme]);
  return [theme, () => setTheme((t) => (t === "dark" ? "light" : "dark"))];
}

/** "Hide Glim", remembered in this browser. */
export function useGlimHidden(): [boolean, () => void] {
  const [hidden, setHidden] = useState(() => localStorage.getItem(GLIM_HIDDEN_KEY) === "1");
  useEffect(() => {
    localStorage.setItem(GLIM_HIDDEN_KEY, hidden ? "1" : "0");
  }, [hidden]);
  return [hidden, () => setHidden((h) => !h)];
}

export function useReducedMotion(): boolean {
  const query = "(prefers-reduced-motion: reduce)";
  const [reduced, setReduced] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const on = (): void => setReduced(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return reduced;
}

/** True while the tab is hidden: animations pause. */
export function usePageHidden(): boolean {
  const [hidden, setHidden] = useState(() => typeof document !== "undefined" && document.hidden);
  useEffect(() => {
    const on = (): void => setHidden(document.hidden);
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return hidden;
}

export interface TopBarProps {
  readonly ws: string;
  readonly workspaces: readonly string[];
  readonly watching: string;
  readonly crewStatus: string;
  readonly busy: boolean;
  /** The mark's state, from the same crew status (and the stop request). */
  readonly logoCrew: LogoCrew;
  readonly needsYou: boolean;
  readonly theme: Theme;
  readonly onTheme: () => void;
  readonly glimHidden: boolean;
  readonly onGlim: () => void;
  readonly onSignOut: () => void;
}

export function TopBar(p: TopBarProps) {
  const still = useReducedMotion() || usePageHidden();
  return (
    <header className="topbar">
      <Brand href={href.home(p.ws)} crew={p.logoCrew} needsYou={p.needsYou} still={still} />
      <label className="ws-switch">
        <span className="sr-only">Workspace</span>
        <select value={p.ws} onChange={(e) => (location.hash = href.home(e.target.value))}>
          {p.workspaces.map((w) => <option key={w} value={w}>{w}</option>)}
        </select>
      </label>
      <span className="on-duty"><span aria-hidden="true" className="on-duty-dot">●</span> On duty, watching {p.watching}</span>
      <span className={p.busy ? "crew crew-busy" : "crew"}><span aria-hidden="true">{p.busy ? "●" : "○"}</span> {p.crewStatus}{p.busy ? ", busy" : ""}</span>
      <span className="topbar-end">
        <button type="button" className="btn btn-quiet" onClick={p.onGlim}>{p.glimHidden ? "Show Glim" : "Hide Glim"}</button>
        <button type="button" className="btn btn-quiet" onClick={p.onTheme} aria-label={`Switch to ${p.theme === "dark" ? "light" : "dark"} mode`}>
          <span aria-hidden="true">{p.theme === "dark" ? "☀" : "☾"}</span> {p.theme === "dark" ? "Light" : "Dark"}
        </button>
        <button type="button" className="btn btn-quiet" onClick={p.onSignOut}>Sign out</button>
        <StopButton ws={p.ws} />
      </span>
    </header>
  );
}

const TABS: readonly { readonly tab: Tab; readonly label: string; readonly tour?: string }[] = [
  { tab: "case", label: "Case" },
  { tab: "stages", label: "Stage View" },
  { tab: "console", label: "Live console" },
  { tab: "report", label: "Morning report", tour: "report" },
  { tab: "theatre", label: "Night Theatre", tour: "theatre" },
];

function tabHref(ws: string, tab: Tab, caseId: string | undefined): string {
  if (tab === "case") {
    return caseId === undefined ? href.home(ws) : href.case(ws, caseId);
  }
  if (tab === "theatre") {
    return href.theatre(ws, caseId);
  }
  return tab === "stages" ? href.stages(ws) : tab === "console" ? href.console(ws) : href.report(ws);
}

/** The views of the console as tabs (links: each is a route). */
export function Tabs({ route, ws, caseId }: { readonly route: Route; readonly ws: string; readonly caseId?: string }) {
  return (
    <nav className="tabs" aria-label="Views">
      {TABS.map((t) => (
        <a key={t.tab} className="tab" href={tabHref(ws, t.tab, caseId)} aria-current={route.tab === t.tab ? "page" : undefined} data-tour={t.tour}>{t.label}</a>
      ))}
    </nav>
  );
}
