import { avatar, escapeHtml, noHistoryPage } from '../views.js';
import { readingDb, segmentMatcher } from './stub.js';
import {
  answersOf, barList, baseLabel, choiceDistribution, dmy, naOptionsOf, nothingToCount, isChoice, isStructured, optionOrder, page, parseJson,
  questionTitle, ratingDistribution, ratingTop,
} from './compare.js';

// /insights — four looks across every stored week. Every number here was computed in code: the
// stats_* tables by the warehouse builder, the lens distributions below from `answers`.
//   Contrarians   people who most often pick what few others picked (stats_contrarian)
//   Opinion twins pairs who most often give the same answer (stats_twins)
//   Lenses        one question's answers split by office or role (?qid=…&week=…&by=office|role)
//   Topic gaps    subjects that keep coming up in written answers but never had their own survey
// Copy rule: contrarian means "answers differently from most of the team", never a judgement.

const TOP_CONTRARIANS = 10;
const TOP_TWINS = 10;
const TOP_GAPS = 15;
const MAX_EXAMPLES = 5;
// The warehouse only ranks people past these, but the page checks again so a looser build can't leak in.
const MIN_ANSWERED = 10;
const MIN_SHARED = 15;
// Below half the time in agreement, a pair is not "twins".
const MIN_TWIN_AGREEMENT = 0.5;
const UNKNOWN = 'Unknown';
const LENSES = { office: 'Office', role: 'Role' };

function peopleMap(db) {
  return new Map(db.prepare('SELECT person_key, display_name, name_slug, photo_url, office, role FROM people').all()
    .map((p) => [p.person_key, p]));
}

function questionMap(db) {
  return new Map(db.prepare(`
    SELECT q.week_id, q.qid, q.number, q.type, q.about, q.text, q.summary, q.options_json, q.na_options_json,
           w.survey_date, w.topic, w.dashboard_slug
    FROM questions q JOIN weeks w ON w.week_id = q.week_id`).all()
    .map((q) => [`${q.week_id}/${q.qid}`, q]));
}

const personLink = (p, px = 32) => `<a class="person" href="/people/${encodeURIComponent(p.name_slug)}">${avatar(p.display_name, p.photo_url, px)}<span>${escapeHtml(p.display_name)}</span></a>`;

// "27/11/2026 · AI CLI tools (again) · Q2 Favourite AI CLI", the week linking to its dashboard.
function questionRef(q) {
  const topic = q.dashboard_slug ? `<a href="/${encodeURIComponent(q.dashboard_slug)}/">${escapeHtml(q.topic)}</a>` : escapeHtml(q.topic);
  return `<span class="muted">${dmy(q.survey_date)} · ${topic} ·</span> <span class="qnum">Q${q.number}</span> ${escapeHtml(questionTitle(q))}`;
}

const sectionHtml = (id, title, intro, inner) => `<section class="insight-section" id="${id}">
<h2>${escapeHtml(title)}</h2>
<p class="lead">${escapeHtml(intro)}</p>
${inner}
</section>`;

const emptyNote = (text) => `<p class="card muted">${escapeHtml(text)}</p>`;

function contrarians(db, people, questions) {
  const rows = db.prepare(`
    SELECT person_key, answered, minority, score, examples_json FROM stats_contrarian
    WHERE answered >= ? AND minority > 0 ORDER BY score DESC, minority DESC, person_key`).all(MIN_ANSWERED)
    .filter((r) => people.has(r.person_key)).slice(0, TOP_CONTRARIANS);
  const items = rows.map((r) => {
    const p = people.get(r.person_key);
    const examples = parseJson(r.examples_json, [])
      .filter((e) => e && questions.has(`${e.weekId}/${e.qid}`))
      .slice(0, MAX_EXAMPLES)
      .map((e) => `<li class="example">${questionRef(questions.get(`${e.weekId}/${e.qid}`))}<br>Answered <strong>${escapeHtml(e.answer)}</strong> while ${Math.round(Number(e.majorityPercent) || 0)}% picked ${escapeHtml(e.majority)}</li>`)
      .join('');
    return `<li class="rank"><div class="rank-head">${personLink(p)}</div>
<p class="small">${escapeHtml(p.display_name)} answers differently from most of the team on ${r.minority} of ${r.answered} questions (${Math.round(r.score * 100)}%).</p>
${examples ? `<ul class="examples">${examples}</ul>` : ''}</li>`;
  }).join('');
  return sectionHtml('contrarians', 'Contrarians',
    `People who most often pick an answer that fewer than 1 in 4 of the team picked, on choice and rating questions. Someone is ranked once they have answered ${MIN_ANSWERED} or more.`,
    items ? `<ol class="ranks">${items}</ol>` : emptyNote('Nobody has answered enough questions to be ranked yet.'));
}

function twins(db, people) {
  const rows = db.prepare(`
    SELECT person_key, other_key, shared, agreement FROM stats_twins
    WHERE person_key < other_key AND shared >= ? AND agreement >= ?
    ORDER BY agreement DESC, shared DESC, person_key, other_key`).all(MIN_SHARED, MIN_TWIN_AGREEMENT)
    .filter((r) => people.has(r.person_key) && people.has(r.other_key)).slice(0, TOP_TWINS);
  const items = rows.map((r) => `<li class="rank"><div class="rank-head"><span class="pair">${personLink(people.get(r.person_key))}<span class="muted">&amp;</span>${personLink(people.get(r.other_key))}</span></div>
<p class="small muted">Same answer on ${Math.round(r.agreement * 100)}% of the ${r.shared} questions they both answered.</p></li>`).join('');
  return sectionHtml('twins', 'Opinion twins',
    `Pairs who most often give the same answer, out of at least ${MIN_SHARED} choice or rating questions they both answered.`,
    items ? `<ol class="ranks">${items}</ol>` : emptyNote('No pair has answered enough of the same questions yet.'));
}

// Which lenses have data: a lens needs at least one person with a real (not Unknown) value.
function availableLenses(people) {
  return Object.keys(LENSES).filter((by) => [...people.values()].some((p) => p[by] && p[by] !== UNKNOWN));
}

function lenses(db, people, questions, url) {
  const available = availableLenses(people);
  if (!available.length) return '';
  const params = url.searchParams;
  const by = available.includes(params.get('by')) ? params.get('by') : available[0];

  const structured = [...questions.values()].filter((q) => isStructured(q.type))
    .sort((a, b) => b.survey_date.localeCompare(a.survey_date) || b.week_id.localeCompare(a.week_id) || a.number - b.number);
  let weekId = params.get('week');
  let qid = params.get('qid');
  if ((!weekId || !qid) && params.get('q')) [weekId, qid] = params.get('q').split('|');
  const asked = Boolean(weekId || qid);
  // No question asked for: the latest week's first choice question (else its first rating).
  if (!asked && structured.length) {
    const latest = structured.filter((q) => q.week_id === structured[0].week_id);
    const pick = latest.find((q) => isChoice(q.type) && q.about === 'topic') || latest[0];
    [weekId, qid] = [pick.week_id, pick.qid];
  }
  const question = questions.get(`${weekId}/${qid}`);
  const chosen = question && isStructured(question.type) ? question : null;

  // The picker: a plain GET form (no script), one optgroup per week.
  const weeks = [];
  for (const q of structured) {
    if (!weeks.length || weeks[weeks.length - 1].weekId !== q.week_id) weeks.push({ weekId: q.week_id, label: `${dmy(q.survey_date)} · ${q.topic}`, qs: [] });
    weeks[weeks.length - 1].qs.push(q);
  }
  const options = weeks.map((w) => `<optgroup label="${escapeHtml(w.label)}">${w.qs.map((q) => {
    const value = `${q.week_id}|${q.qid}`;
    return `<option value="${escapeHtml(value)}"${chosen && chosen === q ? ' selected' : ''}>Q${q.number} ${escapeHtml(questionTitle(q))}</option>`;
  }).join('')}</optgroup>`).join('');
  const lensOptions = available.map((key) => `<option value="${key}"${key === by ? ' selected' : ''}>By ${LENSES[key].toLowerCase()}</option>`).join('');
  const form = `<form class="lens-form" method="get" action="/insights#lenses">
<label><span>Question</span><select name="q">${options}</select></label>
<label><span>Split</span><select name="by">${lensOptions}</select></label>
<button type="submit">Show</button>
</form>`;

  let result;
  if (!chosen) {
    result = emptyNote('Pick a question to see its answers split by office or role.');
  } else {
    const answers = answersOf(db, chosen.week_id, chosen.qid).filter((a) => people.has(a.person_key));
    const groups = new Map();
    for (const a of answers) {
      const value = people.get(a.person_key)[by];
      const name = value && value !== UNKNOWN ? value : UNKNOWN;
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(a);
    }
    // Biggest group first, then by name; Unknown (no SSW.People data) always last.
    const ordered = [...groups.entries()].sort(([a, x], [b, y]) => (a === UNKNOWN) - (b === UNKNOWN) || y.length - x.length || a.localeCompare(b));
    const order = isChoice(chosen.type) ? optionOrder(chosen, answers) : [];
    const top = chosen.type === 'rating' ? ratingTop(answers) : 0;
    const na = naOptionsOf(chosen);
    const cols = ordered.map(([name, rows]) => {
      const d = isChoice(chosen.type) ? choiceDistribution(rows, order, na) : ratingDistribution(rows, top);
      const stats = `${baseLabel(d, na)}${d.mean ? ` · Mean ${d.mean}` : ''}`;
      return `<section class="card lens-col" data-col="${escapeHtml(name)}">
<h3>${escapeHtml(name)}</h3>
<p class="muted small">${escapeHtml(stats)}</p>
${d.base ? barList(d.rows) : nothingToCount}
</section>`;
    }).join('');
    const note = [
      chosen.type === 'multi-select' ? ' People could pick more than one option, so a group can add up to more than 100%.' : '',
      isChoice(chosen.type) && na.length ? ` Answers of ${na.join(', ')} are left out, as on the dashboards.` : '',
    ].join('');
    result = `<p class="qtext">${questionRef(chosen)}</p>
<p class="muted small">Each group's percentages are out of the people in that group who answered.${escapeHtml(note)}</p>
${cols ? `<div class="compare-grid cols-${Math.min(ordered.length, 4)}">${cols}</div>` : emptyNote('Nobody answered this question.')}`;
  }
  return sectionHtml('lenses', 'Office & role',
    `Any question's answers split by office or by role, from SSW.People. Anyone without ${available.length > 1 ? 'an office or role' : `a${available[0] === 'office' ? 'n' : ''} ${available[0]}`} on SSW.People is under ${UNKNOWN}.`,
    `${form}${result}`);
}

function topicGaps(db, people, questions) {
  // An example is shown only when it is that person's own stored answer, word for word.
  const answerText = db.prepare('SELECT value_text FROM answers WHERE week_id = ? AND qid = ? AND person_key = ?');
  const rows = db.prepare('SELECT tag, people, weeks, examples_json FROM stats_topic_gaps ORDER BY people DESC, weeks DESC, tag')
    .all().slice(0, TOP_GAPS);
  const items = rows.map((r) => {
    const examples = parseJson(r.examples_json, []).filter((e) => {
      if (!e || !people.has(e.personKey) || !questions.has(`${e.weekId}/${e.qid}`)) return false;
      const stored = answerText.get(e.weekId, e.qid, e.personKey);
      return Boolean(stored && stored.value_text === e.text);
    }).slice(0, MAX_EXAMPLES).map((e) => {
      const q = questions.get(`${e.weekId}/${e.qid}`);
      return `<li class="example">${personLink(people.get(e.personKey), 24)}<div class="example-ref small">${questionRef(q)}</div><blockquote class="quote">${escapeHtml(e.text)}</blockquote></li>`;
    }).join('');
    return `<li class="rank"><div class="rank-head"><span class="tag gap-tag">${escapeHtml(r.tag)}</span><span class="muted small">${r.people} ${r.people === 1 ? 'person' : 'people'} · ${r.weeks} ${r.weeks === 1 ? 'week' : 'weeks'}</span></div>
${examples ? `<ul class="examples">${examples}</ul>` : ''}</li>`;
  }).join('');
  return sectionHtml('gaps', 'Topic gaps',
    'Subjects the team keeps bringing up in written answers that have never had a Chewing the Fat of their own, ranked by how many people mention them.',
    items ? `<ol class="ranks">${items}</ol>` : emptyNote('No subject has come up often enough yet.'));
}

function insightsPage(db, user, url) {
  const people = peopleMap(db);
  const questions = questionMap(db);
  const lensHtml = lenses(db, people, questions, url);
  const nav = [['contrarians', 'Contrarians'], ['twins', 'Opinion twins'], ...(lensHtml ? [['lenses', 'Office & role']] : []), ['gaps', 'Topic gaps']]
    .map(([id, label]) => `<a href="#${id}">${label}</a>`).join('');
  const body = `<h1>Insights</h1>
<p class="lead">Patterns across every stored Chewing the Fat. All numbers are counted from the answers people gave.</p>
<nav class="subnav">${nav}</nav>
${contrarians(db, people, questions)}
${twins(db, people)}
${lensHtml}
${topicGaps(db, people, questions)}`;
  return page('Insights', body, user, 'insights');
}

export const routes = [{
  name: 'insights',
  match: segmentMatcher('insights'),
  async handle({ url, user, db }) {
    if (!db) return { status: 200, html: noHistoryPage(user) };
    return readingDb('insights', user, () => insightsPage(db, user, url));
  },
}];
