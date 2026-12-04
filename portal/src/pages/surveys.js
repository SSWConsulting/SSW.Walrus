import { listSurveys } from '../storage.js';
import { auDate, escapeHtml, shell, surveysPage } from '../views.js';

// "/" — every dashboard. With walrus.db: each stored week (topic, date, response count, headline),
// newest first, then any reports folder with no stored week listed plainly as an older dashboard.
// Without it: the original plain list from the reports container, unchanged.

// A stored YYYY-MM-DD survey date as DD/MM/YYYY (noon Brisbane, so no time zone can shift the day).
const surveyDay = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? auDate(new Date(`${iso}T12:00:00+10:00`)) : '');

const people = (n) => `${n} ${n === 1 ? 'person' : 'people'} answered`;

const matches = (q, ...fields) => !q || fields.some((f) => String(f ?? '').toLowerCase().includes(q));

function weekItem(w) {
  const inner = `<span class="week-main"><span class="title">${escapeHtml(w.topic)}</span>${w.headline ? `<span class="week-headline">${escapeHtml(w.headline)}</span>` : ''}</span>`
    + `<span class="week-meta"><span class="date">${escapeHtml(surveyDay(w.survey_date))}</span><span class="week-count">${escapeHtml(people(w.response_count))}</span></span>`;
  // A week stored before it had a dashboard slug has nothing to open.
  return w.dashboard_slug
    ? `<li><a class="week" href="/${encodeURIComponent(w.dashboard_slug)}/">${inner}</a></li>`
    : `<li><div class="week">${inner}</div></li>`;
}

const olderItem = (s) => `<li><a href="/${encodeURIComponent(s.slug)}/"><span class="title">${escapeHtml(s.title)}</span><span class="date">${escapeHtml(auDate(s.updated))}</span></a></li>`;

export function weeksPage({ weeks, older, q }, user) {
  const search = `<form class="search" method="get" action="/" role="search"><input type="search" name="q" value="${escapeHtml(q)}" placeholder="Search topics and headlines" aria-label="Search surveys"><button type="submit">Search</button></form>`
    + (q ? `<p class="muted small search-note">${weeks.length + older.length} matching &ldquo;${escapeHtml(q)}&rdquo; · <a href="/">Show all</a></p>` : '');
  const weekList = weeks.length
    ? `<ul class="surveys weeks">${weeks.map(weekItem).join('')}</ul>`
    : '';
  const olderList = older.length
    ? `<h2 class="older-heading">Older dashboards</h2><p class="lead">Dashboards from before Walrus kept each week's data.</p><ul class="surveys older">${older.map(olderItem).join('')}</ul>`
    : '';
  const empty = !weeks.length && !older.length
    ? `<ul class="surveys"><li class="empty">${q ? 'No surveys match that search.' : 'No dashboards yet.'}</li></ul>`
    : '';
  return shell('Chewing the Fat dashboards',
    `<h1>Chewing the Fat dashboards</h1><p class="lead">Each week's survey digest, newest first.</p>${search}${weekList}${olderList}${empty}`,
    user, { styles: ['portal-pages', 'people'], active: 'surveys' });
}

export const routes = [{
  name: 'surveys',
  match: (pathname) => (pathname === '/' ? {} : null),
  async handle({ url, user, db, reports }) {
    const folders = await listSurveys(reports);
    if (!db) return { status: 200, html: surveysPage(folders, user) };

    const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
    const needle = q.toLowerCase();
    let all;
    try {
      all = db.prepare(`SELECT week_id, survey_date, dashboard_slug, topic, idea, rule_title, response_count, headline
        FROM weeks ORDER BY survey_date DESC, week_id DESC`).all();
    } catch (err) {
      // A walrus.db that opens but cannot be read: the dashboard list must still work.
      console.warn(`walrus.db unreadable, showing the plain list: ${err.message}`);
      return { status: 200, html: surveysPage(folders, user) };
    }
    const stored = new Set(all.map((w) => w.dashboard_slug).filter(Boolean));
    const weeks = all.filter((w) => matches(needle, w.topic, w.headline, w.idea, w.rule_title));
    const older = folders.filter((s) => !stored.has(s.slug) && matches(needle, s.title, s.slug));
    return { status: 200, html: weeksPage({ weeks, older, q }, user) };
  },
}];
