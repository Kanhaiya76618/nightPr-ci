import { useEffect, useState, type ReactNode } from "react";
import { breadcrumb, href, type Route } from "./route.js";

export interface SideItem {
  readonly icon: string;
  readonly label: string;
  readonly href: string;
  readonly current?: boolean;
  readonly tour?: string;
}

/** The moon logo: a crescent with a small glow, drawn inline (no image file, no borrowed mark). */
export function Logo() {
  return (
    <svg className="logo" aria-hidden="true" viewBox="0 0 32 32" width="28" height="28">
      <circle cx="16" cy="16" r="13" className="logo-disc" />
      <path d="M20 6a11 11 0 1 0 6 17A9 9 0 0 1 20 6z" className="logo-moon" />
      <circle cx="22.5" cy="11" r="1.6" className="logo-star" />
    </svg>
  );
}

export type Theme = "light" | "dark";
const THEME_KEY = "nc-theme";

/** Light/dark, remembered in this browser; the first visit follows the system setting. */
export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "light" || saved === "dark") {
      return saved;
    }
    return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });
  useEffect(() => {
    document.documentElement.dataset["theme"] = theme;
    localStorage.setItem(THEME_KEY, theme);
  }, [theme]);
  return [theme, () => setTheme((t) => (t === "dark" ? "light" : "dark"))];
}

export interface HeaderProps {
  readonly ws: string;
  readonly workspaces: readonly string[];
  readonly crewStatus: string;
  readonly busy: boolean;
  readonly theme: Theme;
  readonly onTheme: () => void;
  readonly onSearch: (query: string) => void;
  readonly onSignOut: () => void;
}

export function Header(p: HeaderProps) {
  const [query, setQuery] = useState("");
  return (
    <header className="topbar">
      <a className="brand" href="#/"><Logo /> <span>NightCrawler</span></a>
      <label className="ws-switch">
        <span className="sr-only">Workspace</span>
        <select value={p.ws} onChange={(e) => (location.hash = href.dashboard(e.target.value))}>
          {p.workspaces.map((w) => <option key={w} value={w}>{w}</option>)}
        </select>
      </label>
      <form className="search" role="search" onSubmit={(e) => { e.preventDefault(); p.onSearch(query.trim()); }}>
        <label className="sr-only" htmlFor="nc-search">Search cases</label>
        <input id="nc-search" type="search" placeholder="Search cases" value={query} onChange={(e) => setQuery(e.target.value)} />
      </form>
      <span className={`crew-status${p.busy ? " crew-busy" : ""}`}>
        <span aria-hidden="true">{p.busy ? "●" : "○"}</span> {p.crewStatus}
      </span>
      <button type="button" className="topbar-btn" onClick={p.onTheme} aria-label={`Switch to ${p.theme === "dark" ? "light" : "dark"} mode`}>
        <span aria-hidden="true">{p.theme === "dark" ? "☀" : "☾"}</span> {p.theme === "dark" ? "Light" : "Dark"}
      </button>
      <button type="button" className="topbar-btn" onClick={p.onSignOut}>Sign out</button>
    </header>
  );
}

export function Breadcrumb({ route }: { readonly route: Route }) {
  const crumbs = breadcrumb(route);
  return (
    <nav className="breadcrumb" aria-label="Breadcrumb">
      <ol>
        {crumbs.map((c, i) => (
          <li key={c.href}>
            <a href={c.href} aria-current={i === crumbs.length - 1 ? "page" : undefined}>{c.label}</a>
          </li>
        ))}
      </ol>
    </nav>
  );
}

/** The left task list, Jenkins style: icon + label, the current one marked. */
export function Sidebar({ items, label }: { readonly items: readonly SideItem[]; readonly label: string }) {
  return (
    <nav className="tasks" aria-label={label}>
      <ul>
        {items.map((i) => (
          <li key={i.href + i.label}>
            <a href={i.href} aria-current={i.current === true ? "page" : undefined} data-tour={i.tour}>
              <span className="task-icon" aria-hidden="true">{i.icon}</span> {i.label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** Sidebar, main content and an optional right column. */
export function PageLayout({ sidebar, aside, children }: { readonly sidebar: ReactNode; readonly aside?: ReactNode; readonly children: ReactNode }) {
  return (
    <div className={aside === undefined ? "page" : "page page-aside"}>
      {sidebar}
      <main id="main" className="content">{children}</main>
      {aside === undefined ? null : <aside className="side-panels">{aside}</aside>}
    </div>
  );
}

/** A titled box, like the side panels of a classic CI dashboard. */
export function Panel({ title, children, tour }: { readonly title: string; readonly children: ReactNode; readonly tour?: string }) {
  return (
    <section className="panel" data-tour={tour}>
      <h2 className="panel-title">{title}</h2>
      <div className="panel-body">{children}</div>
    </section>
  );
}
