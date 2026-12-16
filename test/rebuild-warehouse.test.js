const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { rebuildWarehouse, defaultRun } = require('../scripts/rebuild-warehouse');

const REPO = path.join(__dirname, '..');
const FIXTURE = path.join(REPO, 'templates', 'fixtures', 'warehouse');

// A stand-in for an Azure ContainerClient over the `data` container, with blob leases.
// Pass the same `shared` object to two fakes to model two job executions on one container.
function fakeContainer(files, shared = { blobs: null, leases: new Map(), events: [] }) {
  const blobs = shared.blobs || (shared.blobs = new Map(Object.entries(files).map(([k, v]) => [k, Buffer.from(v)])));
  const uploads = [];
  const downloads = [];
  const conflict = (code) => Object.assign(new Error(code), { statusCode: 409, code });
  return {
    blobs,
    uploads,
    downloads,
    shared,
    async *listBlobsFlat() {
      for (const name of blobs.keys()) yield { name };
    },
    getBlobClient(name) {
      return {
        getBlobLeaseClient() {
          return {
            async acquireLease() {
              if (!blobs.has(name)) throw Object.assign(new Error('BlobNotFound'), { statusCode: 404 });
              if (shared.leases.get(name)) throw conflict('LeaseAlreadyPresent');
              shared.leases.set(name, true);
              shared.events.push('lock');
            },
            async renewLease() {},
            async releaseLease() {
              shared.leases.set(name, false);
              shared.events.push('unlock');
            },
          };
        },
        async downloadToBuffer() {
          downloads.push(name);
          shared.events.push(`download ${name}`);
          if (!blobs.has(name)) throw Object.assign(new Error('BlobNotFound'), { statusCode: 404 });
          return blobs.get(name);
        },
      };
    },
    getBlockBlobClient(name) {
      return {
        async uploadData(data, opts) {
          if (opts?.conditions?.ifNoneMatch === '*' && blobs.has(name)) throw conflict('BlobAlreadyExists');
          if (name === LOCK) {
            blobs.set(name, Buffer.from(data));
            return;
          }
          shared.events.push(`upload ${name}`);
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
const LOCK = 'walrus.lock';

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

test('a run by hand can raise the enrich cap, and only that one', async () => {
  const { TIMEOUTS } = require('../scripts/rebuild-warehouse');
  for (const [enrichMs, expected] of [[undefined, TIMEOUTS.enrich], [3600000, 3600000]]) {
    const { run } = fakeRun();
    const caps = {};
    await rebuildWarehouse({ container: fakeContainer(fixtureBlobs()), workDir: workDir(), logger: quiet, enrichMs,
      run: (cmd, args, opts) => { caps[path.basename(args[0])] = opts.timeout; return run(cmd, args, opts); },
      repoRoot: repoWith({ enrichScript: true }) });
    assert.equal(caps['enrich-warehouse.py'], expected);
    assert.equal(caps['build-warehouse.py'], TIMEOUTS.build);
  }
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

test('two rebuilds at once run one after the other', async () => {
  const shared = { blobs: null, leases: new Map(), events: [] };
  const a = fakeContainer(fixtureBlobs(), shared);
  const b = fakeContainer(null, shared);
  const repoRoot = repoWith({ enrichScript: false });
  const [ra, rb] = await Promise.all([
    rebuildWarehouse({ container: a, workDir: workDir(), logger: quiet, run: fakeRun().run, repoRoot, lockPollMs: 5 }),
    rebuildWarehouse({ container: b, workDir: workDir(), logger: quiet, run: fakeRun().run, repoRoot, lockPollMs: 5 }),
  ]);
  assert.equal(ra.ok, true);
  assert.equal(rb.ok, true);
  const ev = shared.events;
  // the second run takes the lock only after the first uploaded walrus.db and let go,
  // so it downloads everything the first one wrote
  const firstUnlock = ev.indexOf('unlock');
  assert.ok(ev.indexOf('upload walrus.db') < firstUnlock, ev.join('\n'));
  assert.equal(ev.filter((e) => e === 'lock').length, 2);
  assert.ok(ev.lastIndexOf('lock') > firstUnlock, ev.join('\n'));
  assert.ok(ev.slice(firstUnlock).some((e) => e === 'download roster.json'), 'second run downloads after the first finished');
});

test('gives up when another rebuild keeps the lock', async () => {
  const container = fakeContainer(fixtureBlobs());
  container.blobs.set(LOCK, Buffer.alloc(0));
  container.shared.leases.set(LOCK, true);
  const { run, calls } = fakeRun();
  const result = await rebuildWarehouse({ container, workDir: workDir(), logger: quiet, run,
    repoRoot: repoWith({ enrichScript: false }), lockWaitMs: 30, lockPollMs: 5 });
  assert.equal(result.ok, false);
  assert.match(result.reason, /another rebuild/);
  assert.deepEqual(calls, []);
  assert.deepEqual(container.uploads, []);
});

test('lets go of the lock after a failed build', async () => {
  const container = fakeContainer(fixtureBlobs());
  const { run } = fakeRun({ fail: ['build-warehouse.py'] });
  const result = await rebuildWarehouse({ container, workDir: workDir(), logger: quiet, run, repoRoot: repoWith({ enrichScript: false }) });
  assert.equal(result.ok, false);
  assert.equal(container.shared.leases.get(LOCK), false);
});

test('removes the temp folder it made, and warns about skipped weeks', async () => {
  const tmpRoot = workDir();
  const warnings = [];
  const run = async (cmd, args) => {
    const script = path.basename(args[0]);
    if (script === 'build-warehouse.py') {
      fs.writeFileSync(args[2], 'SQLite format 3\0fake');
      return { code: 0, stdout: '{"weeks": 2, "skipped": ["2026-08-14-ctf-dotnet-aspire"]}\n', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const result = await rebuildWarehouse({ container: fakeContainer(fixtureBlobs()), logger: { ...quiet, warn: (m) => warnings.push(m) },
    run, repoRoot: repoWith({ enrichScript: false }), tmpRoot });
  assert.equal(result.ok, true);
  assert.deepEqual(result.summary.skipped, ['2026-08-14-ctf-dotnet-aspire']);
  assert.ok(warnings.some((w) => w.includes('2026-08-14-ctf-dotnet-aspire')), warnings);
  assert.deepEqual(fs.readdirSync(tmpRoot), []);
});

test('passes the abort signal to every python step', async () => {
  const controller = new AbortController();
  const seen = [];
  const { run } = fakeRun();
  const spy = async (cmd, args, opts) => { seen.push(opts.signal); return run(cmd, args, opts); };
  const result = await rebuildWarehouse({ container: fakeContainer(fixtureBlobs()), workDir: workDir(), logger: quiet,
    run: spy, repoRoot: repoWith({ enrichScript: true }), signal: controller.signal });
  assert.equal(result.ok, true);
  assert.equal(seen.length, 3);
  assert.ok(seen.every((s) => s === controller.signal));
});

test('aborted mid-run: uploads nothing and lets go of the lock', async () => {
  const controller = new AbortController();
  const container = fakeContainer(fixtureBlobs());
  const { run } = fakeRun();
  const aborting = async (cmd, args, opts) => {
    const r = await run(cmd, args, opts);
    if (path.basename(args[0]) === 'build-warehouse.py') controller.abort();
    return r;
  };
  const result = await rebuildWarehouse({ container, workDir: workDir(), logger: quiet, run: aborting,
    repoRoot: repoWith({ enrichScript: true }), signal: controller.signal });
  assert.equal(result.ok, false);
  assert.match(result.reason, /abort/);
  assert.deepEqual(container.uploads, []);
  assert.equal(container.shared.leases.get(LOCK), false);
});

test('an already-aborted signal touches nothing', async () => {
  const container = fakeContainer(fixtureBlobs());
  const { run, calls } = fakeRun();
  const result = await rebuildWarehouse({ container, workDir: workDir(), logger: quiet, run,
    repoRoot: repoWith({ enrichScript: true }), signal: AbortSignal.abort() });
  assert.equal(result.ok, false);
  assert.deepEqual(calls, []);
  assert.deepEqual(container.downloads, []);
  assert.ok(!container.blobs.has(LOCK));
});

test('abort stops the wait for another rebuild', async () => {
  const container = fakeContainer(fixtureBlobs());
  container.blobs.set(LOCK, Buffer.alloc(0));
  container.shared.leases.set(LOCK, true);
  const started = Date.now();
  const result = await rebuildWarehouse({ container, workDir: workDir(), logger: quiet, run: fakeRun().run,
    repoRoot: repoWith({ enrichScript: false }), lockPollMs: 5, signal: AbortSignal.timeout(50) });
  assert.equal(result.ok, false);
  assert.match(result.reason, /abort/);
  assert.ok(Date.now() - started < 2000);
});

test('defaultRun kills the child process on abort', async () => {
  const started = Date.now();
  const r = await defaultRun('python3', ['-c', 'import time; time.sleep(30)'], { signal: AbortSignal.timeout(100) });
  assert.notEqual(r.code, 0);
  assert.ok(Date.now() - started < 5000);
});

test('the lock wait and every step fit inside the job\'s history cap', () => {
  const { TIMEOUTS, LOCK_WAIT_MS } = require('../scripts/rebuild-warehouse');
  const { HISTORY_TIMEOUT_MS } = require('../processor-lib');
  const total = LOCK_WAIT_MS + TIMEOUTS.enrich + TIMEOUTS.roster + TIMEOUTS.build;
  // a minute spare for the downloads and uploads around the steps
  assert.ok(total + 60 * 1000 <= HISTORY_TIMEOUT_MS, `${total / 60000} min of steps vs a ${HISTORY_TIMEOUT_MS / 60000} min cap`);
});

test('a run that loses the lock uploads nothing', async () => {
  const container = fakeContainer(fixtureBlobs());
  const getBlobClient = container.getBlobClient.bind(container);
  container.getBlobClient = (name) => {
    const client = getBlobClient(name);
    if (name !== LOCK) return client;
    return {
      ...client,
      getBlobLeaseClient() {
        const lease = client.getBlobLeaseClient();
        // another job took the lapsed lease: renewing it is refused
        return { ...lease, async renewLease() { throw Object.assign(new Error('LeaseIdMismatch'), { statusCode: 409 }); } };
      },
    };
  };
  const { run } = fakeRun();
  const slow = async (cmd, args, opts) => {
    if (path.basename(args[0]) === 'build-warehouse.py') await new Promise((r) => setTimeout(r, 60));
    return run(cmd, args, opts);
  };
  const result = await rebuildWarehouse({ container, workDir: workDir(), logger: quiet, run: slow,
    repoRoot: repoWith({ enrichScript: true }), renewMs: 10 });
  assert.equal(result.ok, false);
  assert.match(result.reason, /lost walrus\.lock/);
  assert.deepEqual(container.uploads, []);
});

test('the job lets the rebuild make, and then remove, its own work folder', () => {
  // The folder holds every week's names and answers; rebuildWarehouse removes only a folder it made.
  const src = fs.readFileSync(path.join(REPO, 'processor.js'), 'utf8');
  const call = src.slice(src.indexOf('rebuildWarehouse({'), src.indexOf('})', src.indexOf('rebuildWarehouse({')));
  assert.ok(call.length > 0);
  assert.doesNotMatch(call, /^\s*workDir\s*:/m);
});
