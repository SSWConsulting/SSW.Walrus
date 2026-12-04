#!/usr/bin/env node
/**
 * rerender-dashboards.js — re-render every stored week's dashboard with the current renderer.
 *
 * Each week's consolidated.json (data/weeks/{weekId}/) is the source of truth for its
 * dashboard. This script runs templates/build-dashboard.py over it again and uploads the new
 * index.html to reports/{dashboardSlug}/, so a template change reaches every past dashboard.
 * It is code only (no AI) and takes milliseconds per week.
 *
 *   - Only index.html is uploaded. The recap video and its poster are never touched; when
 *     they exist in reports/{slug}/, zero-byte placeholders of the same names are put next to
 *     the temporary index.html so the renderer still embeds the player.
 *   - A week without a dashboardSlug in its week.json is skipped.
 *   - A week that fails is logged and skipped. The run exits non-zero only when every week
 *     it tried failed.
 *
 * Runs after every deploy (.github/workflows/azure-deploy.yml) and on demand
 * (.github/workflows/rerender-dashboards.yml).
 *
 * Usage:
 *   node scripts/rerender-dashboards.js --account <dashboard storage account> [--only <weekId>]
 *
 * Auth: DASHBOARD_STORAGE_KEY when it is set (the GitHub Actions, which read the key as the
 * deploy identity), else az login / DefaultAzureCredential, which needs Storage Blob Data
 * Contributor on the account.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { dashboardTitle, reservedSlugError, CONTENT_TYPES } = require('../upload-dashboard');

const ROOT = path.join(__dirname, '..');
const RECAP_FILES = ['walkthrough.mp4', 'walkthrough-poster.jpg'];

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

// The real renderer: build-dashboard.py, exactly as /process-survey runs it.
function pythonRenderer({ consolidatedPath, outPath }) {
  return new Promise((resolve, reject) => {
    const proc = spawn('python3', [
      path.join(ROOT, 'templates', 'build-dashboard.py'),
      consolidatedPath,
      path.join(ROOT, 'templates', 'survey-dashboard.html'),
      outPath,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0
      ? resolve()
      : reject(new Error(`build-dashboard.py exited ${code}: ${stderr.trim().slice(-400)}`))));
  });
}

// weekIds that have a week.json, i.e. were stored completely (it is written last).
async function storedWeeks(dataContainer) {
  const ids = [];
  for await (const blob of dataContainer.listBlobsFlat({ prefix: 'weeks/' })) {
    const m = /^weeks\/([^/]+)\/week\.json$/.exec(blob.name);
    if (m) ids.push(m[1]);
  }
  return ids.sort();
}

async function readJson(container, name) {
  return JSON.parse((await container.getBlobClient(name).downloadToBuffer()).toString('utf8'));
}

async function rerenderWeek({ weekId, slug, dataContainer, reportsContainer, renderer, workDir }) {
  const reserved = reservedSlugError(slug);
  if (reserved) throw new Error(reserved);
  const dir = fs.mkdtempSync(path.join(workDir, `${weekId}-`));
  const consolidatedPath = path.join(dir, 'consolidated.json');
  const dashboardDir = path.join(dir, 'dashboard');
  const outPath = path.join(dashboardDir, 'index.html');
  fs.mkdirSync(dashboardDir);
  fs.writeFileSync(consolidatedPath,
    await dataContainer.getBlobClient(`weeks/${weekId}/consolidated.json`).downloadToBuffer());
  for (const name of RECAP_FILES) {
    if (await reportsContainer.getBlobClient(`${slug}/${name}`).exists()) {
      fs.writeFileSync(path.join(dashboardDir, name), '');
    }
  }
  await renderer({ consolidatedPath, outPath });
  if (!fs.existsSync(outPath)) throw new Error('the renderer wrote no index.html');
  const title = dashboardTitle(outPath);
  await reportsContainer.getBlockBlobClient(`${slug}/index.html`).uploadFile(outPath, {
    blobHTTPHeaders: { blobContentType: CONTENT_TYPES['.html'] },
    ...(title ? { metadata: { title } } : {}),
  });
}

async function rerenderDashboards({
  dataContainer, reportsContainer, renderer = pythonRenderer, logger = console, only = null,
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-rerender-')),
}) {
  const result = { rendered: [], skipped: [], failed: [] };
  const weeks = (await storedWeeks(dataContainer)).filter((id) => !only || id === only);
  if (only && weeks.length === 0) logger.warn(`[rerender] no stored week ${only}`);
  for (const weekId of weeks) {
    try {
      const manifest = await readJson(dataContainer, `weeks/${weekId}/week.json`);
      const slug = manifest.dashboardSlug;
      if (!slug) {
        result.skipped.push(weekId);
        logger.log(`[rerender] ${weekId}: no dashboardSlug — skipped`);
        continue;
      }
      await rerenderWeek({ weekId, slug, dataContainer, reportsContainer, renderer, workDir });
      result.rendered.push(weekId);
      logger.log(`[rerender] ${weekId} -> ${slug}/index.html`);
    } catch (err) {
      result.failed.push({ weekId, error: err.message });
      logger.error(`[rerender] ${weekId} failed: ${err.message}`);
    }
  }
  logger.log(`[rerender] ${result.rendered.length} re-rendered, ${result.skipped.length} skipped, `
    + `${result.failed.length} failed`);
  return result;
}

// Non-zero only when every week that was tried failed.
function exitCode({ rendered, failed }) {
  return failed.length > 0 && rendered.length === 0 ? 1 : 0;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.account || args.account === true) {
    console.error('Usage: node scripts/rerender-dashboards.js --account <storage> [--only <weekId>]');
    process.exit(1);
  }
  const { BlobServiceClient, StorageSharedKeyCredential } = require('@azure/storage-blob');
  const { DefaultAzureCredential } = require('@azure/identity');
  const credential = process.env.DASHBOARD_STORAGE_KEY
    ? new StorageSharedKeyCredential(args.account, process.env.DASHBOARD_STORAGE_KEY)
    : new DefaultAzureCredential();
  const service = new BlobServiceClient(
    `https://${args.account}.blob.${process.env.STORAGE_SUFFIX || 'core.windows.net'}`, credential);
  const reports = process.env.DASHBOARD_CONTAINER || 'reports';
  if (reports === '$web') throw new Error('DASHBOARD_CONTAINER must be the private portal container, not $web');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-rerender-'));
  try {
    const result = await rerenderDashboards({
      dataContainer: service.getContainerClient(process.env.DATA_CONTAINER || 'data'),
      reportsContainer: service.getContainerClient(reports),
      only: typeof args.only === 'string' ? args.only : null,
      workDir,
    });
    process.exitCode = exitCode(result);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

module.exports = { rerenderDashboards, pythonRenderer, storedWeeks, exitCode };

if (require.main === module) {
  main().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
}
