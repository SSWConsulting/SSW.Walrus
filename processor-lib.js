/**
 * processor-lib.js — pure helpers for processor.js (no Azure clients, no env
 * side effects) so the email, recap switch and result payload can be tested.
 */

const fs = require('fs');
const path = require('path');

// Pull the headline facts from the deployed digest for the result email.
function loadConsolidatedMeta(slug, root = process.cwd()) {
  const base = path.join(root, 'surveys', slug);
  if (!fs.existsSync(base)) return {};
  for (const dateDir of fs.readdirSync(base)) {
    const f = path.join(base, dateDir, 'analysis', 'consolidated.json');
    if (!fs.existsSync(f)) continue;
    try {
      const c = JSON.parse(fs.readFileSync(f, 'utf8'));
      const m = c.metadata || {};
      const exec = c.executiveSummary || {};
      const bullets = Array.isArray(exec.bullets) ? exec.bullets.slice(0, 3) : [];
      return {
        topic: m.topic || m.surveyName || slug,
        responseCount: m.responseCount || null,
        grade: c.overallGrade || null,
        verdict: String(exec.overallVerdict || '').replace(/\s+/g, ' ').trim(),
        video: (m.videoWatched || {}).title || null,
        bullets,
      };
    } catch {
      return {};
    }
  }
  return {};
}

// Compose the result email body (plain `message` + styled `emailHtml`) so the
// Logic App just sends one field — no workflow-side logic.
// The HTML layout lives in templates/email.html (standard SSW format); we only
// fill placeholders here so the design is editable without touching code.
function buildEmail(surveyName, dashboardUrl, meta, { recapIncluded = false } = {}) {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const topic = meta.topic || surveyName;
  // Meta line: response count only. (No A-F grade — that lives on the dashboard's verdict.)
  const metaLine = meta.responseCount ? `${meta.responseCount} responses` : '';
  // The SSW logo is published at the web root by upload-dashboard.js; reference it
  // by absolute URL (email clients strip data URIs). Derived from the deploy origin.
  let logoUrl = null;
  try { if (dashboardUrl) logoUrl = new URL(dashboardUrl).origin + '/ssw-logo.png'; } catch { /* leave null */ }

  const message = [
    `${topic} — Digesting the Fat`,
    metaLine ? `${metaLine}.` : null,
    meta.verdict || null,
    recapIncluded ? `View the full report (3-min recap inside):` : `View the full report:`,
    dashboardUrl,
    `— SSW · Chewing the Fat`,
  ].filter(Boolean).join('\n\n');

  const logoBlock = logoUrl
    ? `<img src="${esc(logoUrl)}" alt="SSW" width="120" style="display:block;height:auto;border:0;outline:none;text-decoration:none" />`
    : `<span style="font-size:20px;font-weight:800;color:#333333;letter-spacing:1px">SSW</span>`;
  const verdictBlock = meta.verdict
    ? `<tr><td style="padding:0 0 20px;font-size:15px;line-height:1.5;color:#333333">${esc(meta.verdict)}</td></tr>`
    : '';

  // Strip the leading doc comment FIRST — it lists the same {{PLACEHOLDER}} names,
  // and a naive first-match .replace() would fill those instead of the real ones.
  const tpl = fs.readFileSync(path.join(__dirname, 'templates', 'email.html'), 'utf8')
    .replace(/^\s*<!--[\s\S]*?-->\s*/, '');
  const emailHtml = tpl
    .replace('{{LOGO_BLOCK}}', logoBlock)
    .replace('{{TOPIC}}', esc(topic))
    .replace('{{META}}', esc(metaLine))
    .replace('{{VERDICT_BLOCK}}', verdictBlock)
    .replace(/\{\{DASHBOARD_URL\}\}/g, esc(dashboardUrl || '#'))
    .replace('{{BUTTON_LABEL}}', 'View the full report')
    .replace('{{FOOTER}}', 'SSW &middot; Chewing the Fat');

  return { message, emailHtml };
}

// The recap video is parked until SSW has an ElevenLabs key: it needs both the
// explicit switch (Bicep `recapEnabled`) and the key loaded from Key Vault.
function shouldRecordRecap(env) {
  return env.WALRUS_RECAP_ENABLED === 'true' && Boolean(env.ELEVENLABS_API_KEY);
}

// The result the Logic App reads back from survey-results/{RESULT_BLOB}.
function buildResultPayload({ notificationType, surveyName, fileName, dashboardUrl, meta = {}, email = {}, error, historyWarning }) {
  return {
    notificationType,
    surveyName,
    fileName,
    dashboardUrl: dashboardUrl || null,
    topic: meta.topic || surveyName,
    responseCount: meta.responseCount || null,
    grade: meta.grade || null,
    message: email.message || null,
    emailHtml: email.emailHtml || null,
    error: error || null,
    // set when the week could not be stored or the cross-survey DB not rebuilt;
    // the dashboard and email are unaffected
    historyWarning: historyWarning || null,
  };
}

// Claude Code reads CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY. Without either, every
// phase fails within seconds, so the run should stop and say why instead of trying.
function claudeLoginError(env, secretError) {
  if (env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY) return null;
  const why = secretError ? `: ${secretError}` : ' (the secret is empty)';
  return `Claude Code has no login. Could not read Key Vault secret "anthropic-oauth-token"${why}`;
}

// The alert email shows this, so it names each phase's own failure.
function noDashboardError(phaseErrors) {
  const parts = phaseErrors
    .filter((p) => p.error)
    .map((p) => `${p.phase}: ${String(p.error).replace(/\s+/g, ' ').trim().slice(0, 600)}`);
  const detail = parts.length ? parts.join(' | ') : 'Claude finished without printing a DEPLOYED_URL line';
  return `No dashboard was deployed. ${detail}`;
}

// One log line with what a Claude Code phase used, from its stream-json `result` event.
// `modelUsage` counts the subagents too. `total_cost_usd` is the API-price equivalent:
// a subscription token is not billed per token, but the number still sizes the run.
function formatRunUsage(evt) {
  const models = evt.modelUsage || {};
  const sum = (k) => Object.values(models).reduce((n, m) => n + (m[k] || 0), 0);
  const tok = (n) => `${(n / 1e6).toFixed(2)}M`;
  const parts = [];
  if (typeof evt.total_cost_usd === 'number') parts.push(`$${evt.total_cost_usd.toFixed(2)} at API prices`);
  if (Object.keys(models).length) {
    parts.push(`input ${tok(sum('inputTokens'))}`, `output ${tok(sum('outputTokens'))}`,
      `cache write ${tok(sum('cacheCreationInputTokens'))}`, `cache read ${tok(sum('cacheReadInputTokens'))}`,
      `models ${Object.keys(models).join(', ')}`);
  }
  return parts.join(' | ');
}

const RESULTS_CONTAINER = 'survey-results';

// Upload the run's result JSON; `containerClient` is the survey-results ContainerClient.
async function writeResult(containerClient, blobName, payload) {
  const body = JSON.stringify(payload);
  await containerClient.getBlockBlobClient(blobName).upload(body, Buffer.byteLength(body), {
    blobHTTPHeaders: { blobContentType: 'application/json' },
  });
}

// Lowercase, ASCII letters/digits and single dashes only — survey names reach a
// shell prompt and the /process-survey argument list, where spaces, & and # break.
function safeSlug(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// Local file name for the downloaded export: safe slug + lowercase extension, so
// /process-survey sees one path and build-consolidated's *.xlsx glob matches.
function localSurveyFile(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  return `${safeSlug(path.basename(fileName, path.extname(fileName)))}${ext}`;
}

function extractDeployedUrl(output) {
  const m = output.match(/^DEPLOYED_URL=(.+)$/m);
  return m ? m[1].trim() : null;
}

// ---------------------------------------------------------------------------
// Cross-survey history: keep each week's structured data and rebuild walrus.db
// ---------------------------------------------------------------------------
// Blob layout (dashboard storage account):
//   raw/{weekId}{.csv|.xlsx}                    the export as received (holds emails, job only)
//   data/weeks/{weekId}/week.json               manifest
//   data/weeks/{weekId}/consolidated.json       as built by build-consolidated.py
//   data/weeks/{weekId}/analysis/{name}.json    agent outputs + context.json
// weekId is the Logic App's date-prefixed file-name slug, so a re-run of the
// same week overwrites the same paths and is never counted twice.

const DATA_CONTAINER = 'data';
const RAW_CONTAINER = 'raw';
const HISTORY_TIMEOUT_MS = 15 * 60 * 1000;

const CONTENT_TYPES = {
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

const ISO_DATE = /\d{4}-\d{2}-\d{2}/;

// Only these agent outputs are kept. Anything else Claude leaves in analysis/
// (scratch dumps of raw rows, say) could carry emails, so it is never stored.
const ANALYSIS_FILES = ['context.json', 'quantitative.json', 'qualitative.json', 'red-flags.json', 'sentiment.json'];

// Emails are never stored in data/ (only the sha256 personKey). The agents read
// the raw file, so their JSON — and any address a respondent typed into an
// answer — is scrubbed before upload.
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
function redactEmails(text) {
  let count = 0;
  const out = text.replace(EMAIL_RE, () => { count += 1; return '[email removed]'; });
  return { text: out, count };
}

function weekManifest({ weekId, dashboardSlug, dashboardUrl, fileName, analysisDateDir, now = new Date() }) {
  const fromId = String(weekId).match(ISO_DATE);
  const fromDir = path.basename(String(analysisDateDir || '')).match(ISO_DATE);
  const processedAt = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  return {
    version: 1,
    weekId,
    surveyDate: (fromId || fromDir || [processedAt.slice(0, 10)])[0],
    dashboardSlug: dashboardSlug || null,
    dashboardUrl: dashboardUrl || null,
    fileName: fileName || null,
    processedAt,
  };
}

// Which local file goes to which blob. consolidated.json sits at the week root;
// the allow-listed agent outputs go under analysis/.
function weekBlobNames(weekId, rawPath, analysisDir) {
  const root = `weeks/${weekId}`;
  const jsons = fs.readdirSync(analysisDir)
    .filter((f) => f === 'consolidated.json' || ANALYSIS_FILES.includes(f)).sort();
  const data = [];
  if (jsons.includes('consolidated.json')) {
    data.push({ name: `${root}/consolidated.json`, file: path.join(analysisDir, 'consolidated.json') });
  }
  for (const f of jsons) {
    if (f !== 'consolidated.json') data.push({ name: `${root}/analysis/${f}`, file: path.join(analysisDir, f) });
  }
  const raw = rawPath && fs.existsSync(rawPath)
    ? { name: `${weekId}${path.extname(rawPath).toLowerCase()}`, file: rawPath }
    : null;
  return { raw, data, manifest: `${root}/week.json` };
}

function contentType(file) {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

// Upload the week. week.json goes last: a week is only "stored" (and picked up
// by the warehouse rebuild) once everything it points at is in place.
async function persistWeek({ dataContainer, rawContainer, weekId, rawPath, analysisDir, manifest, logger = console }) {
  const names = weekBlobNames(weekId, rawPath, analysisDir);
  if (!names.data.some((d) => d.name.endsWith('/consolidated.json'))) {
    throw new Error(`no consolidated.json in ${analysisDir}`);
  }
  if (names.raw) {
    await rawContainer.getBlockBlobClient(names.raw.name).uploadFile(names.raw.file, {
      blobHTTPHeaders: { blobContentType: contentType(names.raw.file) },
    });
  }
  let removed = 0;
  for (const d of names.data) {
    const { text, count } = redactEmails(fs.readFileSync(d.file, 'utf8'));
    removed += count;
    await dataContainer.getBlockBlobClient(d.name).upload(text, Buffer.byteLength(text), {
      blobHTTPHeaders: { blobContentType: 'application/json' },
    });
  }
  if (removed) logger.warn(`[history] removed ${removed} email address(es) from week ${weekId} before storing it`);
  const body = JSON.stringify(manifest, null, 2);
  await dataContainer.getBlockBlobClient(names.manifest).upload(body, Buffer.byteLength(body), {
    blobHTTPHeaders: { blobContentType: 'application/json' },
  });
  return [names.raw && `raw/${names.raw.name}`, ...names.data.map((d) => `data/${d.name}`), `data/${names.manifest}`]
    .filter(Boolean);
}

// The newest surveys/{slug}/{date}/analysis that holds a consolidated.json.
function findAnalysisDir(slug, root = process.cwd()) {
  const base = path.join(root, 'surveys', slug);
  if (!fs.existsSync(base)) return null;
  const dated = fs.readdirSync(base).sort().reverse();
  for (const d of dated) {
    const dir = path.join(base, d, 'analysis');
    if (fs.existsSync(path.join(dir, 'consolidated.json'))) return dir;
  }
  return null;
}

// Fallback when the folder isn't named after the slug: the job's container is
// fresh each run, so the most recently written consolidated.json is this run's.
function newestAnalysisDir(root = process.cwd()) {
  const base = path.join(root, 'surveys');
  if (!fs.existsSync(base)) return null;
  let best = null;
  for (const slug of fs.readdirSync(base)) {
    const slugDir = path.join(base, slug);
    if (!fs.statSync(slugDir).isDirectory()) continue;
    for (const d of fs.readdirSync(slugDir)) {
      const f = path.join(slugDir, d, 'analysis', 'consolidated.json');
      if (!fs.existsSync(f)) continue;
      const mtime = fs.statSync(f).mtimeMs;
      if (!best || mtime > best.mtime) best = { dir: path.dirname(f), mtime };
    }
  }
  return best && best.dir;
}

function withTimeout(promise, ms, what) {
  let timer;
  const cap = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, cap]).finally(() => clearTimeout(timer));
}

// Store the week, then rebuild walrus.db. Best-effort and time-capped: returns a
// warning string for the result payload, never throws — the dashboard has
// already shipped and the email must still go. `rebuild` is null when the
// warehouse builder (scripts/rebuild-warehouse.js) isn't installed.
async function recordHistory({ persist, rebuild, timeoutMs = HISTORY_TIMEOUT_MS, logger = console }) {
  const steps = (async () => {
    try {
      await persist();
    } catch (err) {
      throw new Error(`Could not store the week: ${err.message}`);
    }
    if (!rebuild) {
      logger.log('[history] scripts/rebuild-warehouse.js not present — walrus.db not rebuilt');
      return;
    }
    let res;
    try {
      res = await rebuild();
    } catch (err) {
      throw new Error(`Could not rebuild walrus.db: ${err.message}`);
    }
    if (res && res.ok === false) throw new Error(`Could not rebuild walrus.db: ${res.reason || 'unknown reason'}`);
  })();
  try {
    await withTimeout(steps, timeoutMs, 'History step');
    return null;
  } catch (err) {
    logger.warn(`[history] ${err.message}`);
    return err.message;
  }
}

module.exports = {
  loadConsolidatedMeta,
  buildEmail,
  shouldRecordRecap,
  buildResultPayload,
  writeResult,
  safeSlug,
  localSurveyFile,
  extractDeployedUrl,
  claudeLoginError,
  noDashboardError,
  formatRunUsage,
  RESULTS_CONTAINER,
  DATA_CONTAINER,
  RAW_CONTAINER,
  HISTORY_TIMEOUT_MS,
  weekManifest,
  weekBlobNames,
  persistWeek,
  findAnalysisDir,
  newestAnalysisDir,
  redactEmails,
  ANALYSIS_FILES,
  withTimeout,
  recordHistory,
};
