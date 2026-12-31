import { alumniKeys } from './alumni.js';
import { personKey } from './people.js';

// /api/history/{dashboardSlug} — JSON for a dashboard's "Last time we asked" and its name links.
// For each question of that week that sits in a question group, the other weeks in the group, newest
// first, each with a code-computed summary: a choice question's top 3 options (whole percentages of
// the people who answered it) or a rating's mean and response count. Plus { name: /people/slug } for
// every respondent that week, and alumni: the names among them who have left SSW, which the dashboard
// sorts last and can hide. Each entry also carries its groupId (additive to the contract) so a
// dashboard can link to /compare?group={groupId}. 404 { error: 'unknown' } for a slug with no week; 503 when no walrus.db.
// Never returns emails or person keys.

const parseList = (json) => {
  try {
    const list = JSON.parse(json || 'null');
    return Array.isArray(list) ? list.map(String) : null;
  } catch {
    return null;
  }
};

const CHOICE = new Set(['single-select', 'multi-select']);

// Top 3 options by people picking them; ties keep the form's option order, then A-Z for write-ins.
// N/A options ("I'm not a dev") are left out of the base, as on the dashboards (survey-rules.md).
function choiceSummary(rows, formOptions, naOptions = []) {
  const na = new Set(naOptions);
  const picks = rows.map((r) => (parseList(r.options_json) || []).filter((o) => !na.has(o))).filter((list) => list.length);
  const counts = new Map();
  for (const list of picks) for (const option of new Set(list)) counts.set(option, (counts.get(option) || 0) + 1);
  const order = (o) => { const i = formOptions.indexOf(o); return i === -1 ? formOptions.length : i; };
  const base = picks.length;
  const top = [...counts].sort((a, b) => b[1] - a[1] || order(a[0]) - order(b[0]) || a[0].localeCompare(b[0]))
    .slice(0, 3).map(([option, n]) => ({ option, percent: Math.round((n * 100) / base) }));
  return base ? { type: 'choice', base, top } : null;
}

function ratingSummary(rows) {
  const values = rows.map((r) => r.value_num).filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!values.length) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return { type: 'rating', mean: Math.round(mean * 10) / 10, responseCount: values.length };
}

// exceptKey: the signed-in person, who is never an alumnus (see alumniKeys).
export function historyFor(db, dashboardSlug, exceptKey = '') {
  const week = db.prepare(`SELECT week_id, survey_date FROM weeks WHERE dashboard_slug = ?
    ORDER BY survey_date DESC, week_id DESC LIMIT 1`).get(dashboardSlug);
  if (!week) return null;

  const members = db.prepare(`SELECT mine.qid AS for_qid, mine.group_id, w.week_id, w.dashboard_slug, w.survey_date, w.topic,
      q.qid, q.number, q.type, q.options_json, q.na_options_json
    FROM question_groups mine
    JOIN question_groups other ON other.group_id = mine.group_id AND other.week_id <> mine.week_id
    JOIN weeks w ON w.week_id = other.week_id
    JOIN questions q ON q.week_id = other.week_id AND q.qid = other.qid
    WHERE mine.week_id = ?
    ORDER BY mine.qid, w.survey_date DESC, w.week_id DESC`).all(week.week_id);
  const answersOf = db.prepare('SELECT value_num, options_json FROM answers WHERE week_id = ? AND qid = ?');

  const questions = {};
  for (const m of members) {
    let summary = null;
    if (CHOICE.has(m.type)) summary = choiceSummary(answersOf.all(m.week_id, m.qid), parseList(m.options_json) || [], parseList(m.na_options_json) || []);
    else if (m.type === 'rating') summary = ratingSummary(answersOf.all(m.week_id, m.qid));
    if (!summary) continue; // free text, or nobody answered: nothing to compare
    const before = m.survey_date < week.survey_date || (m.survey_date === week.survey_date && m.week_id < week.week_id);
    (questions[m.for_qid] ||= []).push({
      weekId: m.week_id, dashboardSlug: m.dashboard_slug, surveyDate: m.survey_date, topic: m.topic,
      qid: m.qid, number: m.number, when: before ? 'before' : 'after', groupId: m.group_id, summary,
    });
  }

  // Everyone who answered that week. A name two people share is left out: the dashboard only knows
  // the name, and linking the wrong person is worse than no link.
  const respondents = db.prepare(`SELECT p.person_key, p.display_name, p.name_slug FROM people p
    WHERE p.person_key IN (SELECT person_key FROM answers WHERE week_id = ? UNION SELECT person_key FROM blockers WHERE week_id = ?)
    ORDER BY p.display_name`).all(week.week_id, week.week_id);
  const seen = new Map();
  for (const r of respondents) seen.set(r.display_name, seen.has(r.display_name) ? null : r.name_slug);
  const people = {};
  for (const [name, slug] of seen) if (slug) people[name] = `/people/${encodeURIComponent(slug)}`;

  // A shared name is an alumnus only when everyone with it has left: hiding someone who still works
  // here is worse than showing someone who does not.
  const left = alumniKeys(db, exceptKey);
  const staying = new Set(respondents.filter((r) => !left.has(r.person_key)).map((r) => r.display_name));
  const alumni = [...seen.keys()].filter((name) => !staying.has(name));

  return { weekId: week.week_id, surveyDate: week.survey_date, questions, people, alumni };
}

export const routes = [{
  name: 'history-api',
  match(pathname) {
    const m = /^\/api\/history\/([^/]+)\/?$/.exec(pathname);
    if (!m) return null;
    try { return { dashboardSlug: decodeURIComponent(m[1]) }; } catch { return null; }
  },
  async handle({ db, params, user }) {
    if (!db) return { status: 503, json: { error: 'no-history' } };
    let history;
    try {
      history = historyFor(db, params.dashboardSlug, user?.email ? personKey(user.email) : '');
    } catch (err) {
      // A walrus.db that opens but cannot be read is treated like a missing one.
      console.warn(`walrus.db unreadable on /api/history: ${err.message}`);
      return { status: 503, json: { error: 'no-history' } };
    }
    return history ? { status: 200, json: history } : { status: 404, json: { error: 'unknown' } };
  },
}];
