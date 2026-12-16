#!/usr/bin/env node
/**
 * rebuild-warehouse.js — rebuild walrus.db from every stored week and upload it.
 *
 * Steps, in order:
 *   1. Download from the private `data` container: weeks/{weekId}/week.json + consolidated.json,
 *      derived/*.json (the AI label caches) and roster.json. Not analysis/*, not walrus.db.
 *   2. Enrich (best-effort): python3 templates/enrich-warehouse.py DATA_DIR, when that file exists.
 *   3. Roster (best-effort): python3 templates/fetch-roster.py DATA_DIR.
 *   4. Build: python3 templates/build-warehouse.py DATA_DIR OUT_DB. A failure stops here and
 *      uploads nothing, so the portal keeps serving the previous walrus.db.
 *   5. Upload the derived caches and roster.json that steps 2–3 changed, then walrus.db last.
 *
 * The whole run holds a lease on the `walrus.lock` blob, so overlapping job executions (the
 * back-fill) rebuild one after the other instead of overwriting each other's caches and DB.
 *
 * The job calls rebuildWarehouse() after each weekly run; after the back-fill run it by hand:
 *   node scripts/rebuild-warehouse.js --account <storage account> [--no-enrich] [--enrich-minutes N] [--work-dir DIR]
 * --enrich-minutes raises the 6-minute cap on step 2, which is there for the job's time limit.
 *
 * Auth (CLI): DATA_STORAGE_KEY when it is set (the "Rebuild walrus.db" GitHub Action, which reads the
 * key as the deploy identity), else az login / DefaultAzureCredential with Blob Data Contributor on the account.
 * Env: DATA_CONTAINER (default `data`), STORAGE_SUFFIX (default core.windows.net).
 */

const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..');
const MINUTE = 60 * 1000;
// The lock wait and these steps must fit inside the job's history cap (processor-lib.js
// HISTORY_TIMEOUT_MS, 15 min) with time left for the downloads and uploads; a test pins it.
// Normal runs take seconds per step. A run that misses the cap leaves its week stored, and the
// next rebuild (next week's run, or this script by hand) picks it up.
const TIMEOUTS = { enrich: 6 * MINUTE, roster: 2 * MINUTE, build: 3 * MINUTE };
const LOCK_WAIT_MS = 2 * MINUTE;
const LOCK_BLOB = 'walrus.lock';
const LEASE_SECONDS = 60;

// Blobs the build reads. Everything else in `data` (analysis/*, walrus.db) stays put.
const WANTED = [
  /^weeks\/[^/]+\/(week|consolidated)\.json$/,
  /^derived\/[^/]+\.json$/,
  /^roster\.json$/,
];

function wanted(name) {
  if (name.split('/').some((part) => part === '..' || part === '.' || part === '')) return false;
  return WANTED.some((re) => re.test(name));
}

/** Run a command; never rejects. Resolves { code, stdout, stderr }. */
function defaultRun(cmd, args, { cwd, timeout, signal } = {}) {
  return new Promise((resolve) => {
    // `signal` kills the child when the caller's cap is hit
    execFile(cmd, args, { cwd, timeout, signal, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '') || (err && !stdout ? err.message : '') });
    });
  });
}

function dataContainerFor(account, credential) {
  const { BlobServiceClient } = require('@azure/storage-blob');
  const suffix = process.env.STORAGE_SUFFIX || 'core.windows.net';
  return new BlobServiceClient(`https://${account}.blob.${suffix}`, credential)
    .getContainerClient(process.env.DATA_CONTAINER || 'data');
}

const digest = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function cacheFiles(dataDir) {
  const out = {};
  const derived = path.join(dataDir, 'derived');
  if (fs.existsSync(derived)) {
    for (const f of fs.readdirSync(derived)) {
      if (f.endsWith('.json')) out[`derived/${f}`] = digest(path.join(derived, f));
    }
  }
  const roster = path.join(dataDir, 'roster.json');
  if (fs.existsSync(roster)) out['roster.json'] = digest(roster);
  return out;
}

const tail = (s) => String(s || '').trim().split('\n').slice(-5).join(' | ').slice(0, 800);

const sleep = (ms, signal) => new Promise((r) => {
  const t = setTimeout(r, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
});
const ABORTED = { ok: false, reason: 'aborted: the caller stopped the rebuild (time cap); nothing uploaded' };
const isConflict = (err) => err && (err.statusCode === 409 || err.statusCode === 412);

/**
 * Hold a 60-second blob lease on `walrus.lock` (renewed every 20 s) for the whole rebuild, so two
 * job executions (the back-fill posts many weeks at once) never interleave: the second one waits,
 * then downloads everything the first one wrote. A crashed run's lease lapses within a minute.
 * Resolves { held(), release() }, or null when the lock stayed taken for lockWaitMs or `signal` aborted.
 */
async function acquireLock(data, { lockWaitMs, lockPollMs, logger, signal, renewMs = (LEASE_SECONDS * 1000) / 3 }) {
  try {
    await data.getBlockBlobClient(LOCK_BLOB).uploadData(Buffer.alloc(0), { conditions: { ifNoneMatch: '*' } });
  } catch (err) {
    if (!isConflict(err)) throw err; // already there (or leased): fine
  }
  const lease = data.getBlobClient(LOCK_BLOB).getBlobLeaseClient();
  const deadline = Date.now() + lockWaitMs;
  let waited = false;
  for (;;) {
    try {
      await lease.acquireLease(LEASE_SECONDS);
      break;
    } catch (err) {
      if (!isConflict(err)) throw err;
      if (Date.now() >= deadline || signal?.aborted) return null;
      if (!waited) logger.info('[warehouse] another rebuild is running; waiting for it to finish');
      waited = true;
      await sleep(lockPollMs, signal);
      if (signal?.aborted) return null;
    }
  }
  // The lock is lost when a renewal is refused (another job took the lapsed lease) or when no
  // renewal has gone through for a whole lease period. A run that lost it must upload nothing.
  let heldAt = Date.now();
  let refused = false;
  const timer = setInterval(() => {
    lease.renewLease()
      .then(() => { heldAt = Date.now(); })
      .catch((err) => {
        if (isConflict(err)) refused = true;
        logger.warn(`[warehouse] could not renew the rebuild lock: ${err.message}`);
      });
  }, renewMs);
  timer.unref?.();
  return {
    held: () => !refused && Date.now() - heldAt < LEASE_SECONDS * 1000,
    release: async () => {
      clearInterval(timer);
      await lease.releaseLease().catch((err) => logger.warn(`[warehouse] could not release the rebuild lock: ${err.message}`));
    },
  };
}

async function rebuildWarehouse({
  account,
  credential,
  workDir,
  logger = console,
  enrich = true,
  enrichMs = TIMEOUTS.enrich,
  signal, // AbortSignal: aborts the lock wait, kills the python child, and skips every upload
  lockWaitMs = LOCK_WAIT_MS,
  // seams for tests
  container,
  run = defaultRun,
  repoRoot = REPO_ROOT,
  python = process.env.PYTHON || 'python3',
  lockPollMs = 15 * 1000,
  tmpRoot = os.tmpdir(),
  renewMs,
} = {}) {
  if (signal?.aborted) return ABORTED;
  const data = container || dataContainerFor(account, credential);
  const lock = await acquireLock(data, { lockWaitMs, lockPollMs, logger, signal, renewMs });
  if (signal?.aborted) {
    if (lock) await lock.release();
    return ABORTED;
  }
  if (!lock) return { ok: false, reason: `another rebuild held walrus.lock for over ${Math.round(lockWaitMs / 1000)}s` };
  // A folder we made holds every week's names and answers: never leave it behind.
  const work = workDir || fs.mkdtempSync(path.join(tmpRoot, 'walrus-warehouse-'));
  try {
    return await rebuildLocked({ data, work, logger, enrich, enrichMs, run, repoRoot, python, signal, lock });
  } finally {
    await lock.release();
    if (!workDir) fs.rmSync(work, { recursive: true, force: true });
  }
}

async function rebuildLocked({ data, work, logger, enrich, enrichMs, run, repoRoot, python, signal, lock }) {
  const dataDir = path.join(work, 'data');
  const outDb = path.join(work, 'walrus.db');
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dataDir, 'weeks'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'derived'), { recursive: true });
  fs.rmSync(outDb, { force: true });

  // 1. download
  let weekFiles = 0;
  let downloaded = 0;
  for await (const blob of data.listBlobsFlat()) {
    if (signal?.aborted) return ABORTED;
    if (!wanted(blob.name)) continue;
    const dest = path.join(dataDir, ...blob.name.split('/'));
    if (!dest.startsWith(dataDir + path.sep)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, await data.getBlobClient(blob.name).downloadToBuffer());
    downloaded += 1;
    if (blob.name.endsWith('/consolidated.json')) weekFiles += 1;
  }
  logger.info(`[warehouse] downloaded ${downloaded} files (${weekFiles} weeks)`);
  if (weekFiles === 0) return { ok: false, reason: 'no stored weeks in the data container' };
  const before = cacheFiles(dataDir);

  const py = (step, script, args) => run(python, [path.join(repoRoot, 'templates', script), ...args],
    { cwd: repoRoot, timeout: step === 'enrich' ? enrichMs : TIMEOUTS[step], signal });

  // 2. enrich (another workstream's script; optional)
  const enrichScript = path.join(repoRoot, 'templates', 'enrich-warehouse.py');
  if (enrich && fs.existsSync(enrichScript)) {
    const r = await py('enrich', 'enrich-warehouse.py', [dataDir]);
    if (r.code !== 0) logger.warn(`[warehouse] enrich failed (exit ${r.code}); building with the cached labels: ${tail(r.stderr)}`);
  }

  if (signal?.aborted) return ABORTED;

  // 3. roster
  const roster = await py('roster', 'fetch-roster.py', [dataDir]);
  if (roster.code !== 0) logger.warn(`[warehouse] roster fetch failed (exit ${roster.code}); keeping the last roster: ${tail(roster.stderr)}`);

  if (signal?.aborted) return ABORTED;

  // 4. build
  const build = await py('build', 'build-warehouse.py', [dataDir, outDb]);
  if (signal?.aborted) return ABORTED;
  if (build.code !== 0 || !fs.existsSync(outDb)) {
    return { ok: false, reason: `build failed (exit ${build.code}): ${tail(build.stderr)}` };
  }
  let summary = {};
  try {
    summary = JSON.parse(build.stdout.trim().split('\n').pop());
  } catch {
    summary = {};
  }
  if (!summary.weeks) return { ok: false, reason: 'build produced no weeks; not uploading' };
  if (summary.skipped?.length) {
    logger.warn(`[warehouse] ${summary.skipped.length} stored week(s) could not be read and are left out: ${summary.skipped.join(', ')}`);
  }

  // 5. upload changed caches, then the DB last (readers only ever see a complete file).
  // Only while this run still holds the lock: otherwise another rebuild may already have
  // uploaded a newer walrus.db, and this one would overwrite it with older data.
  if (!lock.held()) return { ok: false, reason: 'lost walrus.lock before uploading (another rebuild took it); nothing uploaded' };
  const after = cacheFiles(dataDir);
  for (const [name, hash] of Object.entries(after)) {
    if (before[name] === hash) continue;
    await data.getBlockBlobClient(name).uploadData(fs.readFileSync(path.join(dataDir, ...name.split('/'))),
      { blobHTTPHeaders: { blobContentType: 'application/json' } });
  }
  await data.getBlockBlobClient('walrus.db').uploadData(fs.readFileSync(outDb),
    { blobHTTPHeaders: { blobContentType: 'application/vnd.sqlite3' } });
  logger.info(`[warehouse] uploaded walrus.db (${summary.weeks} weeks, ${summary.people ?? '?'} people)`);
  return { ok: true, summary };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) args[key] = argv[++i];
    else args[key] = true;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.account || args.account === true) {
    console.error('Usage: node scripts/rebuild-warehouse.js --account <storage account> [--no-enrich] [--enrich-minutes N] [--work-dir DIR]');
    process.exit(2);
  }
  const minutes = args['enrich-minutes'] === undefined ? TIMEOUTS.enrich / MINUTE : Number(args['enrich-minutes']);
  if (args['enrich-minutes'] === true || !(minutes > 0)) {
    console.error('--enrich-minutes needs a number of minutes');
    process.exit(2);
  }
  const { DefaultAzureCredential } = require('@azure/identity');
  const { StorageSharedKeyCredential } = require('@azure/storage-blob');
  const result = await rebuildWarehouse({
    account: args.account,
    credential: process.env.DATA_STORAGE_KEY
      ? new StorageSharedKeyCredential(args.account, process.env.DATA_STORAGE_KEY)
      : new DefaultAzureCredential(),
    workDir: typeof args['work-dir'] === 'string' ? args['work-dir'] : undefined,
    enrich: !args['no-enrich'],
    enrichMs: minutes * MINUTE,
  });
  console.log(JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[warehouse] ${err.stack || err}`);
    process.exit(1);
  });
}

module.exports = { rebuildWarehouse, defaultRun, wanted, TIMEOUTS, LOCK_WAIT_MS };
