/**
 * The NightCrawler mark: Glim's cube head on a charcoal tile, tilted a little, with its wide visor and two square
 * lantern-yellow eyes, an antenna with a lit lantern bulb, and under it a pipeline line with three stage dots (two
 * passed, one working). Drawn on a 32-unit grid. At 16px only the tile, the head and the eyes remain, so it still reads
 * as Glim. `ui/public/favicon.svg` is the 16px drawing with fixed colours.
 *
 * Alive but quiet (CSS only): the eyes blink every ~8 s; the bulb pulses while the crew works and is off when the crew
 * is stopped; the amber dot pulses when a case needs you. `still` (reduced motion, hidden tab) stops all of it.
 */
export type LogoCrew = "working" | "idle" | "stopped";

/** The mark's state from the crew status the top bar shows: stopped wins, then working. */
export function logoState(s: { readonly busy: boolean; readonly stopping: boolean; readonly needsYou: boolean }): LogoCrew {
  if (s.stopping) {
    return "stopped";
  }
  return s.busy ? "working" : "idle";
}

export interface LogoMarkProps {
  readonly size?: number;
  readonly crew?: LogoCrew;
  readonly needsYou?: boolean;
  readonly still?: boolean;
}

/** Glim's head: the same cube, visor and square eyes as the desk scene. */
function Head({ compact }: { readonly compact: boolean }) {
  // At 16px the head fills more of the tile and sits in its middle.
  const transform = compact ? "translate(16 16) scale(1.25) translate(-16 -15) rotate(-6 16 15)" : "rotate(-6 16 15)";
  return (
    <g className="logo-head-group" transform={transform}>
      {compact ? null : (
        <>
          <rect className="logo-antenna" x="15.4" y="4.6" width="1.2" height="4" />
          <circle className="logo-halo" cx="16" cy="4.2" r="3" />
          <circle className="logo-bulb" cx="16" cy="4.2" r="1.6" />
        </>
      )}
      <rect className="logo-head" x="8" y="8.5" width="16" height="13" rx="2.5" />
      <rect className="logo-visor" x="9.5" y="11" width="13" height="5.5" rx="1.5" />
      <g className="logo-eyes">
        <rect className="logo-eye" x="11.5" y="12.5" width="2.5" height="2.5" />
        <rect className="logo-eye" x="18" y="12.5" width="2.5" height="2.5" />
      </g>
    </g>
  );
}

export function LogoMark({ size = 32, crew = "idle", needsYou = false, still = false }: LogoMarkProps) {
  const compact = size <= 16;
  const classes = ["logo-mark", `logo-${crew}`, needsYou ? "logo-needs" : "", still ? "logo-still" : ""].filter((c) => c !== "").join(" ");
  return (
    <svg className={classes} role="img" aria-label="NightCrawler" viewBox="0 0 32 32" width={size} height={size}>
      <title>NightCrawler</title>
      <rect className="logo-tile" x="0.5" y="0.5" width="31" height="31" rx="7" />
      <Head compact={compact} />
      {compact ? null : (
        <g className="logo-pipeline">
          <rect className="logo-pipe" x="8" y="25.5" width="16" height="1" />
          <circle className="logo-dot logo-dot-done" cx="10" cy="26" r="1.5" />
          <circle className="logo-dot logo-dot-done" cx="16" cy="26" r="1.5" />
          <circle className="logo-dot logo-dot-working" cx="22" cy="26" r="1.5" />
        </g>
      )}
    </svg>
  );
}

export interface BrandProps {
  readonly href: string;
  readonly crew: LogoCrew;
  readonly needsYou: boolean;
  readonly still: boolean;
}

/** The home link: the mark (its accessible name), 8px, then the Night/Crawler wordmark on the visor's line. */
export function Brand({ href, crew, needsYou, still }: BrandProps) {
  return (
    <a className="brand" href={href}>
      <LogoMark size={32} crew={crew} needsYou={needsYou} still={still} />
      <span className="wordmark" aria-hidden="true"><span className="wm-night">Night</span><span className="wm-crawler">Crawler</span></span>
    </a>
  );
}
