// Portal core pages: All surveys (/), People (/people, /people/{slug}) and the history API.
// Pages are called straight through their route objects with the fixture walrus.db.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureDb } from './helpers.js';
import { routes as surveyRoutes } from '../src/pages/surveys.js';
import { listSurveys } from '../src/storage.js';
import { surveysPage } from '../src/views.js';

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
