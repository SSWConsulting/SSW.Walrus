// Every list that grows with each CTF is paged: the CTF list, People, Rules, Compare, a rule's weeks,
// a comparison's weeks, and a person's weeks missed and blocker history.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureDb } from './helpers.js';
import { matchRoute } from '../src/pages/index.js';
import { pager, paginate } from '../src/views.js';
import { personKey } from '../src/pages/people.js';

const USER = { email: 'tester@ssw.com.au', name: 'Tester' };

async function get(path, db) {
  const url = new URL(path, 'https://walrus.test');
  const found = matchRoute(url.pathname);
  assert.ok(found, `no route for ${path}`);
  return (await found.route.handle({ req: {}, url, user: USER, db, params: found.params, reports: { async *listBlobsFlat() {} } })).html;
}

const count = (text, needle) => text.split(needle).length - 1;
const at = (path) => new URL(path, 'https://walrus.test');

// n more weeks in 2025, newest first by number: week 1 is the newest.
function addWeeks(db, n, { rule = false } = {}) {
  const ids = [];
  for (let i = 1; i <= n; i += 1) {
    const day = new Date(Date.UTC(2025, 11, 31) - i * 7 * 86400000).toISOString().slice(0, 10);
    const id = `${day}-ctf-extra-${i}`;
    db.prepare('INSERT INTO weeks (week_id, survey_date, topic, dashboard_slug, response_count, rule_url) VALUES (?, ?, ?, ?, 6, ?)')
      .run(id, day, `Extra topic ${i}`, `extra-${i}`, rule ? `https://www.ssw.com.au/rules/extra-rule-${i}` : null);
    db.prepare("INSERT INTO questions (week_id, qid, number, type, about, text, summary) VALUES (?, 'q1', 1, 'rating', ?, 'Rate it', 'Rate it')")
      .run(id, rule ? 'rule' : 'topic');
    ids.push(id);
  }
  return ids;
}

test('paginate: page 1 by default, a bad or too-large page number never fails', () => {
  const items = Array.from({ length: 53 }, (_, i) => i);
  assert.deepEqual(paginate(items, at('/'), 25), { items: items.slice(0, 25), page: 1, pages: 3, total: 53, from: 1, to: 25 });
  assert.equal(paginate(items, at('/?page=abc'), 25).page, 1);
  assert.equal(paginate(items, at('/?page=-2'), 25).page, 1);
  const last = paginate(items, at('/?page=99'), 25);
  assert.equal(last.page, 3);
  assert.deepEqual(last.items, [50, 51, 52]);
  assert.equal(paginate([], at('/?page=4'), 25).from, 0);
});

test('pager keeps the search and filters, marks this page and skips far pages', () => {
  const url = at('/?q=ai&year=2025&page=6');
  const html = pager(paginate(Array.from({ length: 300 }), url, 25), url, 'Chewing the Fats');
  assert.match(html, /<a href="\/\?q=ai&amp;year=2025&amp;page=5" rel="prev">Previous<\/a>/);
  assert.match(html, /<a href="\/\?q=ai&amp;year=2025&amp;page=7" rel="next">Next<\/a>/);
  assert.match(html, /<a href="\/\?q=ai&amp;year=2025"[^>]*>1<\/a>/, 'page 1 has no page parameter');
  assert.match(html, /page=6" aria-current="page">6<\/a>/);
  assert.match(html, /page=12"[^>]*>12<\/a>/);
  assert.equal(count(html, '<li class="gap">…</li>'), 2);
  assert.doesNotMatch(html, /page=2"/, 'page 2 is too far from page 6');
  assert.match(html, /126–150 of 300 Chewing the Fats/);
  assert.equal(pager(paginate([1, 2], url, 25), url), '', 'one page: no pager');
  const first = pager(paginate(Array.from({ length: 30 }), at('/'), 25), at('/'));
  assert.match(first, /<span class="off">Previous<\/span>/);
});

test('the CTF list shows 25 weeks a page, and the year filter and search keep paging', async () => {
  const db = fixtureDb();
  addWeeks(db, 60);
  const one = await get('/', db);
  assert.equal(count(one, 'class="week"'), 25);
  assert.match(one, /Extra topic 1</);
  assert.match(one, /<nav class="pager" aria-label="Pages">/);
  assert.match(one, /1–25 of \d+ Chewing the Fats/);
  assert.doesNotMatch(one, /\sstyle=/);

  const last = await get('/?page=3', db);
  assert.match(last, /Extra topic 60</);
  assert.doesNotMatch(last, /Extra topic 1</);

  const year = await get('/?year=2025&page=2', db);
  assert.match(year, /26–50 of \d+ Chewing the Fats/);
  assert.match(year, /href="\/\?year=2025&amp;page=3" rel="next"/);
  // A year link starts that year again at page 1.
  assert.match(year, /<a href="\/\?year=2025" aria-current="true">/);

  const few = await get('/?q=extra%20topic%205', db);
  assert.doesNotMatch(few, /class="pager"/, '11 matches fit on one page');
});

test('People shows 48 cards a page, and your own card only leads page 1', async () => {
  const db = fixtureDb();
  for (let i = 1; i <= 60; i += 1) {
    db.prepare('INSERT INTO people (person_key, display_name, name_slug, office, weeks_answered, current) VALUES (?, ?, ?, ?, 1, 1)')
      .run(`pk_extra_${i}`, `Zed Extra ${String(i).padStart(2, '0')}`, `zed-extra-${i}`, 'Sydney');
  }
  const total = db.prepare('SELECT COUNT(*) AS n FROM people WHERE current IS NOT 0').get().n;
  const one = await get('/people', db);
  assert.equal(count(one, 'class="card person-card'), 48);
  assert.match(one, new RegExp(`1–48 of ${total} people`));
  const two = await get('/people?page=2', db);
  assert.equal(count(two, 'class="card person-card'), total - 48);
  assert.match(two, /Zed Extra 60/);
  // The search and alumni choice stay on every page.
  const kept = await get('/people?q=zed&alumni=show&page=2', db);
  assert.equal(count(kept, 'class="card person-card'), 12);
  assert.match(kept, /href="\/people\?q=zed&amp;alumni=show" rel="prev"/);
});

test('a person page shows 5 weeks missed and 3 blocker weeks, then "Show more"', async () => {
  const db = fixtureDb();
  const eve = db.prepare("SELECT person_key FROM people WHERE name_slug = 'eve-moreau'").get().person_key;
  const ids = addWeeks(db, 24);
  // Eve answered the oldest extra week, so the 23 after it count as missed.
  db.prepare("INSERT INTO answers (week_id, qid, person_key, value_num) VALUES (?, 'q1', ?, 4)").run(ids.at(-1), eve);
  for (const id of ids) db.prepare("INSERT INTO blockers (week_id, person_key, severity, blocked_by, detail) VALUES (?, ?, 'low', 'Adam', 'Waiting')").run(id, eve);

  const page = await get('/people/eve-moreau', db);
  const missed = page.slice(page.indexOf('id="missed"'), page.indexOf('</section>', page.indexOf('id="missed"')));
  assert.equal(count(missed, 'class="card moment"'), 5);
  assert.match(missed, /href="\/people\/eve-moreau\?missed=15#missed">Show 10 more<\/a> <span class="muted small">5 of \d+ weeks shown/);
  const blockers = page.slice(page.indexOf('id="blockers"'), page.indexOf('</section>', page.indexOf('id="blockers"')));
  assert.equal(count(blockers, 'class="card blocker'), 3);
  assert.match(blockers, /href="\/people\/eve-moreau\?blocked=13#blockers">Show 10 more<\/a> <span class="muted small">3 of \d+ weeks shown/);

  // One list's "Show more" keeps the other list where it was.
  const more = await get('/people/eve-moreau?missed=20&blocked=30', db);
  const moreBlockers = more.slice(more.indexOf('id="blockers"'));
  const all = db.prepare('SELECT COUNT(*) AS n FROM blockers WHERE person_key = ?').get(eve).n;
  assert.equal(count(moreBlockers.slice(0, moreBlockers.indexOf('</section>')), 'class="card blocker'), all);
  assert.doesNotMatch(moreBlockers, /Show \d+ more/);
  assert.match(more, /href="\/people\/eve-moreau\?missed=30&amp;blocked=30#missed"/);
});

test('Rules shows 24 rules a page', async () => {
  const db = fixtureDb();
  addWeeks(db, 40, { rule: true });
  const one = await get('/rules', db);
  assert.equal(count(one, 'class="card rule-card"'), 24);
  assert.match(one, /<a href="\/rules\?page=2" rel="next">Next<\/a>/);
  const two = await get('/rules?page=2', db);
  assert.ok(count(two, 'class="card rule-card"') >= 16);
});

test('a rule rated in many weeks shows 10 weeks a page, newest first', async () => {
  const db = fixtureDb();
  const ids = addWeeks(db, 15);
  for (const id of ids) {
    db.prepare("UPDATE weeks SET rule_url = 'https://www.ssw.com.au/rules/the-one-rule', rule_title = 'The one rule' WHERE week_id = ?").run(id);
    db.prepare("UPDATE questions SET about = 'rule' WHERE week_id = ?").run(id);
  }
  const one = await get('/rules/the-one-rule', db);
  assert.equal(count(one, 'class="card rule-week"'), 10);
  assert.match(one, /Extra topic 1</);
  assert.match(one, /1–10 of 15 weeks/);
  const two = await get('/rules/the-one-rule?page=2', db);
  assert.equal(count(two, 'class="card rule-week"'), 5);
  assert.match(two, /Extra topic 15</);
});

test('a comparison over many weeks shows the newest 8, oldest to newest, then older pages', async () => {
  const db = fixtureDb();
  const ids = addWeeks(db, 12);
  for (const id of ids) db.prepare("INSERT INTO question_groups (group_id, week_id, qid, basis) VALUES ('g-many', ?, 'q1', 'rule-url')").run(id);
  const one = await get('/compare?group=g-many', db);
  const cols = one.split('data-col="').slice(1).map((c) => /Extra topic (\d+)/.exec(c)[1]);
  assert.deepEqual(cols, ['8', '7', '6', '5', '4', '3', '2', '1']);
  assert.match(one, /1–8 of 12 weeks/);
  const two = await get('/compare?group=g-many&page=2', db);
  assert.deepEqual(two.split('data-col="').slice(1).map((c) => /Extra topic (\d+)/.exec(c)[1]), ['12', '11', '10', '9']);
  assert.match(two, /href="\/compare\?group=g-many" rel="prev"/);
});

test('Compare shows 24 questions a page', async () => {
  const db = fixtureDb();
  const ids = addWeeks(db, 2);
  for (let g = 1; g <= 30; g += 1) {
    for (const id of ids) {
      db.prepare("INSERT INTO questions (week_id, qid, number, type, about, text, summary) VALUES (?, ?, ?, 'rating', 'topic', ?, ?)").run(id, `g${g}`, g + 1, `Question ${g}`, `Question ${g}`);
      db.prepare("INSERT INTO question_groups (group_id, week_id, qid, basis) VALUES (?, ?, ?, 'ai+options')").run(`g-extra-${g}`, id, `g${g}`);
    }
  }
  const one = await get('/compare', db);
  assert.equal(count(one, '<a class="card" href="/compare?group='), 24);
  assert.match(one, /<a href="\/compare\?page=2" rel="next">Next<\/a>/);
});

test('the answers controls keep Weeks missed and Blocker history open', async () => {
  const db = fixtureDb();
  const html = await get('/people/eve-moreau?missed=20&blocked=30&q=aspire', db);
  assert.match(html, /<input type="hidden" name="missed" value="20"><input type="hidden" name="blocked" value="30">/);
  assert.match(html, /href="\/people\/eve-moreau\?missed=20&amp;blocked=30#answers">Show all<\/a>/);
});

test('your own card counts as one of the 48 on page 1', async () => {
  const db = fixtureDb();
  db.prepare("INSERT INTO people (person_key, display_name, name_slug, weeks_answered, current) VALUES (?, 'Zed Tester', 'zed-tester', 1, 1)").run(personKey(USER.email));
  for (let i = 1; i <= 60; i += 1) {
    db.prepare('INSERT INTO people (person_key, display_name, name_slug, weeks_answered, current) VALUES (?, ?, ?, 1, 1)')
      .run(`pk_zed_${i}`, `Zed Other ${i}`, `zed-other-${i}`);
  }
  const one = await get('/people?q=zed', db);
  assert.equal(count(one, 'class="card person-card'), 48);
  assert.match(one, /class="card person-card you"/);
  assert.match(one, /61 people matching[\s\S]*1–48 of 61 people/);
  assert.doesNotMatch(await get('/people?q=zed&page=2', db), /person-card you/);
});

test('a week with two ratings of the same rule is one week on the rule page', async () => {
  const db = fixtureDb();
  const ids = addWeeks(db, 11);
  for (const id of ids) {
    db.prepare("UPDATE weeks SET rule_url = 'https://www.ssw.com.au/rules/the-one-rule' WHERE week_id = ?").run(id);
    db.prepare("UPDATE questions SET about = 'rule' WHERE week_id = ?").run(id);
  }
  db.prepare("INSERT INTO questions (week_id, qid, number, type, about, text, summary) VALUES (?, 'q2', 2, 'rating', 'rule', 'Rate it again', 'Rate it again')").run(ids[0]);
  const one = await get('/rules/the-one-rule', db);
  assert.equal(count(one, 'class="card rule-week"'), 11, '10 weeks, the newest with 2 ratings');
  assert.match(one, /1–10 of 11 weeks/);
});
