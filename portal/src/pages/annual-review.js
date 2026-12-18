import { createHash } from 'node:crypto';
import { auDate, avatar, escapeHtml, noHistoryPage, shell } from '../views.js';
import { readingDb } from './stub.js';
import { alumniForm, alumniKeys, showAlumni as showAlumniOf } from './alumni.js';

// /people/annual-review — a year of Chewing the Fat value ratings, for annual reviews. It replaces the
// "Chewing The Fat Value" Power BI report: each CTF's average value rating and response count, each
// person's average rating and the number of CTFs they rated, and the two totals. Above the tables it
// tells the year: the best and lowest-rated CTFs, the ones their raters liked more than they usually
// do, and the ones that divided the team. Every number is computed here from walrus.db `answers`.
//
// "Value" is the form's "rate the value of this week's task" question: a rating the warehouse tags
// about = 'task'. A week with no such question has no value rating and is counted, not averaged.

export const ANNUAL_PATH = '/people/annual-review';

// Each highlight list shows up to this many CTFs, and fewer in a short year so the best and the
// lowest never share a CTF.
const TOP = 5;
// A rater's usual rating needs this many of their own ratings in the year, or one week decides it.
const MIN_OWN_RATINGS = 3;
// A CTF needs this many ratings for its spread, or its "above usual" score, to mean anything.
const MIN_RATINGS = 3;

const STYLES = { styles: ['portal-pages', 'people'], active: 'people', wide: true };

const personKey = (email) => createHash('sha256').update(String(email ?? '').trim().toLowerCase()).digest('hex');
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const one = (v) => Number(v).toFixed(1);
const signed = (v) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}`;
const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
const day = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? auDate(new Date(`${iso}T12:00:00+10:00`)) : '');

// The tab bar shared by /people and /people/annual-review.
export function peopleTabs(active) {
  const tab = (href, label, key) => `<a href="${href}"${key === active ? ' aria-current="page"' : ''}>${label}</a>`;
  return `<nav class="subnav" aria-label="People views">${tab('/people', 'Everyone', 'people')}${tab(ANNUAL_PATH, 'Annual review', 'annual')}</nav>`;
}

// Every value rating, with its week. When a form has two task ratings, the first one in form order counts.
function loadRatings(db) {
  const weeks = db.prepare(`SELECT w.week_id, w.survey_date, w.topic, w.dashboard_slug, w.response_count,
      (SELECT q.qid FROM questions q WHERE q.week_id = w.week_id AND q.type = 'rating' AND q.about = 'task'
        ORDER BY q.number LIMIT 1) AS value_qid
    FROM weeks w ORDER BY w.survey_date DESC, w.week_id DESC`).all();
  const ratings = db.prepare(`SELECT a.week_id, a.qid, a.person_key, a.value_num FROM answers a
    JOIN questions q ON q.week_id = a.week_id AND q.qid = a.qid
    WHERE q.type = 'rating' AND q.about = 'task' AND a.value_num IS NOT NULL`).all();
  const qidOf = new Map(weeks.map((w) => [w.week_id, w.value_qid]));
  return { weeks, ratings: ratings.filter((r) => qidOf.get(r.week_id) === r.qid) };
}

const yearOf = (w) => String(w.survey_date || '').slice(0, 4);

// Everything the page shows for one year. Exported for the tests.
export function yearReview(weeks, ratings, year) {
  const inYear = weeks.filter((w) => yearOf(w) === year);
  const byWeek = new Map(inYear.map((w) => [w.week_id, { ...w, values: [], raters: [] }]));
  for (const r of ratings) {
    const w = byWeek.get(r.week_id);
    if (w) { w.values.push(r.value_num); w.raters.push(r); }
  }
  const rated = [...byWeek.values()].filter((w) => w.values.length);
  for (const w of rated) {
    w.average = mean(w.values);
    const m = w.average;
    w.spread = Math.sqrt(mean(w.values.map((v) => (v - m) ** 2)));
  }

  // Each person's ratings this year, and their usual rating.
  const people = new Map();
  for (const w of rated) {
    for (const r of w.raters) {
      if (!people.has(r.person_key)) people.set(r.person_key, []);
      people.get(r.person_key).push(r.value_num);
    }
  }
  const usual = new Map([...people].filter(([, vs]) => vs.length >= MIN_OWN_RATINGS).map(([k, vs]) => [k, mean(vs)]));
  // How far above (or below) its raters' usual rating a CTF landed, over raters with a usual rating.
  for (const w of rated) {
    const gaps = w.raters.filter((r) => usual.has(r.person_key)).map((r) => r.value_num - usual.get(r.person_key));
    w.aboveUsual = gaps.length >= MIN_RATINGS ? mean(gaps) : null;
  }

  const allValues = rated.flatMap((w) => w.values);
  const counted = rated.filter((w) => Number.isFinite(w.response_count));
  const n = Math.min(TOP, Math.floor(rated.length / 2));
  const best = [...rated].sort((a, b) => b.average - a.average || b.values.length - a.values.length || b.survey_date.localeCompare(a.survey_date));
  return {
    year,
    weeks: rated,
    noValueQuestion: inYear.length - rated.length,
    average: allValues.length ? mean(allValues) : null,
    ratingCount: allValues.length,
    averageResponses: counted.length ? Math.round(mean(counted.map((w) => w.response_count))) : null,
    best: best.slice(0, n),
    lowest: n ? best.slice(-n).reverse() : [],
    aboveUsual: rated.filter((w) => w.aboveUsual !== null && w.aboveUsual > 0)
      .sort((a, b) => b.aboveUsual - a.aboveUsual).slice(0, TOP),
    divided: rated.filter((w) => w.values.length >= MIN_RATINGS && w.spread > 0)
      .sort((a, b) => b.spread - a.spread).slice(0, TOP),
    people: [...people].map(([key, vs]) => ({ person_key: key, average: mean(vs), count: vs.length })),
  };
}

// ---- rendering ----

function weekTitle(w) {
  const topic = w.dashboard_slug
    ? `<a href="/${encodeURIComponent(w.dashboard_slug)}/">${escapeHtml(w.topic)}</a>`
    : escapeHtml(w.topic);
  return `<span class="muted">${escapeHtml(day(w.survey_date))}</span> · ${topic}`;
}

const stat = (value, label) => `<div class="card review-stat"><span class="review-stat-value">${escapeHtml(value)}</span><span class="muted small">${escapeHtml(label)}</span></div>`;

function weekList(items, detail) {
  return `<ol class="review-list">${items.map((w) => `<li><span>${weekTitle(w)}</span><span class="review-figure">${detail(w)}</span></li>`).join('')}</ol>`;
}

const section = (id, title, intro, inner) => `<section class="person-section" id="${id}"><h2>${escapeHtml(title)}</h2><p class="lead">${escapeHtml(intro)}</p>${inner}</section>`;

// "5: 12 · 4: 8 · 3: 4 · 2: 1 · 1: 0"
function scoreCounts(values) {
  return [5, 4, 3, 2, 1].map((s) => `${s}: ${values.filter((v) => Math.round(v) === s).length}`).join(' · ');
}

// A link to this page with one value changed. Every other value (year, sorts, alumni) stays.
function withParam(url, key, value, hash) {
  const params = new URLSearchParams(url?.search || '');
  params.set(key, value);
  return `${ANNUAL_PATH}?${params}#${hash}`;
}

const WEEK_SORTS = {
  value: (a, b) => b.average - a.average || b.values.length - a.values.length,
  responses: (a, b) => (b.response_count ?? 0) - (a.response_count ?? 0) || b.average - a.average,
  date: (a, b) => b.survey_date.localeCompare(a.survey_date),
};
const PEOPLE_SORTS = {
  responses: (a, b) => b.count - a.count || b.average - a.average,
  value: (a, b) => b.average - a.average || b.count - a.count,
  name: (a, b) => a.display_name.localeCompare(b.display_name, 'en', { sensitivity: 'base' }),
};
const pick = (sorts, asked, fallback) => (Object.hasOwn(sorts, asked) ? asked : fallback);

function sortHeader(url, param, key, current, label, hash, cls = '') {
  const attr = cls ? ` class="${cls}"` : '';
  return current === key
    ? `<th${attr} aria-sort="${key === 'name' ? 'ascending' : 'descending'}">${label}</th>`
    : `<th${attr}><a href="${escapeHtml(withParam(url, param, key, hash))}">${label}</a></th>`;
}

function weeksTable(review, url) {
  const sort = pick(WEEK_SORTS, url?.searchParams.get('sort'), 'value');
  const rows = [...review.weeks].sort(WEEK_SORTS[sort]).map((w) => `<tr><td>${weekTitle(w)}</td>`
    + `<td class="num">${one(w.average)}</td><td class="num">${w.response_count ?? w.values.length}</td></tr>`).join('');
  const total = `<tr class="total"><th>Total</th><th class="num">${one(review.average)}</th><th class="num">${review.weeks.reduce((s, w) => s + (w.response_count ?? w.values.length), 0)}</th></tr>`;
  return `<table class="table review-table"><thead><tr>${sortHeader(url, 'sort', 'date', sort, 'Chewing the Fat', 'ctfs')}`
    + `${sortHeader(url, 'sort', 'value', sort, 'Average value', 'ctfs', 'num')}${sortHeader(url, 'sort', 'responses', sort, 'Responses', 'ctfs', 'num')}</tr></thead>`
    + `<tbody>${rows}</tbody><tfoot>${total}</tfoot></table>`;
}

function peopleTable(review, profiles, url, hidden) {
  const sort = pick(PEOPLE_SORTS, url?.searchParams.get('psort'), 'responses');
  const rows = review.people.filter((p) => profiles.has(p.person_key) && !hidden.has(p.person_key))
    .map((p) => ({ ...p, ...profiles.get(p.person_key) }))
    .sort(PEOPLE_SORTS[sort])
    .map((p) => `<tr><td><a class="review-person" href="/people/${encodeURIComponent(p.name_slug)}">${avatar(p.display_name, p.photo_url, 24)}<span>${escapeHtml(p.display_name)}</span></a></td>`
      + `<td class="num">${one(p.average)}</td><td class="num">${p.count}</td></tr>`).join('');
  return `<table class="table review-table"><thead><tr>${sortHeader(url, 'psort', 'name', sort, 'Name', 'raters')}`
    + `${sortHeader(url, 'psort', 'value', sort, 'Average value given', 'raters', 'num')}${sortHeader(url, 'psort', 'responses', sort, 'CTFs rated', 'raters', 'num')}</tr></thead>`
    + `<tbody>${rows || '<tr><td colspan="3" class="muted">Nobody to show.</td></tr>'}</tbody></table>`;
}

function yearNav(years, year, url) {
  const link = (y) => {
    const params = new URLSearchParams(url?.search || '');
    params.set('year', y);
    return `<a href="${escapeHtml(`${ANNUAL_PATH}?${params}`)}"${y === year ? ' aria-current="page"' : ''}>${y}</a>`;
  };
  return `<nav class="subnav review-years" aria-label="Year">${years.map(link).join('')}</nav>`;
}

export function annualPage({ review, years, profiles, hidden, alumniCount, showAlumni }, user, url) {
  const head = `<h1>People</h1><p class="lead">A year of Chewing the Fat, for annual reviews. Ratings are the form's &ldquo;value of this week's task&rdquo; question, out of 5.</p>${peopleTabs('annual')}`;
  if (!review) {
    return shell('Annual review', `${head}<p class="card muted">No Chewing the Fat has a value rating yet.</p>`, user, STYLES);
  }
  const { year } = review;
  const missing = review.noValueQuestion
    ? `<p class="muted small">${escapeHtml(plural(review.noValueQuestion, 'Chewing the Fat', 'Chewing the Fats'))} in ${year} had no value question and ${review.noValueQuestion === 1 ? 'is' : 'are'} not counted.</p>`
    : '';
  const stats = `<div class="review-stats">${stat(`${one(review.average)} / 5`, 'Average value')}${stat(String(review.weeks.length), `Chewing the Fats rated in ${year}`)}`
    + `${review.averageResponses === null ? '' : stat(String(review.averageResponses), 'Average responses')}${stat(String(review.ratingCount), 'Value ratings')}</div>`;

  const highlights = [];
  if (review.best.length) {
    highlights.push(section('best', 'Best and lowest rated', review.best.length > 1 ? `The ${review.best.length} highest and lowest average value ratings in ${year}.` : `The highest and lowest average value ratings in ${year}.`,
      `<div class="review-pair"><div><h3>Highest</h3>${weekList(review.best, (w) => `${one(w.average)} <span class="muted small">from ${w.values.length}</span>`)}</div>`
      + `<div><h3>Lowest</h3>${weekList(review.lowest, (w) => `${one(w.average)} <span class="muted small">from ${w.values.length}</span>`)}</div></div>`));
  }
  if (review.aboveUsual.length) {
    highlights.push(section('above-usual', 'Rated above their raters’ usual',
      `Some people rate every Chewing the Fat higher than others do. This compares each rating with the rater's own average for ${year} (people with ${MIN_OWN_RATINGS} or more ratings), so a CTF that harder raters liked ranks high.`,
      weekList(review.aboveUsual, (w) => `${signed(w.aboveUsual)} <span class="muted small">above usual</span>`)));
  }
  if (review.divided.length) {
    highlights.push(section('divided', 'Most divided',
      'The widest spread of ratings: some people rated these high and others low. The figures count each rating from 5 down to 1.',
      weekList(review.divided, (w) => `<span class="muted small">${escapeHtml(scoreCounts(w.values))}</span>`)));
  }

  const alumni = alumniCount || showAlumni ? alumniForm(url, showAlumni, { count: alumniCount, hash: 'raters' }) : '';
  return shell(`Annual review ${year}`,
    `${head}${years.length > 1 ? yearNav(years, year, url) : ''}${stats}${missing}${highlights.join('')}`
    + section('ctfs', `Every Chewing the Fat in ${year}`, 'The average value rating and the number of responses. Select a column heading to sort.', weeksTable(review, url))
    + section('raters', `Everyone who rated in ${year}`, 'The average value each person gave, and how many Chewing the Fats they rated.', `${alumni}${peopleTable(review, profiles, url, hidden)}`),
    user, STYLES);
}

function render(db, user, url) {
  const { weeks, ratings } = loadRatings(db);
  const ratedWeeks = new Set(ratings.map((r) => r.week_id));
  const years = [...new Set(weeks.filter((w) => ratedWeeks.has(w.week_id)).map(yearOf))].sort().reverse();
  const asked = url?.searchParams.get('year') || '';
  const year = years.includes(asked) ? asked : years[0];
  const review = year ? yearReview(weeks, ratings, year) : null;
  const profiles = new Map(db.prepare('SELECT person_key, display_name, name_slug, photo_url FROM people').all().map((p) => [p.person_key, p]));
  const showAlumni = showAlumniOf(url);
  const alumni = alumniKeys(db, personKey(user?.email));
  const raters = new Set(review?.people.map((p) => p.person_key) || []);
  const alumniCount = [...alumni].filter((k) => raters.has(k)).length;
  const hidden = showAlumni ? new Set() : alumni;
  return { status: 200, html: annualPage({ review, years, profiles, hidden, alumniCount, showAlumni }, user, url) };
}

export const routes = [{
  name: 'annual-review',
  match: (pathname) => (pathname === ANNUAL_PATH || pathname === `${ANNUAL_PATH}/` ? {} : null),
  async handle({ user, db, url }) {
    if (!db) return { status: 200, html: noHistoryPage(user) };
    return readingDb('people/annual-review', user, () => render(db, user, url));
  },
}];
