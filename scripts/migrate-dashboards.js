#!/usr/bin/env node
/**
 * migrate-dashboards.js — move the public $web survey dashboards behind the Walrus portal.
 *
 * Three steps, run in order. Each one changes nothing unless its flag is given.
 *
 *   1. Plan (default):  lists every survey folder in $web and what would move.
 *   2. --copy:          copies each folder to the private `reports` container, checks every
 *                       file byte for byte, and writes a manifest of the verified folders.
 *   3. --replace:       for the folders in that manifest only, deletes the public files and
 *                       leaves one {survey}/index.html in $web that redirects to the portal,
 *                       so links in old emails still work after an SSW sign-in.
 *
 * Root files in $web (ssw-logo.png, which old result emails load) are never touched.
 *
 * Usage:
 *   node scripts/migrate-dashboards.js --account sawalrusprodweb --portal-origin https://app-walrus-portal-prod.azurewebsites.net
 *   node scripts/migrate-dashboards.js ... --copy --manifest /path/manifest.json
 *   node scripts/migrate-dashboards.js ... --replace --manifest /path/manifest.json
 *   node scripts/migrate-dashboards.js ... --copy --replace --manifest /path/manifest.json
 *
 * With --copy and --replace together, the replace step uses only the folders that this
 * run's copy step verified.
 *
 * Auth: DASHBOARD_STORAGE_KEY when it is set (the "Migrate old dashboards" GitHub Action,
 * which reads the key as the deploy identity), else az login / DefaultAzureCredential,
 * which needs Storage Blob Data Contributor on the account.
 */

const fs = require('fs');
const crypto = require('crypto');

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

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function readAll(container, name) {
  return container.getBlobClient(name).downloadToBuffer();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Carries no survey data: only the address of the same dashboard on the portal.
function redirectPage(target) {
  const t = escapeHtml(target);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0; url=${t}"><title>Moved to the Walrus portal</title></head>
<body style="font-family:system-ui,sans-serif;max-width:560px;margin:80px auto;padding:0 24px;color:#333">
<h1>This dashboard has moved</h1>
<p>Walrus dashboards now need an SSW sign-in.</p>
<p><a href="${t}" style="color:#cd4242">Open it on the Walrus portal</a></p>
</body></html>
`;
}

function titleMetadata(buf) {
  const match = /<title>([^<]*)<\/title>/i.exec(buf.toString('utf8'));
  const title = match ? match[1].replace(/\s+/g, ' ').trim() : '';
  return title ? { title: encodeURIComponent(title).slice(0, 1024) } : {};
}

async function listFolders(web) {
  const folders = new Map();
  for await (const blob of web.listBlobsFlat()) {
    const slash = blob.name.indexOf('/');
    if (slash < 1) continue;
    const slug = blob.name.slice(0, slash);
    if (!folders.has(slug)) folders.set(slug, []);
    folders.get(slug).push({ name: blob.name, size: blob.properties.contentLength, type: blob.properties.contentType });
  }
  return folders;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.account || !args['portal-origin']) {
    console.error('Usage: node scripts/migrate-dashboards.js --account <storage> --portal-origin https://<portal> [--copy|--replace] [--manifest <file>]');
    process.exit(1);
  }
  const origin = new URL(args['portal-origin']);
  if (origin.protocol !== 'https:' || origin.pathname !== '/') throw new Error('--portal-origin must be an HTTPS origin');
  if ((args.copy || args.replace) && !args.manifest) throw new Error('--copy and --replace need --manifest <file>');

  const { BlobServiceClient, StorageSharedKeyCredential } = require('@azure/storage-blob');
  const { DefaultAzureCredential } = require('@azure/identity');
  const credential = process.env.DASHBOARD_STORAGE_KEY
    ? new StorageSharedKeyCredential(args.account, process.env.DASHBOARD_STORAGE_KEY)
    : new DefaultAzureCredential();
  const service = new BlobServiceClient(`https://${args.account}.blob.core.windows.net`, credential);
  const web = service.getContainerClient('$web');
  const reports = service.getContainerClient(args.container || 'reports');

  const replace = async () => {
    const manifest = JSON.parse(fs.readFileSync(args.manifest, 'utf8'));
    if (manifest.account !== args.account) throw new Error(`Manifest is for ${manifest.account}, not ${args.account}`);
    const current = await listFolders(web);
    for (const entry of manifest.verified) {
      // Recheck against the private copy right before deleting: never remove the only copy.
      for (const file of entry.files) {
        const copy = await readAll(reports, file.name);
        if (sha256(copy) !== file.sha256) throw new Error(`Private copy of ${file.name} changed since --copy; run --copy again`);
      }
      for (const file of current.get(entry.slug) || []) {
        await web.getBlobClient(file.name).deleteIfExists();
      }
      const target = `${origin.origin}/${encodeURIComponent(entry.slug)}/`;
      const body = redirectPage(target);
      await web.getBlockBlobClient(`${entry.slug}/index.html`).upload(body, Buffer.byteLength(body), {
        blobHTTPHeaders: { blobContentType: 'text/html; charset=utf-8', blobCacheControl: 'no-cache' },
      });
      console.log(`replaced ${entry.slug}/ -> ${target}`);
    }
  };
  if (args.replace && !args.copy) return replace();

  const folders = await listFolders(web);
  const verified = [];
  for (const [slug, files] of folders) {
    const index = files.find((f) => f.name === `${slug}/index.html`);
    const isStub = index && index.size < 2048
      && (await readAll(web, index.name)).toString('utf8').includes('This dashboard has moved');
    if (isStub) {
      console.log(`skip   ${slug}/ (already a redirect page)`);
      continue;
    }
    console.log(`${args.copy ? 'copy  ' : 'plan  '} ${slug}/ (${files.length} files)`);
    if (!args.copy) continue;
    const checked = [];
    for (const file of files) {
      const buf = await readAll(web, file.name);
      await reports.getBlockBlobClient(file.name).uploadData(buf, {
        blobHTTPHeaders: { blobContentType: file.type || 'application/octet-stream' },
        metadata: file.name === `${slug}/index.html` ? titleMetadata(buf) : {},
      });
      const copy = await readAll(reports, file.name);
      if (sha256(copy) !== sha256(buf)) throw new Error(`Copy of ${file.name} does not match the source`);
      checked.push({ name: file.name, sha256: sha256(buf) });
    }
    verified.push({ slug, files: checked });
  }
  if (args.copy) {
    fs.writeFileSync(args.manifest, JSON.stringify({ account: args.account, created: new Date().toISOString(), verified }, null, 2));
    console.log(`verified ${verified.length} folder(s); manifest: ${args.manifest}`);
    if (args.replace) await replace();
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
