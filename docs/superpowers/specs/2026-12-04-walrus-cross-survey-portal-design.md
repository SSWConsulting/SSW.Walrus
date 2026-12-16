# Walrus cross-survey portal — design

Date: 04/12/2026 · Owner: Eddie Kranz · Builds on Brady Stroud's portal (#33, the SSW sign-in portal)

## Intent

Walrus digests one Chewing the Fat (CTF) survey per week and throws its structured data away. Each
dashboard is an island. Eddie wants Walrus to become the one place where any SSW staff member can see
**all** the scans, and look **across** them: one person's answers over every CTF, how the team's
answers on the same question moved, which rules land badly, and who thinks alike. (A year-end
"Walrus Wrapped" builds on this later — #42.)

Every SSW staff member can already open every dashboard, and every dashboard already names people.
So nothing in this design hides data from staff: person pages, blocker history and per-person
insights are all visible to anyone who signs in.

## Goals (all in the first release)

1. **Keep the data.** Every week's structured output is stored durably; the old weeks are
   back-filled (by Eddie, after this work lands, with the existing *Re-run survey weeks* action).
2. **One SQLite database (`walrus.db`)** rebuilt from the stored weeks after every run.
3. **Portal pages**, all behind the existing SSW sign-in:
   - **All surveys** — the list Brady built, enriched (topic, date, response count, headline, search).
   - **Person pages** — one person's answers across every CTF, photo, blocker history, their
     insights (contrarian moments, twins).
   - **Side-by-side compare** — two weeks of the *same* question. Only shown when the questions
     genuinely ask the same thing (see Question matching).
   - **"Last time we asked"** — on a weekly dashboard, a link/summary of the earlier week(s) that
     asked the same question. Loaded live from the portal, so old dashboards pick it up without a
     re-render.
   - **Contrarians** — people who most often sit apart from the team majority, with the questions.
   - **Opinion twins** — for each person, who answers most / least like them.
   - **Office & role lenses** — filter any question's answers by office (Sydney/Brisbane/Melbourne/Newcastle/China…)
     and role (Developers/Designers/Admins/Marketing & Video/Managers, from SSW.People).
   - **Topic gaps** — subjects that keep coming up in free text but have never had their own CTF.
   - **Rule feedback** — per SSW rule, every week it was rated: the ratings and the comments.

## Non-goals

- Opinion drift, tech radar, tool timeline, repeatable-question bank, promise tracker, quote wall,
  MCP server, "my answers" on SSW.People — all declined.
- Quarterly recap video — backlog (#39).
- Walrus Wrapped — backlog (#42). The schema should not block it (per-person, per-year queries over
  `answers`, `quotes` and the stats tables), but no Wrapped pages, prose or caches are built now.
- Staff-directory (Entra/Graph) access. Office and role come from the public SSW.People data.
- Any write path in the portal (reactions, comments, edits). The portal stays read-only.
- Re-running the back-fill. Eddie triggers it after this ships.

## Anti-goals (would be a failure even if it works)

- **A number or quote an AI produced.** Every count, percentage, mean and similarity comes from code
  over the stored data. Every quote shown is verbatim text from a person's own answer cell. The AI
  only *labels* (question matches, topic tags) and its output is checked by code.
- **Comparing two questions that don't ask the same thing.** A wrong comparison is worse than none.
- **Morale / attrition / org-health framing.** Same rule as the dashboards (CLAUDE.md): these are
  tech-topic polls. Contrarian means "answers differently on tech topics", never "a problem".
- **Showing email addresses.** Email is used internally as the cross-week identity key, never shown.
- **Breaking existing dashboard URLs** (`/{slug}/`), the result email links, or Brady's sign-in.

## Constraints (from the existing system)

- Portal: plain Node 22 (`portal/`, no framework), server-rendered strings in `views.js`, strict CSP
  on portal pages (`default-src 'self'` — no inline scripts, no CDNs). Dashboards are streamed from
  the private `reports` container with only `frame-ancestors 'self'` CSP.
- Pipeline: Logic App → `survey-inbox` blob → Container App Job (`processor.js`) runs
  `/process-survey`; `consolidated.json` is built by `templates/build-consolidated.py` (Python,
  stdlib + openpyxl) and currently dies with the container.
- Two different names per week today. The Logic App's `SURVEY_NAME` is the export file name,
  lower-cased, spaces → dashes, and starts with the date (`YYYY-MM-DD …`). The **dashboard URL slug**
  is different: `/process-survey` derives a topic slug (e.g. `ai-config-living-product`) and
  `upload-dashboard.js` deploys under it. A re-run can pick a different topic slug.
- One user-assigned managed identity is shared by the job, the portal and the Logic App, with Blob
  Data Contributor at account scope.
- Raw exports carry `Email` and `Name`; `Name` may carry a `[SSW]` tag (#31).
- SSW.People profiles (GitHub) carry photos but no office or role. The **public SSW.People site**
  does: its Gatsby static-query JSON (`/people/page-data/sq/d/{hash}.json`, node
  `data.allCRMData.nodes[]`) lists ~474 people, current and past, with `fullName`, `location`,
  `role`, `jobTitle`, `isActive`, `id`. Each person's `page-data/{slug}/page-data.json` also carries
  `dataCRM.emailAddress`. The hash changes when the site rebuilds; it is discoverable from
  `/people/page-data/index/page-data.json` → `staticQueryHashes`. About half the nodes have an
  empty `role`.
- Infra is Bicep (`infra/`), deployed by GitHub Actions; one user-assigned managed identity.

## Approaches considered

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| 1 | Summary JSON files loaded into portal memory | No new infra; but every view needs its own pre-baked file, no ad-hoc queries | Rejected |
| **2** | **SQLite file rebuilt after each run, read by the portal** | Real queries, zero new Azure resources or cost, no migrations (rebuilt from scratch); read-only | **Chosen by Eddie** |
| 3 | Azure Postgres Flexible Server | Full DB + writes; new infra, secrets, ~$20–30/mo, migrations — nothing picked needs it | Rejected |

Moving to Postgres later is cheap: the DB is always rebuilt from the stored JSON.

## Design

### 0. What identifies a week

- **`weekId` = the Logic App's `SURVEY_NAME`** (date-prefixed file-name slug, deterministic). It is
  the dedupe key everywhere: storage paths, `surveys.week_id`, the API. Re-running a week overwrites
  the same `weekId`, so a week is never counted twice in contrarians, twins or compare.
- The dashboard URL slug stays as the topic slug (nice URLs, existing email links unchanged) and is
  stored as `surveys.dashboard_slug`. When a re-run deploys under a new slug, the DB points to the
  newest one; the old folder in `reports` is left as is.
- `upload-dashboard.js` refuses reserved slugs (`people`, `rules`, `compare`, `insights`, `wrapped`,
  `api`, `auth`, `healthz`) so portal routes can never collide with a dashboard.

### 1. Storage layout — new private containers (dashboard storage account)

```
raw/                          # job-only: the exports as received (they hold emails)
  {weekId}.{csv|xlsx}
data/
  weeks/{weekId}/
    consolidated.json         # as today + the additions below
    analysis/*.json           # the four agent outputs + context.json (for re-consolidation)
  derived/                    # AI label caches — keyed, append-only, re-used across rebuilds
    question-matches.json
    topic-tags.json
  roster.json                 # office/role snapshot from SSW.People (see Roster)
  walrus.db                   # the built database (latest)
```

`processor.js` uploads `raw/{weekId}` and `data/weeks/{weekId}/` after Phase 1 succeeds
(best-effort: a storage failure is logged and reported in the result, never blocks the email).
Bicep adds both containers.

**Identities.** The portal gets its **own** user-assigned identity with Blob Data **Reader** on
`reports` and `data` only (not `raw`), plus the Key Vault secret. The job keeps the existing identity
(write everywhere).

### 2. `consolidated.json` additions (additive — old fields untouched)

- (`weekId`, `surveyDate` and `dashboardSlug` live in a `week.json` manifest the job writes next to
  `consolidated.json`, since `build-consolidated.py` doesn't know them. See the plan's contract.)
- `people.respondents[].personKey` — `sha256(lower(trim(email)))`, hex. Stamped by
  `build-consolidated.py` from the raw file. Never rendered. When a row has no email, falls back to
  `name:` + normalised name (the `[SSW]` tag stripped, as #31 does).
- `people.respondents[].answers[]` — every answer keyed by `qid` (`{qid, value|text, option?}`), so
  the DB doesn't have to re-match question text. Existing `numericResponses`/`textResponses` stay.

### 3. `walrus.db` schema (built by `templates/build-warehouse.py`, stdlib `sqlite3`)

```
surveys(slug PK, survey_date, topic, title, rule_url, rule_title, response_count, grade, verdict)
questions(qid, slug, number, type, text, summary, options_json, rule_url,  PK(slug, qid))
people(person_key PK, display_name, name_slug UNIQUE, photo_url, office, role)
answers(slug, qid, person_key, value_num, value_text, options_json)   -- one row per cell
quotes(slug, qid, person_key, text, source)        -- surfaced quotes (theme/standout/notable)
blockers(slug, person_key, answer, severity, blocked_by, detail)
question_matches(group_id, slug, qid, confidence)  -- same-question groups (see Matching)
topic_tags(slug, qid, person_key, tag)             -- free-text topic labels
stats_contrarian(person_key, answered, minority, score, examples_json)
stats_twins(person_key, other_key, shared, agreement)
build_info(built_at, weeks, source_etags_json)
```

All `stats_*` tables are computed in Python from `answers`. Indexes on `answers(person_key)`,
`answers(slug, qid)`, `question_matches(group_id)`.

**Rebuild trigger:** at the end of every successful weekly run (and runnable locally / from an
Action for the back-fill). It downloads `weeks/*/consolidated.json`, the derived caches and
`roster.json`, builds into a temp file, sanity-checks it, and uploads `walrus.db` atomically.

### 4. AI enrichment (labels only, cached, verified by code) — `templates/enrich-warehouse.*`

Runs before the rebuild, only for items not already in the cache, via `claude -p` in the job (as
the skills do today).

- **Question matching.** For each new question, candidates are earlier questions with similar text
  (code: token overlap) or the same rule URL. The AI says same / different with a reason. Code then
  requires the same `type` and, for choice questions, ≥ 60% overlap of normalised options. Both must
  agree, else no match. Ratings of the same rule match on rule URL alone.
- **Topic tags.** Each free-text answer gets 0–3 short topic tags (e.g. "Aspire", "Bicep"). Counts
  are computed in code.
- **Topic gaps.** Code ranks tags by number of distinct people and weeks mentioning them, minus tags
  that match a survey's topic/rule. The portal shows the top list with the mentions behind each.
### 5. Roster (office & role) — from public SSW.People data, no directory access

`templates/fetch-roster.py` (stdlib, alongside `ssw_people.py`) runs in the weekly job before the
rebuild:
1. Finds the current static-query hash from the people index page-data, then loads the node list
   (`allCRMData.nodes[]`: `fullName`, `location`, `role`, `jobTitle`, `isActive`).
2. Joins to survey respondents **by email first**: for each respondent not yet in the roster cache,
   fetch their person page-data (`dataCRM.emailAddress`), hash it, and compare to `personKey`. Falls
   back to the same name resolution `ssw_people.py` already uses.
3. Writes `data/roster.json` keyed by `personKey`: `{office, role, jobTitle, ssw_people_slug}`.
   Empty `role` → "Unknown". Only these fields are kept (the feed also carries billing rates and
   social links; never stored).

If the fetch fails, the previous `roster.json` is kept; if there is none, lenses are hidden and
everything else works. The roster is the *current* snapshot: someone who moved offices shows in
their current office.

### 6. Portal

`portal/src/db.js` keeps a local copy of `walrus.db` (`node:sqlite`, read-only). It checks the
blob's ETag at most once a minute on request and swaps in a new copy. If the DB is missing, the
cross-survey pages say "No history yet" and the dashboards still work.

Routes (all GET, signed-in; reserved names are refused by `upload-dashboard.js`, see §0):

| Route | Page |
|---|---|
| `/` | All surveys: every week in `walrus.db` (enriched, searchable) and any `reports` folder with no stored data, in one list, newest first, with a year filter (`?year=2026`) beside it |
| `/people`, `/people/{name-slug}` | People index; person page |
| `/compare?group={id}` | Same question across weeks, side by side |
| `/rules`, `/rules/{rule-slug}` | Rule feedback |
| `/insights` | Contrarians, opinion twins, office & role lenses, topic gaps |
| `/api/history/{dashboard-slug}` | JSON for the dashboard's "Last time we asked" + name→person-page links |
| `/{slug}/…` | Dashboards, unchanged |

Charts on portal pages: HTML/CSS bars (as the dashboards do), no chart library. Any script is a
static file under `portal/public/`. Styling follows the SSW Design System like the dashboards
(Inter, `#CD4242`, DS cards).

### 7. Dashboard changes (`build-dashboard.py` + template)

- **Updates carry through (Brady's suggestion, decided by Eddie 04/12/2026).** Each week's
  `consolidated.json` is the source of truth. On every deploy, every stored week is re-rendered from
  it with the current `build-dashboard.py` (code only, no AI, milliseconds per week) and its
  `index.html` re-uploaded, so template changes reach every past dashboard. Rejected: rendering live
  from JSON in the portal/browser — same result, but a rewrite of the renderer.

- A small "Last time we asked" slot per beat, filled at view time by a same-origin `fetch` to
  `/api/history/{slug}`. Hidden when the fetch fails (surge deploys, no history).
- Every person name/face links to `/people/{name-slug}` when served from the portal (detected at
  view time by the same fetch succeeding); plain text otherwise.
- **Render once, data live.** The slot and the script are in the HTML, so a dashboard needs one
  render with the new template. After that, its history is fetched live, so a 2025 dashboard picks
  up a 2026 repeat of its question without being re-rendered again. The back-fill re-renders every
  past week anyway. The portal does not inject anything into the dashboards it serves.

## Decided by Eddie

- All SSW staff see everything; no redaction, including blocker history with names.
- First release includes everything listed in Goals.
- SQLite, rebuilt per run.
- Back-fill happens after this work lands.
- Walrus Wrapped is deferred to its own PBI (#42).
- No staff-directory (Graph) access; office and role come from SSW.People.
- Work is parallelised across sessions with this session orchestrating.

## Calls made here (Eddie can override)

- Email hash is the cross-week identity; name fallback only when email is missing.
- A week is identified by the Logic App's date-prefixed file-name slug (`weekId`), not the
  AI-chosen dashboard slug.
- The portal gets its own read-only identity; raw exports live in a job-only `raw` container.
- Dashboards with no stored data are still listed on All surveys, plainly.
- Question matching needs AI *and* code agreement; ratings of the same rule match by rule URL.
- "Last time we asked" is fetched live, not baked into the HTML.
- Office/role are the current SSW.People snapshot, joined by email, names as fallback.
- Contrarian = share of answered single-select/categorical/rating questions where the person's answer
  is held by under 25% of respondents (min. 10 answered questions to be ranked).
- Twins = agreement rate on shared structured questions (min. 15 shared to be listed).

## Left to the builder

Page layouts within the DS, SQL/index details, role mapping table contents, caching details, test
fixtures, exact enrichment prompts, error copy.
