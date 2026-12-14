import { createHash } from 'node:crypto';
import { avatar, escapeHtml, noHistoryPage, shell } from '../views.js';
import { readingDb, segmentMatcher } from './stub.js';
import {
  answerHtml, contrarianSection, dashboardHref, parseList, percent, personHref, plural, qnum, surveyDay,
} from './people.js';

// /me — the signed-in person's own CTF history: the latest week next to the team, their answering
// twin and the person least like them, where they went against the team, and the weeks they missed.
// The person is found by walrus.db's person_key, sha256(lower(trim(email))), so no email is stored.

// A twin needs this many shared structured questions, or one lucky week decides it.
const MIN_SHARED = 3;
// Below this agreement a pair answers more differently than alike: never "Also close" (as on /people).
const TWIN_MIN = 0.5;

const STYLES = { styles: ['portal-pages', 'people', 'me'], active: 'me', wide: true };

export const personKey = (email) => createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');

const firstName = (name) => String(name || '').replace(/\s*\[[^\]]*\]/g, '').trim().split(/\s+/)[0] || '';

// ---- The latest week, next to the team ----

// For a choice answer: how many of the people who answered (N/A options left out, as on the
// dashboards) picked each option this person picked.
function choiceCompare(mine, all, naOptions) {
  const picked = parseList(mine.options_json) || [];
  const base = all.filter((a) => {
    const options = parseList(a.options_json) || [];
    return options.length && !options.every((o) => naOptions.includes(o));
  });
  return picked.map((option) => {
    if (naOptions.includes(option)) return `<span class="muted small">${escapeHtml(option)}: not counted in the team's numbers</span>`;
    const same = base.filter((a) => (parseList(a.options_json) || []).includes(option)).length - 1;
    const others = base.length - 1;
    const text = others > 0
      ? (same > 0 ? `${plural(same, 'other person', 'other people')} of ${others} picked ${option} too` : `Nobody else of ${others} picked ${option}`)
      : '';
    return text ? `<span class="muted small">${escapeHtml(text)}</span>` : '';
  }).filter(Boolean).join('');
}

function ratingCompare(mine, all) {
  const values = all.map((a) => a.value_num).filter((v) => typeof v === 'number');
  if (values.length < 2) return '';
  const avg = values.reduce((sum, v) => sum + v, 0) / values.length;
  return `<span class="muted small">Team average ${escapeHtml(avg.toFixed(1))} / 5 from ${escapeHtml(plural(values.length, 'person', 'people'))}</span>`;
}

function latestSection(db, week, key) {
  const title = `<h2>The latest CTF: ${escapeHtml(week.topic)}</h2>`;
  const link = week.dashboard_slug ? `<a class="button" href="${dashboardHref(week.dashboard_slug)}">Open the dashboard</a>` : '';
  const mine = db.prepare(`SELECT a.qid, a.value_num, a.value_text, a.options_json, q.number, q.type, q.summary, q.text, q.na_options_json
    FROM answers a LEFT JOIN questions q ON q.week_id = a.week_id AND q.qid = a.qid
    WHERE a.week_id = ? AND a.person_key = ? ORDER BY COALESCE(q.number, 9999), a.qid`).all(week.week_id, key);
  if (!mine.length) {
    return `<section class="person-section latest missed">${title}<p class="lead muted">${escapeHtml(surveyDay(week.survey_date))}</p>`
      + `<div class="card missed-card"><p><strong>You missed this one.</strong> ${escapeHtml(plural(week.response_count, 'person', 'people'))} answered.</p>${link}</div></section>`;
  }
  const team = db.prepare('SELECT qid, value_num, options_json FROM answers WHERE week_id = ?').all(week.week_id);
  const byQuestion = new Map();
  for (const a of team) {
    if (!byQuestion.has(a.qid)) byQuestion.set(a.qid, []);
    byQuestion.get(a.qid).push(a);
  }
  const items = mine.map((a) => {
    const all = byQuestion.get(a.qid) || [];
    let compare = '';
    if (a.type === 'rating') compare = ratingCompare(a, all);
    else if (a.type === 'single-select' || a.type === 'multi-select') compare = choiceCompare(a, all, parseList(a.na_options_json) || []);
    return `<li><span class="qnum">${escapeHtml(qnum(a.number))}</span><span class="question">${escapeHtml(a.summary || a.text || a.qid)}</span>`
      + `${answerHtml(a)}${compare ? `<span class="compare">${compare}</span>` : ''}</li>`;
  }).join('');
  return `<section class="person-section latest">${title}`
    + `<p class="lead muted">${escapeHtml(surveyDay(week.survey_date))} · Your answers, next to the ${escapeHtml(plural(week.response_count, 'person', 'people'))} who answered</p>`
    + `<article class="card week-answers"><ol class="answers">${items}</ol>${link ? `<footer>${link}</footer>` : ''}</article></section>`;
}

// ---- Twins ----

function twinCard(t, cls = '') {
  return `<a class="card twin person-link${cls}" href="${personHref(t.name_slug)}">${avatar(t.display_name, t.photo_url, cls ? 72 : 48)}`
    + `<span class="facts"><strong>${escapeHtml(t.display_name)}</strong>`
    + `<span class="muted small">${percent(t.agreement)}% the same over ${escapeHtml(plural(t.shared, 'shared question', 'shared questions'))}</span></span></a>`;
}

function twinsSection(twins) {
  if (!twins.length) return '';
  const [best, ...rest] = twins;
  const close = rest.slice(0, 2).filter((t) => t.agreement >= TWIN_MIN);
  const opposite = rest.length > close.length ? rest.at(-1) : null;
  return '<section class="person-section"><h2>Your answering twin</h2>'
    + `<p class="lead muted">Who most often gave the same answers as you on the structured questions you both answered (at least ${MIN_SHARED}).</p>`
    + twinCard(best, ' best-twin')
    + (close.length ? `<h3 class="sub">Also close</h3><div class="grid">${close.map((t) => twinCard(t)).join('')}</div>` : '')
    + (opposite ? `<h3 class="sub">Least like you</h3><div class="grid">${twinCard(opposite)}</div>` : '')
    + '</section>';
}

// ---- Attendance ----

function attendance(weeks, answered) {
  const firstIndex = weeks.findLastIndex((w) => answered.has(w.week_id));
  const since = firstIndex < 0 ? [] : weeks.slice(0, firstIndex + 1);
  const missed = since.filter((w) => !answered.has(w.week_id));
  let streak = 0;
  for (const w of weeks) {
    if (!answered.has(w.week_id)) break;
    streak += 1;
  }
  return { since, missed, streak };
}

function missedSection(missed, since) {
  if (!since.length) return '';
  if (!missed.length) {
    return `<section class="person-section"><h2>Weeks you missed</h2><p class="lead">None. You answered all ${escapeHtml(plural(since.length, 'CTF', 'CTFs'))} since your first one.</p></section>`;
  }
  const items = missed.map((w) => `<li class="card moment"><span>${w.dashboard_slug ? `<a href="${dashboardHref(w.dashboard_slug)}">${escapeHtml(w.topic)}</a>` : escapeHtml(w.topic)}</span>`
    + `<span class="muted small">${escapeHtml(surveyDay(w.survey_date))}</span></li>`).join('');
  return `<section class="person-section"><h2>Weeks you missed</h2><p class="lead muted">${escapeHtml(missed.length)} of ${escapeHtml(plural(since.length, 'CTF', 'CTFs'))} since your first one, newest first.</p>`
    + `<ul class="stack answers-list">${items}</ul></section>`;
}

// ---- The page ----

function mePage(db, person, user) {
  const key = person.person_key;
  const weeks = db.prepare('SELECT week_id, topic, survey_date, dashboard_slug, response_count FROM weeks ORDER BY survey_date DESC, week_id DESC').all();
  const answered = new Set(db.prepare('SELECT DISTINCT week_id FROM answers WHERE person_key = ?').all(key).map((r) => r.week_id));
  const { since, missed, streak } = attendance(weeks, answered);
  const ranked = db.prepare(`SELECT t.shared, t.agreement, p.display_name, p.name_slug, p.photo_url
    FROM stats_twins t JOIN people p ON p.person_key = t.other_key
    WHERE t.person_key = ? AND t.shared >= ? ORDER BY t.agreement DESC, t.shared DESC, p.display_name`).all(key, MIN_SHARED);
  const contrarian = db.prepare('SELECT answered, minority, score, examples_json FROM stats_contrarian WHERE person_key = ?').get(key);
  const weekMap = new Map(weeks.map((w) => [w.week_id, w]));
  const questions = new Map(db.prepare('SELECT week_id, qid, number, type, summary, text FROM questions').all().map((q) => [`${q.week_id}/${q.qid}`, q]));

  const hello = firstName(person.display_name || user.name);
  const stats = [
    `You answered ${answered.size} of ${plural(since.length, 'CTF', 'CTFs')} since your first one`,
    streak > 1 ? `${streak} in a row` : '',
  ].filter(Boolean).join(' · ');
  const head = `<div class="person-head">${avatar(person.display_name, person.photo_url, 96)}<div>`
    + `<h1>${hello ? `Hi ${escapeHtml(hello)}` : 'Your answers'}</h1><p>${escapeHtml(stats)}</p>`
    + `<p class="small me-links"><a href="${personHref(person.name_slug)}">All your answers, week by week</a></p></div></div>`;

  return shell('Me',
    head
    + (weeks.length ? latestSection(db, weeks[0], key) : '')
    + twinsSection(ranked)
    + contrarianSection(contrarian, weekMap, questions, { whose: 'your', heading: 'Where you went against the team' })
    + missedSection(missed, since),
    user, STYLES);
}

const notFoundPage = (user) => shell('Me',
  '<section class="message"><h1>No answers from you yet</h1>'
  + `<p>Walrus has no Chewing the Fat answers from ${escapeHtml(user.email)}. Answers are matched by the email the form records, so a different address will not match.</p>`
  + '<a class="button" href="/people">All people</a></section>',
  user, STYLES);

export const routes = [{
  name: 'me',
  match: segmentMatcher('me'),
  async handle({ user, db }) {
    if (!db) return { status: 200, html: noHistoryPage(user) };
    return readingDb('me', user, () => {
      const person = db.prepare('SELECT person_key, display_name, name_slug, photo_url FROM people WHERE person_key = ?').get(personKey(user.email));
      if (!person) return { status: 200, html: notFoundPage(user) };
      return { status: 200, html: mePage(db, person, user) };
    });
  },
}];
