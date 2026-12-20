/**
 * The NightCrawler mark: a crescent moon whose inner curve carries a CI pipeline line with three stage dots, the
 * middle one lit lantern-yellow like a light moving along it. Drawn on a 32-unit grid so it reads at 16px and 32px.
 * `ui/public/favicon.svg` is the same drawing with fixed colours.
 */
export function Logo({ size = 32 }: { readonly size?: number }) {
  return (
    <svg className="logo" role="img" aria-label="NightCrawler" viewBox="0 0 32 32" width={size} height={size}>
      <title>NightCrawler</title>
      <path className="logo-moon" d="M14.56 3.08A13 13 0 1 0 28.3 20.24A11 11 0 0 1 14.56 3.08Z" />
      <path className="logo-line" d="M8.78 7.55A13 13 0 0 0 23.26 24.8" />
      <circle className="logo-dot" cx="8.2" cy="9.74" r="1.9" />
      <circle className="logo-dot logo-dot-lit" cx="10.9" cy="20.18" r="2.1" />
      <circle className="logo-dot" cx="19.87" cy="24.95" r="1.9" />
    </svg>
  );
}

/** The home link: the mark (its accessible name) and the Night/Crawler wordmark. */
export function Brand({ href }: { readonly href: string }) {
  return (
    <a className="brand" href={href}>
      <Logo size={32} />
      <span className="wordmark" aria-hidden="true"><span className="wm-night">Night</span><span className="wm-crawler">Crawler</span></span>
    </a>
  );
}
