// The Me page (/me): the signed-in person's own answers, found by the hash of their email.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureDb } from './helpers.js';
import { personKey, routes as meRoutes } from '../src/pages/me.js';
import { RESERVED_SLUGS, matchRoute } from '../src/pages/index.js';

const TABLES = ['people', 'answers', 'quotes', 'blockers', 'topic_tags', 'stats_contrarian', 'stats_twins'];

// The fixture keys people as pk_*; the portal finds the signed-in person by sha256(email).
function signedInAs(db, pk, email) {
  const key = personKey(email);
  for (const table of TABLES) db.prepare(`UPDATE ${table} SET person_key = ? WHERE person_key = ?`).run(key, pk);
  db.prepare('UPDATE stats_twins SET other_key = ? WHERE other_key = ?').run(key, pk);
  return { sub: 'u1', email, name: 'Signed In' };
}

async function me(db, user) {
  const url = new URL('/me', 'https://walrus.example.com');
  const params = meRoutes[0].match(url.pathname);
  return meRoutes[0].handle({ req: {}, url, user, db, params, reports: null });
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

test('/me is a portal page, in the nav, and no dashboard can take its slug', () => {
  assert.equal(matchRoute('/me').route.name, 'me');
  assert.equal(matchRoute('/me/').route.name, 'me');
  assert.ok(RESERVED_SLUGS.includes('me'));
});

test('latest CTF shows my answers next to the team', async () => {
  const db = fixtureDb();
  const { status, html } = await me(db, signedInAs(db, 'pk_ava', 'ava@ssw.com.au'));
  assert.equal(status, 200);
  assertCspSafe(html);
  assert.match(html, /Hi Ava/);
  assert.match(html, /The latest CTF: AI CLI tools \(again\)/);
  assert.match(html, /27\/11\/2026/);
  assert.match(html, /4 other people of 5 picked Claude Code too/);
  assert.match(html, /Team average 4\.3 \/ 5 from 6 people/);
  assert.match(html, /href="\/ai-cli-tools\/"/);
  assert.match(html, /aria-current="page">Me</);
  assert.match(html, /href="\/people\/ava-nguyen">All your answers, week by week/);
});

test('a lone answer says nobody else picked it', async () => {
  const db = fixtureDb();
  const { html } = await me(db, signedInAs(db, 'pk_eve', 'eve@ssw.com.au'));
  assert.match(html, /Nobody else of 5 picked Gemini CLI/);
  assert.match(html, /Where you went against the team/);
  assert.match(html, /your answer was one that fewer than a quarter of the team gave/);
});

test('twin first, then close ones over 50%, then the person least like me', async () => {
  const db = fixtureDb();
  db.exec(`INSERT INTO stats_twins VALUES ('pk_ava','pk_chloe',18,0.6), ('pk_ava','pk_dan',20,0.45), ('pk_ava','pk_finn',2,0.99);`);
  const { html } = await me(db, signedInAs(db, 'pk_ava', 'ava@ssw.com.au'));
  const twin = html.indexOf('Your answering twin');
  const ben = html.indexOf('Ben Carter');
  const close = html.indexOf('Also close');
  const chloe = html.indexOf('Chloe Patel');
  const least = html.indexOf('Least like you');
  const eve = html.indexOf('Eve Moreau');
  assert.ok(twin > 0 && twin < ben && ben < close && close < chloe && chloe < least && least < eve, 'twin, close, least');
  assert.match(html, /94% the same over 16 shared questions/);
  assert.match(html, /25% the same over 16 shared questions/);
  assert.doesNotMatch(html, /Dan Wright/, 'under 50% is not close, and not the least alike either');
  assert.doesNotMatch(html, /Finn O&#39;Brien/, 'too few shared questions to count');
});

test('a 25% match is never shown as "Also close"', async () => {
  const db = fixtureDb();
  const { html } = await me(db, signedInAs(db, 'pk_ava', 'ava@ssw.com.au'));
  assert.doesNotMatch(html, /Also close/);
  assert.match(html, /Least like you/);
});

test('all weeks answered: no misses and a streak', async () => {
  const db = fixtureDb();
  const { html } = await me(db, signedInAs(db, 'pk_ava', 'ava@ssw.com.au'));
  assert.match(html, /You answered 3 of 3 CTFs since your first one · 3 in a row/);
  assert.match(html, /None\. You answered all 3 CTFs since your first one\./);
});

test('missed the latest week: says so, lists it, and weeks before my first do not count', async () => {
  const db = fixtureDb();
  const user = signedInAs(db, 'pk_finn', 'finn@ssw.com.au');
  db.prepare("DELETE FROM answers WHERE week_id = '2026-11-27-ctf-ai-cli-tools' AND person_key = ?").run(personKey(user.email));
  const { html } = await me(db, user);
  assert.match(html, /You missed this one\./);
  assert.match(html, /6 people answered/);
  assert.match(html, /You answered 1 of 2 CTFs since your first one</);
  assert.match(html, /1 of 2 CTFs since your first one, newest first/);
  assert.doesNotMatch(html, /AI CLI tools<\/a>/, 'May was before Finn joined');
  assert.match(html, /Hi Finn/);
});

test('an email with no answers gets a plain message', async () => {
  const { status, html } = await me(fixtureDb(), { sub: 'x', email: 'new.starter@ssw.com.au', name: 'New Starter' });
  assert.equal(status, 200);
  assert.match(html, /No answers from you yet/);
  assert.match(html, /new\.starter@ssw\.com\.au/);
});

test('no walrus.db yet: the no-history page', async () => {
  const { html } = await me(null, { sub: 'x', email: 'a@ssw.com.au', name: 'A' });
  assert.match(html, /No history yet/);
});
