#!/usr/bin/env node

/**
 * processor.js — Claude Code CLI wrapper for survey processing
 *
 * Runs inside the Container App Job, started by the Logic App. Downloads the survey
 * file the Logic App dropped in the `survey-inbox` blob container, invokes Claude
 * Code to process it (dashboard, deployed to $web; recap video only when switched
 * on), and writes the run's result JSON to `survey-results/{RESULT_BLOB}`, which the
 * Logic App reads back and emails. All storage access uses the managed identity.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { DefaultAzureCredential } = require('@azure/identity');
const { BlobServiceClient } = require('@azure/storage-blob');
const {
  loadConsolidatedMeta,
  localSurveySlug,
  buildEmail,
  buildBlockerEmails,
  loadBlockerContacts,
  shouldRecordRecap,
  buildResultPayload,
  writeResult,
  safeSlug,
  localSurveyFile,
  extractDeployedUrl,
  claudeLoginError,
  emptySurveyError,
  noDashboardError,
  formatRunUsage,
  weekManifest,
  persistWeek,
  findAnalysisDir,
  newestAnalysisDir,
  recordHistory,
  RESULTS_CONTAINER,
  DATA_CONTAINER,
  RAW_CONTAINER,
  HISTORY_TIMEOUT_MS,
} = require('./processor-lib');

const INBOX_CONTAINER = 'survey-inbox';
const STORAGE_SUFFIX = process.env.STORAGE_SUFFIX || 'core.windows.net';

// Phase budgets. The Container App Job replicaTimeout must be larger than the
// sum of these so a phase-1 hang leaves room for phase 2 to finish + deploy.
// Override via env for tuning without an image rebuild.
const PHASE1_TIMEOUT_MS = Number(process.env.PHASE1_TIMEOUT_MS) || 45 * 60 * 1000;
const PHASE2_TIMEOUT_MS = Number(process.env.PHASE2_TIMEOUT_MS) || 25 * 60 * 1000;

async function main() {
  const {
    INBOX_BLOB,
    SURVEY_NAME,
    FILE_NAME,
    STORAGE_ACCOUNT,
    KEY_VAULT_URL,
    CLAUDE_MODEL,
  } = process.env;

  if (!INBOX_BLOB || !SURVEY_NAME) {
    console.error('Missing required env vars: INBOX_BLOB, SURVEY_NAME');
    process.exit(1);
  }
  if (!STORAGE_ACCOUNT) {
    console.error('Missing required env var: STORAGE_ACCOUNT');
    process.exit(1);
  }

  const surveyName = safeSlug(SURVEY_NAME);
  // upload-dashboard.js (run by Claude, which inherits this env) stamps the week on its
  // dashboard folder, so a past week never deploys over a newer week on the same topic.
  process.env.WALRUS_WEEK_ID = surveyName;
  const fileName = FILE_NAME || path.basename(INBOX_BLOB);
  let resultBlob = process.env.RESULT_BLOB;
  if (!resultBlob) {
    resultBlob = `${fileName}.json`;
    console.warn(`[processor] RESULT_BLOB not set — writing the result to ${RESULTS_CONTAINER}/${resultBlob}`);
  }

  console.log(`[processor] Starting processing for survey: ${surveyName}`);
  console.log(`[processor] Inbox blob: ${INBOX_CONTAINER}/${INBOX_BLOB}`);

  // Load the Claude auth token from Key Vault (via managed identity)
  let secretError = null;
  if (KEY_VAULT_URL) {
    secretError = await loadSecrets(KEY_VAULT_URL);
  } else {
    secretError = 'KEY_VAULT_URL is not set';
  }

  const credential = new DefaultAzureCredential({
    managedIdentityClientId: process.env.AZURE_CLIENT_ID,
  });
  const results = new BlobServiceClient(`https://${STORAGE_ACCOUNT}.blob.${STORAGE_SUFFIX}`, credential)
    .getContainerClient(RESULTS_CONTAINER);

  try {
    const loginError = claudeLoginError(process.env, secretError);
    if (loginError) throw new Error(loginError);

    // 1. Download the survey file from the inbox blob container
    console.log('[processor] Downloading survey file from blob inbox...');
    const localPath = await downloadInbox(STORAGE_ACCOUNT, credential, INBOX_BLOB, localSurveyFile(fileName));
    console.log(`[processor] Downloaded: ${fileName} → ${localPath}`);
    const emptyError = emptySurveyError(localPath);
    if (emptyError) throw new Error(emptyError);

    // 2. Run Claude Code: analysis + consolidation + dashboard (phase 1)
    console.log('[processor] Running Claude Code /process-survey...');
    const model = CLAUDE_MODEL || 'claude-opus-5-5';
    let dashboardUrl = null;
    const phaseErrors = [];
    try {
      // Cap phase 1 below the Container App Job replicaTimeout so that if it
      // hangs we regain control and can still run the dashboard phase, rather
      // than the whole container being SIGTERM'd at the replica deadline.
      const phase1 = await runClaude(`/process-survey ${localPath}`, model, PHASE1_TIMEOUT_MS);
      dashboardUrl = extractDeployedUrl(phase1);
    } catch (err) {
      phaseErrors.push({ phase: 'Phase 1', error: err.message });
      console.warn(`[processor] Phase 1 ended early (${err.message}) — proceeding to dashboard phase.`);
    }

    // 2b. Phase 2 — large surveys can run long or exhaust the first run's context
    // before the dashboard is generated. If no DEPLOYED_URL came back (clean or
    // via a phase-1 timeout), run a focused second pass that renders + deploys
    // from the analysis already on disk using the deterministic scripts.
    if (!dashboardUrl) {
      console.log('[processor] No dashboard from phase 1 — running dedicated dashboard phase...');
      try {
        const phase2 = await runClaude(dashboardPhasePrompt(surveyName), model, PHASE2_TIMEOUT_MS);
        dashboardUrl = extractDeployedUrl(phase2);
      } catch (err) {
        phaseErrors.push({ phase: 'Phase 2', error: err.message });
        console.warn(`[processor] Phase 2 ended early (${err.message}).`);
      }
    }

    if (!dashboardUrl) throw new Error(noDashboardError(phaseErrors));
    console.log(`[processor] Dashboard deployed: ${dashboardUrl}`);

    // The slug /process-survey actually deployed under (parsed from DEPLOYED_URL)
    // may differ from SURVEY_NAME — e.g. it's derived from the rule ("ai-cli-tools"
    // vs the blob "freelunch-ai-cli-test"). Everything downstream (recap folder,
    // the result payload) must follow THAT slug, not the blob name.
    const slugMatch = dashboardUrl && dashboardUrl.match(/\/([^/]+)\/?$/);
    const deployedSlug = (slugMatch && slugMatch[1]) || surveyName;
    // The local folder keeps the topic slug when the deploy used a dated folder.
    const localSlug = localSurveySlug(deployedSlug, surveyName);

    // 3a. Keep the week for the cross-survey pages: store its export and
    // structured data, then rebuild walrus.db. Best-effort and time-capped — the
    // dashboard has shipped, so a storage failure only adds a warning to the result.
    const history = await saveHistory({
      credential, weekId: surveyName, deployedSlug, dashboardUrl, fileName, rawPath: localPath,
    });

    // 3b. Recap walkthrough — a SEPARATE phase (the record-walkthrough skill).
    // Best-effort: it records the recap, re-embeds it, and re-deploys to the same
    // URL — a failure here never affects the already-shipped dashboard.
    // Off unless WALRUS_RECAP_ENABLED=true and the ElevenLabs key is loaded.
    let recapIncluded = false;
    if (dashboardUrl && shouldRecordRecap(process.env)) {
      console.log(`[processor] Recording recap walkthrough (/record-walkthrough ${localSlug})...`);
      try {
        await runClaude(`/record-walkthrough ${localSlug}`, model, PHASE2_TIMEOUT_MS);
        recapIncluded = true;
        console.log('[processor] Recap walkthrough complete');
      } catch (err) {
        console.warn(`[processor] Recap walkthrough skipped: ${err.message}`);
      }
    }

    // 4. Hand the result back to the Logic App, which emails it. The processor
    // composes the body from the digest so the workflow needs no logic.
    const meta = loadConsolidatedMeta(localSlug);
    const email = buildEmail(deployedSlug, dashboardUrl, meta, { recapIncluded });
    const blockerEmails = buildBlockerEmails(dashboardUrl, meta,
      meta.blockers ? loadBlockerContacts(localPath, meta.consolidatedPath) : {});
    await writeResult(results, resultBlob, buildResultPayload({
      notificationType: 'completed',
      surveyName: deployedSlug,
      fileName,
      dashboardUrl,
      meta,
      email,
      blockerEmails,
      historyWarning: history.warning,
    }));
    console.log(`[processor] Wrote result ${RESULTS_CONTAINER}/${resultBlob}`);

    console.log('[processor] Done!');
    // A timed-out history step may still hold the event loop open; don't let it
    // keep the job replica alive once the result is written.
    if (history.timedOut) process.exit(0);
  } catch (error) {
    console.error(`[processor] Fatal error: ${error.message}`);
    // Best-effort: give the Logic App's alert the reason. A missing result still alerts.
    try {
      await writeResult(results, resultBlob, buildResultPayload({
        notificationType: 'failed',
        surveyName,
        fileName,
        error: error.message,
      }));
    } catch (writeErr) {
      console.error(`[processor] Could not write the failed result: ${writeErr.message}`);
    }
    process.exit(1);
  }
}

// Store the week under data/weeks/{weekId}/ (+ the export under raw/) and
// rebuild walrus.db. Needs the dashboard storage account (the Container App Job
// sets it); a local run without it skips the step. Returns { warning, timedOut }.
async function saveHistory({ credential, weekId, deployedSlug, dashboardUrl, fileName, rawPath }) {
  const account = process.env.DASHBOARD_STORAGE_ACCOUNT;
  if (!account) {
    console.log('[history] DASHBOARD_STORAGE_ACCOUNT not set — week not stored, walrus.db not rebuilt');
    return { warning: null, timedOut: false };
  }
  const aborter = new AbortController();
  let warning;
  try {
    const service = new BlobServiceClient(`https://${account}.blob.${STORAGE_SUFFIX}`, credential);
    const dataContainer = service.getContainerClient(process.env.DATA_CONTAINER || DATA_CONTAINER);
    const rawContainer = service.getContainerClient(process.env.RAW_CONTAINER || RAW_CONTAINER);
    // The warehouse builder ships separately; until it's in the image the week
    // is still stored, so a later rebuild picks it up.
    const rebuilder = path.join(__dirname, 'scripts', 'rebuild-warehouse.js');
    const rebuild = fs.existsSync(rebuilder)
      ? () => require(rebuilder).rebuildWarehouse({
        account,
        credential,
        // no workDir: the rebuild makes its own and removes it (it holds everyone's answers)
        logger: console,
        signal: aborter.signal,
      })
      : null;
    warning = await recordHistory({
      persist: async () => {
        // phase 2 renders under the blob name; failing both, the newest analysis
        // on disk is this run's (the job's container is fresh every run)
        const analysisDir = findAnalysisDir(deployedSlug) || findAnalysisDir(weekId) || newestAnalysisDir();
        if (!analysisDir) throw new Error('no surveys/*/*/analysis/consolidated.json');
        const manifest = weekManifest({
          weekId, dashboardSlug: deployedSlug, dashboardUrl, fileName,
          analysisDateDir: path.dirname(analysisDir),
        });
        const stored = await persistWeek({ dataContainer, rawContainer, weekId, rawPath, analysisDir, manifest });
        console.log(`[history] Stored week ${weekId} (${stored.length} blobs)`);
      },
      rebuild,
      timeoutMs: Number(process.env.HISTORY_TIMEOUT_MS) || HISTORY_TIMEOUT_MS,
    });
  } catch (err) {
    warning = `History step failed: ${err.message}`;
    console.warn(`[history] ${warning}`);
  }
  const timedOut = Boolean(warning && /timed out/.test(warning));
  if (timedOut) aborter.abort();
  return { warning, timedOut };
}

async function downloadInbox(account, credential, blobName, fileName) {
  const service = new BlobServiceClient(`https://${account}.blob.${STORAGE_SUFFIX}`, credential);
  const blobClient = service.getContainerClient(INBOX_CONTAINER).getBlobClient(blobName);

  const downloadDir = path.join(process.cwd(), 'downloads');
  if (!fs.existsSync(downloadDir)) {
    fs.mkdirSync(downloadDir, { recursive: true });
  }
  const localPath = path.join(downloadDir, fileName);
  await blobClient.downloadToFile(localPath);
  return localPath;
}

// Phase-2 prompt: finish delivery from the analysis already written to disk,
// without re-running the four analysis agents. Used when phase 1 ran out of
// time/context before deploying. Delivery is fully script-driven — no LLM HTML
// generation — so this phase is fast and deterministic.
function dashboardPhasePrompt(surveyName) {
  return [
    `The survey analysis for "${surveyName}" has already run this session. Finish delivery from the files on disk — do NOT re-run the four analysis agents.`,
    `Run these shell steps in order (use Bash). Let F be the one dated folder under surveys/${surveyName}/ — resolve it with: F=$(ls -d surveys/${surveyName}/*/ | head -1)`,
    `1. If "$F/analysis/consolidated.json" does not exist, build it: python3 templates/build-consolidated.py "$F/analysis" --survey-name "${surveyName}" --topic "${surveyName}"`,
    `2. Render the dashboard: mkdir -p "$F/dashboard" && python3 templates/build-dashboard.py "$F/analysis/consolidated.json" templates/survey-dashboard.html "$F/dashboard/index.html"`,
    `3. Deploy: node upload-dashboard.js --survey ${surveyName} --dir "$F/dashboard"`,
    `4. Output the DEPLOYED_URL=... line exactly as printed by upload-dashboard.js, alone on its own line.`,
  ].join('\n');
}

function runClaude(promptText, model, timeoutMs = PHASE1_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    // Stream JSON so each step (sub-agent spawn, tool call) is visible in the
    // container logs. stream-json requires --verbose in print mode.
    const args = [
      '-p', promptText,
      '--model', model,
      '--dangerously-skip-permissions',
      '--output-format', 'stream-json',
      '--verbose',
    ];
    const proc = spawn('claude', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
    });

    let buffer = '';
    let collected = '';
    let stderr = '';
    let resultError = '';

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let evt;
      try {
        evt = JSON.parse(trimmed);
      } catch {
        return; // ignore any non-JSON noise
      }
      logClaudeEvent(evt);
      // In stream-json mode the reason for a failed run (e.g. "Invalid API key")
      // is in the result event, not on stderr.
      if (evt.type === 'result' && evt.is_error) {
        resultError = String(evt.result || evt.subtype || 'error');
      }
      const text = claudeEventText(evt);
      if (text) collected += `${text}\n`;
    };

    proc.stdout.on('data', (data) => {
      buffer += data.toString();
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        handleLine(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
      }
    });

    proc.stderr.on('data', (data) => {
      const text = data.toString();
      stderr += text;
      process.stderr.write(text);
    });

    proc.on('close', (code) => {
      if (buffer) handleLine(buffer);
      if (code !== 0) {
        const why = [resultError && `Claude: ${resultError.slice(0, 500)}`, stderr.trim() && `Stderr: ${stderr.slice(-500)}`]
          .filter(Boolean).join('. ') || 'no output';
        reject(new Error(`Claude Code exited with code ${code}. ${why}`));
      } else {
        resolve(collected);
      }
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to spawn Claude Code: ${err.message}`));
    });
  });
}

// Print a concise progress line for a stream-json event.
function logClaudeEvent(evt) {
  if (evt.type === 'system' && evt.subtype === 'init') {
    console.log(`[claude] session started (model ${evt.model || '?'})`);
  } else if (evt.type === 'assistant' && evt.message && Array.isArray(evt.message.content)) {
    for (const block of evt.message.content) {
      if (block.type === 'tool_use') {
        const input = block.input || {};
        let detail = '';
        if (block.name === 'Task') detail = input.subagent_type || input.description || '';
        else if (block.name === 'Bash') detail = String(input.command || '').replace(/\s+/g, ' ').slice(0, 80);
        else if (input.file_path) detail = input.file_path;
        console.log(`[claude] 🔧 ${block.name}${detail ? ` — ${detail}` : ''}`);
      } else if (block.type === 'text' && block.text && block.text.trim()) {
        console.log(`[claude] 💬 ${block.text.trim().replace(/\s+/g, ' ').slice(0, 140)}`);
      }
    }
  } else if (evt.type === 'result') {
    const turns = evt.num_turns != null ? `${evt.num_turns} turns` : '';
    const dur = evt.duration_ms ? `${Math.round(evt.duration_ms / 1000)}s` : '';
    console.log(`[claude] result: ${evt.subtype || ''} ${evt.is_error ? 'ERROR' : 'ok'} ${turns} ${dur}`.replace(/\s+/g, ' ').trim());
    const usage = formatRunUsage(evt);
    if (usage) console.log(`[claude] usage: ${usage}`);
  }
}

// Pull human-readable text out of an event (used to find DEPLOYED_URL).
function claudeEventText(evt) {
  if (evt.type === 'assistant' && evt.message && Array.isArray(evt.message.content)) {
    return evt.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  }
  if (evt.type === 'result' && typeof evt.result === 'string') {
    return evt.result;
  }
  return '';
}

// Returns why the Claude token could not be read, or null.
async function loadSecrets(keyVaultUrl) {
  let tokenError = null;
  const { DefaultAzureCredential } = require('@azure/identity');
  const { SecretClient } = require('@azure/keyvault-secrets');

  const credential = new DefaultAzureCredential({
    managedIdentityClientId: process.env.AZURE_CLIENT_ID,
  });
  const client = new SecretClient(keyVaultUrl, credential);

  try {
    const secret = await client.getSecret('anthropic-oauth-token');
    if (secret.value) {
      // The Claude CLI reads CLAUDE_CODE_OAUTH_TOKEN (what `claude setup-token` emits).
      process.env.CLAUDE_CODE_OAUTH_TOKEN = secret.value;
    }
  } catch (error) {
    console.warn(`[processor] Could not load secret "anthropic-oauth-token": ${error.message}`);
    tokenError = error.message;
  }

  // Optional: the ElevenLabs key enables the recap walkthrough. Absent ⇒ the
  // skill simply skips the video (the dashboard still ships). Best-effort.
  try {
    const tts = await client.getSecret('elevenlabs-api-key');
    if (tts.value) {
      process.env.ELEVENLABS_API_KEY = tts.value;
      if (!process.env.LOGBOOK_TTS_PROVIDER) process.env.LOGBOOK_TTS_PROVIDER = 'elevenlabs';
    }
  } catch (error) {
    console.warn(`[processor] No "elevenlabs-api-key" secret — recap video disabled: ${error.message}`);
  }
  return tokenError;
}

main();
