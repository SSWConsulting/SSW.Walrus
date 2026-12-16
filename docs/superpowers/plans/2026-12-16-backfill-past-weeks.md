# Back-fill Past Chewing the Fat Weeks — Plan

> **For review by:** Eddie Kranz. The decisions that need an answer are in
> [Decisions for the reviewer](#decisions-for-the-reviewer). Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** Run every past CTF export in the SharePoint folder through Walrus, so that the
cross-survey portal (people, compare, rules, insights) and Walrus Wrapped (#42) have the full
history. This also does the backtest in #18.

**Method:** The method the cross-survey spec chose: the GitHub Action **Re-run survey weeks**,
with email off. Each run stores `data/weeks/{weekId}/`, deploys the dashboard to the portal and
rebuilds `walrus.db`. No new pipeline.

**Spec:** `docs/superpowers/specs/2026-12-04-walrus-cross-survey-portal-design.md` (Goals 1, and
"Back-fill happens after this work lands").

## What the folder holds

From a read-only Graph listing of `SSWFreeLunch / General` on 16/12/2026:

| | Count |
|---|---|
| Workbooks (`.xlsx` / `.csv`) | 412 |
| Distinct dates | 397, from 24/01/2019 to 11/12/2026 |
| Weeks a year | 2019: 45 · 2020: 48 · 2021: 48 · 2022: 51 · 2023: 52 · 2024: 52 · 2025: 52 · 2026: 49 |
| Names with a sort prefix before the date | 3 (`zz2023-12-15 …`, `zz2024-09-27 …`, `za2024-05-09 …`) |
| Names with no real date | 7 (`2025-MM-DD - Design Debt …`, `2025-XX-XX - .NET Aspire CLI …`, `Test.xlsx`, `Untitled form.xlsx`, …) |
| Dates with two files | 8 |
| Dates that are not a Friday | 37 |
| Dates with no "Chewing the Fat" in the name | 84 (mostly 2019–2020 "Free Lunch" forms) |

At 15–30 minutes a week, one run at a time, about 390 weeks take **100–200 hours** of job time
(about 5–8 days of continuous runs).

## Safety: what a back-fill run sends

- **Email off** sends no result email and no blocker email. Both sit in the `Email_requested`
  branch of `infra/logicapp/workflow.json`. A back-fill run writes no done marker.
- **Alerts off** sends no email for a week that fails. The run ends **Cancelled** with the file and
  the reason in its *Failed_weeks* step, so the Logic App run history shows every failure, including
  a week whose dashboard went live but whose data was not stored. It does not end *Failed*, because
  the Azure Monitor runs-failed alert emails the alert list for that.
- Dashboards go to the private `reports` container, behind SSW sign-in, as for every week.

## Fixes already made (before the first run)

These are in the working tree with tests (`npm test`). They must be deployed first.

- [x] **A past week never replaces a newer dashboard.** The skill picks the slug from the topic,
  with no date. Before this fix, a 2024 week on a topic that 2026 repeated would have deployed over
  the 2026 dashboard. Now `upload-dashboard.js` writes the week ID on `{slug}/index.html`
  (`weekid` metadata) and uses the first folder that is empty or holds the same week: `{slug}`,
  then `{slug}-{YYYY-MM-DD}`, then the week ID. The re-render writes the same metadata on the
  existing dashboards. See *Dashboard folders* in `docs/how-it-works.md`.
- [x] **A run can name one exact file.** The run trigger takes an optional `file`, and the action
  takes `files` (separated by `|`). This lets the prefixed names and the dates with two files run.
  The action refuses a name with no date: that week would be stored under the day it ran.
- [x] **Batches fit the queue.** The run trigger queues up to 50 waiting runs (was 20). The action
  refuses a batch larger than that, and posts the weeks **newest first**.
- [x] **Quiet alerts.** `alerts: false` collects the failures and ends the run Cancelled with the
  list, in place of one alert email for each failed week.
- [x] **An old dashboard keeps its URL.** A dashboard from before `weekid` is matched to its week by
  the date in its title, so a re-run replaces it and does not add a second one.
- [x] **One list on the portal.** The home page shows every report in one list with a year filter,
  and no separate "Older dashboards" section.
- [x] **The email data follows a dated folder.** `localSurveySlug()` finds the local
  `surveys/{slug}/` folder when the deploy used `{slug}-{date}`, so the result and blocker emails
  keep their data.

**Change in behaviour:** if a future Monday CTF has the same topic slug as an older week, it now
deploys to `{slug}-{date}`, and the older dashboard keeps the plain URL.

## Steps

### 1. Deploy the fixes

- [ ] Merge the fixes and run **Build & Deploy (Azure)**. Its last step re-renders every stored
  week, which writes `weekid` on the existing dashboards.
- [ ] Check one existing dashboard: its `index.html` blob has `weekid` metadata. (A dashboard with
  no stored week gets it when its week is run again.)
- [ ] Run one date that has no export, with alerts off. Check that its run ends **Cancelled** and that
  the Azure Monitor alert sends no email.
- [ ] Run one stored week with email off and alerts on. Check that its run ends **Succeeded**. Then
  watch the first Monday run: it is the only one that sends no `alerts` value.

### 2. Make the manifest

- [ ] Write `scripts/backfill-manifest.js`. It lists the folder through Graph and writes
  `backfill-manifest.json`: one row per file with the date, the exact file name, `include` or
  `skip`, and the reason. File names and topics only, no answers and no emails.
- [ ] A person reviews the rows that code cannot classify:
  - non-CTF forms (brainstorming votes and retros, "Novated Lease", the 2019 "free lunch this
    week" forms)
  - the `zz` copies, which look like discarded duplicates of another file on the same date
  - the 37 dates that are not a Friday
  - the 8 dates with two files: run one, or both?
  - the 7 undated files: rename the export with its real date, or skip it?
- [ ] The script also computes each file's week ID (`safeSlug` in `processor-lib.js`) and reports
  duplicates. Names that differ only in emoji, punctuation or extension share a week ID, and the
  second run would replace the first one's data.
- [ ] Mark the weeks that are already stored as `skip`.

### 3. Run a pilot

- [ ] Run about 6 weeks, one from each year 2019–2024, with email off and alerts on. Choose complex
  ones (multi-part questions, varied future actions): #18 (Backtest Walrus against past years of
  Chewing the Fat surveys) asks for those to be reviewed.
- [ ] Note the Claude usage of each run from the job logs, and estimate the whole back-fill from it
  before step 5. The back-fill uses the same Claude login as the Monday run.
- [ ] Check each pilot dashboard and its `consolidated.json`:
  - **Email column.** Do old exports have one? Without it, `personKey` falls back to the name, and
    one person splits into two people across the years. This is the largest risk to the People
    pages.
  - **Question types.** Does `build-consolidated.py` classify the old questions correctly (did the
    old forms number their options with `N.`)?
  - **Blocked question.** Does `extract_blockers()` find it, or does the form not have it?
  - **Quotes.** How many does `consolidationNotes.quoteVerification` drop?
  - **Rules.** Do the old rule URLs still resolve?
- [ ] Record each problem as an issue under #18.

### 4. Fix the pilot findings

- [ ] Fix what the pilot found, then run the pilot weeks again.

### 5. Run the back-fill, newest first

- [ ] Send batches of up to 50 weeks, with email off and alerts off, from the newest week back to
  the oldest. The most useful years arrive first, and the newest week on each topic keeps the
  plain slug.

  ```bash
  gh workflow run rerun-survey-weeks.yml -f dates="2026-12-11 2026-12-04 …" -f email=false -f alerts=false
  gh workflow run rerun-survey-weeks.yml -f files="zz2024-09-27 - Autonomy and Approvals - Chewing the Fat 📈.xlsx" -f email=false -f alerts=false
  ```

- [ ] Keep the queue clear for Monday 8am. The weekly report waits in the same queue, and 50 weeks
  take up to 25 hours. Have nothing queued by Sunday night.
- [ ] Send the next batch when the queue is short. A full queue makes the action stop with
  "Could not queue".
- [ ] After each batch, list the **Cancelled** and **Failed** runs in the Logic App run history and
  mark them in the manifest. Open two or three dashboards from the batch and check their quality.
  Stop if several weeks in a row fail: the Claude limit is a likely cause.
- [ ] Optional: raise the run trigger concurrency to 2 for the back-fill. The `walrus.lock` lease
  already keeps the warehouse rebuilds in sequence, and the folder claim keeps two runs out of one
  dashboard folder. Check the Claude rate limits first.

### 6. Finish

- [ ] Run `node scripts/rebuild-warehouse.js --account sawalrusprodweb --enrich-minutes 120` by hand.
  The 6-minute enrichment cap on each run will not have labeled every question. It needs Blob Data
  Contributor and a signed-in `claude` CLI.
- [ ] Run **Re-render dashboards**.
- [ ] Check that the number of stored weeks equals the `include` rows in the manifest.
- [ ] Check that the portal "All surveys" list is usable with about 400 rows.
- [ ] Spot-check People pages for people who split into two (step 3, Email column).
- [ ] Close #18. Tell #42 (Wrapped) that the history is in.

## Not checked yet

- **Which weeks are already stored.** The re-render log of the deploy on 16/12/2026 lists five:
  13/11, 20/11, 27/11, 04/12 and 11/12/2026. Read that log again before the first batch. A stored
  week can run again (same `weekId`) and deploys to the folder it already has, but it costs job time.
- **One orphan folder.** `reports/sophiebot-v2-powered-by-gpt/` is the first run of 20/11/2026. The
  re-run of 14/12 used `sophiebot-v2-gpt/`, before a week kept its folder, so the portal lists the
  week twice. Someone with Blob Data Contributor on `sawalrusprodweb` deletes the orphan folder.
- **The shape of a 2019 export.** Graph file downloads returned 401, so no old file was opened.
  The pilot answers this.
- **Staging.** `sawalrusstagingweb` did not resolve, so staging is possibly not deployed. Then the
  pilot runs on prod (dashboards are behind sign-in, and email is off).

## Decisions for the reviewer

1. **Scope.** All years from 2019 (about 390 weeks), or only from 2023 (about 200)? The
   2019–2020 forms have a different shape and are mostly "Free Lunch" forms.
2. **Who runs it.** The spec says Eddie starts the back-fill. Is that still true?
3. **Dated slug for future repeats.** Is it correct that a future week on a repeated topic gets
   `{slug}-{date}` and the older week keeps the plain URL?
4. **Concurrency.** Keep 1 run at a time, or raise it to 2 for the back-fill?
