// /api/history/{dashboardSlug} — JSON for a dashboard's "Last time we asked" and name links.
// Response shape: see the plan's contract. 404 { error: 'unknown' }, 503 { error: 'no-history' }.
export const routes = [{
  name: 'history-api',
  match(pathname) {
    const m = /^\/api\/history\/([^/]+)\/?$/.exec(pathname);
    if (!m) return null;
    try { return { dashboardSlug: decodeURIComponent(m[1]) }; } catch { return null; }
  },
  async handle() {
    return { status: 501, json: { error: 'not-built' } };
  },
}];
