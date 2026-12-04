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
     ('2026-11-27-ctf-ai-cli-tools', 'qt2', 4, 'free-text', 'rule', 'What would you change in the rule?', 'Rule changes', '[]', 'https://www.ssw.com.au/rules/ai-cli-tools'),
     ('2026-05-02-ctf-ai-cli-tools', 'qt2', 4, 'free-text', 'topic', 'Anything to add to https://www.ssw.com.au/rules/ai-cli-tools ?', NULL, '[]', NULL),
     ('2026-08-14-ctf-dotnet-aspire', 'qt2', 4, 'free-text', 'rule', 'What would you change in the Aspire rule?', NULL, '[]', 'https://www.ssw.com.au/rules/dotnet-aspire');
    INSERT INTO answers VALUES
     ('2026-11-27-ctf-ai-cli-tools', 'qt2', 'pk_eve', NULL, '<b>Add</b> a section on Gemini CLI', NULL),
     ('2026-11-27-ctf-ai-cli-tools', 'qt2', 'pk_finn', NULL, 'Show the cost of each tool.', NULL),
     ('2026-11-27-ctf-ai-cli-tools', 'qt2', 'pk_ben', NULL, 'N/A', NULL),
     ('2026-05-02-ctf-ai-cli-tools', 'qt2', 'pk_ben', NULL, 'Link the video from the rule.', NULL),
     ('2026-08-14-ctf-dotnet-aspire', 'qt2', 'pk_dan', NULL, 'Mention the dashboard first.', NULL);`);
  return db;
}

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
  assert.match(cards[0], /Latest mean 4\.3/);
  assert.match(cards[0], /27\/11\/2026/);
  assert.match(cards[1], /href="\/rules\/dotnet-aspire"/);
  assert.match(cards[1], /Rated in 1 week\b/);
  // 4,4,3,5,2,4 -> 22/6 = 3.7
  assert.match(cards[1], /Latest mean 3\.7/);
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
