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
  'people', 'rules', 'compare', 'insights', 'wrapped', 'me', 'api', 'auth', 'assets', 'healthz',
]);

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

  for (const file of files) {
    const rel = path.relative(dir, file).split(path.sep).join('/');
    const blobName = `${prefix}/${rel}`;
    const contentType = CONTENT_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const title = rel === 'index.html' ? dashboardTitle(file) : '';
    await container.getBlockBlobClient(blobName).uploadFile(file, {
      blobHTTPHeaders: { blobContentType: contentType },
      ...(title ? { metadata: { title } } : {}),
    });
    console.error(`[upload-dashboard] uploaded ${blobName} (${contentType})`);
  }

  // The portal serves the SSW logo publicly at /ssw-logo.png for the result email.
  const host = baseUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const url = `https://${host}/${prefix}/`;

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

module.exports = { RESERVED_SLUGS, reservedSlugError, dashboardTitle, CONTENT_TYPES };

if (require.main === module) {
  main().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
}
