const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { rerenderDashboards } = require('../scripts/rerender-dashboards');

// A ContainerClient stand-in over an in-memory map of blob name -> { body, contentType, metadata }.
function fakeContainer(initial = {}) {
  const blobs = new Map(Object.entries(initial).map(([k, v]) => [k, { body: Buffer.from(v) }]));
  const uploads = [];
  return {
    blobs,
    uploads,
    async *listBlobsFlat({ prefix = '' } = {}) {
      for (const name of [...blobs.keys()].sort()) if (name.startsWith(prefix)) yield { name };
    },
    getBlobClient(name) {
      return {
        async exists() { return blobs.has(name); },
        async downloadToBuffer() {
          if (!blobs.has(name)) throw Object.assign(new Error(`BlobNotFound ${name}`), { statusCode: 404 });
          return blobs.get(name).body;
        },
      };
    },
    getBlockBlobClient(name) {
      return {
        async uploadFile(file, opts = {}) {
          uploads.push(name);
          blobs.set(name, {
            body: fs.readFileSync(file),
            contentType: opts.blobHTTPHeaders?.blobContentType,
            metadata: opts.metadata,
          });
        },
      };
    },
  };
}

const week = (weekId, slug) => JSON.stringify({ version: 1, weekId, surveyDate: weekId.slice(0, 10), dashboardSlug: slug });
const consolidated = (topic) => JSON.stringify({ metadata: { topic } });

// Stands in for build-dashboard.py: writes a page titled by the topic, with the
// recap player only when walkthrough.mp4 sits next to the output (as the real one does).
async function fakeRenderer({ consolidatedPath, outPath }) {
  const c = JSON.parse(fs.readFileSync(consolidatedPath, 'utf8'));
  if (c.metadata.topic === 'BOOM') throw new Error('render failed');
  const dir = path.dirname(outPath);
  const video = fs.existsSync(path.join(dir, 'walkthrough.mp4'));
  const poster = fs.existsSync(path.join(dir, 'walkthrough-poster.jpg'));
  fs.writeFileSync(outPath, `<title>${c.metadata.topic} – Walrus</title>`
    + (video ? `<video${poster ? ' poster="walkthrough-poster.jpg"' : ''}><source src="walkthrough.mp4"></video>` : ''));
}

const quiet = { log() {}, warn() {}, error() {} };

function setup(weeks, reportBlobs = {}) {
  const data = {};
  for (const [weekId, slug, topic] of weeks) {
    if (slug !== undefined) data[`weeks/${weekId}/week.json`] = week(weekId, slug);
    data[`weeks/${weekId}/consolidated.json`] = consolidated(topic || weekId);
    data[`weeks/${weekId}/analysis/quantitative.json`] = '{}';
  }
  return { dataContainer: fakeContainer(data), reportsContainer: fakeContainer(reportBlobs) };
}

async function run(containers, opts = {}) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-rerender-'));
  try {
    return await rerenderDashboards({ ...containers, renderer: fakeRenderer, logger: quiet, workDir, ...opts });
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

test('the renderer gets the week\'s own week.json next to consolidated.json, for the Info tab', async () => {
  const c = setup([['2026-11-20-ctf-bicep', 'bicep', 'Bicep'], ['2026-11-27-ctf-ai-cli', 'ai-cli-tools', 'AI CLI tools']]);
  const seen = {};
  await run(c, { renderer: async (paths) => {
    const w = JSON.parse(fs.readFileSync(path.join(path.dirname(paths.consolidatedPath), 'week.json'), 'utf8'));
    seen[JSON.parse(fs.readFileSync(paths.consolidatedPath, 'utf8')).metadata.topic] = w.weekId;
    await fakeRenderer(paths);
  } });
  assert.deepEqual(seen, { Bicep: '2026-11-20-ctf-bicep', 'AI CLI tools': '2026-11-27-ctf-ai-cli' });
});

test('rerenders each stored week to its dashboard slug', async () => {
  const c = setup([['2026-11-20-ctf-bicep', 'bicep', 'Bicep'], ['2026-11-27-ctf-ai-cli', 'ai-cli-tools', 'AI CLI tools']]);
  const res = await run(c);
  assert.deepEqual(res.rendered.sort(), ['2026-11-20-ctf-bicep', '2026-11-27-ctf-ai-cli']);
  const page = c.reportsContainer.blobs.get('ai-cli-tools/index.html');
  assert.match(page.body.toString(), /AI CLI tools/);
  assert.equal(page.contentType, 'text/html; charset=utf-8');
  assert.equal(page.metadata.title, encodeURIComponent('AI CLI tools – Walrus'));
  // The week ID claims the folder, so a later deploy of another week goes elsewhere.
  assert.equal(page.metadata.weekid, '2026-11-27-ctf-ai-cli');
  assert.match(c.reportsContainer.blobs.get('bicep/index.html').body.toString(), /Bicep/);
});

test('uploads only index.html', async () => {
  const c = setup([['2026-11-27-ctf-ai-cli', 'ai-cli-tools']],
    { 'ai-cli-tools/walkthrough.mp4': 'VIDEO', 'ai-cli-tools/walkthrough-poster.jpg': 'JPG' });
  await run(c);
  assert.deepEqual(c.reportsContainer.uploads, ['ai-cli-tools/index.html']);
  assert.equal(c.reportsContainer.blobs.get('ai-cli-tools/walkthrough.mp4').body.toString(), 'VIDEO', 'video untouched');
  assert.equal(c.dataContainer.uploads.length, 0, 'the stored week is never written');
});

test('keeps the recap player when the video exists', async () => {
  const c = setup([['w1', 'with-video'], ['w2', 'no-video']],
    { 'with-video/walkthrough.mp4': 'VIDEO', 'with-video/walkthrough-poster.jpg': 'JPG', 'no-video/index.html': 'old' });
  await run(c);
  const withVideo = c.reportsContainer.blobs.get('with-video/index.html').body.toString();
  assert.match(withVideo, /<video poster="walkthrough-poster.jpg">/);
  assert.doesNotMatch(c.reportsContainer.blobs.get('no-video/index.html').body.toString(), /<video/);
});

test('skips weeks without dashboardSlug', async () => {
  const c = setup([['w1', 'one'], ['w2', null], ['w3', undefined]]);
  const res = await run(c);
  assert.deepEqual(res.rendered, ['w1']);
  assert.deepEqual(res.skipped.sort(), ['w2']);
  assert.deepEqual(c.reportsContainer.uploads, ['one/index.html']);
});

test('one failed week does not stop the others', async () => {
  const c = setup([['w1', 'one', 'BOOM'], ['w2', 'two', 'Two']]);
  const res = await run(c);
  assert.deepEqual(res.rendered, ['w2']);
  assert.deepEqual(res.failed.map((f) => f.weekId), ['w1']);
  assert.match(res.failed[0].error, /render failed/);
  assert.deepEqual(c.reportsContainer.uploads, ['two/index.html']);
});

test('a week whose consolidated.json is missing fails alone', async () => {
  const c = setup([['w1', 'one'], ['w2', 'two']]);
  c.dataContainer.blobs.delete('weeks/w1/consolidated.json');
  const res = await run(c);
  assert.deepEqual(res.rendered, ['w2']);
  assert.deepEqual(res.failed.map((f) => f.weekId), ['w1']);
});

test('--only re-renders just that week', async () => {
  const c = setup([['w1', 'one'], ['w2', 'two']]);
  const res = await run(c, { only: 'w2' });
  assert.deepEqual(res.rendered, ['w2']);
  assert.deepEqual(c.reportsContainer.uploads, ['two/index.html']);
});

test('when weeks share a dashboard slug, only the most recently processed one is rendered', async () => {
  const c = setup([]);
  const put = (weekId, slug, topic, processedAt) => {
    c.dataContainer.blobs.set(`weeks/${weekId}/week.json`,
      { body: Buffer.from(JSON.stringify({ version: 1, weekId, dashboardSlug: slug, processedAt })) });
    c.dataContainer.blobs.set(`weeks/${weekId}/consolidated.json`, { body: Buffer.from(consolidated(topic)) });
  };
  // an old week re-run later under a slug a newer week already used
  put('2026-05-01-ctf-old', 'shared', 'Old week, re-run last', '2026-12-03T00:00:00Z');
  put('2026-11-27-ctf-new', 'shared', 'New week', '2026-11-30T00:00:00Z');
  const res = await run(c);
  assert.deepEqual(res.rendered, ['2026-05-01-ctf-old']);
  assert.deepEqual(res.skipped, ['2026-11-27-ctf-new']);
  assert.deepEqual(c.reportsContainer.uploads, ['shared/index.html']);
  assert.match(c.reportsContainer.blobs.get('shared/index.html').body.toString(), /re-run last/);
});

test('exitCode is non-zero only when every week failed', () => {
  const { exitCode } = require('../scripts/rerender-dashboards');
  assert.equal(exitCode({ rendered: [], skipped: [], failed: [] }), 0);
  assert.equal(exitCode({ rendered: ['a'], skipped: [], failed: [{ weekId: 'b' }] }), 0);
  assert.equal(exitCode({ rendered: [], skipped: ['s'], failed: [{ weekId: 'b' }] }), 1);
});

test('a reserved slug is never written over a portal route', async () => {
  const c = setup([['w1', 'people'], ['w2', 'two']]);
  const res = await run(c);
  assert.deepEqual(res.rendered, ['w2']);
  assert.deepEqual(res.failed.map((f) => f.weekId), ['w1']);
  assert.ok(!c.reportsContainer.blobs.has('people/index.html'));
});

test('the deploy workflow re-renders after the portal is deployed, and a manual workflow exists', () => {
  const wf = (name) => fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', name), 'utf8');
  const deploy = wf('azure-deploy.yml');
  const at = (s) => deploy.indexOf(s);
  assert.ok(at('node scripts/rerender-dashboards.js') > at('name: Deploy Walrus portal'), 're-render runs after the portal deploy');
  assert.ok(at('node scripts/rerender-dashboards.js') > at('az acr build'), 're-render runs after the job image build');
  assert.ok(at('node scripts/rerender-dashboards.js') > 0);
  const manual = wf('rerender-dashboards.yml');
  assert.match(manual, /workflow_dispatch:/);
  assert.match(manual, /node scripts\/rerender-dashboards\.js --account "\$ACCOUNT"/);
});

test('--only respects a later week that owns the same slug, and an unknown weekId fails', async () => {
  const c = setup([]);
  for (const [weekId, at] of [['w-old', '2026-11-01T00:00:00Z'], ['w-new', '2026-12-01T00:00:00Z']]) {
    c.dataContainer.blobs.set(`weeks/${weekId}/week.json`,
      { body: Buffer.from(JSON.stringify({ dashboardSlug: 'shared', processedAt: at })) });
    c.dataContainer.blobs.set(`weeks/${weekId}/consolidated.json`, { body: Buffer.from(consolidated(weekId)) });
  }
  const res = await run(c, { only: 'w-old' });
  assert.deepEqual(res.rendered, []);
  assert.deepEqual(res.skipped, ['w-old']);
  assert.equal(c.reportsContainer.uploads.length, 0);
  const typo = await run(c, { only: 'w-typo' });
  assert.deepEqual(typo.failed.map((f) => f.weekId), ['w-typo']);
  const { exitCode } = require('../scripts/rerender-dashboards');
  assert.equal(exitCode(typo), 1);
});
