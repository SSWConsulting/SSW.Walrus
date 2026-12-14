// People pages: the signed-in person first, search, and the per-person latest CTF, least alike and
// weeks missed. The signed-in person is found by sha256(email), walrus.db's person_key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureDb } from './helpers.js';
import { personKey, routes } from '../src/pages/people.js';
import { matchRoute } from '../src/pages/index.js';

const TABLES = ['people', 'answers', 'quotes', 'blockers', 'topic_tags', 'stats_contrarian', 'stats_twins'];
const stranger = { sub: 'x', email: 'someone.else@ssw.com.au', name: 'Someone Else' };

// The fixture keys people as pk_*; re-key one of them as a real sign-in email would be.
function signedInAs(db, pk, email) {
  const key = personKey(email);
  for (const table of TABLES) db.prepare(`UPDATE ${table} SET person_key = ? WHERE person_key = ?`).run(key, pk);
  db.prepare('UPDATE stats_twins SET other_key = ? WHERE other_key = ?').run(key, pk);
  return { sub: 'u1', email, name: 'Signed In' };
}

async function get(path, { db = fixtureDb(), user = stranger } = {}) {
  const url = new URL(path, 'https://walrus.example.com');
  const params = routes[0].match(url.pathname);
  return routes[0].handle({ req: {}, url, user, db, params, reports: null });
}

function assertCspSafe(html) {
  assert.doesNotMatch(html, /\sstyle=/, 'inline style attribute');
  assert.doesNotMatch(html, /<style/, 'inline <style>');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/, 'inline <script>');
}

test('person key is sha256 of the trimmed, lower-case email, as the builder writes it', () => {
  assert.equal(personKey(' Ava@SSW.com.au '), personKey('ava@ssw.com.au'));
  assert.match(personKey('ava@ssw.com.au'), /^[0-9a-f]{64}$/);
});

test('/me is not a page: the People pages hold it', () => {
  assert.equal(matchRoute('/me'), null);
});

// ---- /people ----

test('my own card comes first, marked You', async () => {
  const db = fixtureDb();
  const user = signedInAs(db, 'pk_dan', 'dan@ssw.com.au');
  const { html } = await get('/people', { db, user });
  assertCspSafe(html);
  const dan = html.indexOf('Dan Wright');
  assert.ok(dan > 0 && dan < html.indexOf('Ava Nguyen'), 'Dan before Ava, though A comes first');
  assert.match(html, /person-card you" href="\/people\/dan-wright"/);
  assert.equal(html.split('>You</span>').length - 1, 1);
});

test('without a record of my own, the list is plain A-Z', async () => {
  const { html } = await get('/people');
  assert.doesNotMatch(html, />You</);
  assert.ok(html.indexOf('Ava Nguyen') < html.indexOf('Ben Carter'));
});

test('search matches name, office and role, ignoring case and punctuation', async () => {
  const brisbane = await get('/people?q=brisbane');
  assert.match(brisbane.html, /Ben Carter/);
  assert.doesNotMatch(brisbane.html, /Ava Nguyen/);
  assert.match(brisbane.html, /1 person matching &ldquo;brisbane&rdquo;/);
  assert.match(brisbane.html, /value="brisbane"/);

  const finn = await get('/people?q=OBRIEN');
  assert.match(finn.html, /Finn O&#39;Brien/);
  assert.doesNotMatch(finn.html, /Ben Carter/);

  const none = await get('/people?q=nobody');
  assert.match(none.html, /Nobody matches that search/);
  assert.match(none.html, /href="\/people">Show all/);
});

test('search text is escaped', async () => {
  const { html } = await get('/people?q=%3Cscript%3E');
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
});

test('my card stays first inside a search when I match it', async () => {
  const db = fixtureDb();
  const user = signedInAs(db, 'pk_dan', 'dan@ssw.com.au');
  const { html } = await get('/people?q=sydney', { db, user });
  assert.ok(html.indexOf('Dan Wright') < html.indexOf('Ava Nguyen'));
});

// ---- /people/{slug} ----

test('the latest CTF shows their answers next to the team', async () => {
  const { html } = await get('/people/ava-nguyen');
  assertCspSafe(html);
  assert.match(html, /The latest CTF: AI CLI tools \(again\)/);
  assert.match(html, /Ava&#39;s answers, next to the 6 people who answered/);
  assert.match(html, /4 other people of 5 picked Claude Code too/);
  assert.match(html, /Team average 4\.3 \/ 5 from 6 people/);
  assert.match(html, /3 of 3 CTFs since their first · 3 in a row/);
  assert.match(html, /None\. Ava answered all 3 CTFs since their first one\./);
});

test('a lone answer says nobody else picked it', async () => {
  const { html } = await get('/people/eve-moreau');
  assert.match(html, /Nobody else of 5 picked Gemini CLI/);
});

test('my own page talks to me', async () => {
  const db = fixtureDb();
  const user = signedInAs(db, 'pk_ava', 'ava@ssw.com.au');
  const { html } = await get('/people/ava-nguyen', { db, user });
  assert.match(html, /Your answers, next to the 6 people/);
  assert.match(html, /Answers most like you/);
  assert.match(html, /Least like you/);
  assert.match(html, /None\. You answered all 3 CTFs since your first one\./);

  const db2 = fixtureDb();
  const eve = signedInAs(db2, 'pk_eve', 'eve@ssw.com.au');
  const own = await get('/people/eve-moreau', { db: db2, user: eve });
  assert.match(own.html, /Where you went against the team/);
  assert.match(own.html, /your answer was one that fewer than a quarter of the team gave/);
});

test('missed the latest week: says so and lists it, and weeks before their first do not count', async () => {
  const db = fixtureDb();
  db.prepare("DELETE FROM answers WHERE week_id = '2026-11-27-ctf-ai-cli-tools' AND person_key = 'pk_finn'").run();
  const { html } = await get('/people/finn-obrien', { db });
  assert.match(html, /Finn missed this one\./);
  assert.match(html, /6 people answered/);
  assert.match(html, /1 of 2 CTFs since their first</);
  assert.match(html, /1 of 2 CTFs since their first one, newest first/);
  assert.match(html, /href="\/ai-cli-tools\/">AI CLI tools \(again\)<\/a>/);
  assert.doesNotMatch(html, /href="\/ai-cli-tools-may\/">/, 'May was before Finn joined');
});

test('least alike needs enough shared questions and is never one of the twins', async () => {
  const db = fixtureDb();
  db.exec(`INSERT INTO stats_twins VALUES ('pk_ava','pk_finn',2,0.05);`);
  const { html } = await get('/people/ava-nguyen', { db });
  assert.ok(html.indexOf('Least like them') < html.indexOf('Eve Moreau'), 'Eve, not Finn on 2 questions');
  assert.doesNotMatch(html, /Finn O&#39;Brien/);

  const ben = await get('/people/ben-carter');
  assert.doesNotMatch(ben.html, /Least like/, 'his only pair is his twin');
});
