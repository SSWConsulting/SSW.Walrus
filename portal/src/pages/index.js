// Cross-survey pages. Each route file is owned by one piece of work, so pages can be built in
// parallel without touching app.js. A route is
//   { name, match(pathname) -> params | null, handle(ctx) -> Promise<{ status, html } | { status, json }> }
// where ctx = { req, url, user, db, params, reports }. `db` is the read-only walrus.db
// (node:sqlite DatabaseSync) or null before the first build; every page must cope with null.
// app.js runs these only for signed-in GET/HEAD requests, before serving dashboards.
import { routes as surveys } from './surveys.js';
import { routes as annualReview } from './annual-review.js';
import { routes as people } from './people.js';
import { routes as historyApi } from './history-api.js';
import { routes as compare } from './compare.js';
import { routes as rules } from './rules.js';
import { routes as insights } from './insights.js';

// The annual review comes before people, whose /people/{nameSlug} would otherwise match it.
export const pageRoutes = [...surveys, ...annualReview, ...people, ...historyApi, ...compare, ...rules, ...insights];

// Path names a dashboard can never use (upload-dashboard.js refuses them too).
export const RESERVED_SLUGS = ['people', 'rules', 'compare', 'insights', 'wrapped', 'api', 'auth', 'assets', 'healthz'];

export function matchRoute(pathname) {
  for (const route of pageRoutes) {
    const params = route.match(pathname);
    if (params) return { route, params };
  }
  return null;
}
