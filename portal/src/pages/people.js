import { auDate, avatar, escapeHtml, noHistoryPage, shell } from '../views.js';
import { segmentMatcher } from './stub.js';

// /people — everyone who has answered a CTF; /people/{nameSlug} — one person across every week:
// their answers, blocker history, opinion twins and the questions where they answered differently
// from most of the team. Every number here is read from walrus.db (computed in code by the builder).

// Below this agreement a pair answers more differently than alike: not shown as a twin.
const TWIN_MIN = 0.5;

const STYLES = { styles: ['portal-pages', 'people'], active: 'people', wide: true };

export const surveyDay = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? auDate(new Date(`${iso}T12:00:00+10:00`)) : '');
export const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
export const percent = (fraction) => Math.round(Number(fraction) * 100);
export const personHref = (slug) => `/people/${encodeURIComponent(slug)}`;
export const dashboardHref = (slug) => (slug ? `/${encodeURIComponent(slug)}/` : '');
const number = (v) => (Number.isInteger(v) ? String(v) : Number(v).toFixed(1));

export function parseList(json) {
  if (!json) return null;
  try {
    const list = JSON.parse(json);
    return Array.isArray(list) ? list.map(String) : [String(list)];
  } catch {
    return [String(json)];
  }
}

// "Sydney · Developers" — the parts that are known. A role SSW.People leaves empty is "Unknown": not shown.
const facts = (p) => [p.office, p.role && p.role !== 'Unknown' ? p.role : null].filter(Boolean).join(' · ');

// ---- /people ----

function indexPage(people, user) {
  const cards = people.map((p) => `<a class="card person-card" href="${personHref(p.name_slug)}">${avatar(p.display_name, p.photo_url, 48)}`
    + `<span class="facts"><span class="name">${escapeHtml(p.display_name)}</span>`
    + (facts(p) ? `<span class="muted small">${escapeHtml(facts(p))}</span>` : '')
    + `<span class="muted small">${escapeHtml(plural(p.weeks_answered, 'week answered', 'weeks answered'))}</span></span></a>`).join('');
  return shell('People',
    `<h1>People</h1><p class="lead">Everyone who has answered a Chewing the Fat survey. Open a person to see their answers week by week.</p>`
    + (people.length ? `<div class="grid people-grid">${cards}</div>` : '<p class="muted">Nobody yet.</p>'),
    user, STYLES);
}

// ---- /people/{slug} ----

export function answerHtml(a) {
  if (a.value_num !== null && a.value_num !== undefined) {
    return `<span class="answer">${escapeHtml(number(a.value_num))}${a.type === 'rating' ? ' / 5' : ''}</span>`;
  }
  const options = parseList(a.options_json);
  if (options) return `<span class="answer">${escapeHtml(options.join(', '))}</span>`;
  if (a.value_text) return `<blockquote class="quote">${escapeHtml(a.value_text)}</blockquote>`;
  return '<span class="answer muted">No answer</span>';
}

export const qnum = (n) => (n ? `Q${n}` : '');

function answersSection(rows) {
  const weeks = [];
  for (const r of rows) {
    if (!weeks.length || weeks.at(-1).week_id !== r.week_id) weeks.push({ ...r, answers: [] });
    weeks.at(-1).answers.push(r);
  }
  if (!weeks.length) return '';
  const cards = weeks.map((w) => {
    const link = w.dashboard_slug ? `<a href="${dashboardHref(w.dashboard_slug)}">Open the dashboard</a>` : '';
    const items = w.answers.map((a) => `<li><span class="qnum">${escapeHtml(qnum(a.number))}</span>`
      + `<span class="question">${escapeHtml(a.summary || a.text || a.qid)}</span>${answerHtml(a)}</li>`).join('');
    return `<article class="card week-answers"><header><div><h3>${escapeHtml(w.topic)}</h3>`
      + `<span class="muted small">${escapeHtml(surveyDay(w.survey_date))}</span></div>${link}</header>`
      + `<ol class="answers">${items}</ol></article>`;
  }).join('');
  return `<section class="person-section"><h2>Answers, week by week</h2><p class="lead muted">Newest first. Question numbers match each week's dashboard.</p><div class="stack">${cards}</div></section>`;
}

const SEVERITY = {
  high: ['More than a day', 'red'],
  moderate: ['A few hours', 'amber'],
  low: ['About an hour', ''],
};

function blockersSection(rows) {
  if (!rows.length) return '';
  const cards = rows.map((b) => {
    const where = `<span><strong>${escapeHtml(b.topic)}</strong> <span class="muted">${escapeHtml(surveyDay(b.survey_date))}</span></span>`;
    if (b.needs_review) {
      return `<article class="card blocker"><header>${where}<span class="tag">Typed their own answer</span></header>`
        + `<blockquote class="quote">${escapeHtml(b.detail)}</blockquote></article>`;
    }
    const [label, colour] = SEVERITY[b.severity] || ['No duration given', ''];
    return `<article class="card blocker${SEVERITY[b.severity] ? ` sev-${escapeHtml(b.severity)}` : ''}"><header>${where}`
      + `<span class="tag${colour ? ` ${colour}` : ''}">${escapeHtml(label)}</span></header>`
      + `<p><strong>Blocked by ${escapeHtml(b.blocked_by || 'someone')}</strong></p>`
      + (b.detail ? `<blockquote class="quote">${escapeHtml(b.detail)}</blockquote>` : '')
      + '</article>';
  }).join('');
  return `<section class="person-section"><h2>Blocker history</h2><p class="lead muted">From each week's "Are you blocked?" question, newest first. Answers typed into "Other" are shown as written and not counted as blocked.</p><div class="stack">${cards}</div></section>`;
}

function twinsSection(twins) {
  if (!twins.length) return '';
  const cards = twins.map((t) => `<a class="card twin person-link" href="${personHref(t.name_slug)}">${avatar(t.display_name, t.photo_url, 48)}`
    + `<span class="facts"><strong>${escapeHtml(t.display_name)}</strong>`
    + `<span class="muted small">${percent(t.agreement)}% the same over ${escapeHtml(plural(t.shared, 'shared question', 'shared questions'))}</span></span></a>`).join('');
  return `<section class="person-section"><h2>Answers most like</h2><p class="lead muted">Opinion twins: who most often gave the same answers on the structured questions they both answered.</p><div class="grid">${cards}</div></section>`;
}

export function contrarianSection(stats, weeks, questions, { whose = 'their', heading = 'Answers differently from most of the team' } = {}) {
  if (!stats || !stats.minority) return '';
  let examples = [];
  try { examples = JSON.parse(stats.examples_json || '[]'); } catch { examples = []; }
  const moments = (Array.isArray(examples) ? examples : []).slice(0, 5).map((e) => {
    const week = weeks.get(e.weekId);
    const q = questions.get(`${e.weekId}/${e.qid}`);
    const verb = q?.type === 'rating' ? ['Rated', 'rated'] : ['Picked', 'picked'];
    const where = week
      ? `${week.dashboard_slug ? `<a href="${dashboardHref(week.dashboard_slug)}">${escapeHtml(week.topic)}</a>` : escapeHtml(week.topic)} <span class="muted">${escapeHtml(surveyDay(week.survey_date))}</span>`
      : '';
    return `<li class="card moment"><span class="small">${where} <span class="qnum">${escapeHtml(qnum(q?.number))}</span> ${escapeHtml(q?.summary || q?.text || '')}</span>`
      + `<span><strong>${verb[0]} ${escapeHtml(e.answer)}</strong> <span class="muted">· ${escapeHtml(Math.round(Number(e.majorityPercent)))}% ${verb[1]} ${escapeHtml(e.majority)}</span></span></li>`;
  }).join('');
  return `<section class="person-section"><h2>${escapeHtml(heading)}</h2>`
    + `<p class="lead muted">On ${stats.minority} of ${stats.answered} structured questions (${percent(stats.score)}%), ${whose} answer was one that fewer than a quarter of the team gave.</p>`
    + (moments ? `<ul class="stack answers-list">${moments}</ul>` : '')
    + '</section>';
}

function personPage(db, person, user) {
  const key = person.person_key;
  const answers = db.prepare(`SELECT a.week_id, a.qid, a.value_num, a.value_text, a.options_json,
      q.number, q.type, q.summary, q.text, w.topic, w.survey_date, w.dashboard_slug
    FROM answers a JOIN weeks w ON w.week_id = a.week_id
    LEFT JOIN questions q ON q.week_id = a.week_id AND q.qid = a.qid
    WHERE a.person_key = ?
    ORDER BY w.survey_date DESC, w.week_id DESC, COALESCE(q.number, 9999), a.qid`).all(key);
  const blockers = db.prepare(`SELECT b.severity, b.blocked_by, b.detail, b.needs_review, w.topic, w.survey_date
    FROM blockers b JOIN weeks w ON w.week_id = b.week_id
    WHERE b.person_key = ? ORDER BY w.survey_date DESC, w.week_id DESC`).all(key);
  const twins = db.prepare(`SELECT t.shared, t.agreement, p.display_name, p.name_slug, p.photo_url
    FROM stats_twins t JOIN people p ON p.person_key = t.other_key
    WHERE t.person_key = ? AND t.agreement >= ? ORDER BY t.agreement DESC, t.shared DESC, p.display_name LIMIT 3`).all(key, TWIN_MIN);
  const contrarian = db.prepare('SELECT answered, minority, score, examples_json FROM stats_contrarian WHERE person_key = ?').get(key);
  const weeks = new Map(db.prepare('SELECT week_id, topic, survey_date, dashboard_slug FROM weeks').all().map((w) => [w.week_id, w]));
  const questions = new Map(db.prepare('SELECT week_id, qid, number, type, summary, text FROM questions').all().map((q) => [`${q.week_id}/${q.qid}`, q]));

  const line = [person.job_title, person.office, person.role && person.role !== 'Unknown' ? person.role : null].filter(Boolean).join(' · ');
  const profile = person.ssw_people_slug
    ? ` · <a href="https://www.ssw.com.au/people/${encodeURIComponent(person.ssw_people_slug)}/">SSW People profile</a>`
    : '';
  const head = `<div class="person-head">${avatar(person.display_name, person.photo_url, 96)}<div><h1>${escapeHtml(person.display_name)}</h1>`
    + (line ? `<p>${escapeHtml(line)}</p>` : '')
    + `<p class="muted small">Answered ${escapeHtml(plural(person.weeks_answered, 'week', 'weeks'))}${profile}</p></div></div>`;
  return shell(person.display_name,
    `<nav class="subnav"><a href="/people">All people</a></nav>${head}`
    + twinsSection(twins) + contrarianSection(contrarian, weeks, questions) + blockersSection(blockers) + answersSection(answers),
    user, STYLES);
}

const notFound = (user) => shell('Person not found',
  '<section class="message"><h1>Person not found</h1><p>Nobody with that name has answered a Chewing the Fat survey.</p><a class="button" href="/people">All people</a></section>',
  user, STYLES);

export const routes = [{
  name: 'people',
  match: segmentMatcher('people', 'nameSlug'),
  async handle({ user, db, params }) {
    if (!db) return { status: 200, html: noHistoryPage(user) };
    try {
      return render(db, user, params);
    } catch (err) {
      // A walrus.db that opens but cannot be read is treated like a missing one.
      console.warn(`walrus.db unreadable on /people: ${err.message}`);
      return { status: 200, html: noHistoryPage(user) };
    }
  },
}];

// The page for /people or /people/{nameSlug}; throws when walrus.db cannot be read.
function render(db, user, params) {
  if (params.nameSlug === undefined) {
    const people = db.prepare(`SELECT display_name, name_slug, photo_url, office, role, weeks_answered
      FROM people ORDER BY display_name COLLATE NOCASE, name_slug`).all();
    return { status: 200, html: indexPage(people, user) };
  }
  const person = db.prepare(`SELECT person_key, display_name, name_slug, photo_url, office, role, job_title, ssw_people_slug, weeks_answered
    FROM people WHERE name_slug = ?`).get(params.nameSlug);
  if (!person) return { status: 404, html: notFound(user) };
  return { status: 200, html: personPage(db, person, user) };
}
