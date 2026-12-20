/**
 * Hash routes; each tab of the case console is one.
 *   #/<ws>                         Case tab, newest case
 *   #/<ws>/case/<id>[/<stage>]     Case tab, one case (and its selected stage)
 *   #/<ws>/stages                  Stage View
 *   #/<ws>/console                 Live console
 *   #/<ws>/report[/<night>]        Morning report
 *   #/<ws>/theatre[/<id>]          Night Theatre
 */
export type Tab = "case" | "stages" | "console" | "report" | "theatre";

export interface Route {
  readonly ws?: string;
  readonly tab: Tab;
  /** Case id (case, theatre) or night (report). */
  readonly id?: string;
  /** The selected stage of a case. */
  readonly stage?: string;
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

const TABS: ReadonlySet<string> = new Set(["case", "stages", "console", "report", "theatre"]);

export function parseRoute(hash: string): Route {
  const [, wsPart, tabPart, a, b] = hash.replace(/^#/, "").split("/");
  const ws = decode(wsPart);
  const tab = (TABS.has(tabPart ?? "") ? tabPart : "case") as Tab;
  const id = decode(a);
  const stage = tab === "case" ? decode(b) : undefined;
  return {
    ...(ws === undefined ? {} : { ws }),
    tab,
    ...(id === undefined ? {} : { id }),
    ...(stage === undefined ? {} : { stage }),
  };
}

const seg = encodeURIComponent;
const tail = (part: string | undefined): string => (part === undefined ? "" : `/${seg(part)}`);

export const href = {
  home: (ws: string): string => `#/${seg(ws)}`,
  case: (ws: string, id: string, stage?: string): string => `#/${seg(ws)}/case/${seg(id)}${tail(stage)}`,
  stages: (ws: string): string => `#/${seg(ws)}/stages`,
  console: (ws: string): string => `#/${seg(ws)}/console`,
  report: (ws: string, night?: string): string => `#/${seg(ws)}/report${tail(night)}`,
  theatre: (ws: string, id?: string): string => `#/${seg(ws)}/theatre${tail(id)}`,
};
