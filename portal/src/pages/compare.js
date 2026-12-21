import { escapeHtml, noHistoryPage, pager, paginate, shell } from '../views.js';
import { readingDb, segmentMatcher } from './stub.js';

// Questions on one page of /compare, and weeks on one page of a comparison.
export const GROUPS_PER_PAGE = 24;
export const COLUMNS_PER_PAGE = 8;

// /compare            every question group asked in 2 or more weeks
// /compare?group={id} that group's weeks side by side: the same option rows in the same order,
//                     each week's percentages on that week's own respondents.
// Groups come from walrus.db (question_groups), which only joins questions that the AI judged the
// same AND whose type and options code checked. A one-week group is not a comparison (404).
//
// The helpers below are shared with rules.js and insights.js (one owner per file, so they live here).

const STYLES = ['portal-pages', 'insights'];

// 'YYYY-MM-DD' -> 'DD/MM/YYYY'. survey_date is a calendar date, so no time zone maths.
export const dmy = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
};

// Whole-number percentage of n out of base.
export const pct = (n, base) => (base ? Math.round((100 * n) / base) : 0);

// Bar width as a class (.w0 … .w100 in steps of 5, from portal-pages.css): the CSP forbids style=.
export const widthClass = (percent) => `w${Math.min(100, Math.max(0, Math.round(percent / 5) * 5))}`;

export const parseJson = (text, fallback) => {
  try { return JSON.parse(text) ?? fallback; } catch { return fallback; }
};

export const mean1 = (values) => (values.length ? (values.reduce((a, b) => a + b, 0) / values.length).toFixed(1) : null);

// [{ label, percent, notAsked?, na? }] -> HTML bars. Labels and numbers are escaped. A row the week
// never offered shows "–", not 0%: 0% would say nobody picked it. A row that was that week's N/A
// answer (left out of its base) shows "N/A".
export function barList(rows) {
  return `<div class="bars">${rows.map((r) => (r.notAsked || r.na
    ? `<div class="bar not-asked"><span class="bar-label">${escapeHtml(r.label)}</span><div class="bar-track" aria-hidden="true"></div><span class="bar-value">${r.na ? 'N/A' : '–'}</span></div>`
    : `<div class="bar"><span class="bar-label">${escapeHtml(r.label)}</span><div class="bar-track" aria-hidden="true"><div class="bar-fill ${widthClass(r.percent)}"></div></div><span class="bar-value">${r.percent}%</span></div>`)).join('')}</div>`;
}

export const isChoice = (type) => type === 'single-select' || type === 'multi-select';
export const isStructured = (type) => type === 'rating' || isChoice(type);

// Every answer to one question in one week.
export const answersOf = (db, weekId, qid) => db.prepare(
  'SELECT person_key, value_num, value_text, options_json FROM answers WHERE week_id = ? AND qid = ?',
).all(weekId, qid);

// Option order for a choice question: the form's own options first, then any write-in someone picked.
export function optionOrder(question, answers) {
  const order = [...parseJson(question.options_json, [])].map(String);
  for (const a of answers) {
    for (const o of parseJson(a.options_json, [])) if (!order.includes(String(o))) order.push(String(o));
  }
  return order;
}

// The options that mean "not applicable" ("I'm not a dev"), from questions.na_options_json.
export const naOptionsOf = (question) => parseJson(question?.na_options_json, []).map(String);

// Choice distribution on `order`: { base, leftOut, rows: [{ label, count, percent }] }.
// N/A picks are left out of the base and get no row, as on the dashboards (survey-rules.md); leftOut counts
// the people whose only picks were N/A. Base = people with at least one other pick; a multi-select
// person counts once in the base and once per option they picked.
export function choiceDistribution(answers, order, naOptions = []) {
  const na = new Set(naOptions.map(String));
  const lists = answers.map((a) => parseJson(a.options_json, [])).filter((o) => Array.isArray(o) && o.length).map((o) => o.map(String));
  const picked = lists.map((o) => o.filter((x) => !na.has(x))).filter((o) => o.length);
  const base = picked.length;
  const rows = order.filter((label) => !na.has(label)).map((label) => {
    const count = picked.filter((o) => o.includes(label)).length;
    return { label, count, percent: pct(count, base) };
  });
  return { base, leftOut: lists.length - base, rows };
}

// The base a set of percentages is out of: "6 answered", or "5 devs · 1 left out (Not a dev)".
// "devs" only when the N/A option is a "not a dev" option (survey-rules.md).
export function baseLabel({ base, leftOut = 0 }, naOptions = []) {
  const devs = naOptions.some((o) => /not\s+(a\s+)?dev/i.test(o));
  const noun = devs ? (base === 1 ? 'dev' : 'devs') : 'answered';
  return `${base} ${noun}${leftOut ? ` · ${leftOut} left out (${naOptions.join(', ')})` : ''}`;
}

export const nothingToCount = '<p class="muted small">Nothing left to count here.</p>';

// Rating distribution, highest score first: { base, mean, rows }. `top` lets two weeks share rows.
export const ratingTop = (answers) => Math.max(5, ...answers.map((a) => (a.value_num == null ? 0 : Math.round(a.value_num))));
export function ratingDistribution(answers, top = ratingTop(answers)) {
  const values = answers.map((a) => a.value_num).filter((v) => typeof v === 'number');
  const base = values.length;
  const rows = [];
  for (let score = top; score >= 1; score -= 1) {
    const count = values.filter((v) => Math.round(v) === score).length;
    rows.push({ label: String(score), count, percent: pct(count, base) });
  }
  return { base, mean: mean1(values), rows };
}

export const notFound = (title, message, user, active) => ({
  status: 404,
  html: shell(title, `<section class="message"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><a class="button" href="/${escapeHtml(active)}">Back</a></section>`, user, { styles: STYLES, active }),
});

export const page = (title, body, user, active) => ({ status: 200, html: shell(title, body, user, { styles: STYLES, active, wide: true }) });

// A form header often carries the rule's URL; as a title it is noise and too long to wrap.
export const questionTitle = (q) => q.summary || String(q.text || '').replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim();

const BASIS = {
  'rule-url': 'Matched because every week rates the same SSW rule.',
  'ai+options': 'Matched because the questions ask the same thing and share their answer options.',
};

const membersOf = (db, groupId) => db.prepare(`
  SELECT g.week_id, g.qid, g.basis, w.survey_date, w.topic, w.dashboard_slug,
         q.number, q.type, q.text, q.summary, q.options_json, q.na_options_json
  FROM question_groups g
  JOIN weeks w ON w.week_id = g.week_id
  JOIN questions q ON q.week_id = g.week_id AND q.qid = g.qid
  WHERE g.group_id = ?
  ORDER BY w.survey_date, g.week_id`).all(groupId);

function indexPage(db, user, url) {
  const groups = db.prepare(`
    SELECT g.group_id, COUNT(DISTINCT g.week_id) AS weeks, MIN(w.survey_date) AS first, MAX(w.survey_date) AS last
    FROM question_groups g JOIN weeks w ON w.week_id = g.week_id
    GROUP BY g.group_id HAVING COUNT(DISTINCT g.week_id) >= 2
    ORDER BY last DESC, g.group_id`).all();
  const paged = paginate(groups, url, GROUPS_PER_PAGE);
  const cards = paged.items.map((g) => {
    const members = membersOf(db, g.group_id);
    const latest = members[members.length - 1];
    const topics = [...new Set(members.map((m) => m.topic))];
    return `<a class="card" href="/compare?group=${encodeURIComponent(g.group_id)}">
<h2>${escapeHtml(questionTitle(latest))}</h2>
<p class="muted small">Asked in ${g.weeks} weeks · first ${dmy(g.first)}, latest ${dmy(g.last)}</p>
<p class="small">${topics.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join(' ')}</p></a>`;
  }).join('');
  const body = `<h1>Compare</h1>
<p class="lead">The same question asked in different weeks, side by side. Only questions that ask the same thing with the same answer options are matched.</p>
${groups.length ? `<div class="grid">${cards}</div>${pager(paged, url, 'questions')}` : '<p class="card muted">No question has been asked in more than one week yet.</p>'}`;
  return page('Compare', body, user, 'compare');
}

function groupPage(db, user, groupId, url) {
  const members = membersOf(db, groupId);
  const weeks = new Set(members.map((m) => m.week_id));
  const types = new Set(members.map((m) => m.type));
  if (weeks.size < 2 || types.size !== 1) {
    return notFound('No comparison here', 'There is no question asked in more than one week under that link.', user, 'compare');
  }
  const type = members[0].type;
  const answers = members.map((m) => answersOf(db, m.week_id, m.qid));

  // One shared row order for every column, so the same option sits on the same line in each week.
  // An option that is N/A in every week gets no row; one that is N/A in only some weeks keeps its
  // row, shown as "N/A" in those weeks (and left out of their base) and counted in the others.
  const naAny = new Set(members.flatMap(naOptionsOf));
  const naAll = new Set([...naAny].filter((o) => members.every((m) => naOptionsOf(m).includes(o))));
  let order = [];
  if (isChoice(type)) {
    for (let i = 0; i < members.length; i += 1) {
      for (const o of optionOrder(members[i], answers[i])) if (!order.includes(o) && !naAll.has(o)) order.push(o);
    }
  }
  const top = type === 'rating' ? Math.max(...answers.map((a) => ratingTop(a))) : 0;

  // Paged by week, and page 1 holds the newest weeks. Each page still reads oldest to newest.
  const paged = paginate([...weeks].reverse(), url, COLUMNS_PER_PAGE);
  const cols = members.map((m, i) => [m, i]).filter(([m]) => paged.items.includes(m.week_id)).map(([m, i]) => {
    let stats = '';
    let bars = '';
    if (isChoice(type)) {
      const own = optionOrder(m, answers[i]);
      const na = naOptionsOf(m);
      const d = choiceDistribution(answers[i], order, na);
      const counted = new Map(d.rows.map((row) => [row.label, row]));
      const rows = order.map((label) => {
        if (!counted.has(label)) return { label, na: true }; // this week's N/A answer
        return own.includes(label) ? counted.get(label) : { ...counted.get(label), notAsked: true };
      });
      stats = escapeHtml(baseLabel(d, na));
      bars = d.base
        ? barList(rows) + (rows.some((row) => row.notAsked) ? '<p class="muted small not-asked-note">– not an option that week</p>' : '')
        : nothingToCount;
    } else if (type === 'rating') {
      const d = ratingDistribution(answers[i], top);
      stats = `${d.base} answered${d.mean ? ` · Mean ${d.mean}` : ''}`;
      bars = barList(d.rows);
    } else {
      stats = `${answers[i].length} answered`;
    }
    const topic = m.dashboard_slug
      ? `<a href="/${encodeURIComponent(m.dashboard_slug)}/">${escapeHtml(m.topic)}</a>`
      : escapeHtml(m.topic);
    return `<section class="card compare-col" data-col="${escapeHtml(m.week_id)}">
<p class="muted small">${dmy(m.survey_date)}</p>
<h2>${topic}</h2>
<p class="qtext"><span class="qnum">Q${m.number}</span> ${escapeHtml(m.text)}</p>
<p class="muted small">${stats}</p>
${bars}
</section>`;
  }).join('');

  const notes = [
    BASIS[members[members.length - 1].basis] || '',
    "Each week's percentages are out of the people who answered that week.",
    naAny.size ? `Answers of ${[...naAny].join(', ')} are left out of the base in each week where that is the N/A answer, as on the dashboards.` : '',
    type === 'multi-select' ? 'People could pick more than one option, so a week can add up to more than 100%.' : '',
    type === 'free-text' ? 'Written answers are not charted; open each week to read them.' : '',
  ].filter(Boolean).map(escapeHtml).join(' ');

  const body = `<nav class="subnav"><a href="/compare">All comparisons</a></nav>
<h1>${escapeHtml(questionTitle(members[members.length - 1]))}</h1>
<p class="lead">${notes}</p>
<div class="compare-grid cols-${Math.min(members.filter((m) => paged.items.includes(m.week_id)).length, 4)}">${cols}</div>${pager(paged, url, 'weeks')}`;
  return page(`Compare · ${questionTitle(members[members.length - 1])}`, body, user, 'compare');
}

export const routes = [{
  name: 'compare',
  match: segmentMatcher('compare'),
  async handle({ url, user, db }) {
    if (!db) return { status: 200, html: noHistoryPage(user) };
    const groupId = url.searchParams.get('group');
    return readingDb('compare', user, () => (groupId ? groupPage(db, user, groupId, url) : indexPage(db, user, url)));
  },
}];
