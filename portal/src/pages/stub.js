import { messagePage, noHistoryPage } from '../views.js';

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

// Run a page's render over walrus.db. A file that opens but cannot be read (a column this
// portal expects is missing, say) is treated like no file: the "No history yet" page.
export function readingDb(name, user, render) {
  try {
    return render();
  } catch (err) {
    console.warn(`walrus.db unreadable on /${name}: ${err.message}`);
    return { status: 200, html: noHistoryPage(user) };
  }
}
