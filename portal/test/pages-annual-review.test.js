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
// 2025-06-06: Ava 3, Ben 3. Ava's first CTF is that one, so all four 2026 weeks count for her;
// Finn's first is 2026-08-14, so 2026-05-02 does not count against him.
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
const statsOf = (html) => [...html.matchAll(/review-stat-value">([^<]+)<\/span><span class="muted small">([^<]+)</g)].map((m) => `${m[1]} | ${m[2]}`);

test('a person\'s page and their annual review share a tab bar; /people has none', async () => {
  const overview = await get('/people/ava-nguyen');
  assert.match(overview.html, /<a href="\/people\/ava-nguyen" aria-current="page">Overview<\/a><a href="\/people\/ava-nguyen\/annual-review">Annual review<\/a>/);
  const review = await get('/people/ava-nguyen/annual-review');
  assert.equal(review.status, 200);
  assert.match(review.html, /<a href="\/people\/ava-nguyen">Overview<\/a><a href="\/people\/ava-nguyen\/annual-review" aria-current="page">Annual review<\/a>/);
  assert.doesNotMatch((await get('/people')).html, /Annual review/);
});

test('the route takes the person from the address', () => {
  assert.equal(matchRoute('/people/ava-nguyen/annual-review').route.name, 'annual-review');
  assert.equal(matchRoute('/people/ava-nguyen/annual-review/').params.nameSlug, 'ava-nguyen');
  assert.equal(matchRoute('/people/ava-nguyen').route.name, 'people');
});

test('the latest year: answered, value given next to the team, written, quoted, blocked', async () => {
  const { html } = await get('/people/ava-nguyen/annual-review');
  assert.match(html, /<title>Walrus - Ava Nguyen - Annual review 2026<\/title>/);
  // 4 CTFs in 2026; she missed the one with no value question.
  // Her ratings 5, 4, 5 = 4.7. The team over the same three CTFs: 69 / 17 = 4.1.
  assert.deepEqual(statsOf(html), [
    '3 of 4 | Chewing the Fats answered in 2026',
    '4.7 / 5 | Average value given (team 4.1)',
    '1 | Written answers',
    '1 | Quoted on the dashboards',
    '0 | Weeks blocked',
  ]);
  assert.match(html, /aria-label="Year"><a href="\/people\/ava-nguyen\/annual-review\?year=2026" aria-current="page">2026<\/a><a href="[^"]*year=2025">2025<\/a>/);
});

test('highest and lowest, most different from the team, quotes, missed weeks and every rating', async () => {
  const { html } = await get('/people/ava-nguyen/annual-review');
  // Three rated CTFs: one each. November and May are both 5; November's higher team average puts it first.
  const [highest, lowest] = section(html, 'rated').split('<h3>Lowest</h3>');
  assert.deepEqual(topicsIn(highest), ['AI CLI tools (again)']);
  assert.match(highest, /5\.0 <span class="muted small">team 4\.7/);
  assert.deepEqual(topicsIn(lowest), ['.NET Aspire']);
  // |5 - 3.6| = 1.4, |5 - 4.67| = 0.3, |4 - 3.83| = 0.2.
  const differed = section(html, 'differed');
  assert.deepEqual(topicsIn(differed), ['AI CLI tools', 'AI CLI tools (again)', '.NET Aspire']);
  assert.match(differed, /\+1\.4 <span class="muted small">5\.0 vs team 3\.6/);
  assert.match(section(html, 'quotes'), /I run Claude Code for every PR now, and Bicep templates too\./);
  assert.deepEqual(topicsIn(section(html, 'missed')), ['A week with no value question']);
  const ratings = section(html, 'ratings');
  assert.deepEqual(topicsIn(ratings), ['AI CLI tools (again)', '.NET Aspire', 'AI CLI tools']);
  assert.match(ratings, /<th class="num">Ava<\/th><th class="num">Team<\/th>/);
});

test('weeks before a person\'s first CTF are not missed, and Other answers are not blocks', async () => {
  const finn = (await get('/people/finn-obrien/annual-review')).html;
  assert.equal(statsOf(finn)[0], '2 of 3 | Chewing the Fats answered in 2026');
  assert.match(finn, /Finn&#39;s rating of each Chewing the Fat/);
  assert.equal(statsOf((await get('/people/dan-wright/annual-review')).html).at(-1), '2 | Weeks blocked');
  assert.equal(statsOf((await get('/people/eve-moreau/annual-review')).html).at(-1), '0 | Weeks blocked');
});

test('another year shows only that year', async () => {
  const { html } = await get('/people/ava-nguyen/annual-review?year=2025');
  assert.equal(statsOf(html)[0], '1 of 1 | Chewing the Fats answered in 2025');
  assert.deepEqual(topicsIn(section(html, 'ratings')), ['Last year&#39;s topic']);
  // One rated CTF, the same as the team: no highest and lowest, nothing different.
  assert.doesNotMatch(html, /id="rated"|id="differed"|id="quotes"/);
  assert.match(section(html, 'missed'), /None\. Ava answered every Chewing the Fat in 2025\./);
  // A year they did not answer falls back to the latest.
  assert.match((await get('/people/ava-nguyen/annual-review?year=1999')).html, /Annual review 2026/);
});

test('no value question, an unknown person, and no walrus.db', async () => {
  const plain = await get('/people/ava-nguyen/annual-review', fixtureDb());
  assert.equal(plain.status, 200);
  assert.doesNotMatch(plain.html, /Average value given|id="ratings"/);
  assert.match(plain.html, /Chewing the Fats answered in 2026/);
  assert.equal((await get('/people/nobody/annual-review')).status, 404);
  assert.match((await get('/people/ava-nguyen/annual-review', null)).html, /No history yet/);
});

test('no email addresses and no inline styles', async () => {
  const { html } = await get('/people/dan-wright/annual-review');
  const body = html.slice(html.indexOf('<main'));
  assert.doesNotMatch(body, /@/);
  assert.doesNotMatch(html, /style=/);
});
