import { useEffect, useState } from "react";
import { href, type Route, type Tab } from "./route.js";
import { StopButton } from "./ui/StopButton.js";

/** The moon logo: a lantern-yellow crescent on a charcoal disc, drawn inline. */
export function Logo() {
  return (
    <svg className="logo" aria-hidden="true" viewBox="0 0 32 32" width="26" height="26">
      <circle cx="16" cy="16" r="14" className="logo-disc" />
      <path d="M20 6a11 11 0 1 0 6 17A9 9 0 0 1 20 6z" className="logo-moon" />
    </svg>
  );
}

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

export interface TopBarProps {
  readonly ws: string;
  readonly workspaces: readonly string[];
  readonly watching: string;
  readonly crewStatus: string;
  readonly busy: boolean;
  readonly theme: Theme;
  readonly onTheme: () => void;
  readonly glimHidden: boolean;
  readonly onGlim: () => void;
  readonly onSignOut: () => void;
}

export function TopBar(p: TopBarProps) {
  return (
    <header className="topbar">
      <a className="brand" href={href.home(p.ws)}><Logo /> <span>NightCrawler</span></a>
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
