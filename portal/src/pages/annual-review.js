import { createHash } from 'node:crypto';
import { auDate, avatar, escapeHtml, noHistoryPage, shell } from '../views.js';
import { readingDb } from './stub.js';

// /people/{nameSlug}/annual-review — one person's year of Chewing the Fat, for their annual review:
// how many CTFs they answered, the value they gave each one next to the team, where they and the
// team rated a CTF most differently, their answers the dashboards quoted, the weeks they missed and
// the weeks they were blocked. Every number is computed here from walrus.db.
//
// "Value" is the form's "rate the value of this week's task" question: a rating the warehouse tags
// about = 'task'. When a form has two, the first in form order counts.

const STYLES = { styles: ['portal-pages', 'people'], active: 'people', wide: true };
// Each highlight list shows up to this many CTFs. In a short year the highest and lowest never share one.
const TOP = 3;
// Quotes shown before the count of the rest.
const QUOTES_SHOWN = 10;

const personKey = (email) => createHash('sha256').update(String(email ?? '').trim().toLowerCase()).digest('hex');
const one = (v) => Number(v).toFixed(1);
const signed = (v) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}`;
const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
const day = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? auDate(new Date(`${iso}T12:00:00+10:00`)) : '');
const yearOf = (w) => String(w.survey_date || '').slice(0, 4);
const firstName = (name) => String(name || '').replace(/\s*\[[^\]]*\]/g, '').trim().split(/\s+/)[0] || '';
const personPath = (slug) => `/people/${encodeURIComponent(slug)}`;
export const annualPath = (slug) => `${personPath(slug)}/annual-review`;

// The tab bar on a person's page: their overview, and their annual review.
export function personTabs(slug, active) {
  const tab = (href, label, key) => `<a href="${escapeHtml(href)}"${key === active ? ' aria-current="page"' : ''}>${label}</a>`;
  return `<nav class="subnav person-tabs" aria-label="Person views">${tab(personPath(slug), 'Overview', 'overview')}${tab(annualPath(slug), 'Annual review', 'annual')}</nav>`;
}

// Everything the page shows for one person and one year. Exported for the tests.
export function personYear(db, person, year) {
  const key = person.person_key;
  const weeks = db.prepare(`SELECT w.week_id, w.survey_date, w.topic, w.dashboard_slug, w.response_count,
      (SELECT q.qid FROM questions q WHERE q.week_id = w.week_id AND q.type = 'rating' AND q.about = 'task'
        ORDER BY q.number LIMIT 1) AS value_qid
    FROM weeks w ORDER BY w.survey_date DESC, w.week_id DESC`).all();
  const answeredWeeks = new Set(db.prepare('SELECT DISTINCT week_id FROM answers WHERE person_key = ?').all(key).map((r) => r.week_id));
  const firstDate = weeks.filter((w) => answeredWeeks.has(w.week_id)).map((w) => w.survey_date).sort()[0];
  // Only weeks from their first CTF on count: someone who joined later did not miss the earlier ones.
  const held = weeks.filter((w) => yearOf(w) === year && firstDate && w.survey_date >= firstDate);
  const answered = held.filter((w) => answeredWeeks.has(w.week_id));

  const values = new Map();
  for (const r of db.prepare(`SELECT a.week_id, a.qid, a.person_key, a.value_num FROM answers a
      JOIN questions q ON q.week_id = a.week_id AND q.qid = a.qid
      WHERE q.type = 'rating' AND q.about = 'task' AND a.value_num IS NOT NULL`).all()) {
    if (!values.has(r.week_id)) values.set(r.week_id, []);
    values.get(r.week_id).push(r);
  }
  const valuesOf = (w) => (values.get(w.week_id) || []).filter((r) => r.qid === w.value_qid);
  const rated = [];
  for (const w of answered) {
    const all = valuesOf(w);
    const mine = all.find((r) => r.person_key === key);
    if (mine) rated.push({ ...w, mine: mine.value_num, team: mean(all.map((r) => r.value_num)) });
  }
  const teamValues = rated.flatMap((w) => valuesOf(w).map((r) => r.value_num));
  const n = Math.min(TOP, Math.floor(rated.length / 2));
  const byMine = [...rated].sort((a, b) => b.mine - a.mine || b.team - a.team || b.survey_date.localeCompare(a.survey_date));

  const written = db.prepare(`SELECT COUNT(*) AS n FROM answers a JOIN weeks w ON w.week_id = a.week_id
    JOIN questions q ON q.week_id = a.week_id AND q.qid = a.qid
    WHERE a.person_key = ? AND q.type = 'free-text' AND TRIM(COALESCE(a.value_text, '')) <> ''
      AND substr(w.survey_date, 1, 4) = ?`).get(key, year).n;
  // One line per quote: the same text surfaced twice in a week (a theme and a standout) is one quote.
  const quotes = [];
  const seen = new Set();
  for (const q of db.prepare(`SELECT qu.week_id, qu.text, q.number, w.topic, w.survey_date, w.dashboard_slug
      FROM quotes qu JOIN weeks w ON w.week_id = qu.week_id
      LEFT JOIN questions q ON q.week_id = qu.week_id AND q.qid = qu.qid
      WHERE qu.person_key = ? AND substr(w.survey_date, 1, 4) = ?
      ORDER BY w.survey_date DESC, w.week_id DESC, COALESCE(q.number, 9999)`).all(key, year)) {
    const id = `${q.week_id}\n${q.text.trim()}`;
    if (!seen.has(id)) { seen.add(id); quotes.push(q); }
  }
  // "Other" answers are never classified, so they are not counted as blocked.
  const blocked = db.prepare(`SELECT COUNT(DISTINCT b.week_id) AS n FROM blockers b JOIN weeks w ON w.week_id = b.week_id
    WHERE b.person_key = ? AND b.needs_review = 0 AND substr(w.survey_date, 1, 4) = ?`).get(key, year).n;

  return {
    year,
    held: held.length,
    answered: answered.length,
    missed: held.filter((w) => !answeredWeeks.has(w.week_id)),
    rated,
    myAverage: rated.length ? mean(rated.map((w) => w.mine)) : null,
    // The team's average over the same CTFs this person rated, so the two compare like with like.
    teamAverage: teamValues.length ? mean(teamValues) : null,
    highest: byMine.slice(0, n),
    lowest: n ? byMine.slice(-n).reverse() : [],
    differed: rated.filter((w) => Math.abs(w.mine - w.team) >= 0.05)
      .sort((a, b) => Math.abs(b.mine - b.team) - Math.abs(a.mine - a.team) || b.survey_date.localeCompare(a.survey_date)).slice(0, TOP),
    written,
    quotes,
    blocked,
  };
}

// The years this person answered a CTF, newest first.
function personYears(db, key) {
  return db.prepare(`SELECT DISTINCT substr(w.survey_date, 1, 4) AS year FROM answers a JOIN weeks w ON w.week_id = a.week_id
    WHERE a.person_key = ? ORDER BY year DESC`).all(key).map((r) => r.year).filter((y) => /^\d{4}$/.test(y));
}

// ---- rendering ----

function weekTitle(w) {
  const topic = w.dashboard_slug ? `<a href="/${encodeURIComponent(w.dashboard_slug)}/">${escapeHtml(w.topic)}</a>` : escapeHtml(w.topic);
  return `<span class="muted">${escapeHtml(day(w.survey_date))}</span> · ${topic}`;
}

const stat = (value, label) => `<div class="card review-stat"><span class="review-stat-value">${escapeHtml(value)}</span><span class="muted small">${escapeHtml(label)}</span></div>`;
const section = (id, title, intro, inner) => `<section class="person-section" id="${id}"><h2>${escapeHtml(title)}</h2>${intro ? `<p class="lead">${escapeHtml(intro)}</p>` : ''}${inner}</section>`;
const weekList = (items, figure) => `<ol class="review-list">${items.map((w) => `<li><span>${weekTitle(w)}</span><span class="review-figure">${figure(w)}</span></li>`).join('')}</ol>`;
const beside = (w) => `${one(w.mine)} <span class="muted small">team ${one(w.team)}</span>`;

function yearNav(slug, years, year) {
  return `<nav class="subnav review-years" aria-label="Year">${years.map((y) => `<a href="${escapeHtml(`${annualPath(slug)}?year=${y}`)}"${y === year ? ' aria-current="page"' : ''}>${y}</a>`).join('')}</nav>`;
}

export function annualPage(person, review, years, user) {
  const you = personKey(user?.email) === person.person_key;
  const name = firstName(person.display_name) || person.display_name;
  const w = you
    ? { subject: 'You', object: 'you', possessive: 'Your', their: 'your' }
    : { subject: name, object: name, possessive: `${name}'s`, their: 'their' };
  const line = [person.job_title, person.office].filter(Boolean).join(' · ');
  const head = '<nav class="subnav"><a href="/people">All people</a></nav>'
    + `<div class="person-head">${avatar(person.display_name, person.photo_url, 96)}<div><h1>${escapeHtml(person.display_name)}</h1>`
    + `${line ? `<p>${escapeHtml(line)}</p>` : ''}</div></div>`
    + personTabs(person.name_slug, 'annual');
  if (!review) {
    return shell(`${person.display_name} - Annual review`, `${head}<p class="card muted">No Chewing the Fat answers yet.</p>`, user, STYLES);
  }
  const { year } = review;
  const stats = `<div class="review-stats">${stat(`${review.answered} of ${review.held}`, `Chewing the Fats answered in ${year}`)}`
    + (review.myAverage === null ? '' : stat(`${one(review.myAverage)} / 5`, `Average value given (team ${one(review.teamAverage)})`))
    + `${stat(String(review.written), 'Written answers')}${stat(String(review.quotes.length), 'Quoted on the dashboards')}`
    + `${stat(String(review.blocked), review.blocked === 1 ? 'Week blocked' : 'Weeks blocked')}</div>`;

  const parts = [];
  if (review.highest.length) {
    parts.push(section('rated', 'Highest and lowest value',
      `The Chewing the Fats ${w.object} rated highest and lowest for value in ${year}, next to the team's average.`,
      `<div class="review-pair"><div><h3>Highest</h3>${weekList(review.highest, beside)}</div><div><h3>Lowest</h3>${weekList(review.lowest, beside)}</div></div>`));
  }
  if (review.differed.length) {
    parts.push(section('differed', 'Most different from the team', `Where ${w.their} value rating was furthest from the team's average.`,
      weekList(review.differed, (x) => `${signed(x.mine - x.team)} <span class="muted small">${one(x.mine)} vs team ${one(x.team)}</span>`)));
  }
  if (review.quotes.length) {
    const items = review.quotes.slice(0, QUOTES_SHOWN).map((q) => `<li class="card review-quote"><p class="small">${weekTitle(q)}${q.number ? ` <span class="qnum">Q${q.number}</span>` : ''}</p><blockquote class="quote">${escapeHtml(q.text)}</blockquote></li>`).join('');
    const more = review.quotes.length > QUOTES_SHOWN ? `<p class="muted small">And ${review.quotes.length - QUOTES_SHOWN} more.</p>` : '';
    parts.push(section('quotes', 'Quoted on the dashboards', `${w.possessive} answers that a week's dashboard quoted, word for word.`,
      `<ul class="stack answers-list">${items}</ul>${more}`));
  }
  parts.push(section('missed', 'Weeks missed', '', review.missed.length
    ? weekList(review.missed, () => '')
    : `<p class="lead">None. ${escapeHtml(w.subject)} answered every Chewing the Fat in ${year}.</p>`));
  if (review.rated.length) {
    const rows = review.rated.map((x) => `<tr><td>${weekTitle(x)}</td><td class="num">${one(x.mine)}</td><td class="num">${one(x.team)}</td></tr>`).join('');
    parts.push(section('ratings', `Every value rating in ${year}`, `${w.possessive} rating of each Chewing the Fat, out of 5, next to the team's average.`,
      `<table class="table review-table"><thead><tr><th>Chewing the Fat</th><th class="num">${escapeHtml(w.subject)}</th><th class="num">Team</th></tr></thead><tbody>${rows}</tbody></table>`));
  }
  return shell(`${person.display_name} - Annual review ${year}`,
    `${head}${years.length > 1 ? yearNav(person.name_slug, years, year) : ''}${stats}${parts.join('')}`, user, STYLES);
}

const notFound = (user) => shell('Person not found',
  '<section class="message"><h1>Person not found</h1><p>Nobody with that name has answered a Chewing the Fat.</p><a class="button" href="/people">All people</a></section>',
  user, STYLES);

function render(db, user, slug, url) {
  const person = db.prepare('SELECT person_key, display_name, name_slug, photo_url, office, job_title FROM people WHERE name_slug = ?').get(slug);
  if (!person) return { status: 404, html: notFound(user) };
  const years = personYears(db, person.person_key);
  const asked = url?.searchParams.get('year') || '';
  const year = years.includes(asked) ? asked : years[0];
  const review = year ? personYear(db, person, year) : null;
  return { status: 200, html: annualPage(person, review, years, user) };
}

export const routes = [{
  name: 'annual-review',
  match: (pathname) => {
    const m = /^\/people\/([^/]+)\/annual-review\/?$/.exec(pathname);
    if (!m) return null;
    try { return { nameSlug: decodeURIComponent(m[1]) }; } catch { return null; }
  },
  async handle({ user, db, url, params }) {
    if (!db) return { status: 200, html: noHistoryPage(user) };
    return readingDb('people', user, () => render(db, user, params.nameSlug, url));
  },
}];
