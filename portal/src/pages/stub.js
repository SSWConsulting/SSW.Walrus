import { messagePage } from '../views.js';

// Placeholder until the page's own work lands. Replace the route's handle, then delete the import.
export const notBuiltYet = (name) => async () => ({
  status: 501,
  html: messagePage('Coming soon', `The ${name} page is not built yet.`, '<a class="button" href="/">All dashboards</a>'),
});

// Match "/{base}" or "/{base}/" -> {}, and "/{base}/{one segment}" -> { [key]: decoded segment }.
export function segmentMatcher(base, key) {
  return (pathname) => {
    if (pathname === `/${base}` || pathname === `/${base}/`) return {};
    if (!key) return null;
    const m = new RegExp(`^/${base}/([^/]+)/?$`).exec(pathname);
    if (!m) return null;
    try { return { [key]: decodeURIComponent(m[1]) }; } catch { return null; }
  };
}
