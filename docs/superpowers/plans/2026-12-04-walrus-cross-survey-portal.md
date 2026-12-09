# Walrus Cross-Survey Portal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep every CTF week's structured data, rebuild one SQLite `walrus.db` after each run, and add
cross-survey pages (all surveys, people, compare, rules, insights) plus a live "Last time we asked"
on the dashboards — all behind the existing SSW sign-in portal.

**Architecture:** The weekly job persists each week to a private `data` container, enriches it with
cached AI labels (question groups, topic tags), fetches an office/role roster from public SSW.People
data, builds `walrus.db` in Python, and uploads it. The portal keeps a local copy of the DB (ETag
checked at most once a minute) and renders pages server-side from it with `node:sqlite`.

**Tech Stack:** Python 3 stdlib (`sqlite3`, `urllib`, `hashlib`) in `templates/`; Node 22+
(`node:sqlite`, `node:test`) in `portal/` and the job; Azure Blob; Bicep.

**Spec:** `docs/superpowers/specs/2026-12-04-walrus-cross-survey-portal-design.md`

## How this plan is executed

- **Task 0 (the contract)** is done first in the orchestrating session on branch
  `claude/walrus-portal-analytics-980ac4` (the *integration branch*), committed and pushed.
- **Workstreams 1–6** then run in parallel, one session each, each in its own worktree branched from
  the integration branch tip. Each workstream touches only the files listed under it. Each ends with
  its tests green and its commits on its own branch; it does **not** push or open a PR.
- The orchestrator merges each workstream branch into the integration branch, runs every test suite,
  fixes integration seams, then opens **one PR to `main`**.

## Global Constraints

- Python tests are plain scripts like `templates/test_blockers.py` (`def test_*` + asserts + a `main()`), run as `python3 templates/test_x.py`. No pytest.

- Every count, percentage, mean, agreement rate and score is computed in code from stored data. AI
  output is labels only (question groups, topic tags) and is checked by code before use.
- Every quote shown is verbatim text from that person's own answer (already guaranteed upstream by
  `build-consolidated.py`; never re-generate quote text).
- Email addresses are never rendered, logged, or stored in `data/` or `walrus.db`. Only
  `personKey = sha256(lower(trim(email)))` hex is stored.
- No morale / attrition / org-health language. "Contrarian" copy: "answers differently from most of
  the team", never "problem", "risk" or "negative".
- Dates shown as DD/MM/YYYY (Australia/Brisbane). Whole-number percentages.
- Portal pages: server-rendered strings, no framework, no CDN, no inline `<script>` or `style=`;
  any JS/CSS is a static file served from `portal/public/assets/`. SSW Design System look (Inter,
  primary `#CD4242`, white cards, 8px radius) matching the dashboards.
- Existing behaviour must not change: `/{dashboard-slug}/` URLs, sign-in, `/healthz`,
  `/ssw-logo.png`, result email, `DEPLOYED_URL` line.
- Reserved route names (never a dashboard slug): `people`, `rules`, `compare`, `insights`, `wrapped`,
  `api`, `auth`, `assets`, `healthz`.
- No Walrus Wrapped pages (deferred to #42), no staff-directory/Graph access.

## Review Focus

1. **A person with no email in an old export** — must still get a stable `personKey`
   (`name:` + normalised name) and appear once, not twice, when a later week has their email
   → test in Workstream 2 (`test_name_fallback_merges_with_email_key`).
2. **Re-running a week under a new dashboard slug** — the week is stored once (same `weekId`), the
   DB points at the newest slug, nothing is double-counted → Workstream 1
   (`persistWeek overwrites same weekId`) and Workstream 2 (`test_rebuild_is_idempotent`).
3. **`walrus.db` missing or corrupt** — the portal still serves dashboards; cross-survey pages say
   "No history yet" → Task 0 (`warehouse returns null when blob missing`) and Workstream 4.
4. **Two questions with similar wording but different options** — never grouped → Workstream 3
   (`test_code_gate_rejects_low_option_overlap`).
5. **A dashboard opened outside the portal (surge / file)** — the history fetch fails silently and
   no empty "Last time we asked" box or broken name links appear → Workstream 6
   (`test_history_script_noop_on_fetch_failure`).

---

## The contract (shared by every workstream)

### Identity of a week

- `weekId` = `safeSlug(SURVEY_NAME)` from `processor-lib.js` (the Logic App's date-prefixed
  file-name slug). The dedupe key everywhere.
- `surveyDate` = first `YYYY-MM-DD` in `weekId`, else the date folder `/process-survey` wrote.
- `dashboardSlug` = the slug parsed from `DEPLOYED_URL` (`deployedSlug` in `processor.js`).

### Blob layout (dashboard storage account)

```
raw/{weekId}{.csv|.xlsx}                      job only (holds emails)
data/weeks/{weekId}/week.json                 manifest (below)
data/weeks/{weekId}/consolidated.json         as built by build-consolidated.py
data/weeks/{weekId}/analysis/{name}.json      the agent outputs + context.json
data/derived/question-groups.json             Workstream 3 writes, Workstream 2 reads
data/derived/topic-tags.json                  Workstream 3 writes, Workstream 2 reads
data/roster.json                              Workstream 2 writes
data/walrus.db                                Workstream 2 writes, portal reads
```

Env vars: `DATA_CONTAINER` (default `data`), `RAW_CONTAINER` (default `raw`) — job and portal.

### `week.json`

```json
{ "version": 1, "weekId": "2026-11-27-ctf-ai-cli-tools", "surveyDate": "2026-11-27",
  "dashboardSlug": "ai-cli-tools", "dashboardUrl": "https://…/ai-cli-tools/",
  "fileName": "2026-11-27 CTF AI CLI tools.xlsx", "processedAt": "2026-12-01T00:12:00Z" }
```

### `consolidated.json` additions (Workstream 1 produces)

On each `people.respondents[]` item:
- `personKey`: `sha256(lower(trim(email)))` hex; when the row has no email,
  `"name:" + normalised name` (lower-case, `[SSW]` tag stripped, whitespace collapsed).
- `answers`: `[{ "qid": "q3", "value": 4 | null, "text": "…" | null, "options": ["Claude Code"] | null }]`
  — one per answered topic question; `qid` matches `context.questions[].qid`
  (`q{n}` structured, `qt{n}` free-text). Rating → `value`; single-select → `options` with one item;
  multi-select → `options` list (prefix `N.` stripped); free-text → `text`.

On `blockers.people[]` and `blockers.needsReview[]`: `personKey` (same rule).

### `derived/question-groups.json`

```json
{ "version": 1,
  "groups": { "g-<12 hex>": { "members": [{"weekId": "…", "qid": "q2"}], "basis": "ai+options" | "rule-url" } },
  "decisions": { "<weekA>/<qidA>|<weekB>/<qidB>": { "same": true, "reason": "…", "gate": "pass" | "fail:options" | "fail:type" } } }
```
Pair keys are sorted so A < B. A question belongs to at most one group.

### `derived/topic-tags.json`

```json
{ "version": 1,
  "answers": { "<weekId>/<qid>/<personKey>": ["Aspire", "Bicep"] },
  "weekTopics": { "<weekId>": ["AI CLI tools", "Claude Code"] } }
```
Tags are Title Case, ≤ 3 per answer, ≤ 40 chars.

### `roster.json`

```json
{ "version": 1, "fetchedAt": "…", "people": { "<personKey>": {
  "office": "Brisbane", "role": "Developers" | "Unknown", "jobTitle": "Senior Software Engineer I",
  "sswPeopleSlug": "brady-stroud" } } }
```

### `walrus.db` schema — `templates/warehouse/schema.sql` (Task 0 writes it verbatim)

```sql
PRAGMA user_version = 1;
CREATE TABLE weeks (week_id TEXT PRIMARY KEY, survey_date TEXT NOT NULL, dashboard_slug TEXT,
  topic TEXT NOT NULL, idea TEXT, rule_url TEXT, rule_title TEXT, response_count INTEGER NOT NULL,
  grade TEXT, verdict TEXT, headline TEXT);
CREATE TABLE questions (week_id TEXT NOT NULL, qid TEXT NOT NULL, number INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('rating','single-select','multi-select','free-text')),
  about TEXT NOT NULL CHECK (about IN ('topic','rule','video','task')),
  text TEXT NOT NULL, summary TEXT, options_json TEXT NOT NULL DEFAULT '[]', rule_url TEXT,
  na_options_json TEXT NOT NULL DEFAULT '[]',   -- from questionBreakdown[].naOptions; left out of every base
  PRIMARY KEY (week_id, qid));
CREATE TABLE people (person_key TEXT PRIMARY KEY, display_name TEXT NOT NULL,
  name_slug TEXT NOT NULL UNIQUE, photo_url TEXT, office TEXT, role TEXT, job_title TEXT,
  ssw_people_slug TEXT, weeks_answered INTEGER NOT NULL DEFAULT 0);
CREATE TABLE answers (week_id TEXT NOT NULL, qid TEXT NOT NULL, person_key TEXT NOT NULL,
  value_num REAL, value_text TEXT, options_json TEXT, PRIMARY KEY (week_id, qid, person_key));
CREATE TABLE quotes (week_id TEXT NOT NULL, qid TEXT, person_key TEXT NOT NULL, text TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('theme','standout','notable','story')), theme TEXT);
CREATE TABLE blockers (week_id TEXT NOT NULL, person_key TEXT NOT NULL, severity TEXT,
  blocked_by TEXT, detail TEXT, needs_review INTEGER NOT NULL DEFAULT 0);
CREATE TABLE question_groups (group_id TEXT NOT NULL, week_id TEXT NOT NULL, qid TEXT NOT NULL,
  basis TEXT NOT NULL, PRIMARY KEY (week_id, qid));
CREATE TABLE topic_tags (week_id TEXT NOT NULL, qid TEXT NOT NULL, person_key TEXT NOT NULL, tag TEXT NOT NULL);
CREATE TABLE stats_contrarian (person_key TEXT PRIMARY KEY, answered INTEGER NOT NULL,
  minority INTEGER NOT NULL, score REAL NOT NULL, examples_json TEXT NOT NULL);
CREATE TABLE stats_twins (person_key TEXT NOT NULL, other_key TEXT NOT NULL, shared INTEGER NOT NULL,
  agreement REAL NOT NULL, PRIMARY KEY (person_key, other_key));
CREATE TABLE stats_topic_gaps (tag TEXT PRIMARY KEY, people INTEGER NOT NULL, weeks INTEGER NOT NULL,
  examples_json TEXT NOT NULL);
CREATE TABLE build_info (built_at TEXT NOT NULL, week_count INTEGER NOT NULL, roster_at TEXT);
CREATE INDEX answers_person ON answers(person_key);
CREATE INDEX answers_question ON answers(week_id, qid);
CREATE INDEX groups_group ON question_groups(group_id);
CREATE INDEX quotes_person ON quotes(person_key);
CREATE INDEX tags_tag ON topic_tags(tag);
```

`examples_json` shapes: contrarian `[{"weekId","qid","answer","majority","majorityPercent"}]` (≤ 5);
topic gaps `[{"weekId","qid","personKey","text"}]` (≤ 5).

### Portal seams (Task 0 builds them)

- `portal/src/warehouse.js`:
  `createWarehouse({ container, localPath, refreshMs = 60000, now = Date.now, logger = console })`
  → `{ get(): Promise<DatabaseSync | null> }`. `container` is a ContainerClient for `data`;
  reads blob `walrus.db`. Returns `null` when the blob is missing or the file fails
  `PRAGMA user_version = 1`. Opens read-only.
  `openWarehouseFile(path)` → `DatabaseSync` (tests use it with fixtures).
- `portal/src/pages/index.js` exports `pageRoutes`: an array of
  `{ name, match(pathname) → params | null, handle({ req, url, user, db, params, reports }) → Promise<{ status, html } | { status, json }> }`.
  `app.js` tries each route (signed-in, GET/HEAD) before blob streaming. `db` may be `null`.
- Route files (one owner each): `pages/surveys.js` (`/`), `pages/people.js` (`/people`,
  `/people/{nameSlug}`), `pages/history-api.js` (`/api/history/{dashboardSlug}`),
  `pages/compare.js` (`/compare`), `pages/rules.js` (`/rules`, `/rules/{ruleSlug}`),
  `pages/insights.js` (`/insights`). Task 0 creates each as a stub returning 501.
- `views.js` exports `shell(title, body, user, { styles = [] })` (adds `<link>`s for
  `/assets/{name}.css`), `escapeHtml`, `auDate`, `avatar(name, photoUrl, px)`, `noHistoryPage(user)`.
- `/assets/{file}` serves `portal/public/assets/*.{css,js,svg}` publicly (no data in them).
- Page CSP: `img-src 'self' https://raw.githubusercontent.com` (SSW.People photos);
  `script-src 'self'`.
- Fixture: `portal/test/fixtures/walrus-fixture.sql` (schema + 3 weeks, 6 fake people, one question
  group across 2 weeks, contrarian/twin/gap rows, one blocker, roster for 4 of 6).
  `portal/test/helpers.js` exports `fixtureDb()` → in-memory `DatabaseSync` loaded from
  `templates/warehouse/schema.sql` + the fixture.
- `/api/history/{dashboardSlug}` response (Workstream 4 implements, Workstream 6 consumes):

```json
{ "weekId": "…", "surveyDate": "2026-11-27",
  "questions": { "q2": [ { "weekId": "…", "dashboardSlug": "…", "surveyDate": "2026-05-02", "topic": "…",
      "qid": "q4", "number": 4, "when": "before" | "after",
      "summary": { "type": "choice", "base": 41, "top": [{ "option": "Claude Code", "percent": 63 }] }
              | { "type": "rating", "mean": 4.2, "responseCount": 40 } } ] },
  "people": { "Jane Citizen": "/people/jane-citizen" } }
```
404 `{ "error": "unknown" }` for an unknown slug; 503 `{ "error": "no-history" }` when `db` is null.

---

## Task 0: The contract (orchestrator, integration branch)

**Files:**
- Create: `templates/warehouse/schema.sql`, `portal/src/warehouse.js`, `portal/src/pages/index.js`,
  `portal/src/pages/{surveys,people,history-api,compare,rules,insights}.js` (stubs except surveys,
  which moves the current `/` list unchanged), `portal/public/assets/portal-pages.css` (shared DS
  components: `.card`, `.bar`, `.bar-fill`, `.avatar`, `.grid`, `.muted`, `.tag`, `.table`),
  `portal/test/fixtures/walrus-fixture.sql`, `portal/test/helpers.js`, `portal/test/warehouse.test.js`
- Modify: `portal/src/app.js` (route registry, `/assets/*`, CSP), `portal/src/views.js` (exports),
  `portal/src/config.js` (`dataContainer`), `portal/src/server.js` (wire warehouse),
  `portal/test/portal.test.js`

- [ ] **Step 1: Write failing tests** in `portal/test/warehouse.test.js`:
  `warehouse returns null when blob missing`; `warehouse downloads once then reuses until refreshMs`;
  `warehouse swaps in a new file when the ETag changes`; `warehouse returns null for wrong user_version`;
  `fixture loads and has 3 weeks`. In `portal.test.js`: `unknown stub route returns 501 when signed in`,
  `/assets/portal-pages.css is public`, `/assets/../src/app.js is 404`, `page CSP allows SSW.People photos`.
- [ ] **Step 2:** Run `cd portal && npm test` — new tests FAIL.
- [ ] **Step 3:** Implement the seams above. `warehouse.js` downloads to `${localPath}.tmp`, opens it
  to check `user_version`, then renames over `localPath` and reopens; concurrent `get()` calls share
  one in-flight refresh.
- [ ] **Step 4:** `cd portal && npm test` — all PASS (old tests unchanged and green).
- [ ] **Step 5:** Commit `Lay down the warehouse contract: schema, portal page registry, DB loader`;
  push the integration branch.

---

## Workstream 1: Job pipeline + infra (session "pipeline")

**Files:** `templates/build-consolidated.py`, `templates/test_person_keys.py` (new),
`scripts/rerender-dashboards.js` (new), `test/rerender-dashboards.test.js` (new),
`processor.js`, `processor-lib.js`, `test/processor-lib.test.js`, `upload-dashboard.js`,
`test/upload-dashboard.test.js` (new), `infra/main.bicep`, `infra/modules/dashboardStorage.bicep`,
`infra/modules/portal.bicep`, `infra/modules/managedIdentity.bicep` (reuse for a 2nd identity),
`infra/modules/containerApp.bicep`, `test/bicep.test.js`, `.github/workflows/azure-deploy.yml`,
`docs/how-it-works.md` (a "Cross-survey data" section).

**Interfaces:**
- Consumes: `rebuildWarehouse({ account, credential, workDir, logger }) → Promise<{ ok, reason? }>`
  from `scripts/rebuild-warehouse.js` (Workstream 2). Until merged, guard with
  `fs.existsSync` + `require` so the job runs without it.
- Produces: the `consolidated.json` additions, `week.json`, the blob layout, `DATA_CONTAINER` /
  `RAW_CONTAINER` env in the job and portal, the portal's own identity.

- [ ] **Task 1.1 — person keys + answers in consolidation.** Tests in `test_person_keys.py`:
  `test_person_key_is_sha256_of_lower_trimmed_email` (`" Jane@SSW.com.au "` →
  `sha256("jane@ssw.com.au")`); `test_person_key_name_fallback_strips_ssw_tag`
  (`"Jane Citizen [SSW]"`, no email → `"name:jane citizen"`); `test_answers_cover_every_answered_qid`
  (fixture rows: rating 4 → `{"qid":"q1","value":4}`; multi-select `"1. Copilot CLI;6. Claude Code;"`
  → `options == ["Copilot CLI","Claude Code"]`; free-text → `text`); `test_email_never_in_output`
  (serialised consolidated JSON contains no `@`-address). Implement `person_key(email, name) -> str`
  and `build_answers(extracted, name) -> list` in `build-consolidated.py`; stamp in `build_people` and
  on blockers. Run `python3 templates/test_person_keys.py` and every other `templates/test_*.py` — all PASS. Commit.
- [ ] **Task 1.2 — persist the week.** Tests in `processor-lib.test.js`: `weekManifest builds
  version-1 week.json` (date from `weekId` `2026-11-27-…` → `surveyDate "2026-11-27"`);
  `weekBlobNames lists raw + data paths` for a fake analysis dir; `persistWeek overwrites same weekId`
  (fake container records uploads; second call with a different `dashboardSlug` writes the same
  paths). Implement in `processor-lib.js`: `weekManifest({ weekId, dashboardSlug, dashboardUrl,
  fileName, analysisDateDir, now })`, `weekBlobNames(weekId, rawPath, analysisDir)`,
  `persistWeek({ dataContainer, rawContainer, weekId, rawPath, analysisDir, manifest })`. In
  `processor.js`, after the dashboard deploys and before the recap: find
  `surveys/{deployedSlug}/*/analysis` (newest), `persistWeek`, then `rebuildWarehouse` with a 15-minute
  cap; both best-effort (catch → `console.warn`, add `historyWarning` to the result payload). Commit.
- [ ] **Task 1.3 — reserved slugs.** Test `upload refuses a reserved slug` for each reserved name
  (exit non-zero, message names the slug, nothing uploaded). Export `RESERVED_SLUGS` and check before
  either deploy path. Commit.
- [ ] **Task 1.4 — infra.** `bicep.test.js`: `dashboard storage has raw and data containers, both
  private`; `portal uses its own identity with Blob Data Reader on reports and data only`;
  `container app job gets DATA_CONTAINER and RAW_CONTAINER`; `portal gets DATA_CONTAINER`. Add
  containers to `dashboardStorage.bicep`; a second `managedIdentity` module instance
  (`id-walrus-portal-{env}`) with Reader role assignments scoped to the two containers and Key Vault
  Secrets User; switch `portal.bicep` to it. Keep the job identity's existing Contributor.
  `az bicep build --file infra/main.bicep` succeeds. Update `docs/how-it-works.md`. Commit.
- [ ] **Task 1.5 — re-render every dashboard on deploy ("updates carry through").** New
  `scripts/rerender-dashboards.js` + `test/rerender-dashboards.test.js`. For every
  `data/weeks/{weekId}/` with a `week.json` whose `dashboardSlug` is set: download `consolidated.json`,
  run `python3 templates/build-dashboard.py <consolidated> templates/survey-dashboard.html <tmp>/index.html`,
  and upload **only** `index.html` to `reports/{dashboardSlug}/index.html` with the same content type
  and `title` metadata `upload-dashboard.js` sets (export its `dashboardTitle`). When
  `reports/{dashboardSlug}/walkthrough.mp4` (and `-poster.jpg`) exist, create zero-byte placeholders
  of those names next to the temp `index.html` so the renderer embeds the player; never upload them.
  A week that fails to render is logged and skipped; the run exits non-zero only if every week
  failed. Tests (fake containers + a fake renderer): `rerenders each stored week to its dashboard
  slug`; `uploads only index.html`; `keeps the recap player when the video exists`;
  `skips weeks without dashboardSlug`; `one failed week does not stop the others`. CLI:
  `node scripts/rerender-dashboards.js --account <name> [--only <weekId>]`. Add a step to
  `.github/workflows/azure-deploy.yml` after the job image and portal deploy (same storage access as
  the migrate workflow), and a manual "Re-render dashboards" `workflow_dispatch`. Commit.

## Workstream 2: Warehouse builder + roster (session "warehouse")

**Files:** `templates/warehouse/__init__.py`, `templates/warehouse/build.py`,
`templates/warehouse/stats.py`, `templates/warehouse/roster.py`, `templates/build-warehouse.py`
(CLI), `templates/fetch-roster.py` (CLI), `templates/test_warehouse_build.py`,
`templates/test_warehouse_stats.py`, `templates/test_roster.py`, `templates/fixtures/warehouse/`
(synthetic weeks), `scripts/rebuild-warehouse.js`, `test/rebuild-warehouse.test.js`.

**Interfaces:**
- Consumes: `schema.sql` (Task 0), the contract JSON formats, `ssw_people.py`
  (`fetch_profile_slugs`, `resolve_slug`, `photo_url`), and the CLI
  `python3 templates/enrich-warehouse.py DATA_DIR [--model M] [--max-calls N]` (Workstream 3; skip
  when absent or non-zero).
- Produces: `build_warehouse(data_dir: Path, out_db: Path) -> dict` (summary),
  `fetch_roster(data_dir: Path, opener=urllib.request.urlopen) -> dict`,
  `rebuildWarehouse({ account, credential, workDir, logger, enrich = true })` and a CLI
  `node scripts/rebuild-warehouse.js --account <name> [--no-enrich]` for after the back-fill.

- [ ] **Task 2.1 — build.** Tests: `test_builds_all_tables_from_fixture_weeks` (3 fixture weeks →
  `weeks` 3 rows, `answers` count equals the fixture's answer count);
  `test_rebuild_is_idempotent` (two builds → identical row counts and `stats_*`);
  `test_name_fallback_merges_with_email_key` (week A `name:jane citizen`, week B email key, same
  display name → one `people` row keyed by the email key, all answers re-keyed);
  `test_name_slug_collision_gets_suffix` (two "Sam Smith" with different keys → `sam-smith`,
  `sam-smith-2`); `test_about_classification` (rule/video/task rating headers → `about`, using the
  same regex as `build-dashboard.py`'s `_CONTENT_RATING_RE`); `test_missing_derived_files_ok`.
  Build writes to a temp file then renames; sets `build_info`. Commit.
- [ ] **Task 2.2 — stats.** Tests: `test_contrarian_score` (person in a <25% option on 3 of 12
  answered single-select/rating questions → `score 0.25`, `minority 3`); `test_contrarian_needs_10`
  (9 answered → not ranked); `test_twins_agreement` (same option on 16 of 20 shared → `0.8`);
  `test_twins_need_15_shared`; `test_multi_select_agreement_is_jaccard`; `test_topic_gaps_exclude_week_topics`
  (tag "Claude Code" in `weekTopics` → absent; "Aspire" from 4 people / 3 weeks → `people 4, weeks 3`).
  For ratings, "minority" = the person's value is held by <25% of that question's respondents. Commit.
- [ ] **Task 2.3 — roster.** Tests with a fake opener: `test_finds_static_query_hash_with_crm_nodes`
  (index page-data lists 4 hashes; the one containing `allCRMData` wins);
  `test_joins_by_email_hash_first`; `test_falls_back_to_name`; `test_empty_role_is_unknown`;
  `test_keeps_only_allowed_fields` (no `billingRate`, no social links in output);
  `test_fetch_failure_keeps_previous_roster`. Person page-data is fetched only for respondents not
  already in the previous roster. Commit.
- [ ] **Task 2.4 — rebuild orchestration.** `rebuild-warehouse.test.js` with a fake container:
  `downloads weeks, derived and roster`; `runs enrich, roster, build in order`; `uploads walrus.db
  last`; `enrich failure still builds`; `build failure uploads nothing`. Commit.

## Workstream 3: AI enrichment (session "enrichment")

**Files:** `templates/enrich-warehouse.py`, `templates/warehouse_enrich/` (`candidates.py`,
`gate.py`, `claude.py`, `tags.py`), `templates/test_enrich.py`.

**Interfaces:**
- Consumes: `DATA_DIR/weeks/*/consolidated.json` + `week.json`; existing `derived/*.json`.
- Produces: updated `DATA_DIR/derived/question-groups.json` and `topic-tags.json` (contract
  formats). CLI exits 0 even when the AI is unavailable (writes what it could, logs why).

- [ ] **Task 3.1 — candidates + code gate.** Tests: `test_candidates_by_token_overlap` (Jaccard ≥ 0.4
  on normalised question text, same `type`); `test_candidates_by_rule_url`;
  `test_code_gate_rejects_low_option_overlap` (single-select options overlap 50% → `fail:options`);
  `test_code_gate_rejects_type_mismatch`; `test_rule_ratings_group_by_rule_url_without_ai`
  (`basis "rule-url"`); `test_groups_are_transitive_and_exclusive` (A=B, B=C → one group; a question
  never in two groups). Option overlap = |A∩B| / max(|A|,|B|) on lower-cased options, ≥ 0.6. Commit.
- [ ] **Task 3.2 — AI judge, cached.** Tests with a fake runner: `test_only_uncached_pairs_sent`;
  `test_ai_no_is_respected_even_if_gate_passes`; `test_malformed_ai_json_skips_pair`;
  `test_max_calls_caps_batches`. One `claude -p --output-format json` call per batch of ≤ 40 pairs;
  prompt asks for `[{"pair": "<key>", "same": bool, "reason": str}]`. Group only when AI says same
  **and** gate passes. Commit.
- [ ] **Task 3.3 — topic tags + week topics.** Tests: `test_tags_title_case_max_3`;
  `test_tags_only_for_free_text_answers`; `test_existing_tags_not_resent`;
  `test_week_topics_from_topic_and_rule_title`. One call per week (batch all untagged free-text
  answers of that week). Commit.

## Workstream 4: Portal core pages (session "portal-core")

**Files:** `portal/src/pages/surveys.js`, `portal/src/pages/people.js`,
`portal/src/pages/history-api.js`, `portal/public/assets/people.css`,
`portal/test/pages-core.test.js`. Reads only through `db` (Task 0); the `reports` listing for
plain "older dashboard" rows.

- [ ] **Task 4.1 — All surveys.** Tests: `lists weeks newest first with topic, DD/MM/YYYY date,
  response count and headline`; `lists reports folders with no week as older dashboards`;
  `search filters by topic` (`/?q=aspire`, server-side); `db null falls back to the old plain list`.
  Commit.
- [ ] **Task 4.2 — People.** Tests: `people index lists everyone alphabetically with photo, office,
  weeks answered`; `person page shows every week's answers grouped by week, newest first, with Qn and
  a link to the dashboard`; `person page shows blocker history with who was blocking`;
  `person page shows their top 3 twins and contrarian moments when ranked`; `unknown person 404`;
  `db null shows noHistoryPage`. Commit.
- [ ] **Task 4.3 — History API.** Tests: `history returns other weeks in the same group with
  before/after`; `choice summary is top 3 options with whole percentages on base`;
  `rating summary has mean and responseCount`; `people map links every respondent of that week`;
  `unknown slug 404`; `db null 503`; `JSON content type and no-store cache`. Commit.

## Workstream 5: Portal analysis pages (session "portal-insights")

**Files:** `portal/src/pages/compare.js`, `portal/src/pages/rules.js`,
`portal/src/pages/insights.js`, `portal/public/assets/insights.css`,
`portal/test/pages-insights.test.js`.

- [ ] **Task 5.1 — Compare.** Tests: `compare shows each member week side by side with the same
  option rows in the same order`; `percentages on each week's own base`; `compare without a group
  lists all groups with ≥ 2 weeks`; `unknown group 404`. Commit.
- [ ] **Task 5.2 — Rule feedback.** Tests: `rules index lists every rule with weeks rated and latest
  mean`; `rule page shows each week's rating distribution and that week's comments`. Rule slug = last
  path segment of the rule URL. Comments = free-text answers in a week whose question `about` is
  `rule` or whose text contains that rule URL. Commit.
- [ ] **Task 5.3 — Insights.** Tests: `contrarians ranked by score with up to 5 example questions`;
  `twins lists top pairs by agreement with shared count`; `office lens filters a question's
  distribution by office` (`/insights?qid=…&week=…&by=office`); `role lens groups Unknown last`;
  `lens hidden when no roster`; `topic gaps list tag, people, weeks and up to 5 verbatim examples`;
  `copy contains no morale words` (regex for `risk|problem|negative|morale|attrition`). Commit.

## Workstream 6: Dashboard history + name links (session "dashboard")

**Files:** `templates/build-dashboard.py`, `templates/survey-dashboard.html`,
`templates/assets/walrus-history.js` (inlined by the renderer), `templates/test_dashboard_history.py`,
`test/walrus-history.test.js`.

**Interfaces:** consumes the `/api/history/{dashboardSlug}` response (contract).

- [ ] **Task 6.1 — slots and markers.** Tests: `test_each_beat_has_history_slot_per_qid`
  (`<div class="walrus-history" data-qid="q2" hidden>`); `test_person_names_marked`
  (`data-person="Jane Citizen"` on avatar+name in beats, themes, standouts, people cards, blockers);
  `test_history_script_inlined_once`. Commit.
- [ ] **Task 6.2 — the script.** Tests in `test/walrus-history.test.js` (root `npm test`), loading the JS with a tiny DOM stub (no new deps):
  `test_history_script_noop_on_fetch_failure` (rejected fetch → slots stay hidden, names unchanged);
  `fills slot with "Last time we asked" for before and "Asked again" for after, newest first, with a
  link to /compare?group=…`; `wraps marked names in links from the people map`;
  `dashboard slug taken from the first path segment`. Commit.

---

## Integration (orchestrator, after all workstreams)

- [ ] Merge each workstream branch into the integration branch; resolve seams.
- [ ] Run everything: `cd portal && npm test`; `npm test` (root); `for t in templates/test_*.py; do python3 "$t" || exit 1; done`;
  `az bicep build --file infra/main.bicep`.
- [ ] End-to-end locally: build `walrus.db` from `templates/fixtures/warehouse/`, start the portal
  against it with a fake sign-in, and check `/`, `/people/…`, `/compare`, `/rules`, `/insights`, and a
  dashboard's "Last time we asked" in the browser pane at 1440px and 375px.
- [ ] Open one PR to `main`, then run a review.
