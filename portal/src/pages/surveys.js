import { listSurveys } from '../storage.js';
import { surveysPage } from '../views.js';

// "/" — every dashboard. Owned by the portal-core work (enriched list from walrus.db + search);
// until then this is the original plain list from the reports container.
export const routes = [{
  name: 'surveys',
  match: (pathname) => (pathname === '/' ? {} : null),
  async handle({ user, reports }) {
    return { status: 200, html: surveysPage(await listSurveys(reports), user) };
  },
}];
