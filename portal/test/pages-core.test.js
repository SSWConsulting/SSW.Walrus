// Portal core pages: All surveys (/), People (/people, /people/{slug}) and the history API.
// Pages are called straight through their route objects with the fixture walrus.db.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureDb } from './helpers.js';
import { routes as surveyRoutes } from '../src/pages/surveys.js';
import { listSurveys } from '../src/storage.js';
import { routes as peopleRoutes } from '../src/pages/people.js';
import { noHistoryPage, surveysPage } from '../src/views.js';

const user = { sub: 'u1', email: 'jane@ssw.com.au', name: 'Jane' };

// A reports container with just enough for listSurveys: one index.html per dashboard folder.
function fakeReports(folders) {
  return {
    async *listBlobsFlat() {
      for (const [slug, { title, date }] of Object.entries(folders)) {
        yield { name: `${slug}/index.html`, metadata: title ? { title: encodeURIComponent(title) } : {}, properties: { lastModified: new Date(date) } };
        yield { name: `${slug}/walkthrough.mp4`, metadata: {}, properties: { lastModified: new Date(date) } };
      }
    },
  };
}

const REPORTS = {
  'ai-cli-tools': { title: 'AI CLI tools', date: '2026-11-28T00:00:00Z' },
  'dotnet-aspire': { title: '.NET Aspire', date: '2026-08-15T00:00:00Z' },
  'old-week-2025': { title: 'Old week <i>2025</i>', date: '2025-06-01T00:00:00Z' },
};

async function get(routes, path, { db = fixtureDb(), reports = fakeReports(REPORTS) } = {}) {
  const url = new URL(path, 'https://walrus.example.com');
  for (const route of routes) {
    const params = route.match(url.pathname);
    if (params) return route.handle({ req: {}, url, user, db, params, reports });
  }
  throw new Error(`no route matches ${path}`);
}

// Every page must work under the strict CSP: no inline styles and no inline scripts.
function assertCspSafe(html) {
  assert.doesNotMatch(html, /\sstyle=/, 'inline style attribute');
  assert.doesNotMatch(html, /<style/, 'inline <style>');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/, 'inline <script>');
}

const count = (text, needle) => text.split(needle).length - 1;

// ---- Task 4.1: All surveys ----

test('lists weeks newest first with topic, DD/MM/YYYY date, response count and headline', async () => {
  const { status, html } = await get(surveyRoutes, '/');
  assert.equal(status, 200);
  const again = html.indexOf('AI CLI tools (again)');
  const aspire = html.indexOf('.NET Aspire');
  const may = html.indexOf('href="/ai-cli-tools-may/"');
  assert.ok(again > 0 && again < aspire && aspire < may, 'newest week first');
  for (const date of ['27/11/2026', '14/08/2026', '02/05/2026']) assert.match(html, new RegExp(date.replace(/\//g, '\\/')));
  assert.match(html, /6 people answered/);
  assert.match(html, /5 people answered/);
  assert.match(html, /5 of 6 now pick Claude Code/);
  assert.match(html, /href="\/ai-cli-tools\/"/);
  assert.match(html, /href="\/dotnet-aspire\/"/);
  assertCspSafe(html);
});

test('lists reports folders with no week as older dashboards', async () => {
  const { html } = await get(surveyRoutes, '/');
  assert.match(html, /Older dashboards/);
  assert.match(html, /Old week &lt;i&gt;2025&lt;\/i&gt;/);
  assert.match(html, /href="\/old-week-2025\/"/);
  assert.ok(html.indexOf('Older dashboards') < html.indexOf('old-week-2025'), 'older dashboards come after the weeks');
  // A folder that has a stored week is listed once, as the week.
  assert.equal(count(html, 'href="/ai-cli-tools/"'), 1);
  assert.equal(count(html, 'href="/dotnet-aspire/"'), 1);
});

test('search filters by topic', async () => {
  const { html } = await get(surveyRoutes, '/?q=aspire');
  assert.match(html, /\.NET Aspire/);
  assert.doesNotMatch(html, /AI CLI tools \(again\)/);
  assert.doesNotMatch(html, /old-week-2025/);
  assert.match(html, /<input[^>]*name="q"[^>]*value="aspire"/);

  const none = await get(surveyRoutes, '/?q=%3Cscript%3Ezzz');
  assert.match(none.html, /value="&lt;script&gt;zzz"/);
  assert.match(none.html, /No surveys match/);
  assertCspSafe(none.html);

  const older = await get(surveyRoutes, '/?q=OLD%20WEEK');
  assert.match(older.html, /old-week-2025/);
  assert.doesNotMatch(older.html, /href="\/dotnet-aspire\/"/);
});

test('db null falls back to the old plain list', async () => {
  const reports = fakeReports(REPORTS);
  const { status, html } = await get(surveyRoutes, '/', { db: null, reports });
  assert.equal(status, 200);
  assert.equal(html, surveysPage(await listSurveys(fakeReports(REPORTS)), user));
});

// ---- Task 4.2: People ----

test('people index lists everyone alphabetically with photo, office, weeks answered', async () => {
  const { status, html } = await get(peopleRoutes, '/people');
  assert.equal(status, 200);
  const order = ['Ava Nguyen', 'Ben Carter', 'Chloe Patel', 'Dan Wright', 'Eve Moreau', 'Finn O&#39;Brien'].map((n) => html.indexOf(n));
  assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1])), `alphabetical: ${order}`);
  assert.match(html, /src="https:\/\/raw\.githubusercontent\.com\/SSWConsulting\/SSW\.People\.Profiles\/main\/Ava-Nguyen\/Images\/Ava-Nguyen-Profile\.jpg"/);
  assert.match(html, /avatar-initials[^>]*>BC</, 'initials when there is no photo');
  assert.match(html, /Sydney/);
  assert.match(html, /Melbourne/);
  assert.match(html, /3 weeks answered/);
  assert.match(html, /2 weeks answered/);
  assert.match(html, /href="\/people\/finn-obrien"/);
  assert.doesNotMatch(html, /Finn O'Brien/, 'apostrophe escaped');
  assertCspSafe(html);
});

test('person page shows every week\'s answers grouped by week, newest first, with Qn and a link to the dashboard', async () => {
  const { status, html } = await get(peopleRoutes, '/people/eve-moreau');
  assert.equal(status, 200);
  assert.match(html, /<h1>Eve Moreau<\/h1>/);
  const answers = html.slice(html.indexOf('Answers, week by week'));
  const nov = answers.indexOf('href="/ai-cli-tools/"');
  const aug = answers.indexOf('href="/dotnet-aspire/"');
  const may = answers.indexOf('href="/ai-cli-tools-may/"');
  assert.ok(nov > 0 && nov < aug && aug < may, 'newest week first');
  assert.match(answers, /27\/11\/2026/);
  // Within a week, questions in form order, each tagged with its Qn.
  const week = answers.slice(nov, aug);
  assert.ok(week.indexOf('>Q1<') < week.indexOf('>Q2<') && week.indexOf('>Q2<') < week.indexOf('>Q3<'), 'Q1, Q2, Q3 in order');
  assert.match(week, /Favourite AI CLI/);
  assert.match(week, /Gemini CLI/);
  assert.match(week, /3 \/ 5/);
  assert.match(week, /Gemini CLI is free and good enough for scripts\./);
  // Her May answer holds HTML: shown as text, never as markup.
  assert.match(html, /I still prefer the IDE &lt;b&gt;chat&lt;\/b&gt; to a terminal\./);
  assert.doesNotMatch(html, /<b>chat<\/b>/);
  assertCspSafe(html);

  const finn = await get(peopleRoutes, '/people/finn-obrien');
  assert.match(finn.html, /<h1>Finn O&#39;Brien<\/h1>/);
  assert.doesNotMatch(finn.html, /href="\/ai-cli-tools-may\/"/, 'Finn joined after week 1');
});

test('person page shows blocker history with who was blocking', async () => {
  const { html } = await get(peopleRoutes, '/people/dan-wright');
  assert.match(html, /Blocker history/);
  const adam = html.indexOf('Blocked by Adam');
  const other = html.indexOf('Blocked by someone else');
  assert.ok(adam > 0 && adam < other, 'newest blocker first');
  assert.match(html, /More than a day/);
  assert.match(html, /A few hours/);
  assert.match(html, /Waiting on access to the client repo for 3 days\./);
  assert.match(html, /Needed a review from the infra team\./);

  // An answer typed into "Other" is shown verbatim but never classed as blocked.
  const eve = await get(peopleRoutes, '/people/eve-moreau');
  assert.match(eve.html, /No, but the build server was slow most of the week\./);
  assert.match(eve.html, /Typed their own answer/);
  assert.doesNotMatch(eve.html, /Blocked by/);

  const ava = await get(peopleRoutes, '/people/ava-nguyen');
  assert.doesNotMatch(ava.html, /Blocker history/, 'no section when never blocked');
});

test('person page shows their top 3 twins and contrarian moments when ranked', async () => {
  const db = fixtureDb();
  db.exec(`INSERT INTO stats_twins VALUES ('pk_ava','pk_chloe',18,0.5), ('pk_ava','pk_dan',20,0.45);`);
  const { html } = await get(peopleRoutes, '/people/ava-nguyen', { db });
  assert.match(html, /Answers most like/);
  const ben = html.indexOf('Ben Carter');
  const chloe = html.indexOf('Chloe Patel');
  const dan = html.indexOf('Dan Wright');
  assert.ok(ben > 0 && ben < chloe && chloe < dan, 'ranked by agreement');
  assert.doesNotMatch(html, /Eve Moreau/, 'only the top 3');
  assert.match(html, /94% the same over 16 shared questions/);
  assert.match(html, /href="\/people\/ben-carter"/);
  assert.doesNotMatch(html, /answers differently/i, 'no contrarian moments when none were in the minority');

  const eve = await get(peopleRoutes, '/people/eve-moreau');
  assert.match(eve.html, /answers differently from most of the team/i);
  assert.match(eve.html, /5 of 12/);
  assert.match(eve.html, /42%/);
  assert.match(eve.html, /Picked Gemini CLI/);
  assert.match(eve.html, /83% picked Claude Code/);
  assert.ok(eve.html.indexOf('Picked Gemini CLI') < eve.html.indexOf('Picked None'), 'examples kept in stored order');
  assert.doesNotMatch(eve.html, /\b(risk|problem|negative|morale|attrition)\b/i);

  const finn = await get(peopleRoutes, '/people/finn-obrien');
  assert.doesNotMatch(finn.html, /Answers most like|answers differently/i, 'not ranked yet');
});

test('unknown person 404', async () => {
  const res = await get(peopleRoutes, '/people/nobody-here');
  assert.equal(res.status, 404);
  assert.match(res.html, /not found/i);
  const tricky = await get(peopleRoutes, '/people/%3Cscript%3E');
  assert.equal(tricky.status, 404);
  assert.doesNotMatch(tricky.html, /<script>/);
});

test('db null shows noHistoryPage', async () => {
  for (const path of ['/people', '/people/ava-nguyen']) {
    const res = await get(peopleRoutes, path, { db: null });
    assert.equal(res.status, 200, path);
    assert.equal(res.html, noHistoryPage(user), path);
  }
});
