import { avatar, escapeHtml, noHistoryPage, pager, paginate } from '../views.js';
import { readingDb, segmentMatcher } from './stub.js';
import { answersOf, barList, dmy, notFound, page, ratingDistribution } from './compare.js';

// Rules on one page of /rules, and rated weeks on one page of a rule.
export const RULES_PER_PAGE = 24;
export const RULE_WEEKS_PER_PAGE = 10;

// /rules              every SSW rule the team has rated, with how many weeks and its latest mean rating
// /rules/{ruleSlug}   one rule: each week's rating distribution and that week's comments on it
// The rule slug is the last path segment of the rule URL (…/rules/ai-cli-tools -> ai-cli-tools).
// Comments are free-text answers in that week whose question is about this rule, or links it.

export function ruleSlug(url) {
  let path = String(url ?? '');
  try { path = new URL(path).pathname; } catch { /* not a full URL: use it as a path */ }
  const parts = path.split(/[?#]/)[0].split('/').filter(Boolean);
  return (parts[parts.length - 1] || '').toLowerCase();
}

// Answers that say nothing ("N/A", "none", "-") are not comments.
const FILLER = /^(n\/?a|na|none|no|nil|nothing|nope|-+|\.+)$/i;

const httpUrl = (url) => /^https?:\/\//i.test(String(url ?? ''));

// SSW rule links written into a question, with or without https:// or www.
const RULE_LINK = /(?:https?:\/\/)?(?:www\.)?ssw\.com\.au\/rules\/[^\s"'<>)]+/gi;

// Which rules a free-text question is about: its own rule URL, else the rules its text links,
// else (an about-the-rule question with neither) the week's rule. Compared by slug, never substring.
function questionRuleSlugs(q, weekRuleUrl) {
  if (q.rule_url) return [ruleSlug(q.rule_url)];
  const linked = [...String(q.text ?? '').matchAll(RULE_LINK)].map((m) => ruleSlug(m[0]));
  if (linked.length) return linked;
  return q.about === 'rule' && weekRuleUrl ? [ruleSlug(weekRuleUrl)] : [];
}

// Every rating question about a rule, newest week first, grouped by rule slug.
function ratedRules(db) {
  const rows = db.prepare(`
    SELECT q.week_id, q.qid, q.number, q.text, COALESCE(q.rule_url, w.rule_url) AS rule_url,
           w.rule_url AS week_rule_url, w.rule_title, w.survey_date, w.topic, w.dashboard_slug
    FROM questions q JOIN weeks w ON w.week_id = q.week_id
    WHERE q.about = 'rule' AND q.type = 'rating' AND COALESCE(q.rule_url, w.rule_url) IS NOT NULL
    ORDER BY w.survey_date DESC, q.week_id, q.number`).all();
  const rules = new Map();
  for (const row of rows) {
    const slug = ruleSlug(row.rule_url);
    if (!slug) continue;
    if (!rules.has(slug)) rules.set(slug, { slug, url: row.rule_url, title: null, ratings: [] });
    const rule = rules.get(slug);
    // The week's own rule title, when that week was about this rule (newest first wins).
    if (!rule.title && row.rule_title && ruleSlug(row.week_rule_url) === slug) rule.title = row.rule_title;
    rule.ratings.push(row);
  }
  for (const rule of rules.values()) rule.title ||= rule.slug;
  return [...rules.values()];
}

function indexPage(db, user, url) {
  const rules = ratedRules(db);
  const paged = paginate(rules, url, RULES_PER_PAGE);
  const cards = paged.items.map((rule) => {
    const latest = rule.ratings[0];
    const weeks = new Set(rule.ratings.map((r) => r.week_id)).size;
    const d = ratingDistribution(answersOf(db, latest.week_id, latest.qid));
    return `<a class="card rule-card" href="/rules/${encodeURIComponent(rule.slug)}">
<h2>${escapeHtml(rule.title)}</h2>
<p class="muted small">Rated in ${weeks} ${weeks === 1 ? 'week' : 'weeks'} · latest ${dmy(latest.survey_date)}</p>
<p class="rule-mean">${d.mean ? `${d.mean}<span class="muted"> / 5</span>` : '<span class="muted">No ratings</span>'}</p></a>`;
  }).join('');
  const body = `<h1>Rules</h1>
<p class="lead">Every SSW rule the team has rated in a Chewing the Fat, most recently rated first.</p>
${rules.length ? `<div class="grid">${cards}</div>${pager(paged, url, 'rules')}` : '<p class="card muted">No rule has been rated yet.</p>'}`;
  return page('Rules', body, user, 'rules');
}

function commentsFor(db, weekId, slug, weekRuleUrl) {
  return db.prepare(`
    SELECT a.value_text, q.number, q.about, q.text, q.rule_url, p.display_name, p.name_slug, p.photo_url
    FROM answers a
    JOIN questions q ON q.week_id = a.week_id AND q.qid = a.qid
    JOIN people p ON p.person_key = a.person_key
    WHERE a.week_id = ? AND q.type = 'free-text'
      AND a.value_text IS NOT NULL AND trim(a.value_text) <> ''
    ORDER BY q.number, p.display_name`).all(weekId)
    .filter((c) => questionRuleSlugs(c, weekRuleUrl).includes(slug) && !FILLER.test(c.value_text.trim()));
}

function rulePage(db, user, slug, url) {
  const rule = ratedRules(db).find((r) => r.slug === String(slug).toLowerCase());
  if (!rule) return notFound('Rule not found', 'No rated rule matches that address.', user, 'rules');

  // Paged by week: a week with two ratings of this rule stays on one page.
  const paged = paginate([...new Set(rule.ratings.map((r) => r.week_id))], url, RULE_WEEKS_PER_PAGE);
  const sections = rule.ratings.filter((r) => paged.items.includes(r.week_id)).map((r) => {
    const d = ratingDistribution(answersOf(db, r.week_id, r.qid));
    const comments = commentsFor(db, r.week_id, rule.slug, r.week_rule_url);
    const topic = r.dashboard_slug ? `<a href="/${encodeURIComponent(r.dashboard_slug)}/">${escapeHtml(r.topic)}</a>` : escapeHtml(r.topic);
    const list = comments.length
      ? `<ul class="comments">${comments.map((c) => `<li><a class="person" href="/people/${encodeURIComponent(c.name_slug)}">${avatar(c.display_name, c.photo_url, 24)}<span>${escapeHtml(c.display_name)}</span></a> <span class="qnum">Q${c.number}</span><blockquote class="quote">${escapeHtml(c.value_text)}</blockquote></li>`).join('')}</ul>`
      : '<p class="muted small">No comments on the rule that week.</p>';
    return `<section class="card rule-week" data-col="${escapeHtml(r.week_id)}">
<p class="muted small">${dmy(r.survey_date)}</p>
<h2>${topic}</h2>
<div class="rule-week-body">
<div><p class="muted small"><span class="qnum">Q${r.number}</span> ${d.base} answered${d.mean ? ` · Mean ${d.mean}` : ''}</p>${barList(d.rows)}</div>
<div><h3>Comments</h3>${list}</div>
</div>
</section>`;
  }).join('');

  const link = httpUrl(rule.url) ? `<a href="${escapeHtml(rule.url)}" rel="noopener">Read the rule</a>` : '';
  const body = `<nav class="subnav"><a href="/rules">All rules</a></nav>
<h1>${escapeHtml(rule.title)}</h1>
<p class="lead">Every week the team rated this rule, newest first. Scores are out of 5. ${link}</p>
<div class="stack">${sections}</div>${pager(paged, url, 'weeks')}`;
  return page(`Rule · ${rule.title}`, body, user, 'rules');
}

export const routes = [{
  name: 'rules',
  match: segmentMatcher('rules', 'ruleSlug'),
  async handle({ user, db, params, url }) {
    if (!db) return { status: 200, html: noHistoryPage(user) };
    return readingDb('rules', user, () => (params.ruleSlug ? rulePage(db, user, params.ruleSlug, url) : indexPage(db, user, url)));
  },
}];
