#!/usr/bin/env node

/**
 * upload-dashboard.js — Deploy a survey dashboard to the public web
 *
 * Default: surge.sh — zero Azure dependency, works anywhere node runs.
 * One-time setup: `npx surge login` (or set SURGE_LOGIN + SURGE_TOKEN).
 * Each survey gets its own domain: https://ssw-walrus-<survey>.surge.sh
 *
 * When DASHBOARD_STORAGE_ACCOUNT is set (the Container App Job pipeline), the
 * dashboard goes to a PRIVATE Blob container instead, and the URL printed is the
 * Walrus portal (portal/), which signs SSW staff in before it serves the files.
 * Prints the DEPLOYED_URL line that processor.js / the skills parse either way.
 *
 * Usage:
 *   node upload-dashboard.js --survey <name> --dir <dashboard-dir>
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

// Top-level portal routes. A dashboard deployed under one of these would be
// shadowed by the portal page (or shadow it), so the deploy refuses them.
const RESERVED_SLUGS = Object.freeze([
  'people', 'rules', 'compare', 'insights', 'wrapped', 'api', 'auth', 'assets', 'healthz',
]);

// Blob metadata on {slug}/index.html that names the week the dashboard shows. A deploy may
// write to a folder only when the folder is empty or holds the same week, so a past week that
// is run again later never replaces a newer week's dashboard on the same topic.
const WEEK_METADATA = 'weekid';

// The folders a week may use, in order: the topic slug, the slug with the week's date, then
// the week ID itself. (Two exports whose names differ only in emoji, punctuation or extension
// share a week ID: the back-fill manifest looks for those.)
function slugCandidates(prefix, weekId) {
  if (!weekId) return [prefix];
  const out = [prefix];
  const date = /\d{4}-\d{2}-\d{2}/.exec(weekId);
  if (date && !prefix.endsWith(date[0])) out.push(`${prefix}-${date[0]}`);
  out.push(weekId.replace(/[^a-z0-9-]/gi, '-').toLowerCase());
  return [...new Set(out)];
}

// The first candidate that is free or already this week's. `ownerOf(slug)` resolves the
// week ID in the folder's metadata, '' for a dashboard with no week ID, or null for none.
async function chooseSlug(prefix, weekId, ownerOf) {
  for (const slug of slugCandidates(prefix, weekId)) {
    if (reservedSlugError(slug)) continue;
    const owner = await ownerOf(slug);
    if (owner === null || owner === weekId) return { slug, claim: owner === null };
  }
  throw new Error(`Every dashboard folder for ${weekId} (${slugCandidates(prefix, weekId).join(', ')}) holds another week`);
}

function reservedSlugError(prefix) {
  return RESERVED_SLUGS.includes(prefix)
    ? `Survey slug "${prefix}" is reserved for a Walrus portal page (${RESERVED_SLUGS.join(', ')}) — pick another --survey name`
    : null;
}

// Defensive: never publish a stray slide deck to the public web.
const SKIP_EXTENSIONS = new Set(['.pptx']);

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full));
    } else if (!SKIP_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const survey = args.survey;
  const dir = args.dir;

  if (!survey || !dir) {
    console.error('Usage: node upload-dashboard.js --survey <name> --dir <dashboard-dir>');
    process.exit(1);
  }
  if (!fs.existsSync(dir)) {
    throw new Error(`Dashboard directory not found: ${dir}`);
  }

  const prefix = survey.replace(/[^a-zA-Z0-9-]/g, '-').toLowerCase();
  const reserved = reservedSlugError(prefix);
  if (reserved) throw new Error(reserved);

  if (process.env.DASHBOARD_STORAGE_ACCOUNT) {
    await deployAzure(prefix, dir);
  } else {
    deploySurge(prefix, dir);
  }
}

function surgeAuthenticated() {
  if (process.env.SURGE_LOGIN && process.env.SURGE_TOKEN) return true;
  const netrc = path.join(os.homedir(), '.netrc');
  return fs.existsSync(netrc) && fs.readFileSync(netrc, 'utf8').includes('surge');
}

function deploySurge(prefix, dir) {
  if (!surgeAuthenticated()) {
    throw new Error(
      'surge is not authenticated — run `npx surge login` once (free account), or set SURGE_LOGIN + SURGE_TOKEN'
    );
  }

  // Stage to a temp dir: the publishable files + the SSW logo at the root
  // (the result email references /ssw-logo.png by absolute URL — Outlook
  // strips data URIs). .pptx never ships (defensive, see SKIP_EXTENSIONS).
  const files = walk(dir);
  if (files.length === 0) {
    throw new Error(`No publishable files found in ${dir}`);
  }

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-deploy-'));
  for (const file of files) {
    const rel = path.relative(dir, file);
    const dest = path.join(staging, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(file, dest);
  }
  const logoSrc = path.join(__dirname, 'templates', 'assets', 'ssw-logo.png');
  if (fs.existsSync(logoSrc)) {
    fs.copyFileSync(logoSrc, path.join(staging, 'ssw-logo.png'));
  }

  const domain = `ssw-walrus-${prefix}.surge.sh`;
  const res = spawnSync('npx', ['--yes', 'surge', staging, domain], {
    stdio: ['ignore', 'inherit', 'inherit'],
    timeout: 10 * 60 * 1000,
  });
  fs.rmSync(staging, { recursive: true, force: true });
  if (res.status !== 0) {
    throw new Error(`surge deploy failed (exit ${res.status ?? 'timeout'})`);
  }

  // The line processor.js / the skills grep for. Own line, no decoration.
  console.log(`DEPLOYED_URL=https://${domain}/`);
}

// The portal lists surveys by this metadata, so it never has to read a dashboard body.
// Blob metadata must be ASCII, so the title is URI-encoded.
function dashboardTitle(file) {
  const match = /<title>([^<]*)<\/title>/i.exec(fs.readFileSync(file, 'utf8'));
  const title = match ? match[1].replace(/\s+/g, ' ').trim() : '';
  return title ? encodeURIComponent(title).slice(0, 1024) : '';
}

const isTaken = (err) => err && (err.statusCode === 409 || err.statusCode === 412);

// The survey date at the end of a dashboard's title, "… (DD/MM/YYYY)", as YYYY-MM-DD. Every
// version of the template has it, and the title is blob metadata, so no page has to be read.
function titleDate(metadata) {
  let title = '';
  try { title = decodeURIComponent((metadata && metadata.title) || ''); } catch { /* cut mid-character */ }
  const m = /\((\d{2})\/(\d{2})\/(\d{4})\)\s*$/.exec(title);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
}

// The metadata on {slug}/index.html, or null when there is no dashboard.
async function indexMetadata(container, slug) {
  try {
    return (await container.getBlobClient(`${slug}/index.html`).getProperties()).metadata || {};
  } catch (err) {
    if (err.statusCode === 404) return null;
    throw err;
  }
}

// The week ID stored on {slug}/index.html: null when there is no dashboard, '' when it has none.
// A dashboard from before week IDs is `weekId`'s own when its title has that week's date, so a
// re-run replaces it and the link that was emailed keeps working.
async function folderOwner(container, slug, weekId) {
  const metadata = await indexMetadata(container, slug);
  if (!metadata) return null;
  const owner = metadata[WEEK_METADATA] || '';
  const date = /\d{4}-\d{2}-\d{2}/.exec(weekId);
  return !owner && date && titleDate(metadata) === date[0] ? weekId : owner;
}

// A hand deploy has no week ID, so it goes by the date in its page title: to {slug} when that is free
// or shows the same date, else to {slug}-{date}. It never replaces a dashboard it can't match.
async function deployByHand(container, prefix, file, title, headers) {
  const date = titleDate({ title });
  const slugs = date && !prefix.endsWith(date) ? [prefix, `${prefix}-${date}`] : [prefix];
  for (const slug of slugs) {
    const current = await indexMetadata(container, slug);
    const owner = (current && current[WEEK_METADATA]) || '';
    const ownerDate = (/\d{4}-\d{2}-\d{2}/.exec(owner) || [''])[0];
    const sameWeek = date && (ownerDate === date || titleDate(current) === date);
    if (current && !sameWeek) continue;
    await container.getBlockBlobClient(`${slug}/index.html`).uploadFile(file, {
      ...headers,
      metadata: { ...(title ? { title } : {}), ...(owner ? { [WEEK_METADATA]: owner } : {}) },
      ...(current ? {} : { conditions: { ifNoneMatch: '*' } }),
    });
    console.error(`[upload-dashboard] uploaded ${slug}/index.html`);
    return slug;
  }
  throw new Error(`${slugs.join('/ and ')}/ already held by another week's dashboard`
    + `${date ? '' : ", or one this page can't be matched to (its title has no date)"}`
    + ' — set WALRUS_WEEK_ID to the week ID of this survey, or use another --survey name');
}

// The folder whose index.html already carries this week ID, or null. The skill picks the topic
// slug again on each run and can pick another one, so a re-run must find the week's folder
// by its week ID: else the emailed link breaks and the old folder stays on the portal as a
// second copy of the week.
async function weekFolder(container, weekId) {
  for await (const blob of container.listBlobsFlat({ includeMetadata: true })) {
    const m = /^([^/]+)\/index\.html$/.exec(blob.name);
    if (m && blob.metadata && blob.metadata[WEEK_METADATA] === weekId) return m[1];
  }
  return null;
}

// Upload index.html first, as the claim on the folder, and return the folder used. A free
// folder is claimed only if it is still empty at upload time, so two runs never share one.
async function deployIndex(container, prefix, weekId, file) {
  const title = dashboardTitle(file);
  const headers = { blobHTTPHeaders: { blobContentType: CONTENT_TYPES['.html'] } };
  if (!weekId) return deployByHand(container, prefix, file, title, headers);
  const metadata = { ...(title ? { title } : {}), [WEEK_METADATA]: weekId };
  const own = await weekFolder(container, weekId);
  if (own) {
    await container.getBlockBlobClient(`${own}/index.html`).uploadFile(file, { ...headers, metadata });
    console.error(`[upload-dashboard] uploaded ${own}/index.html (week ${weekId}, its existing folder)`);
    return own;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const { slug, claim } = await chooseSlug(prefix, weekId, (s) => folderOwner(container, s, weekId));
    try {
      await container.getBlockBlobClient(`${slug}/index.html`).uploadFile(file, {
        ...headers, metadata, ...(claim ? { conditions: { ifNoneMatch: '*' } } : {}),
      });
      console.error(`[upload-dashboard] uploaded ${slug}/index.html (week ${weekId})`);
      return slug;
    } catch (err) {
      if (!claim || !isTaken(err)) throw err;
      console.error(`[upload-dashboard] ${slug}/ was claimed by another run — choosing again`);
    }
  }
  throw new Error(`Could not claim a dashboard folder for ${weekId}`);
}

async function deployAzure(prefix, dir) {
  const { BlobServiceClient } = require('@azure/storage-blob');
  const { DefaultAzureCredential } = require('@azure/identity');
  const account = process.env.DASHBOARD_STORAGE_ACCOUNT;
  const baseUrl = process.env.DASHBOARD_BASE_URL;
  const containerName = process.env.DASHBOARD_CONTAINER || 'reports';
  if (containerName === '$web') {
    throw new Error('DASHBOARD_CONTAINER must be the private portal container, not the public $web');
  }
  if (!baseUrl) {
    throw new Error('DASHBOARD_BASE_URL (the Walrus portal host) is required for Azure deploys');
  }

  const credential = new DefaultAzureCredential({
    managedIdentityClientId: process.env.AZURE_CLIENT_ID,
  });
  const blobService = new BlobServiceClient(
    `https://${account}.blob.${process.env.STORAGE_SUFFIX || 'core.windows.net'}`,
    credential
  );
  const container = blobService.getContainerClient(containerName);

  const files = walk(dir);
  if (files.length === 0) {
    throw new Error(`No publishable files found in ${dir}`);
  }
  const index = files.find((f) => path.relative(dir, f) === 'index.html');
  if (!index) throw new Error(`No index.html in ${dir}`);

  // WALRUS_WEEK_ID is set by processor.js. A hand deploy has none.
  const weekId = process.env.WALRUS_WEEK_ID || '';
  const slug = await deployIndex(container, prefix, weekId, index);
  if (slug !== prefix) {
    console.error(`[upload-dashboard] deploying ${weekId || 'this week'} to ${slug}/, not ${prefix}/`);
  }

  for (const file of files) {
    if (file === index) continue;
    const rel = path.relative(dir, file).split(path.sep).join('/');
    const blobName = `${slug}/${rel}`;
    const contentType = CONTENT_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    await container.getBlockBlobClient(blobName).uploadFile(file, {
      blobHTTPHeaders: { blobContentType: contentType },
    });
    console.error(`[upload-dashboard] uploaded ${blobName} (${contentType})`);
  }

  // The portal serves the SSW logo publicly at /ssw-logo.png for the result email.
  const host = baseUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const url = `https://${host}/${slug}/`;

  // The line processor.js greps for. Must be on its own line, no decoration.
  console.log(`DEPLOYED_URL=${url}`);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--') && i + 1 < argv.length) {
      args[argv[i].slice(2)] = argv[i + 1];
      i++;
    }
  }
  return args;
}

module.exports = {
  RESERVED_SLUGS, reservedSlugError, dashboardTitle, CONTENT_TYPES,
  WEEK_METADATA, slugCandidates, chooseSlug, deployIndex,
};

if (require.main === module) {
  main().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
}
