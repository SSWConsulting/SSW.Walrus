import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureDb } from './helpers.js';
import { matchRoute } from '../src/pages/index.js';

const USER = { email: 'tester@ssw.com.au', name: 'Tester' };

// The shared fixture has no value question. This adds a "value of this week's task" rating (q9,
// about = 'task') to its three 2026 weeks, one 2025 week, and one 2026 week with no value question.
//   2026-05-02  Ava 5  Ben 4  Chloe 4  Dan 3  Eve 2           avg 3.6, 5 responses
//   2026-08-14  Ava 4  Ben 5  Chloe 3  Dan 5  Eve 2  Finn 4   avg 3.8, 6 responses
//   2026-11-27  Ava 5  Ben 5  Chloe 5  Dan 4  Eve 4  Finn 5   avg 4.7, 6 responses
// 2026: 69 / 17 ratings = 4.1. Dan is past staff (current = 0) in the fixture.
function reviewDb() {
  const db = fixtureDb();
  db.exec(`
    INSERT INTO weeks VALUES
     ('2025-06-06-ctf-old', '2025-06-06', 'old-week', 'Last year''s topic', NULL, NULL, NULL, 4, NULL, NULL, NULL),
     ('2026-12-04-ctf-no-value', '2026-12-04', 'no-value', 'A week with no value question', NULL, NULL, NULL, 6, NULL, NULL, NULL);
    INSERT INTO questions VALUES
     ('2026-05-02-ctf-ai-cli-tools', 'q9', 9, 'rating', 'task', 'Rate the value of this week''s task', NULL, '[]', NULL, '[]'),
     ('2026-08-14-ctf-dotnet-aspire', 'q9', 9, 'rating', 'task', 'Rate the value of this week''s task', NULL, '[]', NULL, '[]'),
     ('2026-11-27-ctf-ai-cli-tools', 'q9', 9, 'rating', 'task', 'Rate the value of this week''s task', NULL, '[]', NULL, '[]'),
     ('2025-06-06-ctf-old', 'q9', 9, 'rating', 'task', 'Rate the value of this week''s task', NULL, '[]', NULL, '[]');`);
  const rate = db.prepare('INSERT INTO answers VALUES (?, \'q9\', ?, ?, NULL, NULL)');
  const weeks = {
    '2026-05-02-ctf-ai-cli-tools': { ava: 5, ben: 4, chloe: 4, dan: 3, eve: 2 },
    '2026-08-14-ctf-dotnet-aspire': { ava: 4, ben: 5, chloe: 3, dan: 5, eve: 2, finn: 4 },
    '2026-11-27-ctf-ai-cli-tools': { ava: 5, ben: 5, chloe: 5, dan: 4, eve: 4, finn: 5 },
    '2025-06-06-ctf-old': { ava: 3, ben: 3 },
  };
  for (const [week, ratings] of Object.entries(weeks)) {
    for (const [who, value] of Object.entries(ratings)) rate.run(week, `pk_${who}`, value);
  }
  return db;
}

async function get(path, db = reviewDb()) {
  const url = new URL(path, 'https://walrus.test');
  const found = matchRoute(url.pathname);
  assert.ok(found, `no route for ${path}`);
  return found.route.handle({ req: {}, url, user: USER, db, params: found.params, reports: null });
}

const section = (html, id) => {
  const start = html.indexOf(`id="${id}"`);
  assert.ok(start >= 0, `no section ${id}`);
  return html.slice(start, html.indexOf('</section>', start));
};
const topicsIn = (html) => [...html.matchAll(/<a href="\/[^"]+\/">([^<]+)<\/a>/g)].map((m) => m[1]);
const namesIn = (html) => [...html.matchAll(/class="review-person"[^>]*>.*?<span>([^<]+)<\/span>/g)].map((m) => m[1]);

test('/people and the annual review share a tab bar', async () => {
  const people = await get('/people');
  assert.match(people.html, /<a href="\/people" aria-current="page">Everyone<\/a><a href="\/people\/annual-review">Annual review<\/a>/);
  const review = await get('/people/annual-review');
  assert.equal(review.status, 200);
  assert.match(review.html, /<a href="\/people">Everyone<\/a><a href="\/people\/annual-review" aria-current="page">Annual review<\/a>/);
});

test('the annual review is not taken for a person called "annual-review"', () => {
  assert.equal(matchRoute('/people/annual-review').route.name, 'annual-review');
  assert.equal(matchRoute('/people/ava-nguyen').route.name, 'people');
});

test('shows the latest year with ratings, and the same totals as the Power BI report', async () => {
  const { html } = await get('/people/annual-review');
  assert.match(html, /<title>Walrus - Annual review 2026<\/title>/);
  assert.match(html, /4\.1 \/ 5<\/span><span class="muted small">Average value/);
  assert.match(html, />3<\/span><span class="muted small">Chewing the Fats rated in 2026/);
  // (5 + 6 + 6) / 3 = 5.67, a whole number.
  assert.match(html, />6<\/span><span class="muted small">Average responses/);
  assert.match(html, />17<\/span><span class="muted small">Value ratings/);
  assert.match(html, /1 Chewing the Fat in 2026 had no value question and is not counted/);
  assert.match(html, /aria-label="Year"><a href="[^"]*year=2026" aria-current="page">2026<\/a><a href="[^"]*year=2025">2025<\/a>/);
});

test('best and lowest, above the raters’ usual, and most divided', async () => {
  const { html } = await get('/people/annual-review');
  const best = section(html, 'best');
  // Three CTFs: one each, so the lists never share a CTF.
  const [highest, lowest] = best.split('<h3>Lowest</h3>');
  assert.deepEqual(topicsIn(highest), ['AI CLI tools (again)']);
  assert.match(highest, /4\.7 <span class="muted small">from 6/);
  assert.deepEqual(topicsIn(lowest), ['AI CLI tools']);
  assert.match(lowest, /3\.6 <span class="muted small">from 5/);
  // Usual ratings: Ava 4.7, Ben 4.7, Chloe 4.0, Dan 4.0, Eve 2.7 (Finn has 2, too few).
  // November against them: +0.3 +0.3 +1.0 0 +1.3 = +0.6. The other two are below usual.
  const above = section(html, 'above-usual');
  assert.deepEqual(topicsIn(above), ['AI CLI tools (again)']);
  assert.match(above, /\+0\.6 <span class="muted small">above usual/);
  const divided = section(html, 'divided');
  assert.deepEqual(topicsIn(divided), ['.NET Aspire', 'AI CLI tools', 'AI CLI tools (again)']);
  assert.match(divided, /5: 2 · 4: 2 · 3: 1 · 2: 1 · 1: 0/);
});

test('every CTF in the year, by value at first, and sortable', async () => {
  let ctfs = section((await get('/people/annual-review')).html, 'ctfs');
  assert.deepEqual(topicsIn(ctfs), ['AI CLI tools (again)', '.NET Aspire', 'AI CLI tools']);
  assert.match(ctfs, /<tr class="total"><th>Total<\/th><th class="num">4\.1<\/th><th class="num">17<\/th><\/tr>/);
  assert.match(ctfs, /<th class="num" aria-sort="descending">Average value<\/th>/);
  ctfs = section((await get('/people/annual-review?sort=date')).html, 'ctfs');
  assert.deepEqual(topicsIn(ctfs), ['AI CLI tools (again)', '.NET Aspire', 'AI CLI tools']);
  ctfs = section((await get('/people/annual-review?sort=responses')).html, 'ctfs');
  assert.equal(topicsIn(ctfs).at(-1), 'AI CLI tools');
  // A sort link keeps the year.
  ctfs = section((await get('/people/annual-review?year=2026&psort=value')).html, 'ctfs');
  assert.match(ctfs, /href="\/people\/annual-review\?year=2026&amp;psort=value&amp;sort=date#ctfs"/);
});

test('everyone who rated: most CTFs first, past staff hidden until asked', async () => {
  let raters = section((await get('/people/annual-review')).html, 'raters');
  // Five rated 3 CTFs (Dan is past staff), Finn rated 2. Ties go to the higher average.
  assert.deepEqual(namesIn(raters), ['Ava Nguyen', 'Ben Carter', 'Chloe Patel', 'Eve Moreau', 'Finn O&#39;Brien']);
  assert.match(raters, /Hide alumni \(1\)/);
  raters = section((await get('/people/annual-review?alumni=show')).html, 'raters');
  assert.ok(namesIn(raters).includes('Dan Wright'));
  raters = section((await get('/people/annual-review?psort=value')).html, 'raters');
  assert.deepEqual(namesIn(raters).slice(0, 2), ['Ava Nguyen', 'Ben Carter']);
  assert.equal(namesIn(raters).at(-1), 'Eve Moreau');
  assert.match(raters, /Eve Moreau<\/span><\/a><\/td><td class="num">2\.7<\/td><td class="num">3<\/td>/);
});

test('another year shows only that year', async () => {
  const { html } = await get('/people/annual-review?year=2025');
  assert.deepEqual(topicsIn(section(html, 'ctfs')), ['Last year&#39;s topic']);
  assert.match(html, /3\.0 \/ 5/);
  // Two CTFs or fewer: no best and lowest, no spread with under 3 ratings.
  assert.doesNotMatch(html, /id="best"|id="divided"|id="above-usual"/);
  // A year that has no ratings falls back to the latest.
  assert.match((await get('/people/annual-review?year=1999')).html, /Annual review 2026/);
});

test('no value question anywhere, and no walrus.db', async () => {
  const none = await get('/people/annual-review', fixtureDb());
  assert.equal(none.status, 200);
  assert.match(none.html, /No Chewing the Fat has a value rating yet/);
  const noDb = await get('/people/annual-review', null);
  assert.match(noDb.html, /No history yet/);
});

test('no email addresses and no inline styles', async () => {
  const { html } = await get('/people/annual-review?alumni=show');
  const body = html.slice(html.indexOf('<main'));
  assert.doesNotMatch(body.replace(USER.email, ''), /@/);
  assert.doesNotMatch(html, /style=/);
});
