const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  loadConsolidatedMeta,
  buildEmail,
  buildBlockerEmails,
  loadBlockerContacts,
  shouldRecordRecap,
  buildResultPayload,
} = require('../processor-lib');

test('test_recap_off_by_default', () => {
  assert.equal(shouldRecordRecap({ ELEVENLABS_API_KEY: 'k' }), false);
});

test('test_recap_needs_both_flag_and_key', () => {
  assert.equal(shouldRecordRecap({ WALRUS_RECAP_ENABLED: 'true' }), false);
  assert.equal(shouldRecordRecap({ WALRUS_RECAP_ENABLED: 'true', ELEVENLABS_API_KEY: 'k' }), true);
});

test('test_email_omits_recap_phrase_when_off', () => {
  const { message } = buildEmail('s', 'https://x/s/', { topic: 'T' });
  assert.ok(!message.includes('3-min recap'));
  assert.ok(message.includes('View the full report:'));
});

test('test_email_keeps_recap_phrase_when_on', () => {
  const { message } = buildEmail('s', 'https://x/s/', { topic: 'T' }, { recapIncluded: true });
  assert.ok(message.includes('View the full report (3-min recap inside):'));
});

test('test_payload_keeps_null_dashboard_url', () => {
  const payload = buildResultPayload({
    notificationType: 'completed',
    surveyName: 's',
    fileName: 'f.xlsx',
    dashboardUrl: null,
    meta: {},
    email: { message: 'm', emailHtml: 'h' },
  });
  assert.deepEqual(payload, {
    notificationType: 'completed',
    surveyName: 's',
    fileName: 'f.xlsx',
    dashboardUrl: null,
    topic: 's',
    responseCount: null,
    grade: null,
    message: 'm',
    emailHtml: 'h',
    blockerEmails: [],
    error: null,
    historyWarning: null,
  });
});

test('test_failed_payload_carries_error', () => {
  const payload = buildResultPayload({
    notificationType: 'failed',
    surveyName: 's',
    fileName: 'f.xlsx',
    error: 'boom',
  });
  assert.equal(payload.error, 'boom');
  assert.equal(payload.dashboardUrl, null);
  assert.equal(payload.emailHtml, null);
});

test('test_meta_reads_consolidated', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-'));
  try {
    const dir = path.join(root, 'surveys', 's', '2026-10-27', 'analysis');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'consolidated.json'),
      JSON.stringify({ metadata: { topic: 'AI CLIs', responseCount: 41 }, blockers: { blockedCount: 3 } }),
    );
    const meta = loadConsolidatedMeta('s', root);
    assert.equal(meta.topic, 'AI CLIs');
    assert.equal(meta.blockers.blockedCount, 3);
    assert.equal(meta.responseCount, 41);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('test_write_result_uploads_json', async () => {
  const { writeResult } = require('../processor-lib');
  const calls = {};
  const containerClient = {
    getBlockBlobClient(name) {
      calls.name = name;
      return {
        async upload(body, length, opts) {
          Object.assign(calls, { body, length, opts });
        },
      };
    },
  };
  const payload = { notificationType: 'completed', dashboardUrl: 'https://x/s/' };
  await writeResult(containerClient, 'run1-f.xlsx.json', payload);
  assert.equal(calls.name, 'run1-f.xlsx.json');
  assert.deepEqual(JSON.parse(calls.body), payload);
  assert.equal(calls.length, Buffer.byteLength(calls.body));
  assert.equal(calls.opts.blobHTTPHeaders.blobContentType, 'application/json');
});

test('test_safe_slug_is_shell_safe', () => {
  const { safeSlug } = require('../processor-lib');
  assert.equal(safeSlug('free lunch – ai cli(1-41)'), 'free-lunch-ai-cli-1-41');
  assert.equal(safeSlug('A&B#c'), 'a-b-c');
});

test('test_local_survey_file_has_no_spaces_and_lowercase_ext', () => {
  const { localSurveyFile } = require('../processor-lib');
  assert.equal(localSurveyFile('Free Lunch – AI CLI (1-41).XLSX'), 'free-lunch-ai-cli-1-41.xlsx');
  assert.equal(localSurveyFile('survey.csv'), 'survey.csv');
});

test('test_claude_login_error_when_no_token', () => {
  const { claudeLoginError } = require('../processor-lib');
  assert.equal(claudeLoginError({ CLAUDE_CODE_OAUTH_TOKEN: 'x' }, 'ignored'), null);
  assert.equal(claudeLoginError({ ANTHROPIC_API_KEY: 'x' }, null), null);
  assert.match(claudeLoginError({}, 'ForbiddenByRbac'), /anthropic-oauth-token.*ForbiddenByRbac/);
  assert.match(claudeLoginError({}, null), /secret is empty/);
});

test('test_no_dashboard_error_names_each_phase', () => {
  const { noDashboardError } = require('../processor-lib');
  const msg = noDashboardError([
    { phase: 'Phase 1', error: 'Claude Code exited with code 1. Claude: Invalid API key' },
    { phase: 'Phase 2', error: 'Claude Code exited with code 1.\n Claude: Invalid API key' },
  ]);
  assert.match(msg, /^No dashboard was deployed\. Phase 1: .*Invalid API key \| Phase 2: .*Invalid API key$/);
  assert.match(noDashboardError([]), /without printing a DEPLOYED_URL line/);
});

const surveyCsv = (...rows) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-empty-')), 'week.csv');
  fs.writeFileSync(file, ['Id,Email,Name,How was it?', ...rows].join('\n') + '\n');
  return file;
};

test('test_header_only_export_stops_the_run_with_the_reason', () => {
  const { emptySurveyError } = require('../processor-lib');
  assert.match(emptySurveyError(surveyCsv()), /export has no responses.*Open the spreadsheet in Excel/);
});

test('test_export_with_one_response_runs', () => {
  const { emptySurveyError } = require('../processor-lib');
  assert.equal(emptySurveyError(surveyCsv('1,jo@example.com,Jo Bloggs,Good')), null);
});

test('test_export_that_cannot_be_counted_still_runs', () => {
  const { emptySurveyError } = require('../processor-lib');
  assert.equal(emptySurveyError('week.xlsx', () => { throw new Error('no python'); }), null);
  assert.equal(emptySurveyError('week.xlsx', () => ''), null);
});

test('test_run_usage_sums_every_model', () => {
  const { formatRunUsage } = require('../processor-lib');
  const line = formatRunUsage({
    total_cost_usd: 6.4321,
    modelUsage: {
      'claude-opus-5-5': { inputTokens: 20000, outputTokens: 150000, cacheCreationInputTokens: 400000, cacheReadInputTokens: 6000000 },
      'claude-haiku-5-5': { inputTokens: 10000, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
    },
  });
  assert.equal(line, '$6.43 at API prices | input 0.03M | output 0.15M | cache write 0.40M | cache read 6.00M | models claude-opus-5-5, claude-haiku-5-5');
});

test('test_run_usage_empty_without_data', () => {
  const { formatRunUsage } = require('../processor-lib');
  assert.equal(formatRunUsage({ type: 'result' }), '');
});

// ---- cross-survey history: persist the week + rebuild the warehouse ----

// A ContainerClient stand-in that records every upload by blob name.
function fakeContainer() {
  const blobs = new Map();
  return {
    blobs,
    getBlockBlobClient(name) {
      return {
        async upload(body, length, opts) {
          blobs.set(name, { body: String(body), length, contentType: opts?.blobHTTPHeaders?.blobContentType });
        },
        async uploadFile(file, opts) {
          blobs.set(name, { body: fs.readFileSync(file, 'utf8'), file, contentType: opts?.blobHTTPHeaders?.blobContentType });
        },
      };
    },
  };
}

function fakeWeek(root, slug = 'ai-cli-tools', date = '2026-11-27') {
  const dir = path.join(root, 'surveys', slug, date);
  const analysis = path.join(dir, 'analysis');
  fs.mkdirSync(analysis, { recursive: true });
  for (const f of ['consolidated.json', 'quantitative.json', 'qualitative.json', 'context.json']) {
    fs.writeFileSync(path.join(analysis, f), JSON.stringify({ f }));
  }
  fs.writeFileSync(path.join(analysis, 'notes.txt'), 'not json');
  // scratch JSON an agent or Claude left behind: never stored
  fs.writeFileSync(path.join(analysis, 'scratch-raw-rows.json'), JSON.stringify({ email: 'x@example.com' }));
  const raw = path.join(root, 'downloads', '2026-11-27-ctf-ai-cli-tools.xlsx');
  fs.mkdirSync(path.dirname(raw), { recursive: true });
  fs.writeFileSync(raw, 'raw-bytes');
  return { analysis, raw };
}

test('weekManifest builds version-1 week.json', () => {
  const { weekManifest } = require('../processor-lib');
  const m = weekManifest({
    weekId: '2026-11-27-ctf-ai-cli-tools',
    dashboardSlug: 'ai-cli-tools',
    dashboardUrl: 'https://walrus.example/ai-cli-tools/',
    fileName: '2026-11-27 CTF AI CLI tools.xlsx',
    analysisDateDir: '/w/surveys/ai-cli-tools/2026-11-30',
    now: new Date('2026-12-01T00:12:00.456Z'),
  });
  assert.deepEqual(m, {
    version: 1,
    weekId: '2026-11-27-ctf-ai-cli-tools',
    surveyDate: '2026-11-27',
    dashboardSlug: 'ai-cli-tools',
    dashboardUrl: 'https://walrus.example/ai-cli-tools/',
    fileName: '2026-11-27 CTF AI CLI tools.xlsx',
    processedAt: '2026-12-01T00:12:00Z',
  });
});

test('weekManifest falls back to the analysis date folder when weekId has no date', () => {
  const { weekManifest } = require('../processor-lib');
  const m = weekManifest({
    weekId: 'ctf-ai-cli-tools', dashboardSlug: 's', dashboardUrl: 'u', fileName: 'f.xlsx',
    analysisDateDir: '/w/surveys/s/2026-11-30', now: new Date('2026-12-01T00:00:00Z'),
  });
  assert.equal(m.surveyDate, '2026-11-30');
});

test('weekBlobNames lists raw + data paths', () => {
  const { weekBlobNames } = require('../processor-lib');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-'));
  try {
    const { analysis, raw } = fakeWeek(root);
    const names = weekBlobNames('2026-11-27-ctf-ai-cli-tools', raw, analysis);
    assert.deepEqual(names.raw, { name: '2026-11-27-ctf-ai-cli-tools.xlsx', file: raw });
    assert.deepEqual(names.data.map((d) => d.name), [
      'weeks/2026-11-27-ctf-ai-cli-tools/consolidated.json',
      'weeks/2026-11-27-ctf-ai-cli-tools/analysis/context.json',
      'weeks/2026-11-27-ctf-ai-cli-tools/analysis/qualitative.json',
      'weeks/2026-11-27-ctf-ai-cli-tools/analysis/quantitative.json',
    ]);
    assert.equal(names.data[0].file, path.join(analysis, 'consolidated.json'));
    assert.equal(names.manifest, 'weeks/2026-11-27-ctf-ai-cli-tools/week.json');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('persistWeek overwrites same weekId', async () => {
  const { persistWeek, weekManifest } = require('../processor-lib');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-'));
  try {
    const { analysis, raw } = fakeWeek(root);
    const dataContainer = fakeContainer();
    const rawContainer = fakeContainer();
    const weekId = '2026-11-27-ctf-ai-cli-tools';
    const run = (slug) => persistWeek({
      dataContainer, rawContainer, weekId, rawPath: raw, analysisDir: analysis,
      manifest: weekManifest({ weekId, dashboardSlug: slug, dashboardUrl: `https://w/${slug}/`,
        fileName: 'f.xlsx', analysisDateDir: path.dirname(analysis), now: new Date() }),
    });
    await run('ai-cli-tools');
    const first = [...dataContainer.blobs.keys()].sort();
    await run('ai-cli-tools-v2');
    assert.deepEqual([...dataContainer.blobs.keys()].sort(), first, 'same paths, nothing added');
    assert.deepEqual([...rawContainer.blobs.keys()], ['2026-11-27-ctf-ai-cli-tools.xlsx']);
    const week = JSON.parse(dataContainer.blobs.get(`weeks/${weekId}/week.json`).body);
    assert.equal(week.dashboardSlug, 'ai-cli-tools-v2');
    assert.equal(dataContainer.blobs.get(`weeks/${weekId}/week.json`).contentType, 'application/json');
    assert.equal(rawContainer.blobs.get('2026-11-27-ctf-ai-cli-tools.xlsx').body, 'raw-bytes');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('persistWeek writes week.json last', async () => {
  const { persistWeek } = require('../processor-lib');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-'));
  try {
    const { analysis, raw } = fakeWeek(root);
    const dataContainer = fakeContainer();
    await persistWeek({ dataContainer, rawContainer: fakeContainer(), weekId: 'w', rawPath: raw,
      analysisDir: analysis, manifest: { version: 1, weekId: 'w' } });
    const order = [...dataContainer.blobs.keys()];
    assert.equal(order[order.length - 1], 'weeks/w/week.json');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('persistWeek stores no email address in data/', async () => {
  const { persistWeek } = require('../processor-lib');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-'));
  try {
    const { analysis, raw } = fakeWeek(root);
    fs.writeFileSync(path.join(analysis, 'qualitative.json'),
      JSON.stringify({ quote: 'ask Jane.Citizen@Example.com.au or bob@ssw.com.au', name: 'Jane' }));
    fs.writeFileSync(path.join(analysis, 'consolidated.json'), JSON.stringify({ detail: 'mail eve@example.com' }));
    const dataContainer = fakeContainer();
    const logs = [];
    await persistWeek({ dataContainer, rawContainer: fakeContainer(), weekId: 'w', rawPath: raw,
      analysisDir: analysis, manifest: { version: 1 }, logger: { log: (m) => logs.push(m), warn: (m) => logs.push(m) } });
    for (const [name, blob] of dataContainer.blobs) {
      assert.doesNotMatch(blob.body, /[\w.+-]+@[\w-]+\.[\w.-]+/, `${name} holds an address`);
      JSON.parse(blob.body); // still valid JSON
    }
    assert.match(dataContainer.blobs.get('weeks/w/analysis/qualitative.json').body, /ask \[email removed\] or \[email removed\]/);
    assert.ok(!dataContainer.blobs.has('weeks/w/analysis/scratch-raw-rows.json'));
    assert.ok(logs.some((l) => /removed 3 email address/.test(l)), logs.join('|'));
    assert.ok(!logs.join(' ').includes('@'), 'the log never carries the address');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('newestAnalysisDir finds the run\'s analysis whatever the folder is called', () => {
  const { newestAnalysisDir } = require('../processor-lib');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-'));
  try {
    const a = fakeWeek(root, 'Odd_Folder', '2026-11-27').analysis;
    const b = fakeWeek(root, 'other', '2026-11-20').analysis;
    const old = new Date('2026-01-01');
    fs.utimesSync(path.join(b, 'consolidated.json'), old, old);
    assert.equal(newestAnalysisDir(root), a);
    assert.equal(newestAnalysisDir(path.join(root, 'nothing-here')), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findAnalysisDir picks the newest dated folder with a consolidated.json', () => {
  const { findAnalysisDir } = require('../processor-lib');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-'));
  try {
    fakeWeek(root, 's', '2026-11-20');
    fakeWeek(root, 's', '2026-11-27');
    fs.mkdirSync(path.join(root, 'surveys', 's', '2026-12-01', 'analysis'), { recursive: true });
    assert.equal(findAnalysisDir('s', root), path.join(root, 'surveys', 's', '2026-11-27', 'analysis'));
    assert.equal(findAnalysisDir('missing', root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('localSurveySlug finds the local folder when the dashboard went to a dated folder', () => {
  const { localSurveySlug } = require('../processor-lib');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'walrus-'));
  try {
    // The deploy used bicep-2024-03-08/ because bicep/ holds a newer week; the files stay in bicep/.
    fakeWeek(root, 'bicep', '2024-03-08');
    assert.equal(localSurveySlug('bicep-2024-03-08', '2024-03-08-bicep', root), 'bicep');
    assert.equal(localSurveySlug('bicep', '2024-03-08-bicep', root), 'bicep');
    assert.equal(localSurveySlug('x', 'y', path.join(root, 'nothing-here')), 'x');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('recordHistory persists then rebuilds and reports no warning', async () => {
  const { recordHistory } = require('../processor-lib');
  const calls = [];
  const warning = await recordHistory({
    persist: async () => { calls.push('persist'); },
    rebuild: async () => { calls.push('rebuild'); return { ok: true }; },
    timeoutMs: 1000,
    logger: { log() {}, warn() {} },
  });
  assert.deepEqual(calls, ['persist', 'rebuild']);
  assert.equal(warning, null);
});

test('recordHistory turns failures into a warning instead of throwing', async () => {
  const { recordHistory } = require('../processor-lib');
  const quiet = { log() {}, warn() {} };
  let rebuilt = false;
  const w1 = await recordHistory({
    persist: async () => { throw new Error('403 AuthorizationPermissionMismatch'); },
    rebuild: async () => { rebuilt = true; return { ok: true }; },
    timeoutMs: 1000, logger: quiet,
  });
  assert.match(w1, /403 AuthorizationPermissionMismatch/);
  assert.equal(rebuilt, false, 'no rebuild when the week was not stored');
  const w2 = await recordHistory({
    persist: async () => {},
    rebuild: async () => ({ ok: false, reason: 'build failed' }),
    timeoutMs: 1000, logger: quiet,
  });
  assert.match(w2, /build failed/);
});

test('recordHistory skips the rebuild when the warehouse builder is not installed', async () => {
  const { recordHistory } = require('../processor-lib');
  const warning = await recordHistory({ persist: async () => {}, rebuild: null, timeoutMs: 1000,
    logger: { log() {}, warn() {} } });
  assert.equal(warning, null);
});

test('recordHistory gives up after the time cap', async () => {
  const { recordHistory } = require('../processor-lib');
  const warning = await recordHistory({
    persist: async () => {},
    rebuild: () => new Promise(() => {}),
    timeoutMs: 20,
    logger: { log() {}, warn() {} },
  });
  assert.match(warning, /timed out/);
});

test('payload carries historyWarning when the history step failed', () => {
  const p = buildResultPayload({ notificationType: 'completed', surveyName: 's', fileName: 'f',
    historyWarning: 'Could not store the week: boom' });
  assert.equal(p.historyWarning, 'Could not store the week: boom');
});

const BLOCKERS = {
  blockedBy: 'Adam', responseCount: 40, blockedCount: 4, byOwner: 1, bySomeoneElse: 3,
  severityCounts: { high: 1, moderate: 0, low: 0 },
  people: [
    { respondent: 'Jo Bloggs', blockedBy: 'Adam', byOwner: true, blockedByNames: [], severity: 'high', severityLabel: 'More than a day', detail: 'Waiting on <PR> review' },
    { respondent: 'Sam Lee', blockedBy: 'Erin Fox', byOwner: false, blockedByNames: ['Erin Fox'], severity: null, severityLabel: '', detail: 'Erin has my laptop' },
    { respondent: 'Ali Khan', blockedBy: 'Erin Fox, Dev Patel', byOwner: false, blockedByNames: ['Erin Fox', 'Dev Patel'], severity: null, severityLabel: '', detail: 'Erin and Dev on the spec' },
    { respondent: 'Bo Chen', blockedBy: 'Someone else', byOwner: false, blockedByNames: [], severity: null, severityLabel: '', detail: '' },
  ],
  needsReview: [{ respondent: 'Kim Tran', answer: 'No', detail: 'But I was during the week' }],
};
const CONTACTS = { 'Erin Fox': 'erin@example.com', 'Dev Patel': 'dev@example.com' };

test('test_no_blocker_emails_without_the_blocked_question', () => {
  assert.deepEqual(buildBlockerEmails('https://x/s/', { topic: 'T' }), []);
  const payload = buildResultPayload({ notificationType: 'completed', surveyName: 's', fileName: 'f' });
  assert.deepEqual(payload.blockerEmails, []);
});

test('test_each_blocker_gets_only_the_people_they_block', () => {
  const emails = buildBlockerEmails('https://walrus.example/s/', { topic: 'AI CLIs', blockers: BLOCKERS }, CONTACTS);
  const by = Object.fromEntries(emails.map((e) => [e.name, e]));
  assert.deepEqual(emails.map((e) => e.role), ['owner', 'person', 'person', 'unmatched']);

  assert.equal(by.Adam.subject, 'Blocked by Adam');
  assert.deepEqual(by.Adam.to, [], 'the Logic App holds the owner address');
  assert.ok(by.Adam.html.includes('Jo Bloggs') && by.Adam.html.includes('Waiting on &lt;PR&gt; review'));
  assert.ok(!by.Adam.html.includes('Sam Lee'), 'nobody sees blocks about someone else');

  assert.equal(by['Erin Fox'].subject, 'Blocked by Erin Fox');
  assert.deepEqual(by['Erin Fox'].to, ['erin@example.com']);
  assert.ok(by['Erin Fox'].html.includes('Sam Lee') && by['Erin Fox'].html.includes('Ali Khan'));
  assert.ok(!by['Erin Fox'].html.includes('Jo Bloggs'));
  assert.ok(by['Dev Patel'].html.includes('Ali Khan') && !by['Dev Patel'].html.includes('Sam Lee'));

  const loose = by['Bench Masters'];
  assert.equal(loose.subject, 'Blocked by someone we could not identify');
  assert.ok(loose.html.includes('Bo Chen') && loose.html.includes('Kim Tran'));

  for (const e of emails) {
    assert.ok(e.html.includes('href="https://walrus.example/s/#blockers"'), e.name);
    assert.ok(!/\{\{[A-Z_]+\}\}/.test(e.html), `${e.name}: every placeholder filled`);
  }
});

test('test_a_blocker_without_an_address_goes_to_the_bench_masters', () => {
  const emails = buildBlockerEmails('https://x/s/', { blockers: BLOCKERS }, { 'Dev Patel': 'dev@example.com' });
  assert.ok(!emails.some((e) => e.name === 'Erin Fox'));
  const loose = emails.find((e) => e.role === 'unmatched');
  assert.ok(loose.html.includes('Sam Lee'), 'Erin has no address, so Sam goes to the Bench Masters');
  assert.ok(!loose.html.includes('Ali Khan'), 'Dev still reaches Ali');
});

test('test_nobody_blocked_sends_nothing', () => {
  const b = { ...BLOCKERS, people: [], needsReview: [] };
  assert.deepEqual(buildBlockerEmails('https://x/s/', { blockers: b }), []);
});

test('test_blocker_contacts_failure_falls_back_to_empty', () => {
  assert.deepEqual(loadBlockerContacts(null, 'c.json'), {});
  assert.deepEqual(loadBlockerContacts('r.xlsx', 'c.json', () => { throw new Error('no python'); }), {});
  assert.deepEqual(loadBlockerContacts('r.xlsx', 'c.json', () => '{"Erin Fox":"erin@example.com"}\n'),
    { 'Erin Fox': 'erin@example.com' });
});

test('test_blocker_emails_drop_the_org_tag_and_wrap_long_links', () => {
  const b = { blockedBy: 'Adam', people: [
    { respondent: 'Jo Bloggs [SSW]', blockedBy: 'Erin Fox [SSW]', byOwner: false, blockedByNames: ['Erin Fox [SSW]'],
      severity: 'high', severityLabel: 'Blocked for more than a day', detail: 'https://teams.example/' + 'x'.repeat(200) },
  ], needsReview: [] };
  const [e] = buildBlockerEmails('https://x/s/', { blockers: b }, { 'Erin Fox [SSW]': 'erin@example.com' });
  assert.equal(e.subject, 'Blocked by Erin Fox');
  assert.ok(e.html.includes('>Jo Bloggs <span') && !e.html.includes('[SSW]'));
  assert.ok(e.html.includes('overflow-wrap:anywhere'));
});
