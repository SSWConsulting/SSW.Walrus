import { listSurveys } from '../storage.js';
import { auDate, escapeHtml, pager, paginate, shell, surveysPage } from '../views.js';

// Weeks on one page of the list. The back-fill alone stores hundreds.
export const WEEKS_PER_PAGE = 25;

// "/" — every dashboard in one list, newest first, with a year filter beside it. With walrus.db: each
// stored week (topic, date, response count, headline) plus any reports folder that has no stored week.
// Without it: the original plain list from the reports container, unchanged.

// A real day as YYYY-MM-DD: not 2024-27-09, and not 2025-02-30, which Date would roll into March.
const isDay = (iso) => /^\d{4}-\d{2}-\d{2}$/.test(iso || '')
  && !Number.isNaN(Date.parse(iso)) && new Date(iso).toISOString().startsWith(iso);

// A stored YYYY-MM-DD survey date as DD/MM/YYYY (noon Brisbane, so no time zone can shift the day).
// A date that is not a real day shows nothing: one bad week must not take the list down.
const surveyDay = (iso) => (isDay(iso) ? auDate(new Date(`${iso}T12:00:00+10:00`)) : '');

const people = (n) => `${n} ${n === 1 ? 'person' : 'people'} answered`;

const matches = (q, ...fields) => !q || fields.some((f) => String(f ?? '').toLowerCase().includes(q));

function weekItem(w) {
  const inner = `<span class="week-main"><span class="title">${escapeHtml(w.topic)}</span>${w.headline ? `<span class="week-headline">${escapeHtml(w.headline)}</span>` : ''}</span>`
    + `<span class="week-meta"><span class="date">${escapeHtml(w.published ? `Published ${w.published}` : surveyDay(w.survey_date))}</span>${w.response_count == null ? '' : `<span class="week-count">${escapeHtml(people(w.response_count))}</span>`}</span>`;
  // A week stored before it had a dashboard slug has nothing to open.
  return w.dashboard_slug
    ? `<li><a class="week" href="/${encodeURIComponent(w.dashboard_slug)}/">${inner}</a></li>`
    : `<li><div class="week">${inner}</div></li>`;
}

// A reports folder with no stored week, in the same shape as a week. Its page title is
// "{topic} - Survey Dashboard (DD/MM/YYYY)", which gives the topic and the survey date. With no date
// there it shows, and is filed under the year of, the day it was published.
function folderWeek({ slug, title, updated }) {
  const [, topic, d, m, y] = /^(.*?)(?: - Survey Dashboard)? \((\d{2})\/(\d{2})\/(\d{4})\)$/.exec(title) || [];
  const day = isDay(`${y}-${m}-${d}`) ? `${y}-${m}-${d}` : '';
  return { dashboard_slug: slug, topic: (day && topic) || title, survey_date: day, published: day ? '' : auDate(updated) };
}

const yearOf = (w) => (w.published ? w.published.slice(-4) : String(w.survey_date ?? '').slice(0, 4));

// Newest year first, then newest survey first. A report with no survey date goes last in its year.
const byNewest = (a, b) => yearOf(b).localeCompare(yearOf(a))
  || String(b.survey_date ?? '').localeCompare(String(a.survey_date ?? ''));

function homeHref(q, year) {
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (year) params.set('year', year);
  return params.size ? `/?${params}` : '/';
}

// `found` is every survey that matches the search; `years` is every year there is, so a year with no
// match stays in the filter with a 0.
export function weeksPage({ found, years, q, year, url }, user) {
  const weeks = year ? found.filter((w) => yearOf(w) === year) : found;
  const paged = paginate(weeks, url, WEEKS_PER_PAGE);
  const search = `<form class="search" method="get" action="/" role="search"><input type="search" name="q" value="${escapeHtml(q)}" placeholder="Search topics and headlines" aria-label="Search Chewing the Fats">${year ? `<input type="hidden" name="year" value="${year}">` : ''}<button type="submit">Search</button></form>`
    + (q ? `<p class="muted small search-note">${weeks.length} matching &ldquo;${escapeHtml(q)}&rdquo;${year ? ` in ${year}` : ''} · <a href="/">Show all</a></p>` : '');
  const yearLink = (value, label, n) => `<li><a href="${escapeHtml(homeHref(q, value))}"${value === year ? ' aria-current="true"' : ''}><span>${label}</span><span class="year-count">${n}</span></a></li>`;
  const filter = years.length
    ? `<nav class="years" aria-label="Filter by year"><h2>Year</h2><ul>${yearLink('', 'All years', found.length)}${years.map((y) => yearLink(y, y, found.filter((w) => yearOf(w) === y).length)).join('')}</ul></nav>`
    : '';
  const list = (years.map((y) => [y, paged.items.filter((w) => yearOf(w) === y)]).filter(([, items]) => items.length)
    .map(([y, items]) => `<h2 class="year-heading">${y}</h2><ul class="surveys weeks">${items.map(weekItem).join('')}</ul>`).join('')
    + pager(paged, url, 'Chewing the Fats'))
    || `<ul class="surveys"><li class="empty">${q ? 'No Chewing the Fats match that search.' : 'No dashboards yet.'}</li></ul>`;
  return shell('Chewing the Fats',
    `<h1>Chewing the Fat dashboards</h1><p class="lead">Each week's Chewing the Fat digest, newest first.</p><div class="survey-browser">${filter}<div>${search}${list}</div></div>`,
    user, { styles: ['portal-pages', 'people'], active: 'surveys', wide: true });
}

export const routes = [{
  name: 'surveys',
  match: (pathname) => (pathname === '/' ? {} : null),
  async handle({ url, user, db, reports }) {
    const folders = await listSurveys(reports);
    if (!db) return { status: 200, html: surveysPage(folders, user, url) };

    const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
    const needle = q.toLowerCase();
    let all;
    try {
      all = db.prepare(`SELECT week_id, survey_date, dashboard_slug, topic, idea, rule_title, response_count, headline
        FROM weeks ORDER BY survey_date DESC, week_id DESC`).all();
    } catch (err) {
      // A walrus.db that opens but cannot be read: the dashboard list must still work.
      console.warn(`walrus.db unreadable, showing the plain list: ${err.message}`);
      return { status: 200, html: surveysPage(folders, user, url) };
    }
    const stored = new Set(all.map((w) => w.dashboard_slug).filter(Boolean));
    const surveys = [...all, ...folders.filter((s) => !stored.has(s.slug)).map(folderWeek)].sort(byNewest);
    const years = [...new Set(surveys.map(yearOf))];
    const asked = url.searchParams.get('year') || '';
    const year = years.includes(asked) ? asked : '';
    const found = surveys.filter((w) => matches(needle, w.topic, w.headline, w.idea, w.rule_title, w.published === undefined ? '' : w.dashboard_slug));
    return { status: 200, html: weeksPage({ found, years, q, year, url }, user) };
  },
}];
