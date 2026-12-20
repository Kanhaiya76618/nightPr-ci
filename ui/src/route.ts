/**
 * Hash routes. The read model has no repo on a case, so each workspace has one job, "all repos" (`ALL_REPOS`);
 * a `repo` field on a case would name the job instead.
 *   #/<ws>                    Dashboard
 *   #/<ws>/all[/<section>]    Repo page (Stage View and its sidebar sections)
 *   #/<ws>/case/<id>[/<sec>]  Case page
 *   #/<ws>/console            Live console
 *   #/<ws>/report[/<night>]   Morning report
 */
export const ALL_REPOS = "all";
export const ALL_REPOS_LABEL = "all repos";

export type Page = "dashboard" | "repo" | "case" | "console" | "report";

export interface Route {
  readonly ws?: string;
  readonly page: Page;
  readonly id?: string;
  readonly section?: string;
}

const decode = (s: string | undefined): string | undefined => {
  if (s === undefined || s === "") {
    return undefined;
  }
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
};

export function parseRoute(hash: string): Route {
  const [, wsPart, page, a, b] = hash.replace(/^#/, "").split("/");
  const ws = decode(wsPart);
  const base = ws === undefined ? {} : { ws };
  switch (page) {
    case ALL_REPOS:
      return { ...base, page: "repo", ...opt("section", decode(a)) };
    case "case": {
      const id = decode(a);
      return id === undefined ? { ...base, page: "dashboard" } : { ...base, page: "case", id, ...opt("section", decode(b)) };
    }
    case "console":
      return { ...base, page: "console" };
    case "report":
      return { ...base, page: "report", ...opt("id", decode(a)) };
    default:
      return { ...base, page: "dashboard" };
  }
}

function opt<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, string>);
}

const seg = encodeURIComponent;

export const href = {
  dashboard: (ws: string): string => `#/${seg(ws)}`,
  repo: (ws: string, section?: string): string => `#/${seg(ws)}/${ALL_REPOS}${section === undefined ? "" : `/${seg(section)}`}`,
  case: (ws: string, id: string, section?: string): string => `#/${seg(ws)}/case/${seg(id)}${section === undefined ? "" : `/${seg(section)}`}`,
  console: (ws: string): string => `#/${seg(ws)}/console`,
  report: (ws: string, night?: string): string => `#/${seg(ws)}/report${night === undefined ? "" : `/${seg(night)}`}`,
};

export interface Crumb {
  readonly label: string;
  readonly href: string;
}

/** Dashboard › <ws> › <repo> › #<case>, each a link. */
export function breadcrumb(route: Route): readonly Crumb[] {
  const crumbs: Crumb[] = [{ label: "Dashboard", href: "#/" }];
  const ws = route.ws;
  if (ws === undefined) {
    return crumbs;
  }
  crumbs.push({ label: ws, href: href.dashboard(ws) });
  if (route.page === "repo" || route.page === "case") {
    crumbs.push({ label: ALL_REPOS_LABEL, href: href.repo(ws) });
  }
  if (route.page === "case" && route.id !== undefined) {
    crumbs.push({ label: `#${route.id}`, href: href.case(ws, route.id) });
  }
  if (route.page === "console") {
    crumbs.push({ label: "Live console", href: href.console(ws) });
  }
  if (route.page === "report") {
    crumbs.push({ label: route.id === undefined ? "Morning report" : `Morning report ${route.id}`, href: href.report(ws, route.id) });
  }
  return crumbs;
}
