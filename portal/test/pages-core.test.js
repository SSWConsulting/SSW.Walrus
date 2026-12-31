// Portal core pages: All surveys (/), People (/people, /people/{slug}) and the history API.
// Pages are called straight through their route objects with the fixture walrus.db.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fixtureDb } from './helpers.js';
import { createHandler } from '../src/app.js';
import { seal } from '../src/session.js';
import { historyFor, routes as historyRoutes } from '../src/pages/history-api.js';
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

test('a report with no stored week is in the same list, not a section of its own', async () => {
  const { html } = await get(surveyRoutes, '/');
  assert.doesNotMatch(html, /Older dashboards/i);
  assert.match(html, /Old week &lt;i&gt;2025&lt;\/i&gt;/);
  assert.match(html, /href="\/old-week-2025\/"/);
  // Its survey date is not known, so the date it shows says what it is.
  assert.match(html, /Published 01\/06\/2025/);
  // A folder that has a stored week is listed once, as the week.
  assert.equal(count(html, 'href="/ai-cli-tools/"'), 1);
  assert.equal(count(html, 'href="/dotnet-aspire/"'), 1);
});

test('a report with no stored week takes the survey date in its title, else goes last in its year', async () => {
  const reports = fakeReports({
    'bicep': { title: 'Bicep - Survey Dashboard (04/09/2026)', date: '2026-12-08T00:00:00Z' },
    'no-date-here': { title: 'No date here', date: '2026-12-08T00:00:00Z' },
    'typo': { title: 'Typo - Survey Dashboard (99/99/2026)', date: '2026-12-08T00:00:00Z' }, // not a date: must not break the page
    'rolls-over': { title: 'Q&amp;A - Survey Dashboard (30/02/2026)', date: '2026-12-08T00:00:00Z' },
    'new-title': { title: 'Walrus - Aspire (05/09/2026)', date: '2026-12-08T00:00:00Z' },
  });
  const { html } = await get(surveyRoutes, '/', { reports });
  assert.match(html, /<span class="title">Bicep<\/span>[\s\S]{0,80}04\/09\/2026/);
  assert.match(html, /<span class="title">Aspire<\/span>[\s\S]{0,80}05\/09\/2026/);
  const order = ['AI CLI tools (again)', '/bicep/', '/dotnet-aspire/', '/ai-cli-tools-may/', '/no-date-here/'].map((t) => html.indexOf(t));
  assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1])), `newest first, undated last: ${order}`);
  assert.match(html, /Q&amp;A - Survey Dashboard \(30\/02\/2026\)/);
  assert.doesNotMatch(html, /02\/03\/2026|&amp;amp;/);
});

test('a stored week with an impossible date does not take the list down', async () => {
  const db = fixtureDb();
  db.exec("UPDATE weeks SET survey_date = '2024-27-09' WHERE dashboard_slug = 'dotnet-aspire'");
  const { status, html } = await get(surveyRoutes, '/', { db });
  assert.equal(status, 200);
  assert.match(html, /href="\/dotnet-aspire\/"/);
});

test('the year filter lists each year with its count, newest first', async () => {
  const { html } = await get(surveyRoutes, '/');
  const nav = /<nav class="years"[\s\S]*?<\/nav>/.exec(html)[0];
  assert.deepEqual([...nav.matchAll(/<a href="([^"]*)"[^>]*><span>([^<]*)<\/span><span class="year-count">(\d+)<\/span>/g)].map((m) => m.slice(1)), [
    ['/', 'All years', '4'], ['/?year=2026', '2026', '3'], ['/?year=2025', '2025', '1'],
  ]);
  assert.match(nav, /<a href="\/" aria-current="true">/);
  assert.match(html, /<h2 class="year-heading">2026<\/h2>[\s\S]*<h2 class="year-heading">2025<\/h2>/);
  assertCspSafe(html);
});

test('a year shows only that year, and search keeps it', async () => {
  const { html } = await get(surveyRoutes, '/?year=2025');
  assert.match(html, /old-week-2025/);
  assert.doesNotMatch(html, /href="\/dotnet-aspire\/"/);
  assert.match(html, /<a href="\/\?year=2025" aria-current="true">/);
  assert.match(html, /<input type="hidden" name="year" value="2025">/);

  // The counts follow the search, and the year links keep it.
  const both = await get(surveyRoutes, '/?q=aspire&year=2025');
  assert.match(both.html, /No Chewing the Fats match/);
  assert.match(both.html, /<a href="\/\?q=aspire&amp;year=2026"><span>2026<\/span><span class="year-count">1<\/span>/);
  assert.match(both.html, /<a href="\/\?q=aspire&amp;year=2025" aria-current="true"><span>2025<\/span><span class="year-count">0<\/span>/);
});

test('a year that is not in the list shows every year', async () => {
  for (const year of ['1999', 'abc', '%22%3E%3Cscript%3E']) {
    const { html } = await get(surveyRoutes, `/?year=${year}`);
    assert.match(html, /href="\/dotnet-aspire\/"/, year);
    assert.match(html, /old-week-2025/, year);
    assert.doesNotMatch(html, /name="year"/, year);
  }
});

test('search filters by topic', async () => {
  const { html } = await get(surveyRoutes, '/?q=aspire');
  assert.match(html, /\.NET Aspire/);
  assert.doesNotMatch(html, /AI CLI tools \(again\)/);
  assert.doesNotMatch(html, /old-week-2025/);
  assert.match(html, /<input[^>]*name="q"[^>]*value="aspire"/);

  const none = await get(surveyRoutes, '/?q=%3Cscript%3Ezzz');
  assert.match(none.html, /value="&lt;script&gt;zzz"/);
  assert.match(none.html, /No Chewing the Fats match/);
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
  const { status, html } = await get(peopleRoutes, '/people?alumni=show');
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

test('people index hides alumni until the box is unticked, and keeps people of unknown status', async () => {
  const { html } = await get(peopleRoutes, '/people');
  assert.doesNotMatch(html, /Dan Wright/, 'Dan is alumni');
  assert.match(html, /Eve Moreau/, 'Eve is not matched to SSW.People: unknown counts as current');
  assert.match(html, /<input type="hidden" name="alumni" value="show"><label class="search-check"><input type="checkbox" name="alumni" value="hide" data-autosubmit checked> Hide alumni \(1\)<\/label>/);
  assertCspSafe(html);
  // the form sends "show" then "hide" when ticked, and only "show" when unticked
  assert.doesNotMatch((await get(peopleRoutes, '/people?q=&alumni=show&alumni=hide')).html, /Dan Wright/);
  const shown = await get(peopleRoutes, '/people?q=&alumni=show');
  assert.match(shown.html, /Dan Wright <span class="tag">Alumni<\/span>/);
  assert.match(shown.html, /value="hide" data-autosubmit> Hide alumni/, 'box unticked');
  assert.equal(count(shown.html, '>Alumni</span>'), 1);
  // the search keeps the choice
  const searched = await get(peopleRoutes, '/people?q=wright&alumni=show');
  assert.match(searched.html, /Dan Wright/);
  assert.match(searched.html, /<a href="\/people\?alumni=show">Show all<\/a>/);
  assert.match((await get(peopleRoutes, '/people?q=wright')).html, /Hide alumni \(1\)[\s\S]*0 people matching/);
});

// Eve gets 14 more weeks in 2025: a rating and a written answer each, one about Blazor.
function dbWithOldWeeks() {
  const db = fixtureDb();
  const eve = db.prepare("SELECT person_key FROM people WHERE name_slug = 'eve-moreau'").get().person_key;
  for (let i = 1; i <= 14; i += 1) {
    const date = `2025-${String(Math.ceil(i / 2)).padStart(2, '0')}-${i % 2 ? '10' : '24'}`;
    const id = `${date}-ctf-old-${i}`;
    db.prepare('INSERT INTO weeks (week_id, survey_date, topic, dashboard_slug, response_count) VALUES (?, ?, ?, ?, 6)').run(id, date, `Old topic ${i}`, `old-${i}`);
    db.prepare("INSERT INTO questions (week_id, qid, number, type, about, text, summary) VALUES (?, 'q1', 1, 'rating', 'topic', 'Rate the rule', 'Rate the rule'), (?, 'qt1', 2, 'free-text', 'topic', 'Your experience', 'Your experience')").run(id, id);
    db.prepare("INSERT INTO answers (week_id, qid, person_key, value_num) VALUES (?, 'q1', ?, 4)").run(id, eve);
    db.prepare("INSERT INTO answers (week_id, qid, person_key, value_text) VALUES (?, 'qt1', ?, ?)").run(id, eve, i === 3 ? 'Blazor saved us a week.' : `Thoughts on week ${i}.`);
  }
  return db;
}

test('person answers show 10 weeks at a time, with a year filter, a search and a written-only box', async () => {
  const all = (await get(peopleRoutes, '/people/eve-moreau', { db: dbWithOldWeeks() })).html;
  const answers = all.slice(all.indexOf('id="answers"'));
  assert.equal(count(answers, 'class="card week-answers"'), 10, 'first 10 weeks');
  assert.match(answers, /Show 6 more<\/a> <span class="muted small">10 of 16 weeks shown/);
  assert.match(answers, /href="\/people\/eve-moreau\?show=20#answers"/);
  assert.match(answers, /aria-label="Filter answers by year"/);
  assert.match(answers, /<span>2026<\/span><span class="year-count">2<\/span>/);
  assert.match(answers, /<span>2025<\/span><span class="year-count">14<\/span>/);
  assertCspSafe(all);

  const more = (await get(peopleRoutes, '/people/eve-moreau?show=20', { db: dbWithOldWeeks() })).html;
  assert.equal(count(more.slice(more.indexOf('id="answers"')), 'class="card week-answers"'), 16);
  assert.doesNotMatch(more, /Show \d+ more/);

  const year = (await get(peopleRoutes, '/people/eve-moreau?year=2026', { db: dbWithOldWeeks() })).html;
  const inYear = year.slice(year.indexOf('id="answers"'));
  assert.equal(count(inYear, 'class="card week-answers"'), 2);
  assert.match(inYear, /2 weeks in 2026/);
  assert.match(inYear, /<input type="hidden" name="year" value="2026">/);

  // A search that finds an answer keeps only that answer. One that finds the topic keeps the week.
  const blazor = (await get(peopleRoutes, '/people/eve-moreau?q=blazor', { db: dbWithOldWeeks() })).html;
  const found = blazor.slice(blazor.indexOf('id="answers"'));
  assert.equal(count(found, 'class="card week-answers"'), 1);
  assert.match(found, /Blazor saved us a week\./);
  assert.doesNotMatch(found, /Rate the rule/);
  assert.match(found, /1 week matching &ldquo;blazor&rdquo;/);
  const topic = (await get(peopleRoutes, '/people/eve-moreau?q=aspire', { db: dbWithOldWeeks() })).html;
  assert.equal(count(topic.slice(topic.indexOf('id="answers"')), '<li><span class="qnum">'), 2, 'the whole .NET Aspire week');

  const written = (await get(peopleRoutes, '/people/eve-moreau?written=1&show=20', { db: dbWithOldWeeks() })).html;
  const text = written.slice(written.indexOf('id="answers"'));
  assert.equal(count(text, 'class="card week-answers"'), 15, '.NET Aspire has no written answer');
  assert.doesNotMatch(text, /Rate the rule/);
  assert.match(text, /name="written" value="1" data-autosubmit checked/);

  const none = (await get(peopleRoutes, '/people/eve-moreau?q=zzzz', { db: dbWithOldWeeks() })).html;
  assert.match(none, /No weeks match these filters\./);
});

test('people index works with a walrus.db built before the current column', async () => {
  const db = fixtureDb();
  db.exec('ALTER TABLE people DROP COLUMN current');
  const { status, html } = await get(peopleRoutes, '/people', { db });
  assert.equal(status, 200);
  assert.match(html, /Dan Wright/);
  assert.doesNotMatch(html, /alumni/i);
});

test('person page shows every week\'s answers grouped by week, newest first, with Qn and a link to the dashboard', async () => {
  const { status, html } = await get(peopleRoutes, '/people/eve-moreau');
  assert.equal(status, 200);
  assert.match(html, /<h1>Eve Moreau<\/h1>/);
  const answers = html.slice(html.indexOf('Answers, week by week'));
  const aug = answers.indexOf('href="/dotnet-aspire/"');
  const may = answers.indexOf('href="/ai-cli-tools-may/"');
  assert.ok(aug > 0 && aug < may, 'newest week first');
  assert.doesNotMatch(answers, /href="\/ai-cli-tools\/"/, 'the latest week is in its own section, not listed twice');
  assert.match(answers, /Earlier weeks, newest first/);
  // The latest week: questions in form order, each tagged with its Qn.
  const week = html.slice(html.indexOf('The latest CTF'), html.indexOf('Answers, week by week'));
  assert.match(week, /27\/11\/2026/);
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
  db.exec(`INSERT INTO stats_twins VALUES ('pk_ava','pk_chloe',18,0.6), ('pk_ava','pk_dan',20,0.55), ('pk_ava','pk_finn',15,0.52);`);
  const { html } = await get(peopleRoutes, '/people/ava-nguyen', { db });
  assert.match(html, /Answers most like/);
  const ben = html.indexOf('Ben Carter');
  const chloe = html.indexOf('Chloe Patel');
  const finnAt = html.indexOf('Finn O&#39;Brien');
  assert.ok(ben > 0 && ben < chloe && chloe < finnAt, 'ranked by agreement');
  assert.doesNotMatch(html, /Dan Wright/, 'past staff are never a twin');
  const least = html.indexOf('Least like them');
  assert.ok(least > finnAt && html.indexOf('Eve Moreau') > least, 'under 50% is not a twin, only the least alike');
  assert.match(html, /25% the same over 16 shared questions/);
  assert.match(html, /94% the same over 16 shared questions/);
  assert.match(html, /href="\/people\/ben-carter"/);
  assert.doesNotMatch(html, /answers differently/i, 'no contrarian moments when none were in the minority');

  const eve = await get(peopleRoutes, '/people/eve-moreau');
  assert.match(eve.html, /Nobody gave the same answers more than half the time/, 'a 25% match is not a twin');
  assert.ok(eve.html.indexOf('Least like them') < eve.html.indexOf('Ava Nguyen'), 'but it is the least alike');
  assert.match(eve.html, /answers differently from most of the team/i);
  assert.match(eve.html, /5 of 12/);
  assert.match(eve.html, /their answer was one that fewer than a quarter of the team gave/);
  assert.match(eve.html, /42%/);
  assert.match(eve.html, /Picked Gemini CLI/);
  assert.match(eve.html, /83% picked Claude Code/);
  assert.ok(eve.html.indexOf('Picked Gemini CLI') < eve.html.indexOf('Picked None'), 'examples kept in stored order');
  assert.doesNotMatch(eve.html, /\b(risk|problem|negative|morale|attrition)\b/i);

  const finn = await get(peopleRoutes, '/people/finn-obrien');
  assert.doesNotMatch(finn.html, /Answers most like|answers differently|Least like/i, 'not ranked yet');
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

// ---- Task 4.3: History API ----

test('history returns other weeks in the same group with before/after', async () => {
  const { status, json } = await get(historyRoutes, '/api/history/ai-cli-tools');
  assert.equal(status, 200);
  assert.equal(json.weekId, '2026-11-27-ctf-ai-cli-tools');
  assert.equal(json.surveyDate, '2026-11-27');
  assert.deepEqual(Object.keys(json.questions).sort(), ['q1', 'q2'], 'only grouped questions with another week');
  const [may] = json.questions.q2;
  assert.equal(json.questions.q2.length, 1);
  assert.deepEqual({ ...may, summary: undefined }, {
    weekId: '2026-05-02-ctf-ai-cli-tools', dashboardSlug: 'ai-cli-tools-may', surveyDate: '2026-05-02',
    topic: 'AI CLI tools', qid: 'q2', number: 2, when: 'before', groupId: 'g-aaaaaaaaaaaa', summary: undefined,
  });
  assert.equal(json.questions.q1[0].groupId, 'g-bbbbbbbbbbbb', 'each entry names its group, for /compare?group=');

  const back = await get(historyRoutes, '/api/history/ai-cli-tools-may');
  assert.equal(back.json.questions.q2[0].when, 'after');
  assert.equal(back.json.questions.q2[0].weekId, '2026-11-27-ctf-ai-cli-tools');

  const aspire = await get(historyRoutes, '/api/history/dotnet-aspire');
  assert.deepEqual(aspire.json.questions, {});
});

test('history lists several earlier weeks newest first', async () => {
  const db = fixtureDb();
  db.exec(`INSERT INTO weeks VALUES ('2026-02-01-ctf-ai', '2026-02-01', 'ai-feb', 'AI in February', NULL, NULL, NULL, 2, NULL, NULL, NULL);
    INSERT INTO questions VALUES ('2026-02-01-ctf-ai', 'q5', 5, 'single-select', 'topic', 'Favourite AI CLI?', NULL, '["Claude Code","Copilot CLI"]', NULL, '[]');
    INSERT INTO answers VALUES ('2026-02-01-ctf-ai', 'q5', 'pk_ava', NULL, NULL, '["Copilot CLI"]'), ('2026-02-01-ctf-ai', 'q5', 'pk_ben', NULL, NULL, '["Copilot CLI"]');
    INSERT INTO question_groups VALUES ('g-aaaaaaaaaaaa', '2026-02-01-ctf-ai', 'q5', 'ai+options');`);
  const { json } = await get(historyRoutes, '/api/history/ai-cli-tools', { db });
  assert.deepEqual(json.questions.q2.map((h) => h.weekId), ['2026-05-02-ctf-ai-cli-tools', '2026-02-01-ctf-ai']);
  assert.equal(json.questions.q2[1].qid, 'q5');
  assert.equal(json.questions.q2[1].number, 5);
  assert.deepEqual(json.questions.q2[1].summary, { type: 'choice', base: 2, top: [{ option: 'Copilot CLI', percent: 100 }] });
});

test('choice summary is top 3 options with whole percentages on base', async () => {
  const { json } = await get(historyRoutes, '/api/history/ai-cli-tools');
  // May: Claude Code 3 of 5, Copilot CLI 1, None 1 (ties keep the form's option order).
  assert.deepEqual(json.questions.q2[0].summary, {
    type: 'choice', base: 5, top: [{ option: 'Claude Code', percent: 60 }, { option: 'Copilot CLI', percent: 20 }, { option: 'None', percent: 20 }],
  });
  // November: 5 of 6 = 83%, 1 of 6 = 17%; options nobody picked are left out.
  const back = await get(historyRoutes, '/api/history/ai-cli-tools-may');
  assert.deepEqual(back.json.questions.q2[0].summary, {
    type: 'choice', base: 6, top: [{ option: 'Claude Code', percent: 83 }, { option: 'Gemini CLI', percent: 17 }],
  });
});

test('multi-select percentages are per person on the base', async () => {
  const db = fixtureDb();
  db.exec(`UPDATE questions SET type = 'multi-select' WHERE qid = 'q2';
    UPDATE answers SET options_json = '["Claude Code","Copilot CLI"]' WHERE week_id = '2026-05-02-ctf-ai-cli-tools' AND qid = 'q2' AND person_key = 'pk_ava';`);
  const { json } = await get(historyRoutes, '/api/history/ai-cli-tools', { db });
  assert.deepEqual(json.questions.q2[0].summary.top.slice(0, 2), [{ option: 'Claude Code', percent: 60 }, { option: 'Copilot CLI', percent: 40 }]);
  assert.equal(json.questions.q2[0].summary.base, 5);
});

test('rating summary has mean and responseCount', async () => {
  const { json } = await get(historyRoutes, '/api/history/ai-cli-tools');
  // May rule ratings: 5, 4, 4, 3, 2.
  assert.deepEqual(json.questions.q1[0].summary, { type: 'rating', mean: 3.6, responseCount: 5 });
});

test('people map links every respondent of that week', async () => {
  const { json } = await get(historyRoutes, '/api/history/ai-cli-tools');
  assert.deepEqual(json.people, {
    'Ava Nguyen': '/people/ava-nguyen', 'Ben Carter': '/people/ben-carter', 'Chloe Patel': '/people/chloe-patel',
    'Dan Wright': '/people/dan-wright', 'Eve Moreau': '/people/eve-moreau', "Finn O'Brien": '/people/finn-obrien',
  });
  const may = await get(historyRoutes, '/api/history/ai-cli-tools-may');
  assert.equal(may.json.people["Finn O'Brien"], undefined, 'Finn did not answer in May');
  assert.doesNotMatch(JSON.stringify(may.json), /@|pk_/, 'no emails or person keys');
});

test('history names the respondents who have left SSW, never the signed-in person or a shared name', async () => {
  const { json } = await get(historyRoutes, '/api/history/ai-cli-tools');
  assert.deepEqual(json.alumni, ['Dan Wright'], 'unknown (NULL) counts as current');

  const db = fixtureDb();
  assert.deepEqual(historyFor(db, 'ai-cli-tools', 'pk_dan').alumni, []);
  db.exec(`INSERT INTO people VALUES ('pk_dan2', 'Dan Wright', 'dan-wright-2', NULL, NULL, NULL, NULL, NULL, 1, 1);
    INSERT INTO answers VALUES ('2026-11-27-ctf-ai-cli-tools', 'q1', 'pk_dan2', 4, NULL, NULL);`);
  assert.deepEqual(historyFor(db, 'ai-cli-tools').alumni, [], 'one Dan Wright still works here');
});

test('two people with the same name in a week are left unlinked', async () => {
  const db = fixtureDb();
  db.exec(`INSERT INTO people VALUES ('pk_ava2', 'Ava Nguyen', 'ava-nguyen-2', NULL, NULL, NULL, NULL, NULL, 1, NULL);
    INSERT INTO answers VALUES ('2026-11-27-ctf-ai-cli-tools', 'q1', 'pk_ava2', 4, NULL, NULL);`);
  const { json } = await get(historyRoutes, '/api/history/ai-cli-tools', { db });
  assert.equal(json.people['Ava Nguyen'], undefined);
  assert.equal(json.people['Ben Carter'], '/people/ben-carter');
});

test('unknown slug 404', async () => {
  const res = await get(historyRoutes, '/api/history/no-such-dashboard');
  assert.equal(res.status, 404);
  assert.deepEqual(res.json, { error: 'unknown' });
});

test('db null 503', async () => {
  const res = await get(historyRoutes, '/api/history/ai-cli-tools', { db: null });
  assert.equal(res.status, 503);
  assert.deepEqual(res.json, { error: 'no-history' });
});

test('JSON content type and no-store cache', async () => {
  const key = randomBytes(32);
  const config = {
    origin: 'https://walrus.example.com', host: 'walrus.example.com', aliasHosts: new Set(),
    issuer: 'https://identity.example.com', clientId: 'ssw-walrus-portal', redirectUri: 'https://walrus.example.com/auth/callback',
    account: 'sawalrustestweb', container: 'reports', sessionKey: key, port: 0,
  };
  const db = fixtureDb();
  const logger = { error() {}, warn() {}, info() {} };
  const server = createServer(createHandler({ config, auth: {}, reports: fakeReports(REPORTS), warehouse: { get: async () => db }, logger }));
  await new Promise((r) => server.listen(0, r));
  try {
    const cookie = `__Host-walrus_session=${seal(key, 'session', { sub: 'u1', email: 'jane@ssw.com.au', name: 'Jane', iss: config.issuer }, 3600)}`;
    const res = await new Promise((resolve, reject) => {
      const req = request({ port: server.address().port, path: '/api/history/ai-cli-tools', headers: { host: config.host, cookie } }, (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks).toString() }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
    assert.match(res.headers['cache-control'], /no-store/);
    assert.equal(JSON.parse(res.body).weekId, '2026-11-27-ctf-ai-cli-tools');
  } finally {
    server.close();
  }
});

// ---- Final review fixes ----

test('a walrus.db that opens but fails its queries falls back like a missing one', async () => {
  const broken = new DatabaseSync(':memory:'); // right file, no tables: every query throws
  const warn = console.warn;
  console.warn = () => {};
  try {
    const home = await get(surveyRoutes, '/', { db: broken });
    assert.equal(home.status, 200);
    assert.equal(home.html, surveysPage(await listSurveys(fakeReports(REPORTS)), user), 'the dashboard list still shows');
    for (const path of ['/people', '/people/ava-nguyen']) {
      const res = await get(peopleRoutes, path, { db: broken });
      assert.equal(res.status, 200, path);
      assert.equal(res.html, noHistoryPage(user), path);
    }
    const api = await get(historyRoutes, '/api/history/ai-cli-tools', { db: broken });
    assert.equal(api.status, 503);
    assert.deepEqual(api.json, { error: 'no-history' });
  } finally {
    console.warn = warn;
  }
});

test('history leaves N/A answers out of the choice base, as the dashboards do', async () => {
  const db = fixtureDb();
  db.exec(`INSERT INTO weeks VALUES ('2026-02-01-ctf-ai', '2026-02-01', 'ai-feb', 'AI in February', NULL, NULL, NULL, 3, NULL, NULL, NULL);
    INSERT INTO questions VALUES ('2026-02-01-ctf-ai', 'q5', 5, 'single-select', 'topic', 'Favourite AI CLI?', NULL, '["Claude Code","Copilot CLI","Not a dev"]', NULL, '["Not a dev"]');
    INSERT INTO answers VALUES ('2026-02-01-ctf-ai', 'q5', 'pk_ava', NULL, NULL, '["Claude Code"]'), ('2026-02-01-ctf-ai', 'q5', 'pk_ben', NULL, NULL, '["Copilot CLI"]'), ('2026-02-01-ctf-ai', 'q5', 'pk_chloe', NULL, NULL, '["Not a dev"]');
    INSERT INTO question_groups VALUES ('g-aaaaaaaaaaaa', '2026-02-01-ctf-ai', 'q5', 'ai+options');`);
  const { json } = await get(historyRoutes, '/api/history/ai-cli-tools', { db });
  const feb = json.questions.q2.find((h) => h.weekId === '2026-02-01-ctf-ai');
  assert.deepEqual(feb.summary, { type: 'choice', base: 2, top: [{ option: 'Claude Code', percent: 50 }, { option: 'Copilot CLI', percent: 50 }] });
});

test('person page hides alumni from twins and least-like until the box shows them', async () => {
  const db = fixtureDb();
  db.exec(`INSERT INTO stats_twins VALUES ('pk_ava','pk_dan',20,0.99), ('pk_eve','pk_dan',20,0.01);`);
  for (const path of ['/people/ava-nguyen', '/people/eve-moreau']) {
    const { html } = await get(peopleRoutes, path, { db });
    assert.doesNotMatch(html, /Dan Wright/, path);
    assert.match(html, /<form class="alumni-filter" method="get" action="\/people\/[a-z-]+#twins">/, path);
    assert.match(html, /name="alumni" value="hide" data-autosubmit checked> Hide alumni \(1\)/, path);
  }
  const { html } = await get(peopleRoutes, '/people/ava-nguyen?alumni=show', { db });
  assert.match(html, /Dan Wright <span class="tag">Alumni<\/span><\/strong>/);
  assert.match(html, /value="hide" data-autosubmit> Hide alumni<\/label>/, 'unticked, so they can be hidden again');
});

test('person page counts only the alumni that unticking the box would show', async () => {
  const db = fixtureDb();
  db.exec(`DELETE FROM stats_twins WHERE person_key = 'pk_ava';
    INSERT INTO stats_twins VALUES ('pk_ava','pk_ben',20,0.9), ('pk_ava','pk_chloe',20,0.9), ('pk_ava','pk_eve',20,0.9),
      ('pk_ava','pk_dan',20,0.6), ('pk_ava','pk_finn',20,0.1);`);
  const { html } = await get(peopleRoutes, '/people/ava-nguyen', { db });
  assert.doesNotMatch(html, /alumni-filter/, 'Dan is fourth, so showing alumni would change nothing');
});

test('person page shows no alumni box when no alumnus is a close match', async () => {
  const db = fixtureDb();
  db.exec(`INSERT INTO stats_twins VALUES ('pk_ava','pk_chloe',18,0.6);`);
  const { html } = await get(peopleRoutes, '/people/ava-nguyen', { db });
  assert.match(html, /id="twins"/);
  assert.doesNotMatch(html, /alumni-filter/);
});

test('person page shows the closest current people when every close match has left', async () => {
  const db = fixtureDb();
  db.exec(`DELETE FROM stats_twins WHERE person_key = 'pk_ava';
    INSERT INTO stats_twins VALUES ('pk_ava','pk_dan',20,0.9), ('pk_ava','pk_chloe',20,0.45), ('pk_ava','pk_eve',20,0.2);`);
  const { html } = await get(peopleRoutes, '/people/ava-nguyen', { db });
  assert.match(html, /Every close match has left SSW\. Untick &ldquo;Hide alumni&rdquo; to see them\./);
  assert.match(html, /Closest of the people still at SSW[\s\S]*Chloe[\s\S]*45% the same/);
  assert.match(html, /Least like[\s\S]*Eve Moreau/);
  assert.equal((html.match(/Eve Moreau<\/strong>/g) || []).length, 1, 'the least alike is not also one of the closest');
});

test('person page says a close match has left SSW only when one did', async () => {
  // Ava's only twin is Dan (past staff). Eve is still the least alike.
  let db = fixtureDb();
  db.exec(`DELETE FROM stats_twins WHERE person_key = 'pk_ava';
    INSERT INTO stats_twins VALUES ('pk_ava','pk_dan',20,0.9), ('pk_ava','pk_eve',20,0.2);`);
  let { html } = await get(peopleRoutes, '/people/ava-nguyen', { db });
  assert.match(html, /Every close match has left SSW\./);
  assert.doesNotMatch(html, /Nobody gave the same answers/);
  assert.doesNotMatch(html, /Closest of the people still at SSW/, 'Eve is the least alike, so she is not shown twice');
  assert.match(html, /Least like[\s\S]*Eve Moreau/);
  // Nobody reached the twin mark. Dan is the only row with enough shared questions.
  db = fixtureDb();
  db.exec(`DELETE FROM stats_twins WHERE person_key = 'pk_ava';
    INSERT INTO stats_twins VALUES ('pk_ava','pk_dan',20,0.1);`);
  ({ html } = await get(peopleRoutes, '/people/ava-nguyen', { db }));
  assert.doesNotMatch(html, /Every close match has left SSW/);
  assert.doesNotMatch(html, /id="twins"/);
  // Nobody reached the twin mark, and a current person is the least alike.
  db = fixtureDb();
  db.exec(`DELETE FROM stats_twins WHERE person_key = 'pk_ava';
    INSERT INTO stats_twins VALUES ('pk_ava','pk_eve',20,0.2);`);
  ({ html } = await get(peopleRoutes, '/people/ava-nguyen', { db }));
  assert.match(html, /Nobody gave the same answers more than half the time\./);
  assert.doesNotMatch(html, /Every close match has left SSW/);
  // Nobody was left out, so there is no box.
  assert.doesNotMatch(html, /alumni-filter/);
  db.exec("INSERT INTO stats_twins VALUES ('pk_ava','pk_dan',20,0.9)");
  ({ html } = await get(peopleRoutes, '/people/ava-nguyen', { db }));
  assert.match(html, /Hide alumni \(1\)/);
});
