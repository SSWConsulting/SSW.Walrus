import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureDb } from './helpers.js';
import { matchRoute } from '../src/pages/index.js';

const USER = { email: 'tester@ssw.com.au', name: 'Tester' };

// Run a page through the route registry, the way app.js does.
async function get(path, db = fixtureDb()) {
  const url = new URL(path, 'https://walrus.test');
  const found = matchRoute(url.pathname);
  assert.ok(found, `no route for ${path}`);
  return found.route.handle({ req: {}, url, user: USER, db, params: found.params, reports: null });
}

// The text of each element carrying data-col="…" (one per compared week / lens group), in page order.
const columns = (html) => html.split('data-col="').slice(1).map((part) => part.slice(0, part.indexOf('</section>')));
// Option labels in the order a column shows them.
const labelsIn = (col) => [...col.matchAll(/<span class="bar-label">([^<]*)<\/span>/g)].map((m) => m[1]);
const valuesIn = (col) => [...col.matchAll(/<span class="bar-value">([^<]*)<\/span>/g)].map((m) => m[1]);

// ---------- Compare ----------

test('compare shows each member week side by side with the same option rows in the same order', async () => {
  const out = await get('/compare?group=g-aaaaaaaaaaaa');
  assert.equal(out.status, 200);
  const cols = columns(out.html);
  assert.equal(cols.length, 2, 'one column per member week');
  // Oldest week first, newest last.
  assert.match(cols[0], /02\/05\/2026/);
  assert.match(cols[1], /27\/11\/2026/);
  assert.deepEqual(labelsIn(cols[0]), ['Claude Code', 'Copilot CLI', 'Gemini CLI', 'None']);
  assert.deepEqual(labelsIn(cols[1]), labelsIn(cols[0]));
  // Each week's own wording is shown, so a reader can see they ask the same thing.
  assert.match(cols[0], /Which AI CLI do you use most\?/);
  assert.match(cols[1], /Which AI CLI is your favourite\?/);
});

test('percentages on each week\'s own base', async () => {
  const { html } = await get('/compare?group=g-aaaaaaaaaaaa');
  const [may, nov] = columns(html);
  // May: 3 of 5 Claude Code, 1 Copilot, 0 Gemini, 1 None.
  assert.deepEqual(valuesIn(may), ['60%', '20%', '0%', '20%']);
  assert.match(may, /5 answered/);
  // November: 5 of 6 Claude Code, 1 of 6 Gemini.
  assert.deepEqual(valuesIn(nov), ['83%', '0%', '17%', '0%']);
  assert.match(nov, /6 answered/);
  // Bar widths come from classes (no inline style; the CSP forbids it).
  assert.doesNotMatch(html, /style=/);
  assert.match(may, /class="bar-fill w60"/);
  assert.match(nov, /class="bar-fill w85"/);
});

test('compare shows a rating group as a distribution and a mean per week', async () => {
  const { html, status } = await get('/compare?group=g-bbbbbbbbbbbb');
  assert.equal(status, 200);
  const [may, nov] = columns(html);
  assert.deepEqual(labelsIn(may), ['5', '4', '3', '2', '1']);
  assert.deepEqual(labelsIn(nov), labelsIn(may));
  // May: 5,4,4,3,2 -> mean 3.6; one 5 of 5 = 20%, two 4s = 40%.
  assert.match(may, /Mean 3\.6/);
  assert.deepEqual(valuesIn(may), ['20%', '40%', '20%', '20%', '0%']);
  // November: 5,5,4,4,3,5 -> 26/6 = 4.3.
  assert.match(nov, /Mean 4\.3/);
  assert.deepEqual(valuesIn(nov), ['50%', '33%', '17%', '0%', '0%']);
});

test('compare without a group lists all groups with 2 or more weeks', async () => {
  const db = fixtureDb();
  // A group with a single week is not a comparison and must not be listed.
  db.exec("INSERT INTO question_groups VALUES ('g-cccccccccccc', '2026-08-14-ctf-dotnet-aspire', 'q2', 'ai+options')");
  const out = await get('/compare', db);
  assert.equal(out.status, 200);
  assert.match(out.html, /href="\/compare\?group=g-aaaaaaaaaaaa"/);
  assert.match(out.html, /href="\/compare\?group=g-bbbbbbbbbbbb"/);
  assert.doesNotMatch(out.html, /g-cccccccccccc/);
  assert.match(out.html, /Favourite AI CLI/);
  assert.match(out.html, /aria-current="page">Compare/);
});

test('unknown group 404', async () => {
  assert.equal((await get('/compare?group=g-nope')).status, 404);
  const db = fixtureDb();
  db.exec("INSERT INTO question_groups VALUES ('g-cccccccccccc', '2026-08-14-ctf-dotnet-aspire', 'q2', 'ai+options')");
  assert.equal((await get('/compare?group=g-cccccccccccc', db)).status, 404, 'a one-week group has nothing to compare');
});

test('compare escapes the group id it echoes and shows no history page when db is null', async () => {
  const out = await get('/compare?group=%3Cscript%3E');
  assert.equal(out.status, 404);
  assert.doesNotMatch(out.html, /<script>/);
  const none = await get('/compare', null);
  assert.match(none.html, /No history yet/);
});

// ---------- Rules ----------

// The fixture has no rule comments, so these tests add some.
function rulesDb() {
  const db = fixtureDb();
  db.exec(`
    INSERT INTO questions VALUES
     ('2026-11-27-ctf-ai-cli-tools', 'qt2', 4, 'free-text', 'rule', 'What would you change in the rule?', 'Rule changes', '[]', 'https://www.ssw.com.au/rules/ai-cli-tools', '[]'),
     ('2026-05-02-ctf-ai-cli-tools', 'qt2', 4, 'free-text', 'topic', 'Anything to add to https://www.ssw.com.au/rules/ai-cli-tools ?', NULL, '[]', NULL, '[]'),
     ('2026-08-14-ctf-dotnet-aspire', 'qt2', 4, 'free-text', 'rule', 'What would you change in the Aspire rule?', NULL, '[]', 'https://www.ssw.com.au/rules/dotnet-aspire', '[]');
    INSERT INTO answers VALUES
     ('2026-11-27-ctf-ai-cli-tools', 'qt2', 'pk_eve', NULL, '<b>Add</b> a section on Gemini CLI', NULL),
     ('2026-11-27-ctf-ai-cli-tools', 'qt2', 'pk_finn', NULL, 'Show the cost of each tool.', NULL),
     ('2026-11-27-ctf-ai-cli-tools', 'qt2', 'pk_ben', NULL, 'N/A', NULL),
     ('2026-05-02-ctf-ai-cli-tools', 'qt2', 'pk_ben', NULL, 'Link the video from the rule.', NULL),
     ('2026-08-14-ctf-dotnet-aspire', 'qt2', 'pk_dan', NULL, 'Mention the dashboard first.', NULL);`);
  return db;
}

test('rules index searches titles and topics, and filters by the year a rule was rated', async () => {
  const cardsOf = (html) => html.split('<a class="card rule-card"').slice(1);
  const aspire = await get('/rules?q=ASPIRE');
  assert.equal(cardsOf(aspire.html).length, 1);
  assert.match(cardsOf(aspire.html)[0], /href="\/rules\/dotnet-aspire"/);
  assert.match(aspire.html, /1 matching &ldquo;ASPIRE&rdquo;/);
  assert.match(aspire.html, /<input type="search" name="q" value="ASPIRE"/);

  assert.match((await get('/rules?q=no-such-thing')).html, /No rule matches that search\./);

  const db = fixtureDb();
  db.prepare("UPDATE weeks SET survey_date = '2025-05-02' WHERE week_id = '2026-05-02-ctf-ai-cli-tools'").run();
  const all = await get('/rules', db);
  assert.match(all.html, /aria-label="Filter by year rated"/);
  assert.match(all.html, /<span>2026<\/span><span class="year-count">2<\/span>/);
  assert.match(all.html, /<span>2025<\/span><span class="year-count">1<\/span>/);
  const y2025 = await get('/rules?year=2025', db);
  assert.equal(cardsOf(y2025.html).length, 1);
  assert.match(cardsOf(y2025.html)[0], /href="\/rules\/ai-cli-tools"/);
  assert.match(y2025.html, /href="\/rules\?year=2025" aria-current="true"/);
  // The card's count, latest week and score are for 2025 only, not the 2026 week.
  assert.match(cardsOf(y2025.html)[0], /Rated in 1 week of 2025 · latest 02\/05\/2025/);
  assert.doesNotMatch(cardsOf(y2025.html)[0], /27\/11\/2026/);
  // A year that is not in the data shows every rule.
  assert.equal(cardsOf((await get('/rules?year=1999', db)).html).length, 2);
});

test('rules index lists every rule with weeks rated and latest mean', async () => {
  const { status, html } = await get('/rules');
  assert.equal(status, 200);
  assert.match(html, /aria-current="page">Rules/);
  const cards = html.split('<a class="card rule-card"').slice(1);
  assert.equal(cards.length, 2);
  // Most recently rated first.
  assert.match(cards[0], /href="\/rules\/ai-cli-tools"/);
  assert.match(cards[0], /Do you use AI CLI tools\?/);
  assert.match(cards[0], /Rated in 2 weeks/);
  assert.match(cards[0], /rule-mean">4\.3</);
  assert.match(cards[0], /27\/11\/2026/);
  assert.match(cards[1], /href="\/rules\/dotnet-aspire"/);
  assert.match(cards[1], /Rated in 1 week\b/);
  // 4,4,3,5,2,4 -> 22/6 = 3.7
  assert.match(cards[1], /rule-mean">3\.7</);
});

test('rule page shows each week\'s rating distribution and that week\'s comments', async () => {
  const { status, html } = await get('/rules/ai-cli-tools', rulesDb());
  assert.equal(status, 200);
  assert.match(html, /<h1>Do you use AI CLI tools\?<\/h1>/);
  assert.match(html, /href="https:\/\/www\.ssw\.com\.au\/rules\/ai-cli-tools"/);
  const [nov, may, extra] = columns(html);
  assert.equal(extra, undefined, 'one section per rated week');
  // Newest week first.
  assert.match(nov, /27\/11\/2026/);
  assert.match(nov, /Mean 4\.3/);
  assert.deepEqual(valuesIn(nov), ['50%', '33%', '17%', '0%', '0%']);
  assert.match(may, /02\/05\/2026/);
  assert.match(may, /Mean 3\.6/);
  // Comments: a free-text question about the rule, verbatim and escaped, with names.
  assert.match(nov, /&lt;b&gt;Add&lt;\/b&gt; a section on Gemini CLI/);
  assert.doesNotMatch(html, /<b>Add<\/b>/);
  assert.match(nov, /Eve Moreau/);
  assert.match(nov, /Finn O&#39;Brien/);
  assert.match(nov, /href="\/people\/finn-obrien"/);
  assert.doesNotMatch(nov, />N\/A</, 'filler answers are left out');
  // ...or a free-text question whose text links the rule.
  assert.match(may, /Link the video from the rule\./);
  // Topic answers and other rules' comments stay off this page.
  assert.doesNotMatch(html, /I run Claude Code for every PR/);
  assert.doesNotMatch(html, /Mention the dashboard first/);
  assert.doesNotMatch(html, /style=/);
});

test('rule page with no comments says so, and the rule slug is the last path segment', async () => {
  const { status, html } = await get('/rules/dotnet-aspire');
  assert.equal(status, 200);
  assert.match(html, /No comments on the rule that week\./);
  assert.match(html, /6 answered/);
});

test('unknown rule 404 and db null shows no history page', async () => {
  assert.equal((await get('/rules/not-a-rule')).status, 404);
  assert.match((await get('/rules', null)).html, /No history yet/);
  assert.match((await get('/rules/ai-cli-tools', null)).html, /No history yet/);
});

// ---------- Insights ----------

const W1 = '2026-05-02-ctf-ai-cli-tools';
const W2 = '2026-08-14-ctf-dotnet-aspire';
const W3 = '2026-11-27-ctf-ai-cli-tools';
// The HTML between id="{id}" and the next top-level insight section.
const section = (html, id) => {
  const start = html.indexOf(`id="${id}"`);
  if (start < 0) return null;
  const end = html.indexOf('class="insight-section"', start + 1);
  return html.slice(start, end < 0 ? undefined : end);
};
// Each ranked row (<li class="rank">…</li>) inside a section.
const ranks = (html) => html.split('<li class="rank"').slice(1);

test('contrarians ranked by score with up to 5 example questions', async () => {
  const db = fixtureDb();
  const example = (qid, week) => ({ weekId: week, qid, answer: 'Copilot CLI', majority: 'Claude Code', majorityPercent: 60 });
  const seven = [W1, W3, W1, W3, W1, W3, W1].map((w) => example('q2', w));
  db.prepare('INSERT INTO stats_contrarian VALUES (?, ?, ?, ?, ?)').run('pk_ben', 20, 6, 0.3, JSON.stringify(seven));
  // Fewer than 10 answered questions is not ranked, whatever the score.
  db.prepare('INSERT INTO stats_contrarian VALUES (?, ?, ?, ?, ?)').run('pk_finn', 9, 9, 1, '[]');
  const { status, html } = await get('/insights?alumni=show', db);
  assert.equal(status, 200);
  assert.match(html, /aria-current="page">Insights/);
  const rows = ranks(section(html, 'contrarians'));
  assert.equal(rows.length, 3, 'Ava (score 0) and Finn (9 answered) are not ranked');
  assert.match(rows[0], /Eve Moreau/);
  assert.match(rows[1], /Ben Carter/);
  assert.match(rows[2], /Dan Wright/);
  assert.match(rows[0], /answers differently from most of the team on 5 of 12 questions \(42%\)/);
  assert.match(rows[0], /href="\/people\/eve-moreau"/);
  // Eve's examples: the question, her answer and what most people picked.
  assert.match(rows[0], /Favourite AI CLI/);
  assert.match(rows[0], /Gemini CLI/);
  assert.match(rows[0], /83% picked Claude Code/);
  assert.match(rows[0], /27\/11\/2026/);
  assert.equal(rows[1].split('class="example"').length - 1, 5, 'at most 5 examples');
});

test('twins lists top pairs by agreement with shared count', async () => {
  const { html } = await get('/insights?alumni=show');
  const rows = ranks(section(html, 'twins'));
  assert.equal(rows.length, 2, 'each pair once; a pair that mostly disagrees is not a twin');
  assert.match(rows[0], /Ava Nguyen/);
  assert.match(rows[0], /Ben Carter/);
  assert.match(rows[0], /94%/);
  assert.match(rows[0], /16 questions/);
  assert.match(rows[1], /Chloe Patel/);
  assert.match(rows[1], /Dan Wright/);
  assert.match(rows[1], /80%/);
  assert.match(rows[1], /15 questions/);
  assert.doesNotMatch(section(html, 'twins'), /25%/);
});

test('office lens filters a question\'s distribution by office', async () => {
  const { status, html } = await get(`/insights?qid=q2&week=${W3}&by=office&alumni=show`);
  assert.equal(status, 200);
  const lens = section(html, 'lenses');
  assert.match(lens, /Favourite AI CLI/);
  const cols = columns(lens);
  // Biggest group first, Unknown (no SSW.People office) last.
  assert.deepEqual(cols.map((c) => c.slice(0, c.indexOf('"'))), ['Sydney', 'Brisbane', 'Melbourne', 'Unknown']);
  assert.deepEqual(labelsIn(cols[0]), ['Claude Code', 'Copilot CLI', 'Gemini CLI', 'None']);
  assert.deepEqual(valuesIn(cols[0]), ['100%', '0%', '0%', '0%']);
  assert.match(cols[0], /2 answered/);
  // Eve (Gemini CLI) and Finn (Claude Code) have no office.
  assert.deepEqual(valuesIn(cols[3]), ['50%', '0%', '50%', '0%']);
  // The picker keeps the chosen survey, question and lens selected.
  assert.match(lens, /name="survey"[^>]*value="27\/11\/2026 · AI CLI tools \(again\)"/);
  assert.match(lens, new RegExp(`name="from" value="${W3}"`));
  assert.match(lens, /value="q2" selected>Q2 /);
  assert.match(lens, /value="office" selected/);
});

test('lens picker lists only the chosen survey\'s questions, and every survey once in the datalist', async () => {
  const lens = section((await get(`/insights?qid=q2&week=${W3}&by=office`)).html, 'lenses');
  const select = lens.slice(lens.indexOf('name="qid"'), lens.indexOf('</select>', lens.indexOf('name="qid"')));
  // Free-text questions are not structured, so W3 offers Q1 and Q2 only.
  assert.deepEqual([...select.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]), ['q1', 'q2']);
  const list = lens.slice(lens.indexOf('<datalist'), lens.indexOf('</datalist>'));
  assert.deepEqual([...list.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]),
    ['27/11/2026 · AI CLI tools (again)', '14/08/2026 · .NET Aspire', '02/05/2026 · AI CLI tools']);
  assert.doesNotMatch(lens, /optgroup/);
});

test('lens survey search finds a week by topic words or date, newest first', async () => {
  const pick = async (qs) => section((await get(`/insights?${qs}&by=office`)).html, 'lenses');
  // A datalist pick (the exact label) opens that week at its first topic choice question.
  let lens = await pick(`survey=${encodeURIComponent('02/05/2026 · AI CLI tools')}`);
  assert.match(lens, new RegExp(`name="from" value="${W1}"`));
  assert.match(lens, /value="q2" selected/);
  // Typed words match in any order and case; the newest matching week wins.
  lens = await pick('survey=cli+ai');
  assert.match(lens, new RegExp(`name="from" value="${W3}"`));
  lens = await pick('survey=aspire');
  assert.match(lens, /Aspire use/);
  lens = await pick('survey=02%2F05');
  assert.match(lens, new RegExp(`name="from" value="${W1}"`));
  // No match: say so and echo the text, escaped.
  lens = await pick('survey=%3Cb%3Ekubernetes');
  assert.match(lens, /No survey matches “&lt;b&gt;kubernetes”/);
  assert.doesNotMatch(lens, /<b>kubernetes/);
  assert.equal(columns(lens).length, 0);
});

test('lens keeps the question while the survey stays, and resets it when the survey changes', async () => {
  const label = encodeURIComponent('27/11/2026 · AI CLI tools (again)');
  // Same survey (from = its week): the picked question stays.
  let lens = section((await get(`/insights?survey=${label}&from=${W3}&qid=q1&by=office`)).html, 'lenses');
  assert.match(lens, /value="q1" selected/);
  // A new survey with the old q1 still in the form: open the new survey at its default question.
  lens = section((await get(`/insights?survey=aspire&from=${W3}&qid=q1&by=office`)).html, 'lenses');
  assert.match(lens, new RegExp(`name="from" value="${W2}"`));
  assert.match(lens, /value="q2" selected/);
});

test('lens keeps the survey when the survey box is cleared', async () => {
  const lens = section((await get(`/insights?survey=&from=${W1}&qid=q1&by=office`)).html, 'lenses');
  assert.match(lens, new RegExp(`name="from" value="${W1}"`));
  assert.match(lens, /value="q1" selected/);
  assert.equal(columns(lens).length > 0, true);
});

test('two surveys with the same date and topic get different labels, and each can be picked', async () => {
  const db = fixtureDb();
  db.exec(`INSERT INTO weeks SELECT '2026-11-27-ctf-ai-cli-tools-b', survey_date, 'ai-cli-tools-b', topic, idea, rule_url, rule_title, response_count, grade, verdict, headline FROM weeks WHERE week_id = '${W3}';
    INSERT INTO questions SELECT '2026-11-27-ctf-ai-cli-tools-b', qid, number, type, about, text, summary, options_json, rule_url, na_options_json FROM questions WHERE week_id = '${W3}';`);
  const lens = section((await get('/insights?by=office', db)).html, 'lenses');
  const list = lens.slice(lens.indexOf('<datalist'), lens.indexOf('</datalist>'));
  const labels = [...list.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(labels).size, labels.length);
  const second = labels.find((l) => l.endsWith(' (2)'));
  assert.ok(second);
  const picked = section((await get(`/insights?survey=${encodeURIComponent(second)}&by=office`, db)).html, 'lenses');
  // Same date: the higher week_id sorts first, so W3 is the one labelled " (2)".
  assert.match(picked, new RegExp(`name="from" value="${W3}"`));
});

test('role lens groups Unknown last', async () => {
  const { html } = await get(`/insights?qid=q2&week=${W1}&by=role&alumni=show`);
  const cols = columns(section(html, 'lenses'));
  assert.deepEqual(cols.map((c) => c.slice(0, c.indexOf('"'))), ['Developers', 'Designers', 'Unknown']);
  // Dan's role is empty on SSW.People ("Unknown") and Eve has no roster entry: one group.
  assert.match(cols[2], /2 answered/);
  assert.deepEqual(valuesIn(cols[2]), ['50%', '0%', '0%', '50%']);
});

test('lens shows a rating question as a mean and a distribution per group', async () => {
  const { html } = await get(`/insights?qid=q1&week=${W2}&by=office&alumni=show`);
  const cols = columns(section(html, 'lenses'));
  // Sydney: Ava 4, Dan 5 -> 4.5.
  assert.match(cols[0], /^Sydney/);
  assert.match(cols[0], /Mean 4\.5/);
  assert.deepEqual(labelsIn(cols[0]), ['5', '4', '3', '2', '1']);
});

test('lens defaults to the latest week and ignores a question it cannot find', async () => {
  const { html } = await get('/insights');
  assert.match(section(html, 'lenses'), new RegExp(`name="from" value="${W3}"`));
  assert.match(section(html, 'lenses'), /value="q2" selected/);
  // Older links that name the question as ?q=week|qid still work.
  const old = await get(`/insights?q=${W1}%7Cq1&by=office`);
  assert.match(section(old.html, 'lenses'), new RegExp(`name="from" value="${W1}"`));
  assert.match(section(old.html, 'lenses'), /value="q1" selected/);
  const bad = await get('/insights?qid=q9&week=nope&by=%3Cx%3E');
  assert.equal(bad.status, 200);
  assert.doesNotMatch(bad.html, /<x>/);
  assert.match(section(bad.html, 'lenses'), /Pick a question/);
});

test('lens hidden when no roster', async () => {
  const db = fixtureDb();
  db.exec('UPDATE people SET office = NULL, role = NULL, job_title = NULL');
  const { html } = await get('/insights', db);
  assert.equal(section(html, 'lenses'), null);
  assert.doesNotMatch(html, /href="#lenses"/);
  // Role only: office lens hidden, role lens shown.
  const roleOnly = fixtureDb();
  roleOnly.exec('UPDATE people SET office = NULL');
  const out = await get(`/insights?qid=q2&week=${W3}&by=office`, roleOnly);
  assert.doesNotMatch(section(out.html, 'lenses'), /value="office"/);
  assert.match(section(out.html, 'lenses'), /value="role" selected/);
});

test('topic gaps list tag, people, weeks and up to 5 verbatim examples', async () => {
  const db = fixtureDb();
  const ex = (weekId, qid, personKey, text) => ({ weekId, qid, personKey, text });
  db.prepare('INSERT INTO stats_topic_gaps (tag, people, weeks, examples_json) VALUES (?, ?, ?, ?)').run('Terminals', 6, 3, JSON.stringify([
    ex(W1, 'qt1', 'pk_ben', 'Words Ben never wrote.'),
    ex(W1, 'qt1', 'pk_eve', 'I still prefer the IDE <b>chat</b> to a terminal.'),
    ex(W1, 'qt1', 'pk_ava', 'I run Claude Code for every PR now, and Bicep templates too.'),
    ex(W2, 'qt1', 'pk_dan', 'We shipped it on a client project; the dashboard alone was worth it.'),
    ex(W2, 'qt1', 'pk_finn', 'A Bicep deploy story that works with our pipelines.'),
    ex(W3, 'qt1', 'pk_chloe', 'Switched from Copilot CLI in September and never looked back.'),
    ex(W3, 'qt1', 'pk_eve', 'Gemini CLI is free and good enough for scripts.'),
  ]));
  const { html } = await get('/insights', db);
  const rows = ranks(section(html, 'gaps'));
  assert.equal(rows.length, 2);
  // Most people first.
  assert.match(rows[0], /Terminals/);
  assert.match(rows[0], /6 people/);
  assert.match(rows[0], /3 weeks/);
  assert.equal(rows[0].split('class="example"').length - 1, 5, 'at most 5 examples');
  assert.doesNotMatch(rows[0], /Words Ben never wrote/, 'an example that is not the person\'s own answer is dropped');
  assert.match(rows[0], /I still prefer the IDE &lt;b&gt;chat&lt;\/b&gt; to a terminal\./);
  assert.doesNotMatch(html, /<b>chat<\/b>/);
  assert.match(rows[1], /Bicep/);
  assert.match(rows[1], /2 people/);
  assert.match(rows[1], /2 weeks/);
  assert.match(rows[1], /Ava Nguyen/);
  assert.match(rows[1], /Finn O&#39;Brien/);
  assert.match(rows[1], /A Bicep deploy story that works with our pipelines\./);
});

test('copy contains no morale words', async () => {
  const pages = ['/insights', `/insights?qid=q2&week=${W1}&by=role`, '/compare', '/compare?group=g-aaaaaaaaaaaa', '/rules', '/rules/ai-cli-tools'];
  for (const path of pages) {
    const { html } = await get(path);
    const text = html.replace(/<[^>]*>/g, ' ');
    assert.doesNotMatch(text, /risk|problem|negative|morale|attrition/i, path);
  }
  const { html } = await get('/insights');
  assert.match(html, /answers differently from most of the team/);
});

test('insights pages carry no inline style or script, and db null shows no history page', async () => {
  const { html } = await get(`/insights?qid=q2&week=${W3}&by=office`);
  assert.doesNotMatch(html, /style=/);
  assert.doesNotMatch(html, /<script>/);
  assert.equal([...html.matchAll(/<script\b/g)].length, 1, 'only the shell\'s walrus.js');
  assert.match(html, /href="\/assets\/insights\.css\?v=[0-9a-f]{10}"/);
  assert.match((await get('/insights', null)).html, /No history yet/);
});

test('every analysis route has a matcher', () => {
  for (const path of ['/compare', '/compare/', '/rules', '/rules/', '/rules/x', '/insights', '/insights/']) {
    assert.ok(matchRoute(path), path);
  }
  assert.equal(matchRoute('/insights/x'), null);
  assert.equal(matchRoute('/compare/x'), null);
});

// ---------- Final review fixes ----------

test('rule comments belong to that rule only, matched per week by rule slug', async () => {
  const db = fixtureDb();
  db.exec(`
    -- The Aspire week also rates the AI CLI rule (an off-week rating) and asks about its own rule.
    INSERT INTO questions VALUES
     ('${W2}', 'q9', 9, 'rating', 'rule', 'Rate the AI CLI rule too', NULL, '[]', 'https://www.ssw.com.au/rules/ai-cli-tools', '[]'),
     ('${W2}', 'qt2', 4, 'free-text', 'rule', 'What would you change in the Aspire rule?', NULL, '[]', 'https://www.ssw.com.au/rules/dotnet-aspire', '[]'),
     ('${W2}', 'qt3', 5, 'free-text', 'rule', 'What would you change in the AI CLI rule?', NULL, '[]', 'https://www.ssw.com.au/rules/ai-cli-tools/', '[]'),
     ('${W3}', 'qt3', 5, 'free-text', 'topic', 'Thoughts on https://www.ssw.com.au/rules/ai-cli-tools-advanced ?', NULL, '[]', NULL, '[]'),
     ('${W1}', 'qt3', 5, 'free-text', 'topic', 'Thoughts on ssw.com.au/rules/ai-cli-tools/?ref=ctf', NULL, '[]', NULL, '[]');
    INSERT INTO answers VALUES
     ('${W2}', 'q9', 'pk_ava', 4, NULL, NULL),
     ('${W2}', 'qt2', 'pk_dan', NULL, 'Aspire comment.', NULL),
     ('${W2}', 'qt3', 'pk_ben', NULL, 'AI CLI comment from the Aspire week.', NULL),
     ('${W3}', 'qt3', 'pk_ava', NULL, 'Comment on the advanced rule.', NULL),
     ('${W1}', 'qt3', 'pk_chloe', NULL, 'Comment via a bare link.', NULL);`);
  const { html } = await get('/rules/ai-cli-tools', db);
  assert.doesNotMatch(html, /Aspire comment\./, 'feedback on another rule is never shown as this rule\'s');
  assert.doesNotMatch(html, /Comment on the advanced rule\./, 'a longer rule slug is not a match');
  assert.match(html, /AI CLI comment from the Aspire week\./, 'a trailing slash still matches');
  assert.match(html, /Comment via a bare link\./, 'a link without https or with a query still matches');
  const aspire = await get('/rules/dotnet-aspire?alumni=show', db);
  assert.match(aspire.html, /Aspire comment\./);
  assert.doesNotMatch(aspire.html, /AI CLI comment from the Aspire week\./);
});

test('compare marks an option a week never offered as not asked, not 0%', async () => {
  const db = fixtureDb();
  db.exec(`UPDATE questions SET options_json = '["Claude Code","Copilot CLI","Gemini CLI","None","Codex CLI"]' WHERE week_id = '${W3}' AND qid = 'q2'`);
  const [may, nov] = columns((await get('/compare?group=g-aaaaaaaaaaaa', db)).html);
  assert.deepEqual(labelsIn(may), labelsIn(nov));
  assert.equal(labelsIn(may)[4], 'Codex CLI');
  assert.equal(valuesIn(may)[4], '–', 'May never offered Codex CLI');
  assert.equal(valuesIn(nov)[4], '0%', 'November offered it and nobody picked it');
  assert.match(may, /not an option that week/);
  assert.doesNotMatch(nov, /not an option that week/);
});

test('insights styles keep long labels inside the card and do not use alert red', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../public/assets/insights.css', import.meta.url), 'utf8');
  assert.match(css, /\.bar-label[^{]*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.bar-label[^{]*\{[^}]*min-width:\s*0/);
  const rule = (sel) => (css.match(new RegExp(`(^|\\n)${sel.replace('.', '\\.')} \\{[^}]*\\}`)) || [''])[0];
  assert.doesNotMatch(rule('.rank'), /--primary|#cd4242/i, 'contrarians and gaps are not alerts');
  assert.doesNotMatch(rule('.gap-tag'), /#fef2f2|#991b1b/i);
});

// ---------- N/A answers (questions.na_options_json) ----------

test('compare leaves N/A answers out of each week\'s base and shows the base', async () => {
  const db = fixtureDb();
  db.exec(`
    INSERT INTO questions VALUES ('${W3}', 'q5', 5, 'single-select', 'topic', 'Have you used .NET Aspire yet?', 'Aspire use',
      '["Yes, in production","Yes, side project","No","Not a dev"]', NULL, '["Not a dev"]');
    INSERT INTO answers VALUES
     ('${W3}', 'q5', 'pk_ava', NULL, NULL, '["Yes, in production"]'), ('${W3}', 'q5', 'pk_ben', NULL, NULL, '["No"]'),
     ('${W3}', 'q5', 'pk_chloe', NULL, NULL, '["Not a dev"]'), ('${W3}', 'q5', 'pk_dan', NULL, NULL, '["Yes, in production"]'),
     ('${W3}', 'q5', 'pk_eve', NULL, NULL, '["No"]'), ('${W3}', 'q5', 'pk_finn', NULL, NULL, '["Yes, side project"]');
    INSERT INTO question_groups VALUES ('g-dddddddddddd', '${W2}', 'q2', 'ai+options'), ('g-dddddddddddd', '${W3}', 'q5', 'ai+options');`);
  const [aug, nov] = columns((await get('/compare?group=g-dddddddddddd', db)).html);
  // Chloe picked "Not a dev" both weeks: not a row, not in the base.
  assert.deepEqual(labelsIn(aug), ['Yes, in production', 'Yes, side project', 'No']);
  assert.deepEqual(labelsIn(nov), labelsIn(aug));
  assert.deepEqual(valuesIn(aug), ['20%', '40%', '40%']);
  assert.deepEqual(valuesIn(nov), ['40%', '20%', '40%']);
  assert.match(aug, /5 devs · 1 left out \(Not a dev\)/);
  assert.match(nov, /5 devs · 1 left out \(Not a dev\)/);
});

test('office and role lenses leave N/A answers out of each group\'s base', async () => {
  const { html } = await get(`/insights?qid=q2&week=${W2}&by=role&alumni=show`);
  const cols = columns(section(html, 'lenses'));
  assert.deepEqual(cols.map((c) => c.slice(0, c.indexOf('"'))), ['Developers', 'Designers', 'Unknown']);
  for (const col of cols) assert.ok(!labelsIn(col).includes('Not a dev'));
  // Developers: Ava (side project), Ben (No).
  assert.match(cols[0], /2 devs/);
  assert.deepEqual(valuesIn(cols[0]), ['0%', '50%', '50%']);
  // Designers: only Chloe, who is not a dev. Nothing to chart, and no 0% bars.
  assert.match(cols[1], /0 devs · 1 left out \(Not a dev\)/);
  assert.deepEqual(valuesIn(cols[1]), []);
  // Unknown: Dan (production), Eve (No), Finn (side project).
  assert.match(cols[2], /3 devs/);
  assert.deepEqual(valuesIn(cols[2]), ['33%', '33%', '33%']);
});

test('a multi-select N/A pick is dropped but the person still counts for their real picks', async () => {
  const { choiceDistribution } = await import('../src/pages/compare.js');
  const d = choiceDistribution(
    [{ options_json: '["Not a dev","Copilot CLI"]' }, { options_json: '["Not a dev"]' }, { options_json: '["Claude Code"]' }],
    ['Claude Code', 'Copilot CLI'], ['Not a dev']);
  assert.equal(d.base, 2);
  assert.equal(d.leftOut, 1);
  assert.deepEqual(d.rows.map((r) => r.percent), [50, 50]);
});

test('a question title without a summary drops the URLs a form header carries', async () => {
  const { questionTitle } = await import('../src/pages/compare.js');
  assert.equal(
    questionTitle({ summary: null, text: 'Read the rule and give it a rating Do you have a design system? https://www.ssw.com.au/rules/do-you-have-a-design-system Feedback on rules is encouraged.' }),
    'Read the rule and give it a rating Do you have a design system? Feedback on rules is encouraged.',
  );
  assert.equal(questionTitle({ summary: 'Rating of the rule', text: 'x https://a.b/c' }), 'Rating of the rule');
});

test('compare cards wrap a long word inside the card', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../public/assets/portal-pages.css', import.meta.url), 'utf8');
  assert.match(css, /\.card h2, \.card h3 \{[^}]*overflow-wrap: anywhere/);
});

test('compare, rules and insights fall back to the no-history page when walrus.db cannot be read', async () => {
  const broken = { prepare() { throw new Error('no such column: q.about'); } };
  for (const path of ['/compare', '/compare?group=g-1', '/rules', '/rules/some-rule', '/insights']) {
    const url = new URL(`http://x${path}`);
    const page = matchRoute(url.pathname);
    const out = await page.route.handle({ url, user: { email: 'a@ssw.com.au' }, db: broken, params: page.params });
    assert.equal(out.status, 200, path);
    assert.match(out.html, /No history yet/, path);
  }
});

test('an option that is N/A in only one week is a row; that week shows it as N/A, not a share', async () => {
  const db = fixtureDb();
  db.exec(`
    INSERT INTO questions VALUES ('${W3}', 'q5', 5, 'single-select', 'topic', 'Have you used .NET Aspire yet?', 'Aspire use',
      '["Yes, in production","Yes, side project","No","Not a dev"]', NULL, '[]');
    INSERT INTO answers VALUES
     ('${W3}', 'q5', 'pk_ava', NULL, NULL, '["Yes, in production"]'), ('${W3}', 'q5', 'pk_ben', NULL, NULL, '["No"]'),
     ('${W3}', 'q5', 'pk_chloe', NULL, NULL, '["Not a dev"]'), ('${W3}', 'q5', 'pk_dan', NULL, NULL, '["Yes, in production"]'),
     ('${W3}', 'q5', 'pk_eve', NULL, NULL, '["No"]'), ('${W3}', 'q5', 'pk_finn', NULL, NULL, '["Yes, side project"]');
    INSERT INTO question_groups VALUES ('g-eeeeeeeeeeee', '${W2}', 'q2', 'ai+options'), ('g-eeeeeeeeeeee', '${W3}', 'q5', 'ai+options');`);
  const [aug, nov] = columns((await get('/compare?group=g-eeeeeeeeeeee', db)).html);
  assert.deepEqual(labelsIn(aug), ['Yes, in production', 'Yes, side project', 'No', 'Not a dev']);
  assert.deepEqual(labelsIn(nov), labelsIn(aug));
  // August: Not a dev is its N/A answer, left out of a base of 5
  assert.deepEqual(valuesIn(aug), ['20%', '40%', '40%', 'N/A']);
  assert.match(aug, /5 devs · 1 left out \(Not a dev\)/);
  // November: a real answer, so every pick counts and the shares add up to 100
  assert.deepEqual(valuesIn(nov), ['33%', '17%', '33%', '17%']);
  assert.match(nov, /6 answered/);
});

// ---------- Hide alumni (Dan Wright is past staff in the fixture) ----------

test('insights hides alumni by default, and the box shows them again', async () => {
  const { html } = await get(`/insights?qid=q2&week=${W3}&by=office`);
  assert.match(html, /<form class="alumni-filter" method="get" action="\/insights">/);
  assert.match(html, /value="hide" data-autosubmit checked> Hide alumni/);
  // The box's form keeps the lens, so ticking it changes nothing else.
  assert.match(html, new RegExp(`alumni-filter[^]*name="week" value="${W3}"[^]*name="by" value="office"`));
  assert.doesNotMatch(section(html, 'contrarians'), /Dan Wright/);
  assert.doesNotMatch(section(html, 'twins'), /Dan Wright/);
  assert.equal(ranks(section(html, 'twins')).length, 1, 'the Chloe & Dan pair goes with Dan');
  // Sydney held Ava and Dan; with Dan hidden only Ava counts.
  const sydney = columns(section(html, 'lenses')).find((c) => c.startsWith('Sydney'));
  assert.match(sydney, /1 answered/);
  assert.doesNotMatch(section(html, 'lenses'), /name="alumni" value="show"/, 'the lens form keeps the default');

  const shown = await get(`/insights?qid=q2&week=${W3}&by=office&alumni=show`);
  assert.match(section(shown.html, 'contrarians'), /Dan Wright/);
  assert.match(shown.html, /value="hide" data-autosubmit> Hide alumni/, 'box unticked');
  assert.match(section(shown.html, 'lenses'), /<input type="hidden" name="alumni" value="show">/, 'the lens form keeps the choice');
});

test('insights shows a signed-in person even when the roster calls them alumni, and has no box without alumni', async () => {
  const db = fixtureDb();
  const { personKey } = await import('../src/pages/people.js');
  db.prepare("UPDATE people SET person_key = ? WHERE person_key = 'pk_dan'").run(personKey(USER.email));
  db.prepare("UPDATE stats_contrarian SET person_key = ? WHERE person_key = 'pk_dan'").run(personKey(USER.email));
  assert.match(section((await get('/insights', db)).html, 'contrarians'), /Dan Wright/);

  const none = fixtureDb();
  none.exec('UPDATE people SET current = 1');
  assert.doesNotMatch((await get('/insights', none)).html, /alumni-filter/);
});

test('a rule page hides comments from alumni, but its rating bars still count everyone', async () => {
  const hidden = await get('/rules/dotnet-aspire', rulesDb());
  assert.doesNotMatch(hidden.html, /Mention the dashboard first\./);
  assert.match(hidden.html, /Only alumni commented on the rule that week\./);
  assert.match(hidden.html, /checked> Hide alumni comments \(1\)/);
  assert.match(hidden.html, /6 answered · Mean 3\.7/, 'Dan\'s rating stays in the week\'s numbers');
  const shown = await get('/rules/dotnet-aspire?alumni=show', rulesDb());
  assert.match(shown.html, /Mention the dashboard first\./);
  // No alumni comments on this page: no box.
  assert.doesNotMatch((await get('/rules/ai-cli-tools', rulesDb())).html, /alumni-filter/);
});

test('a rule page counts alumni comments over every week, not only the weeks on the page', async () => {
  // Aspire rated in 11 more, newer weeks: Dan's comment is on page 2, but the box is on page 1 too.
  const db = rulesDb();
  for (let i = 1; i <= 11; i++) {
    const id = `2026-09-${String(i).padStart(2, '0')}-ctf-aspire-${i}`;
    db.prepare(`INSERT INTO weeks SELECT ?, ?, NULL, topic, idea, rule_url, rule_title, response_count, grade, verdict, headline
      FROM weeks WHERE week_id = '2026-08-14-ctf-dotnet-aspire'`).run(id, id.slice(0, 10));
    db.prepare(`INSERT INTO questions SELECT ?, qid, number, type, about, text, summary, options_json, rule_url, na_options_json
      FROM questions WHERE week_id = '2026-08-14-ctf-dotnet-aspire'`).run(id);
  }
  for (const path of ['/rules/dotnet-aspire', '/rules/dotnet-aspire?page=2']) {
    const { html } = await get(path, db);
    assert.match(html, /checked> Hide alumni comments \(1\)/, path);
  }
  assert.doesNotMatch((await get('/rules/dotnet-aspire', db)).html, /Mention the dashboard first\./);
});

test('insights says when the only ranked people have left SSW, and links to show them', async () => {
  const db = fixtureDb();
  db.exec(`DELETE FROM stats_contrarian WHERE person_key <> 'pk_dan';
    DELETE FROM stats_twins WHERE 'pk_dan' NOT IN (person_key, other_key);`);
  const { html } = await get('/insights', db);
  assert.match(section(html, 'contrarians'), /Everyone ranked here has left SSW\. <a href="\/insights\?alumni=show#contrarians">Show alumni<\/a>/);
  assert.doesNotMatch(section(html, 'contrarians'), /Nobody has answered enough/);
  assert.match(section(html, 'twins'), /Every ranked pair includes someone who has left SSW\./);
  assert.doesNotMatch(section(html, 'twins'), /No pair has answered enough/);
  // Nothing ranked at all: the plain note.
  db.exec('DELETE FROM stats_contrarian; DELETE FROM stats_twins;');
  assert.match(section((await get('/insights', db)).html, 'contrarians'), /Nobody has answered enough questions/);
});

test('insights counts a topic gap again without alumni', async () => {
  const db = fixtureDb();
  // Ava and Dan raised Terminals. Without Dan it is one person, so it is not a gap.
  db.prepare('INSERT INTO stats_topic_gaps VALUES (?, ?, ?, ?, ?)').run('Terminals', 2, 3, '[]',
    JSON.stringify([['pk_ava', W1], ['pk_dan', W2], ['pk_dan', W3]]));
  // Chloe, Finn and Dan raised Pipelines: 2 people without Dan.
  db.prepare('INSERT INTO stats_topic_gaps VALUES (?, ?, ?, ?, ?)').run('Pipelines', 3, 2, '[]',
    JSON.stringify([['pk_chloe', W1], ['pk_finn', W2], ['pk_dan', W2]]));
  const hidden = section((await get('/insights', db)).html, 'gaps');
  assert.doesNotMatch(hidden, /Terminals/);
  assert.match(hidden, /Pipelines<\/span><span class="muted small">2 people · 2 weeks/);
  const shown = section((await get('/insights?alumni=show', db)).html, 'gaps');
  assert.match(shown, /Terminals<\/span><span class="muted small">2 people · 3 weeks/);
  assert.match(shown, /Pipelines<\/span><span class="muted small">3 people · 2 weeks/);
});

test('insights has no alumni box when no alumni would appear on the page', async () => {
  const db = fixtureDb();
  db.exec(`DELETE FROM stats_contrarian WHERE person_key = 'pk_dan';
    DELETE FROM stats_twins WHERE 'pk_dan' IN (person_key, other_key);
    DELETE FROM answers WHERE person_key = 'pk_dan';`);
  assert.doesNotMatch((await get('/insights', db)).html, /alumni-filter/);
  assert.match((await get('/insights', fixtureDb())).html, /alumni-filter/);
});

test('rules for a chosen year are ordered by their newest rating in that year', async () => {
  const db = fixtureDb();
  // AI CLI tools: rated 2025-01-10 and 2026-11-27. Aspire: rated only 2025-12-05.
  db.exec(`UPDATE weeks SET survey_date = '2025-01-10' WHERE week_id = '2026-05-02-ctf-ai-cli-tools';
    UPDATE weeks SET survey_date = '2025-12-05' WHERE week_id = '2026-08-14-ctf-dotnet-aspire';`);
  const cards = (await get('/rules?year=2025', db)).html.split('<a class="card rule-card"').slice(1);
  assert.match(cards[0], /href="\/rules\/dotnet-aspire"/);
  assert.match(cards[1], /href="\/rules\/ai-cli-tools"[\s\S]*latest 10\/01\/2025/);
});

test('insights says when every topic gap was raised by people who have left SSW', async () => {
  const db = fixtureDb();
  db.exec('DELETE FROM stats_topic_gaps');
  db.prepare('INSERT INTO stats_topic_gaps VALUES (?, ?, ?, ?, ?)').run('Terminals', 2, 2, '[]',
    JSON.stringify([['pk_dan', W1], ['pk_dan', W2], ['pk_chloe', W2]]));
  const gaps = section((await get('/insights', db)).html, 'gaps');
  assert.match(gaps, /Without the people who have left SSW, no subject has come up often enough\. <a href="\/insights\?alumni=show#gaps">Show alumni<\/a>/);
  db.exec('DELETE FROM stats_topic_gaps');
  assert.match(section((await get('/insights', db)).html, 'gaps'), /No subject has come up often enough yet\./);
});

test('the office lens says when everyone who answered has left SSW', async () => {
  const db = fixtureDb();
  db.exec(`DELETE FROM answers WHERE week_id = '${W3}' AND qid = 'q2' AND person_key <> 'pk_dan';
    INSERT OR IGNORE INTO answers VALUES ('${W3}', 'q2', 'pk_dan', NULL, 'Claude Code', NULL);`);
  const lens = section((await get(`/insights?qid=q2&week=${W3}&by=office`, db)).html, 'lenses');
  assert.match(lens, /Everyone who answered this question has left SSW\./);
  assert.doesNotMatch(lens, /Nobody answered this question/);
});
