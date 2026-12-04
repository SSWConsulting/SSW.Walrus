const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { rebuildWarehouse, defaultRun } = require('../scripts/rebuild-warehouse');

const REPO = path.join(__dirname, '..');
const FIXTURE = path.join(REPO, 'templates', 'fixtures', 'warehouse');

// A stand-in for an Azure ContainerClient over the `data` container.
function fakeContainer(files) {
  const blobs = new Map(Object.entries(files).map(([k, v]) => [k, Buffer.from(v)]));
  const uploads = [];
  const downloads = [];
  return {
    blobs,
    uploads,
    downloads,
    async *listBlobsFlat() {
      for (const name of blobs.keys()) yield { name };
    },
    getBlobClient(name) {
      return {
        async downloadToBuffer() {
          downloads.push(name);
          if (!blobs.has(name)) throw Object.assign(new Error('BlobNotFound'), { statusCode: 404 });
          return blobs.get(name);
        },
      };
    },
    getBlockBlobClient(name) {
      return {
        async uploadData(data, opts) {
          uploads.push({ name, contentType: opts?.blobHTTPHeaders?.blobContentType });
          blobs.set(name, Buffer.from(data));
        },
      };
    },
  };
}

function fixtureBlobs() {
  const out = {};
  const walk = (dir, prefix) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, `${prefix}${e.name}/`);
      else out[`${prefix}${e.name}`] = fs.readFileSync(p);
    }
  };
  walk(FIXTURE, '');
  return out;
}

const quiet = { log() {}, info() {}, warn() {}, error() {} };

function workDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-rebuild-'));
}

// Fake python: records each script, writes what the real one would.
function fakeRun({ fail = [] } = {}) {
  const calls = [];
  const run = async (cmd, args) => {
    const script = path.basename(args[0]);
    calls.push(script);
    if (fail.includes(script)) return { code: 1, stdout: '', stderr: `${script} blew up` };
    if (script === 'enrich-warehouse.py') {
      fs.writeFileSync(path.join(args[1], 'derived', 'topic-tags.json'), '{"version":1,"answers":{},"weekTopics":{"x":["New"]}}');
    }
    if (script === 'fetch-roster.py') {
      fs.writeFileSync(path.join(args[1], 'roster.json'), '{"version":1,"fetchedAt":"now","people":{}}');
    }
    if (script === 'build-warehouse.py') {
      fs.writeFileSync(args[2], 'SQLite format 3\0fake');
      return { code: 0, stdout: '{"weeks": 3, "skipped": []}\n', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}

// A repo root whose templates/ may or may not have enrich-warehouse.py (another workstream's file).
function repoWith({ enrichScript }) {
  const root = workDir();
  fs.mkdirSync(path.join(root, 'templates'));
  for (const f of ['fetch-roster.py', 'build-warehouse.py']) fs.writeFileSync(path.join(root, 'templates', f), '');
  if (enrichScript) fs.writeFileSync(path.join(root, 'templates', 'enrich-warehouse.py'), '');
  return root;
}

test('downloads weeks, derived and roster', async () => {
  const blobs = {
    ...fixtureBlobs(),
    'weeks/2026-11-27-ctf-ai-cli-tools/analysis/quantitative.json': '{}',
    'walrus.db': 'old',
    '../escape.json': '{}',
  };
  const container = fakeContainer(blobs);
  const dir = workDir();
  const { run } = fakeRun();
  const result = await rebuildWarehouse({ container, workDir: dir, logger: quiet, run, repoRoot: repoWith({ enrichScript: false }) });
  assert.equal(result.ok, true, result.reason);
  const data = path.join(dir, 'data');
  for (const f of ['weeks/2026-05-02-ctf-ai-cli-tools/week.json', 'weeks/2026-05-02-ctf-ai-cli-tools/consolidated.json',
    'derived/question-groups.json', 'derived/topic-tags.json']) {
    assert.ok(fs.existsSync(path.join(data, f)), f);
  }
  assert.ok(!container.downloads.some((n) => n.includes('/analysis/') || n === 'walrus.db' || n.includes('..')), container.downloads);
  assert.ok(container.downloads.includes('roster.json'));
  assert.ok(!fs.existsSync(path.join(dir, 'escape.json')));
});

test('runs enrich, roster, build in order', async () => {
  const container = fakeContainer(fixtureBlobs());
  const { run, calls } = fakeRun();
  const result = await rebuildWarehouse({ container, workDir: workDir(), logger: quiet, run, repoRoot: repoWith({ enrichScript: true }) });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['enrich-warehouse.py', 'fetch-roster.py', 'build-warehouse.py']);
});

test('skips enrich when the script is absent or enrich is off', async () => {
  for (const [enrichScript, enrich] of [[false, true], [true, false]]) {
    const { run, calls } = fakeRun();
    await rebuildWarehouse({ container: fakeContainer(fixtureBlobs()), workDir: workDir(), logger: quiet, run, enrich,
      repoRoot: repoWith({ enrichScript }) });
    assert.deepEqual(calls, ['fetch-roster.py', 'build-warehouse.py']);
  }
});

test('uploads walrus.db last', async () => {
  const container = fakeContainer(fixtureBlobs());
  const { run } = fakeRun();
  const result = await rebuildWarehouse({ container, workDir: workDir(), logger: quiet, run, repoRoot: repoWith({ enrichScript: true }) });
  assert.equal(result.ok, true);
  const names = container.uploads.map((u) => u.name);
  assert.equal(names.at(-1), 'walrus.db');
  assert.equal(container.uploads.at(-1).contentType, 'application/vnd.sqlite3');
  // the caches the job changed go back too; unchanged ones are not re-uploaded
  assert.ok(names.includes('derived/topic-tags.json'));
  assert.ok(names.includes('roster.json'));
  assert.ok(!names.includes('derived/question-groups.json'));
  assert.ok(!names.some((n) => n.startsWith('weeks/')));
  assert.equal(container.blobs.get('walrus.db').toString(), 'SQLite format 3\0fake');
});

test('enrich failure still builds', async () => {
  const container = fakeContainer(fixtureBlobs());
  const { run, calls } = fakeRun({ fail: ['enrich-warehouse.py', 'fetch-roster.py'] });
  const warnings = [];
  const logger = { ...quiet, warn: (m) => warnings.push(String(m)) };
  const result = await rebuildWarehouse({ container, workDir: workDir(), logger, run, repoRoot: repoWith({ enrichScript: true }) });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['enrich-warehouse.py', 'fetch-roster.py', 'build-warehouse.py']);
  assert.equal(container.uploads.at(-1).name, 'walrus.db');
  assert.ok(warnings.some((w) => w.includes('enrich')));
  assert.ok(warnings.some((w) => w.includes('roster')));
});

test('build failure uploads nothing', async () => {
  const container = fakeContainer(fixtureBlobs());
  const { run } = fakeRun({ fail: ['build-warehouse.py'] });
  const result = await rebuildWarehouse({ container, workDir: workDir(), logger: quiet, run, repoRoot: repoWith({ enrichScript: true }) });
  assert.equal(result.ok, false);
  assert.match(result.reason, /build/);
  assert.deepEqual(container.uploads, []);
});

test('no stored weeks uploads nothing', async () => {
  const container = fakeContainer({ 'roster.json': '{}' });
  const { run, calls } = fakeRun();
  const result = await rebuildWarehouse({ container, workDir: workDir(), logger: quiet, run, repoRoot: repoWith({ enrichScript: true }) });
  assert.equal(result.ok, false);
  assert.match(result.reason, /no stored weeks/);
  assert.deepEqual(calls, []);
  assert.deepEqual(container.uploads, []);
});

test('builds a real walrus.db from the fixture weeks with the python builder', async () => {
  const container = fakeContainer(fixtureBlobs());
  // Real python for the build; the roster step is faked so the test never touches the network.
  const run = async (cmd, args, opts) => (path.basename(args[0]) === 'build-warehouse.py'
    ? defaultRun(cmd, args, opts) : { code: 0, stdout: '', stderr: '' });
  const result = await rebuildWarehouse({ container, workDir: workDir(), logger: quiet, run, enrich: false });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.summary.weeks, 3);
  assert.equal(container.blobs.get('walrus.db').subarray(0, 15).toString(), 'SQLite format 3');
});
