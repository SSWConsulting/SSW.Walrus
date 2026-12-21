import { createHash } from 'node:crypto';
import { auDate, avatar, escapeHtml, noHistoryPage, pager, paginate, shell } from '../views.js';
import { segmentMatcher } from './stub.js';
import { alumniBox, alumniForm, alumniKeys, showAlumni as showAlumniOf } from './alumni.js';
import { personTabs } from './annual-review.js';

// /people — everyone who has answered a CTF, the signed-in person first; /people/{nameSlug} — one
// person across every week: the latest CTF next to the team, opinion twins and the person least
// like them, where they answered differently from most of the team, weeks missed, blocker history
// and every answer. Every number here is read from walrus.db (computed in code by the builder).

// Below this agreement a pair answers more differently than alike: not shown as a twin.
const TWIN_MIN = 0.5;
// "Least like" needs this many shared structured questions, or one week decides it.
const MIN_SHARED = 3;

// walrus.db's person_key for an email: sha256(lower(trim(email))). The signed-in person is found by it.
export const personKey = (email) => createHash('sha256').update(String(email ?? '').trim().toLowerCase()).digest('hex');
const firstName = (name) => String(name || '').replace(/\s*\[[^\]]*\]/g, '').trim().split(/\s+/)[0] || '';

// Cards on one page of /people.
export const PEOPLE_PER_PAGE = 48;
// Each "Show more" opens LIST_STEP more of a person's list.
const LIST_STEP = 10;
// How many of each list a person's page shows before "Show more".
const LIST_FIRST = { missed: 5, blocked: 3 };

// How many of a person's list to show: ?{param}=N, LIST_FIRST[param] at first.
function shownCount(url, param) {
  const first = LIST_FIRST[param];
  const n = Number(url?.searchParams.get(param));
  return Number.isInteger(n) && n > first ? Math.min(n, 10000) : first;
}

// "Show 10 more" for one list on a person's page. The other lists and the answer filters keep their state.
function showMore(url, param, shown, total, noun, hash) {
  if (shown >= total) return '';
  const params = new URLSearchParams(url?.search || '');
  params.set(param, String(shown + LIST_STEP));
  return `<p class="show-more"><a class="button" href="${escapeHtml(`${url?.pathname || ''}?${params}#${hash}`)}">Show ${Math.min(LIST_STEP, total - shown)} more</a>`
    + ` <span class="muted small">${shown} of ${total} ${escapeHtml(noun)} shown</span></p>`;
}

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

// Blind to case, spaces and punctuation, so "obrien" finds Finn O'Brien.
const fold = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

// current is 0 for past staff (alumni): SSW.People's isActive, or no answer in recent weeks for someone it
// does not know. NULL (a db built before that rule) counts as current.
const isAlumnus = (p) => p.current === 0;

// The /people link that keeps the search and the alumni choice. Alumni are hidden unless asked for.
function peopleHref(q, showAlumni) {
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (showAlumni) params.set('alumni', 'show');
  return params.size ? `/people?${params}` : '/people';
}

function personCard(p, you = false) {
  const tag = you ? ' <span class="tag">You</span>' : isAlumnus(p) ? ' <span class="tag">Alumni</span>' : '';
  return `<a class="card person-card${you ? ' you' : ''}" href="${personHref(p.name_slug)}">${avatar(p.display_name, p.photo_url, 48)}`
    + `<span class="facts"><span class="name">${escapeHtml(p.display_name)}${tag}</span>`
    + (facts(p) ? `<span class="muted small">${escapeHtml(facts(p))}</span>` : '')
    + `<span class="muted small">${escapeHtml(plural(p.weeks_answered, 'week answered', 'weeks answered'))}</span></span></a>`;
}

function indexPage(people, user, q, showAlumni = false, url = null) {
  const mine = personKey(user?.email);
  const needle = fold(q);
  const found = needle
    ? people.filter((p) => [p.display_name, p.office, p.role, p.job_title].some((field) => fold(field).includes(needle)))
    : people;
  // The signed-in person works at SSW now, so their own card shows even when the roster is out of date.
  const me = found.find((p) => p.person_key === mine);
  const alumniCount = found.filter((p) => isAlumnus(p) && p !== me).length;
  const shown = showAlumni ? found : found.filter((p) => !isAlumnus(p) || p === me);
  // Your own card leads page 1.
  const ordered = me ? [me, ...shown.filter((p) => p !== me)] : shown;
  const paged = paginate(ordered, url, PEOPLE_PER_PAGE);
  const cards = paged.items.map((p) => personCard(p, p === me)).join('');
  const box = people.some(isAlumnus) ? alumniBox(showAlumni, alumniCount) : '';
  const search = `<form class="search" method="get" action="/people" role="search"><input type="search" name="q" value="${escapeHtml(q)}" placeholder="Search names, offices and roles" aria-label="Search people">${box}<button type="submit">Search</button></form>`;
  const note = needle
    ? `${escapeHtml(plural(shown.length, 'person', 'people'))} matching &ldquo;${escapeHtml(q)}&rdquo; · <a href="${escapeHtml(peopleHref('', showAlumni))}">Show all</a>`
    : '';
  const empty = needle ? '<p class="muted">Nobody matches that search.</p>' : '<p class="muted">Nobody yet.</p>';
  return shell('People',
    `<h1>People</h1><p class="lead">Everyone who has answered a Chewing the Fat. Open a person to see their answers week by week.</p>`
    + search + (note ? `<p class="muted small search-note">${note}</p>` : '') + (shown.length ? `<div class="grid people-grid">${cards}</div>${pager(paged, url, 'people')}` : empty),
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

// How many weeks the answers section shows before "Show more".
const WEEKS_PAGE = 10;

// The filters on the answers section, read from the page URL: q, year, written, show. `lists` holds how
// far Weeks missed and Blocker history are open, so the answers controls do not close them.
export function answerFilters(url) {
  const p = url?.searchParams;
  const show = Number.parseInt(p?.get('show') || '', 10);
  const lists = Object.keys(LIST_FIRST).filter((k) => shownCount(url, k) > LIST_FIRST[k]).map((k) => [k, String(shownCount(url, k))]);
  return {
    lists,
    q: (p?.get('q') || '').trim().slice(0, 100),
    year: /^\d{4}$/.test(p?.get('year') || '') ? p.get('year') : '',
    written: p?.get('written') === '1',
    show: Number.isInteger(show) && show > WEEKS_PAGE ? Math.min(show, 1000) : WEEKS_PAGE,
  };
}

// The person page URL for a set of filters. It opens at the answers section.
function answersHref(slug, { q = '', year = '', written = false, show = WEEKS_PAGE, lists = [] } = {}) {
  const params = new URLSearchParams(lists);
  if (q) params.set('q', q);
  if (year) params.set('year', year);
  if (written) params.set('written', '1');
  if (show > WEEKS_PAGE) params.set('show', String(show));
  return `${personHref(slug)}${params.size ? `?${params}` : ''}#answers`;
}

const isWritten = (a) => (a.value_num === null || a.value_num === undefined) && !a.options_json && Boolean(a.value_text);

// The week's answers that pass the search and the "written only" box. A search that finds the topic
// keeps the whole week. Else only the answers whose question or answer text it finds are kept.
function filterWeek(w, needle, written) {
  let answers = written ? w.answers.filter(isWritten) : w.answers;
  if (needle && !fold(w.topic).includes(needle)) {
    answers = answers.filter((a) => [a.summary, a.text, a.value_text, (parseList(a.options_json) || []).join(' ')]
      .some((field) => fold(field).includes(needle)));
  }
  return answers.length ? { ...w, answers } : null;
}

// skipWeek: the week the latest-CTF section already shows, so it is not listed twice.
function answersSection(rows, slug, filters, skipWeek = null) {
  rows = rows.filter((r) => r.week_id !== skipWeek);
  const all = [];
  for (const r of rows) {
    if (!all.length || all.at(-1).week_id !== r.week_id) all.push({ ...r, answers: [] });
    all.at(-1).answers.push(r);
  }
  if (!all.length) return '';
  const { q, written, show } = filters;
  const needle = fold(q);
  const yearOf = (w) => String(w.survey_date || '').slice(0, 4);
  const years = [...new Set(all.map(yearOf).filter(Boolean))];
  const year = years.includes(filters.year) ? filters.year : '';
  const found = all.map((w) => filterWeek(w, needle, written)).filter(Boolean);
  const weeks = year ? found.filter((w) => yearOf(w) === year) : found;
  const shown = weeks.slice(0, show);
  const current = { q, year, written, show, lists: filters.lists || [] };

  const cards = shown.map((w) => {
    const link = w.dashboard_slug ? `<a href="${dashboardHref(w.dashboard_slug)}">Open the dashboard</a>` : '';
    const items = w.answers.map((a) => `<li><span class="qnum">${escapeHtml(qnum(a.number))}</span>`
      + `<span class="question">${escapeHtml(a.summary || a.text || a.qid)}</span>${answerHtml(a)}</li>`).join('');
    return `<article class="card week-answers"><header><div><h3>${escapeHtml(w.topic)}</h3>`
      + `<span class="muted small">${escapeHtml(surveyDay(w.survey_date))}</span></div>${link}</header>`
      + `<ol class="answers">${items}</ol></article>`;
  }).join('');

  const yearLink = (value, label, n) => `<li><a href="${escapeHtml(answersHref(slug, { ...current, year: value, show: WEEKS_PAGE }))}"${value === year ? ' aria-current="true"' : ''}>`
    + `<span>${escapeHtml(label)}</span><span class="year-count">${n}</span></a></li>`;
  const yearNav = years.length > 1
    ? `<nav class="years" aria-label="Filter answers by year"><h2>Year</h2><ul>${yearLink('', 'All years', found.length)}`
      + `${years.map((y) => yearLink(y, y, found.filter((w) => yearOf(w) === y).length)).join('')}</ul></nav>`
    : '';
  // An unticked box sends nothing, so the box alone says whether "written only" is on.
  const search = `<form class="search" method="get" action="${escapeHtml(personHref(slug))}#answers" role="search">`
    + `<input type="search" name="q" value="${escapeHtml(q)}" placeholder="Search topics, questions and answers" aria-label="Search answers">`
    + (year ? `<input type="hidden" name="year" value="${escapeHtml(year)}">` : '')
    + current.lists.map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(v)}">`).join('')
    + `<label class="search-check"><input type="checkbox" name="written" value="1" data-autosubmit${written ? ' checked' : ''}> Written answers only</label>`
    + '<button type="submit">Search</button></form>';
  const filtered = Boolean(needle || written || year);
  const note = filtered
    ? `<p class="muted small search-note">${escapeHtml(plural(weeks.length, 'week', 'weeks'))}`
      + `${q ? ` matching &ldquo;${escapeHtml(q)}&rdquo;` : ''}${written ? ' with a written answer' : ''}${year ? ` in ${escapeHtml(year)}` : ''}`
      + ` · <a href="${escapeHtml(answersHref(slug, { lists: current.lists }))}">Show all</a></p>`
    : '';
  const more = weeks.length > shown.length
    ? `<p class="show-more"><a class="button" href="${escapeHtml(answersHref(slug, { ...current, show: show + WEEKS_PAGE }))}">`
      + `Show ${Math.min(WEEKS_PAGE, weeks.length - shown.length)} more</a> <span class="muted small">${shown.length} of ${weeks.length} weeks shown</span></p>`
    : '';
  const list = cards ? `<div class="stack">${cards}</div>${more}` : '<p class="muted">No weeks match these filters.</p>';
  return `<section class="person-section" id="answers"><h2>Answers, week by week</h2><p class="lead muted">${skipWeek ? 'Earlier weeks, newest' : 'Newest'} first. Question numbers match each week's dashboard.</p>`
    + `<div class="survey-browser${yearNav ? '' : ' no-years'}">${yearNav}<div>${search}${note}${list}</div></div></section>`;
}

const SEVERITY = {
  high: ['More than a day', 'red'],
  moderate: ['A few hours', 'amber'],
  low: ['About an hour', ''],
};

function blockersSection(rows, url = null) {
  if (!rows.length) return '';
  const show = shownCount(url, 'blocked');
  const cards = rows.slice(0, show).map((b) => {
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
  return `<section class="person-section" id="blockers"><h2>Blocker history</h2><p class="lead muted">From each week's "Are you blocked?" question, newest first. Answers typed into "Other" are shown as written and not counted as blocked.</p><div class="stack">${cards}</div>${showMore(url, 'blocked', Math.min(show, rows.length), rows.length, 'weeks', 'blockers')}</section>`;
}

const twinCard = (t, alumni = new Set()) => `<a class="card twin person-link" href="${personHref(t.name_slug)}">${avatar(t.display_name, t.photo_url, 48)}`
  + `<span class="facts"><strong>${escapeHtml(t.display_name)}${alumni.has(t.other_key) ? ' <span class="tag">Alumni</span>' : ''}</strong>`
  + `<span class="muted small">${percent(t.agreement)}% the same over ${escapeHtml(plural(t.shared, 'shared question', 'shared questions'))}</span></span></a>`;

// twins: the top 3 at TWIN_MIN or more. least: the lowest agreement, when it is not one of them.
// closest: when every twin has left SSW, the top 3 people still at SSW, under TWIN_MIN.
// box: the "Hide alumni" form, when alumni are hidden here or shown on request.
function twinsSection({ twins, least, closest, you, twinsHidden, box, alumni }) {
  if (!twins.length && !least && !twinsHidden) return '';
  const card = (t) => twinCard(t, alumni);
  const them = you ? 'you' : 'them';
  return `<section class="person-section" id="twins"><h2>Answers most like${you ? ' you' : ''}</h2>`
    + `<p class="lead muted">Opinion twins: who most often gave the same answers on the structured questions ${you ? 'you' : 'they'} both answered.</p>`
    + box
    + (twins.length ? `<div class="grid">${twins.map(card).join('')}</div>`
      : twinsHidden ? '<p class="muted small">Every close match has left SSW. Untick &ldquo;Hide alumni&rdquo; to see them.</p>'
        + (closest.length ? `<h3 class="sub">Closest of the people still at SSW</h3><div class="grid">${closest.map(card).join('')}</div>` : '')
      : '<p class="muted small">Nobody gave the same answers more than half the time.</p>')
    + (least ? `<h3 class="sub">Least like ${them}</h3><div class="grid">${card(least)}</div>` : '')
    + '</section>';
}

// ---- The latest CTF, next to the team ----

// How many of the people who answered (N/A options left out, as on the dashboards) also picked each option.
function choiceCompare(mine, all, naOptions) {
  const picked = parseList(mine.options_json) || [];
  const base = all.filter((a) => {
    const options = parseList(a.options_json) || [];
    return options.length && !options.every((o) => naOptions.includes(o));
  });
  const others = base.length - 1;
  return picked.map((option) => {
    if (naOptions.includes(option)) return `<span class="muted small">${escapeHtml(option)}: not counted in the team's numbers</span>`;
    if (others < 1) return '';
    const same = base.filter((a) => (parseList(a.options_json) || []).includes(option)).length - 1;
    const text = same > 0 ? `${plural(same, 'other person', 'other people')} of ${others} picked ${option} too` : `Nobody else of ${others} picked ${option}`;
    return `<span class="muted small">${escapeHtml(text)}</span>`;
  }).filter(Boolean).join('');
}

function ratingCompare(all) {
  const values = all.map((a) => a.value_num).filter((v) => typeof v === 'number');
  if (values.length < 2) return '';
  const avg = values.reduce((sum, v) => sum + v, 0) / values.length;
  return `<span class="muted small">Team average ${escapeHtml(avg.toFixed(1))} / 5 from ${escapeHtml(plural(values.length, 'person', 'people'))}</span>`;
}

function latestSection(db, week, key, who) {
  const link = week.dashboard_slug ? `<a class="button" href="${dashboardHref(week.dashboard_slug)}">Open the dashboard</a>` : '';
  const title = `<h2>The latest CTF: ${escapeHtml(week.topic)}</h2>`;
  const mine = db.prepare(`SELECT a.qid, a.value_num, a.value_text, a.options_json, q.number, q.type, q.summary, q.text, q.na_options_json
    FROM answers a LEFT JOIN questions q ON q.week_id = a.week_id AND q.qid = a.qid
    WHERE a.week_id = ? AND a.person_key = ? ORDER BY COALESCE(q.number, 9999), a.qid`).all(week.week_id, key);
  if (!mine.length) {
    return `<section class="person-section latest">${title}<p class="lead muted">${escapeHtml(surveyDay(week.survey_date))}</p>`
      + `<div class="card missed-card"><p><strong>${escapeHtml(who.missed)}</strong> ${escapeHtml(plural(week.response_count, 'person', 'people'))} answered.</p>${link}</div></section>`;
  }
  const byQuestion = new Map();
  for (const a of db.prepare('SELECT qid, value_num, options_json FROM answers WHERE week_id = ?').all(week.week_id)) {
    if (!byQuestion.has(a.qid)) byQuestion.set(a.qid, []);
    byQuestion.get(a.qid).push(a);
  }
  const items = mine.map((a) => {
    const all = byQuestion.get(a.qid) || [];
    let compare = '';
    if (a.type === 'rating') compare = ratingCompare(all);
    else if (a.type === 'single-select' || a.type === 'multi-select') compare = choiceCompare(a, all, parseList(a.na_options_json) || []);
    return `<li><span class="qnum">${escapeHtml(qnum(a.number))}</span><span class="question">${escapeHtml(a.summary || a.text || a.qid)}</span>`
      + `${answerHtml(a)}${compare ? `<span class="compare">${compare}</span>` : ''}</li>`;
  }).join('');
  return `<section class="person-section latest">${title}`
    + `<p class="lead muted">${escapeHtml(surveyDay(week.survey_date))} · ${escapeHtml(who.answersNextTo)} the ${escapeHtml(plural(week.response_count, 'person', 'people'))} who answered</p>`
    + `<article class="card week-answers"><ol class="answers">${items}</ol>${link ? `<footer>${link}</footer>` : ''}</article></section>`;
}

// ---- Weeks missed ----

// Only weeks from their first CTF on count: someone who joined later did not miss the earlier ones.
function attendance(weeks, answered) {
  const first = weeks.findLastIndex((w) => answered.has(w.week_id));
  const since = first < 0 ? [] : weeks.slice(0, first + 1);
  let streak = 0;
  for (const w of weeks) {
    if (!answered.has(w.week_id)) break;
    streak += 1;
  }
  return { since, missed: since.filter((w) => !answered.has(w.week_id)), streak };
}

function missedSection(missed, since, who, url = null) {
  if (!since.length) return '';
  const total = plural(since.length, 'CTF', 'CTFs');
  if (!missed.length) {
    return `<section class="person-section"><h2>Weeks missed</h2><p class="lead">None. ${escapeHtml(who.subject)} answered all ${escapeHtml(total)} since ${escapeHtml(who.possessive)} first one.</p></section>`;
  }
  const show = shownCount(url, 'missed');
  const items = missed.slice(0, show).map((w) => `<li class="card moment"><span>${w.dashboard_slug ? `<a href="${dashboardHref(w.dashboard_slug)}">${escapeHtml(w.topic)}</a>` : escapeHtml(w.topic)}</span>`
    + `<span class="muted small">${escapeHtml(surveyDay(w.survey_date))}</span></li>`).join('');
  return `<section class="person-section" id="missed"><h2>Weeks missed</h2><p class="lead muted">${escapeHtml(missed.length)} of ${escapeHtml(total)} since ${escapeHtml(who.possessive)} first one, newest first.</p>`
    + `<ul class="stack answers-list">${items}</ul>${showMore(url, 'missed', Math.min(show, missed.length), missed.length, 'weeks', 'missed')}</section>`;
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

function personPage(db, person, user, url = null) {
  const filters = answerFilters(url);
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
  // Past staff are left out of twins and "least like" unless ?alumni=show: a match with someone who has
  // left is rarely useful, and old weeks are full of them. The CTF dashboards still show everyone.
  const alumni = alumniKeys(db, personKey(user?.email));
  const showAlumni = showAlumniOf(url);
  const allTwins = db.prepare(`SELECT t.other_key, t.shared, t.agreement, p.display_name, p.name_slug, p.photo_url
    FROM stats_twins t JOIN people p ON p.person_key = t.other_key
    WHERE t.person_key = ? AND t.agreement >= ? ORDER BY t.agreement DESC, t.shared DESC, p.display_name`).all(key, TWIN_MIN);
  const allLowest = db.prepare(`SELECT t.other_key, t.shared, t.agreement, p.display_name, p.name_slug, p.photo_url
    FROM stats_twins t JOIN people p ON p.person_key = t.other_key
    WHERE t.person_key = ? AND t.shared >= ? ORDER BY t.agreement ASC, t.shared DESC, p.display_name`).all(key, MIN_SHARED);
  const kept = (rows) => (showAlumni ? rows : rows.filter((t) => !alumni.has(t.other_key)));
  const twins = kept(allTwins).slice(0, 3);
  const twinsHidden = allTwins.length > 0 && twins.length === 0;
  const lowest = kept(allLowest)[0];
  const least = lowest && !twins.some((t) => t.name_slug === lowest.name_slug) ? lowest : null;
  const closest = twinsHidden
    ? kept(allLowest).filter((t) => t !== least)
      .sort((a, b) => b.agreement - a.agreement || b.shared - a.shared).slice(0, 3)
    : [];
  // The alumni that unticking the box would add: the top 3 twins and the least alike of everyone.
  const hiddenCount = new Set([...allTwins.slice(0, 3), ...allLowest.slice(0, 1)]
    .filter((t) => alumni.has(t.other_key)).map((t) => t.other_key)).size;
  const twinsBox = showAlumni || hiddenCount
    ? alumniForm(url, showAlumni, { count: showAlumni ? 0 : hiddenCount, hash: '#twins' })
    : '';
  const allWeeks = db.prepare('SELECT week_id, topic, survey_date, dashboard_slug, response_count FROM weeks ORDER BY survey_date DESC, week_id DESC').all();
  const answered = new Set(answers.map((a) => a.week_id));
  const { since, missed, streak } = attendance(allWeeks, answered);
  const you = personKey(user?.email) === key;
  const name = firstName(person.display_name) || 'They';
  const who = you
    ? { subject: 'You', possessive: 'your', missed: 'You missed this one.', answersNextTo: 'Your answers, next to' }
    : { subject: name, possessive: 'their', missed: `${name} missed this one.`, answersNextTo: `${name}'s answers, next to` };
  const contrarian = db.prepare('SELECT answered, minority, score, examples_json FROM stats_contrarian WHERE person_key = ?').get(key);
  const weeks = new Map(db.prepare('SELECT week_id, topic, survey_date, dashboard_slug FROM weeks').all().map((w) => [w.week_id, w]));
  const questions = new Map(db.prepare('SELECT week_id, qid, number, type, summary, text FROM questions').all().map((q) => [`${q.week_id}/${q.qid}`, q]));

  const line = [person.job_title, person.office, person.role && person.role !== 'Unknown' ? person.role : null].filter(Boolean).join(' · ');
  const profile = person.ssw_people_slug
    ? ` · <a href="https://www.ssw.com.au/people/${encodeURIComponent(person.ssw_people_slug)}/">SSW People profile</a>`
    : '';
  const head = `<div class="person-head">${avatar(person.display_name, person.photo_url, 96)}<div><h1>${escapeHtml(person.display_name)}</h1>`
    + (line ? `<p>${escapeHtml(line)}</p>` : '')
    + `<p class="muted small">Answered ${escapeHtml(plural(person.weeks_answered, 'week', 'weeks'))}`
    + (since.length ? ` · ${escapeHtml(answered.size)} of ${escapeHtml(plural(since.length, 'CTF', 'CTFs'))} since ${who.possessive} first` : '')
    + (streak > 1 ? ` · ${escapeHtml(streak)} in a row` : '')
    + `${profile}</p></div></div>`;
  return shell(person.display_name,
    `<nav class="subnav"><a href="/people">All people</a></nav>${head}${personTabs(person.name_slug, 'overview')}`
    + (allWeeks.length && since.length ? latestSection(db, allWeeks[0], key, who) : '')
    + twinsSection({ twins, least, closest, you, twinsHidden, box: twinsBox, alumni })
    + contrarianSection(contrarian, weeks, questions, you ? { whose: 'your', heading: 'Where you went against the team' } : {})
    + missedSection(missed, since, who, url)
    + blockersSection(blockers, url) + answersSection(answers, person.name_slug, filters, allWeeks.length && answered.has(allWeeks[0].week_id) ? allWeeks[0].week_id : null),
    user, STYLES);
}

const notFound = (user) => shell('Person not found',
  '<section class="message"><h1>Person not found</h1><p>Nobody with that name has answered a Chewing the Fat.</p><a class="button" href="/people">All people</a></section>',
  user, STYLES);

export const routes = [{
  name: 'people',
  match: segmentMatcher('people', 'nameSlug'),
  async handle({ user, db, params, url }) {
    if (!db) return { status: 200, html: noHistoryPage(user) };
    try {
      return render(db, user, params, url);
    } catch (err) {
      // A walrus.db that opens but cannot be read is treated like a missing one.
      console.warn(`walrus.db unreadable on /people: ${err.message}`);
      return { status: 200, html: noHistoryPage(user) };
    }
  },
}];

// The page for /people or /people/{nameSlug}; throws when walrus.db cannot be read.
function render(db, user, params, url) {
  if (params.nameSlug === undefined) {
    const q = (url?.searchParams.get('q') || '').trim().slice(0, 100);
    const showAlumni = showAlumniOf(url);
    // A walrus.db built before the roster kept `current` has no such column: then nobody is an alumnus.
    const current = db.prepare('PRAGMA table_info(people)').all().some((c) => c.name === 'current') ? 'current' : 'NULL AS current';
    const people = db.prepare(`SELECT person_key, display_name, name_slug, photo_url, office, role, job_title, weeks_answered, ${current}
      FROM people ORDER BY display_name COLLATE NOCASE, name_slug`).all();
    return { status: 200, html: indexPage(people, user, q, showAlumni, url) };
  }
  const person = db.prepare(`SELECT person_key, display_name, name_slug, photo_url, office, role, job_title, ssw_people_slug, weeks_answered
    FROM people WHERE name_slug = ?`).get(params.nameSlug);
  if (!person) return { status: 404, html: notFound(user) };
  return { status: 200, html: personPage(db, person, user, url) };
}
