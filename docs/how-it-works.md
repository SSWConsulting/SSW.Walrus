# How SSW.Walrus works

SSW.Walrus turns a weekly **"Chewing the Fat" / Free Lunch** survey export (the team's
opinions on one tech topic) into a branded, chaptered HTML **dashboard** and a short
narrated **recap video** (switched off until SSW has an ElevenLabs key), then emails
the deliverable — all hands-off.

This doc explains the end-to-end pipeline and the pieces that are easy to get wrong.
For the Logic App (schedule, connections, alerts, manual runs) see
[`logic-app-setup.md`](logic-app-setup.md).

---

## The pipeline at a glance

```
Mon 8am AEST ─ Logic App ─▶ survey-inbox (blob) ─▶ starts the Container App Job (processor.js)
                              │
   ┌──────────────────────────┴───────────────────────────────────────────┐
   │ Phase 1  /process-survey : analyse → consolidate → render → deploy     │
   │ Phase 2  /record-walkthrough : narrate recap → re-embed → re-deploy    │
   │          (only when recapEnabled + an ElevenLabs key)                  │
   └──────────────────────────┬───────────────────────────────────────────┘
                              │
        private `reports` container (dashboard + recap video)  +  survey-results/{run}.json
                              │
        Walrus portal (App Service, SSW sign-in) serves the dashboards
                              │
                 Logic App (same run) ─▶ email (branded HTML, dashboard link)
```

`processor.js` is the orchestrator. It downloads the inbox blob, runs the two Claude
Code skill phases, deploys to the private `reports` container, and writes the
result JSON (`survey-results/{RESULT_BLOB}`) that the Logic App reads back and emails.

An export with headers and no responses stops the run before Claude starts, and the alert
email says so. Answers from Microsoft Forms can be missing from the workbook until someone
opens it: open it in Excel, check the rows, then re-run the week.

---

## Phase 1 — `/process-survey`

1. **Setup** — validate the CSV/XLSX, classify columns (ratings / single- / multi-select /
   categorical / free-text / admin / metadata), and fetch any `ssw.com.au/rules/*` URL in
   the question headers so the analysis agents know what respondents were rating.
2. **Parallel analysis** — four subagents each write one JSON file into `analysis/`:
   `quantitative.json`, `qualitative.json`, `sentiment.json`, `red-flags.json`.
3. **Consolidation (deterministic script)** —
   `templates/build-consolidated.py` stitches the four agent outputs into a single
   `consolidated.json` with the exact field names the renderers bind to. This is code,
   not the LLM, because pivoting every question's individual responses and every person's
   profile into JSON by hand blew the job's time budget. See
   [Consolidation](#consolidation-build-consolidatedpy) below.
4. **Dashboard (deterministic script)** —
   `templates/build-dashboard.py` fills the placeholders in
   `templates/survey-dashboard.html` from `consolidated.json`. Never hand-edit the
   generated `index.html`; fix the data or the script and re-run.
5. **Deploy** — `node upload-dashboard.js --survey {name} --dir …/dashboard` uploads the
   dashboard to the private `reports` container under a per-survey prefix and prints
   `DEPLOYED_URL=https://{portal}/{survey}/`, which `processor.js` parses. See
   [The Walrus portal](#the-walrus-portal-ssw-sign-in).

## Phase 2 — `/record-walkthrough` (best-effort)

Owned by a **separate skill**. When `WALRUS_RECAP_ENABLED=true` (Bicep `recapEnabled`)
and `ELEVENLABS_API_KEY` is loaded, `processor.js` invokes it
after the dashboard deploys. It builds a plan (`templates/build-walkthrough-plan.py`),
records designed full-screen cards with Playwright + a hash-cached TTS pipeline
(`templates/walkthrough-recorder.mjs`), muxes to one `walkthrough.mp4` with ffmpeg,
re-embeds it in the dashboard (the renderer auto-adds the player when the video is
present), and re-deploys to the **same URL**. It never blocks Phase 1, and there is no
Logic App change — the recap is served from the dashboard link already in the email.

---

## Consolidation (`build-consolidated.py`)

Produces `consolidated.json`. Key behaviours beyond the straight pivots:

- **Profile photos** — resolves every respondent/quote display name to an SSW profile
  photo (see [Branding & people photos](#branding--people-photos)). Writes a central
  `photos` map (`name → url|null`) and stamps `photoUrl` on each `people.respondents[]`.
  `--no-photos` skips the network lookup for offline/local runs.
- **Blockers** — the standing "are you blocked?" question is pulled out of the raw file by
  `extract_blockers()` and rendered on its own tab. Columns are found by header text **and** answer
  vocabulary, never by position: they move between years (index 20-21 in 2026 forms, 18-19 in 2024),
  and on some weeks the week's own topic question also contains the word "block". Verified against 52
  real CTF forms — 52/52 detected, with counts reconciling against a hand-checked 12-month audit of
  3,449 responses. Answers typed into the form's "Other" box are never auto-classified: they go to
  `needsReview` for a person to read, because the prose regularly contradicts the word it opens with.
  `--blocked-by "Adam"` names whoever the question is asked in the voice of, since the file does not
  record who "me" is. No agent sees this question, so it cannot be double-reported on Insights.
- **Stance breakdown (radar data)** — the six-stance breakdown that drives the Stance
  Profile radar comes from the sentiment agent. Runs vary in where they put it and how
  they case the keys, so `extract_stance_breakdown()` searches the known locations and
  **normalises keys to lowercase**. (A run that emitted `"Enthusiasm"` instead of
  `"enthusiasm"` is what previously rendered an empty radar.) If nothing usable is found
  it returns `{}` and the dashboard hides the whole Stance Profile section rather than
  drawing an empty hexagon.

The optional `consolidator` agent only does a light polish pass on synthesis fields
(exec summary, verdict, hard truths); it must not regenerate the bulky arrays.

---

## Dashboard (`build-dashboard.py` + `survey-dashboard.html`)

An **episode in chapters** — The topic → Where the team is at → In their own words →
Hot takes → What's next, then the raw views **All questions** and **People** (and **Blockers**,
when the survey carries the standing blocked question) below a divider — in an **SSW Design System
app-shell**: a left sidebar nav + top bar (not top tabs), with the
Tailwind config + `:root` tokens aligned to the DS (primary `#CD4242`, DS radius/shadows,
Inter + IBM Plex Mono). `.ssw-card` is redefined to inherit DS chrome so generated cards
pick it up automatically. Renderer notes worth knowing:

- **Raw views** — All questions lists every topic question in form order with every answer
  verbatim and who left it blank; each People card lists every question with that person's
  answer or "No answer". Both read one answer matrix (`answer_matrix()`) built from the
  code-extracted arrays, and link to each other (a name opens the person, a Q tag the question).
  "What we asked" in Chapter 1 opens the same answer list per question. Each list starts with a
  chart: a pie for a single choice with 2–5 answers, bars for the rest.
- **Alumni** — `/api/history/{slug}` also names the respondents who have left SSW. `walrus-history.js` moves
  their rows last and tags them, and "Hide alumni" takes them out. Charts and counts still include them.
- **Info** — the last button in the sidebar: data source, file name, dates, and which parts are the
  team's answers and which are AI writing. The renderer reads the week's `week.json` when it sits next to
  `consolidated.json` (`rerender-dashboards.js` puts it there).
- **Back to the portal** — an "All CTFs" button in the top bar links to `/`. It shows only
  when `/auth/me` answers, so it never appears on surge or a local file.
- **Report a bug** — YakShaver's widget, loaded from the same `/auth/me` answer (see
  [Report a bug](#report-a-bug-yakshaver-anywhere)). The dashboard file holds no key.
- **SSW logo** — the official logo (`templates/assets/ssw-logo.png`) is inlined as a
  base64 data URI into the sidebar and footer, so the deployed HTML is self-contained.
- **Chapter 1 primes the reader** — the topic, the rule/video/task boxes and every
  question numbered Q1…Qn in form order (from the code-built catalogue plus the skill's
  `analysis/context.json`). Every later number and quote carries its `Qn` tag.
- **Beats** — Chapter 2 is a run of beats (headline, one chart on the N/A-free base,
  1–2 quotes, "See all answers"). The beat headlines come from the quantitative agent;
  the percentages come from code and `numberCheck` flags any headline number that
  doesn't match.
- **De-emphasised ratings** — the video/rule content ratings come last in Chapter 2 as
  one quiet beat (they rarely carry insight). Same directive is in the analysis prompts.
- **Empty chapters are skipped** — no debates and no standouts means no Hot takes.
  Next buttons chain through the chapters that are present; the URL hash names the
  open chapter.
- **People photos** — each respondent card shows their SSW profile photo via
  `avatar_html()`. If `photoUrl` is null (non-SSW or unresolved name) or the image 404s,
  a `.js-avatar` onerror handler swaps in an initials placeholder — so a wrong photo is
  never shown.
- **Free-text curation** — free-text cards lead with `curated[]` (the AI-picked
  insightful/opinionated responses) under a "Most insightful responses" heading, with a
  "Show all" toggle revealing every raw response.
- **No Notable Quotes section** — dropped as redundant with the theme quotes (the data
  stays in `notableQuotes` for the recap video).
- **Emoji** — decorative emoji were removed from chapter names and headings; meaning is carried by
  the colour system (red/amber/green borders and badges), not icons.
- **Blockers tab** — present only when the survey carries the standing blocked question; the
  nav item and the mobile tab entry are rendered, not hardcoded, so they vanish with it.
- **First paint** — the page draws from its own HTML before any script has run:
  - **Tailwind is compiled, not built in the browser.** `tailwind_block()` runs the Tailwind v3 CLI
    (`tailwindcss` in the root `package.json`) with `templates/tailwind.config.js` over the
    renderer's own source (template, `build-dashboard.py`, `walrus-history.js`) and inlines the
    ~15 KB of minified CSS at the end of `<head>`. Every class on a dashboard is written in those
    files, so the CSS is the same for every week: it is cached under a hash of them in
    `node_modules/.cache/walrus-tailwind/` (never the shared temp dir, where another user could
    plant a file), and a re-render of every week compiles once. Survey text is never scanned, so an
    answer cannot add a CSS rule. With no CLI (`npm install` not run), it prints a warning and
    falls back to the Tailwind Play CDN, which builds the CSS in the browser: 400 KB of
    JavaScript that blocks the page.
  - **Scripts are pinned** (`alpinejs@3.17.6`, `chart.js@4.6.3`, with `integrity` hashes), so
    jsDelivr serves them with a one-year immutable cache and resolves no version range first.
    Chart.js is `defer` and the chart setup runs on `DOMContentLoaded`, so Alpine, which every
    chapter waits for (`x-cloak`), never waits for Chart.js.
  - **Nav buttons carry their look in the HTML.** The sidebar buttons have `class="ds-navitem"`
    and sized icons, and the mobile chapter row has its white bordered chips; Alpine adds only
    the active state. Before, an icon filled the sidebar, and the mobile chips were bare text,
    until Alpine started.
  - `templates/test_dashboard_load.py` pins all three.

![The Blockers tab](https://github.com/SSWConsulting/SSW.Walrus/releases/download/assets/pr25-blockers-tab.png)

*Synthetic data — a real run names real colleagues, so the sample above is invented.*

---

## Recap video (`walkthrough-recorder.mjs`)

Content-first showcase of what the team said, attributed by name. Branding parity with
the dashboard:

- **Logo watermark** — the SSW logo (`ssw-logo-mono.png`, inverted to white) sits in the
  corner of every card.
- **People photos** — pull-quote and montage cards show the speaker's SSW profile photo
  via `avatarHtml()`: initials sit behind, the photo layers on top and hides itself
  (`onerror`) if it 404s, so unresolved names degrade to initials with no load-timing
  races. Photos flow in from the `photos` map via `build-walkthrough-plan.py`.

---

## Branding & people photos

**Logo assets** live in `templates/assets/`:

| File | Where it's used |
|---|---|
| `ssw-logo.png` (colour) | Dashboard header/footer (base64), email (hosted URL) |
| `ssw-logo-mono.png` (black) | Recap video watermark (inverted to white on dark cards) |

The **email** can't use a data URI (Outlook strips them), so `processor.js` references
`/ssw-logo.png` by absolute URL at the dashboard origin. The Walrus portal serves that one
file without a sign-in (`portal/public/ssw-logo.png`); surge deploys copy it to the root.

**Profile photos** come from the public
[`SSWConsulting/SSW.People.Profiles`](https://github.com/SSWConsulting/SSW.People.Profiles)
repo, where each person is a `First-Last` folder with a photo at
`{First-Last}/Images/{First-Last}-Profile.jpg`. `templates/ssw_people.py` (a port of
SSW.Tiger's `sswPeopleResolver`) fetches the folder list once and resolves a display
name to a slug:

1. exact first **and** last name match → use it;
2. else last name matches and exactly one profile has it → use it (handles nicknames,
   e.g. "Tom Iwainski" → `Thomas-Iwainski`);
3. else `null` → the renderer shows initials (never a guessed URL, which could point at
   the wrong person).

Everything is best-effort: if GitHub can't be reached (offline, rate-limited), every name
resolves to `null` and the dashboard/video simply show initials, exactly as before. Set
`GITHUB_TOKEN` to raise the API rate limit.

---

## Result email

The Logic App is a dumb renderer. The result JSON carries a plain-text `message`
and a branded `emailHtml`; the Logic App's Outlook *Send an email (V2)* body is
`emailHtml`. The HTML **layout lives in `templates/email.html`** — a light, standard-SSW,
table-based design (logo, red accent rule, charcoal heading, one meta line, an optional
one-line verdict, one red button, thin footer; SSW palette only). `buildEmail()` in
`processor-lib.js` just fills the placeholders (`{{LOGO_BLOCK}}`, `{{META}}`,
`{{VERDICT_BLOCK}}`, `{{DASHBOARD_URL}}`, …).

To restyle the email, edit `templates/email.html` (keep it table-based + inline styles —
Outlook ignores `<style>` blocks, flexbox, grid). To change what data goes in, edit
`buildEmail()`. Either way, redeploy — no Logic App change unless you rename a field it reads
(`dashboardUrl`, `topic`, `emailHtml`, `error`).

---

## The Walrus portal (SSW sign-in)

Dashboards name every respondent, so they are not public. The Container App Job uploads
them to the **private** `reports` container. The Walrus portal (`portal/`, an App Service
web app) signs SSW staff in and streams the files from that container. It follows the
SSW.Tiger portal's sign-in rules, but has no user store.

- **Sign-in:** SSW IdentityServer (`identity.ssw.com.au`), Authorization Code + PKCE S256,
  public client `ssw-walrus-portal`, scopes `openid profile email`. No API scope, so
  IdentityServer makes no `Register` / `MyRoles` calls to the portal.
- **Who gets in:** a signed `email_verified=true` claim AND an `@ssw.com.au` email, the
  same rule as SSW.Tiger. The IdentityServer client allows every provider (Apple, Google,
  GitHub, Microsoft for any account), so this check is the only gate. Known gap, accepted
  as on Tiger: IdentityServer confirms an email once, so a leaver who added a Google or
  GitHub sign-in with their `@ssw.com.au` address keeps access after their SSW account is
  disabled.
- **Session:** an AES-256-GCM encrypted, `HttpOnly`, `Secure`, `SameSite=Lax` cookie that
  lasts 12 hours. There is no session store. The key is the `portal-session-key` Key Vault
  secret. Rotate it to sign everyone out.
- **Sign-out:** clears the cookies and sends the user to IdentityServer's end-session
  endpoint with an `id_token_hint` (kept in its own encrypted cookie, used for nothing
  else). IdentityServer then shows a "return to SSW Walrus" link; it does not redirect
  by itself.
- **Public without sign-in:** `/healthz`, `/portal.css`, `/ssw-logo.png` (the result
  email loads the logo), `/walrus.js` and `/yakshaver.js` (no key in it).
- **Routes:** `/` lists the surveys (newest first, titles from blob metadata that
  `upload-dashboard.js` sets). `/{survey}/…` streams the dashboard files, with range
  requests for the recap video. Text (the dashboard HTML, and the portal's own pages over
  1 KB) is gzipped for a browser that accepts it; a dashboard is 200 KB to 1 MB+ of HTML
  and gzips to about a fifth. Images and video are sent as they are, so ranges stay byte
  ranges.

### One-off setup per environment

1. Create the cookie key (before the first deploy, or the portal does not start):
   ```bash
   az keyvault secret set --vault-name kv-walrus-<env> --name portal-session-key \
     --value "$(openssl rand -base64 32)"
   ```
2. Register the `ssw-walrus-portal` client in SSW.IdentityServer (`appsettings.json`
   `Clients.SSWWalrusPortalClient` + `Applications.SSWWalrusPortal`, and the per-environment
   redirect URIs in `.github/.env.*`). Redirect URI `{origin}/auth/callback`, post-logout
   URI `{origin}/auth/signed-out`. The `Applications` entry is required: without it a
   first-time user fails at sign-in.
3. Move the old public dashboards (see below).

The portal origin defaults to `https://app-walrus-portal-<env>.azurewebsites.net`.

### Custom domain (sswwalrus.com)

| Environment | Origin | Other hosts (redirect to the origin) |
|---|---|---|
| prod | `https://sswwalrus.com` | `www.sswwalrus.com`, `app-walrus-portal-prod.azurewebsites.net` |
| staging | `https://staging.sswwalrus.com` | `app-walrus-portal-staging.azurewebsites.net` |

Bicep binds each custom hostname to the web app with a free App Service managed certificate
(`infra/modules/portal.bicep`, `portalSniBinding.bicep`). There are two lists:

- `portalNewCustomDomains`: hosts to bind for the first time. App Service issues a managed
  certificate only for a hostname that is already bound, so the deploy binds the host without
  TLS, issues the certificate (`{host}-app-walrus-portal-{env}`), then turns on TLS.
- `portalCustomDomains`: hosts whose certificate exists. The deploy adopts the certificate by
  that name and binds with TLS in one step, so HTTPS stays up during the deploy. After the
  first deploy of a new host, move it to this list. If a host is in this list but has no
  binding yet, the certificate step fails.

SysAdmins bound `sswwalrus.com` by hand with the certificate
`sswwalrus.com-app-walrus-portal-prod`. That is the name Bicep gives, so it goes straight in
`portalCustomDomains`.

The
app redirects every host except the origin to the origin (`PORTAL_ALIAS_HOSTS`), so old
links and sent emails still work and the sign-in cookie has one home. Do the steps in this
order. If a deploy lists a domain before its DNS records exist, the deploy fails. If the
origin changes before IdentityServer knows it, sign-in fails.

1. **DNS** (the `sswwalrus.com` Azure DNS zone). `<id>` is the web app's
   `customDomainVerificationId` (deploy output `portalCustomDomainVerificationId`). The apex
   needs an A record, because a zone apex cannot hold a CNAME. Its IP is what the
   azurewebsites.net name resolves to (`dig +short app-walrus-portal-prod.azurewebsites.net`).

   | Name | Type | Value |
   |---|---|---|
   | `@` | A | prod web app inbound IP |
   | `asuid` | TXT | prod `<id>` |
   | `www` | CNAME | `app-walrus-portal-prod.azurewebsites.net` |
   | `asuid.www` | TXT | prod `<id>` |
   | `staging` | CNAME | `app-walrus-portal-staging.azurewebsites.net` |
   | `asuid.staging` | TXT | staging `<id>` |

2. **IdentityServer.** Add the new redirect URIs to `Clients.SSWWalrusPortalClient` next
   to the old ones (`{origin}/auth/callback` and `{origin}/auth/signed-out`), and set
   `Applications.SSWWalrusPortal.AppUrl` to the new origin. Keep the old URIs until the
   switch is done.
3. **Bicepparam.** In `infra/<env>.bicepparam`:
   ```bicep
   param portalOrigin = 'https://sswwalrus.com'               // staging: 'https://staging.sswwalrus.com'
   param portalCustomDomains = [ 'sswwalrus.com' ]
   param portalNewCustomDomains = [ 'www.sswwalrus.com' ]     // staging: [ 'staging.sswwalrus.com' ]
   ```
   Deploy. The Container App job takes the new host for its dashboard links from the same
   value, so new result emails link to the new domain.
4. **Check** that sign-in works on the new origin and that the old azurewebsites.net link
   redirects to it.

5. **Move new hosts** from `portalNewCustomDomains` to `portalCustomDomains`. While a host
   stays in the new list, each deploy turns its TLS off and on again.

### Moving the old public dashboards

`scripts/migrate-dashboards.js` moves the dashboards that were published to `$web` before
the portal existed. The usual way to run it is the GitHub Action **Migrate old dashboards**
(mode `plan`, `copy` or `copy-and-replace`). It runs as the deploy identity, so nobody needs a
blob data role. Run `copy` first, check the dashboards on the portal, then `copy-and-replace`.

From a terminal (needs Storage Blob Data Contributor on the account). Each step changes
nothing without its flag:

```bash
node scripts/migrate-dashboards.js --account sawalrus<env>web --portal-origin https://<portal>            # plan
node scripts/migrate-dashboards.js ... --copy    --manifest manifest.json   # copy + verify into reports
node scripts/migrate-dashboards.js ... --replace --manifest manifest.json   # delete public copies, leave redirects
```

`--replace` leaves one `{survey}/index.html` in `$web` that redirects to the portal, so
links in old emails still work after a sign-in. That is why the deploy workflow keeps the
static website enabled.

### Who reads the dashboards

The portal writes one JSON line to stdout for each sign-in (`SignIn`) and each dashboard opened
(`DashboardView`, with the survey). Both carry the person's email. The recap video and other files
are not counted. A diagnostic setting sends the portal's console and HTTP logs to the
`log-walrus-<env>` Log Analytics workspace (`infra/modules/monitoring.bicep`), kept for a year.
Only the portal logs go there: the Container App Job's output stays out, because it is large.

The saved queries are in `infra/queries/portal-usage.kql`: every event, who opened each dashboard,
and readers per dashboard. Open the workspace's **Logs** blade in the Azure portal and paste one.

### Report a bug (YakShaver Anywhere)

Signed-in SSW staff see YakShaver's **"Report a bug"** button at the bottom right of every portal
page and every dashboard. They record their screen, and YakShaver turns the recording into a
backlog item. It is the same widget as in SSW TimePro.

- **Config:** the portal app setting `YAKSHAVER_EMBED_KEY` (a public `yak_pub_…` key), set from
  `portalYakShaverEmbedKey` in the bicepparam. Empty means no widget. `YAKSHAVER_EMBED_URL` changes
  the script (default `https://portal.yakshaver.ai/embed.js`). A key that is not `yak_pub_…`, or a
  script URL that is not HTTPS, stops the portal at startup.
- **How it loads:** `/auth/me` returns `yakshaver: { scriptUrl, key }` to a signed-in user when the
  key is set. `walrus.js` (portal pages) and the dashboard's `/auth/me` callback then add
  `/yakshaver.js`, which adds `embed.js` with the key. So the dashboard HTML holds no key, past
  dashboards pick up a new key without a re-render, and surge or a local file never loads it.
  Dashboards rendered before this change need one re-render to get the loader.
- **CSP:** when the key is set, the portal page CSP adds the widget origin to `script-src` and
  `frame-src`. `embed.js` styles its button with `adoptedStyleSheets`, so `style-src 'self'` stays.
  Dashboards are served with `frame-ancestors 'self'` only, so they need no change.
- **Recorder window:** `yakshaver.js` sets `data-yak-recording-surface="window"`. "Start
  recording" opens a small YakShaver window, the reporter shares the Walrus tab, and they stop and
  review in that window. Every portal link is a full page load, which ends an inline recording, so
  the window lets a reporter move across pages while they record. Keep the recorder window open
  until you stop.
- **Context on the work item:** `app`, `page` (portal or dashboard), `path`, `viewport`, and on a
  dashboard `survey`, `surveyDate` and `chapter` (from the `walrus-survey` / `walrus-date` metas
  and the URL hash). `start` and `end` send a snapshot. Each page that loads during a recording
  rejoins it through YakShaver's `resume` callback (SSW.YakShaver #4595) and attaches an "Opened
  {path}" event. A chapter change attaches an event too. No email, name or answer goes in, because
  `SSWConsulting/SSW.Walrus` is a public repo. The recording itself shows the screen, so tell
  reporters not to record people's answers.
- **Limits:** the browser must allow the popup (it opens from the click, so it normally does).
  Phones get YakShaver's upload fallback, not screen capture.

---

## Cross-survey data

Each dashboard used to be an island: its structured data died with the job's container.
Every week is now kept, so the portal can look across weeks (people, compare, rules,
insights) and every past dashboard can be re-rendered when the template changes.

### A person's annual review (`/people/{slug}/annual-review`)

A tab next to a person's Overview, for their annual review. For one year (the latest they answered
by default, `?year=` for another) it shows:

- the totals: CTFs answered of those held since their first one, the average value they gave next
  to the team's average over the same CTFs, written answers, answers the dashboards quoted, and
  weeks blocked (answers typed into "Other" are not counted);
- the CTFs they rated highest and lowest for value, up to 3 of each, next to the team's average;
- the CTFs where their value rating was furthest from the team's;
- their quotes from the dashboards, the weeks they missed, and every value rating they gave.

"Value" is the form's "rate the value of this week's task" rating: a question the warehouse tags
`about = 'task'` (the first one in form order, when a form has two). A week with no such question
counts as held and answered, but has no rating.

### What is kept, and where

In the dashboard storage account (`sawalrus<env>web`), next to `reports`:

```
raw/{weekId}.{csv|xlsx}                     the export as received (holds emails) - job only
data/weeks/{weekId}/week.json               manifest: weekId, surveyDate, dashboardSlug, dashboardUrl, fileName, processedAt
data/weeks/{weekId}/consolidated.json       as built by build-consolidated.py
data/weeks/{weekId}/analysis/{name}.json    the four agent outputs + context.json (nothing else)
data/derived/*.json, data/roster.json       AI label caches + office/role snapshot (the warehouse rebuild)
data/walrus.db                              the SQLite database the portal reads
```

- **`weekId`** is the Logic App's date-prefixed file-name slug (`SURVEY_NAME`, e.g.
  `2026-11-27-ctf-ai-cli-tools`). Re-running a week writes the same paths, so it is never
  counted twice. `dashboardSlug` is the topic slug the dashboard was deployed under; a re-run
  under a new slug just updates `week.json` (the old `reports` folder stays).
- **Identity across weeks:** `build-consolidated.py` stamps each `people.respondents[]` (and
  each `blockers.people[]` / `needsReview[]`) with a `personKey`: the sha256 of the lower-cased,
  trimmed email. The email itself is never written out. A row with no address (old exports,
  or Forms' own `anonymous`) gets `name:` + the normalised name (lower-case, `[SSW]` tag
  stripped). A row with neither (an anonymous Forms row, shown as "—") gets `personKey: null`
  and no answers, so nameless rows never merge into one fake person. Each respondent also gets `answers[]` (`{qid, value, text, options}`, one per
  answered topic question, `qid` as in `context.questions[]`), so the database never has to
  re-match question text.

### When it is written

After the dashboard deploys (and before the optional recap), `processor.js`:

1. uploads `raw/{weekId}` and `data/weeks/{weekId}/` (`week.json` last, so a half-stored week
   is never picked up). Only `consolidated.json` and the five known analysis files are kept,
   and any email address in them (the agents read the raw file; a respondent may type one) is
   replaced with `[email removed]` first, so `data/` never holds an address. Then it
2. calls `rebuildWarehouse()` from `scripts/rebuild-warehouse.js` when that file is in the
   image, which rebuilds `data/walrus.db` from every stored week.

Both are best-effort under one 15-minute cap (`HISTORY_TIMEOUT_MS`; the job's
`replicaTimeout` of 100 minutes covers both dashboard phases plus this). A failure is logged and
returned as `historyWarning` in the result JSON; the dashboard and the email are unaffected.
A local run without `DASHBOARD_STORAGE_ACCOUNT` skips the step.

### Who can read it

| Identity | Access |
|---|---|
| `id-walrus-<env>` (the job, the Logic App) | Blob Data Contributor on the whole account |
| `id-walrus-portal-<env>` (the portal only) | Blob Data **Reader** on `reports` and `data` (never `raw`), Key Vault Secrets User |
| the deploy identity (GitHub Actions) | reads the account key, for the migrate and re-render workflows |

The job gets `DATA_CONTAINER` and `RAW_CONTAINER`; the portal gets `DATA_CONTAINER`.

### Updates carry through: re-rendering past dashboards

`scripts/rerender-dashboards.js` re-renders every stored week from its `consolidated.json`
with the current `build-dashboard.py` and uploads only `reports/{dashboardSlug}/index.html`
(same content type and `title` / `weekid` metadata as `upload-dashboard.js`). When the week has a recap
video, zero-byte placeholders of `walkthrough.mp4` / `walkthrough-poster.jpg` sit next to the
temporary page so the player stays in; the video itself is never touched. Code only, no AI.
When several weeks share a slug (an old week re-run under a slug a newer one used), only the
week processed most recently (`week.json` `processedAt`) is rendered there.

It runs as the last step of every **Build & Deploy (Azure)** run, and by hand from the GitHub
Action **Re-render dashboards** (optionally one `weekId`). A week that fails is logged and
skipped; the run fails only when every week it tried failed (or `--only` names no stored week). From a terminal (needs Blob Data
Contributor, or `DASHBOARD_STORAGE_KEY`):

```bash
node scripts/rerender-dashboards.js --account sawalrus<env>web [--only <weekId>]
```

### Dashboard folders

A folder in `reports` holds one week. `upload-dashboard.js` writes the week ID (`weekid`
blob metadata) on `{slug}/index.html`, and the re-render writes it too. `processor.js` gives the
week ID to the upload in `WALRUS_WEEK_ID`.

A week that already has a folder (any `index.html` with its `weekid`) always deploys there again.
The skill picks the topic slug on each run and can pick another one on a re-run, so without this
the emailed link would break and the old folder would stay on the portal as a second copy.

Otherwise a deploy uses the first of these folders that is empty or already holds the same week:

1. `{slug}`, the topic slug
2. `{slug}-{YYYY-MM-DD}`, with the date from the week ID
3. the week ID itself

So a past week that runs after a newer week on the same topic never replaces it. A folder
with no `weekid` (a dashboard from before this rule) is the week's own when the date in its title,
`… (DD/MM/YYYY)`, is the week's date. Otherwise it counts as another week's. The upload
claims an empty folder with a conditional write, so two runs never share one. A hand deploy
with no `WALRUS_WEEK_ID` goes by the date in its own title: to `{slug}` when that is empty or shows
the same date, else to `{slug}-{YYYY-MM-DD}`. When it can't tell which week it is, it stops and asks
for `WALRUS_WEEK_ID`.

### Reserved dashboard slugs

The portal owns `/people`, `/rules`, `/compare`, `/insights`, `/wrapped`, `/api`, `/auth`,
`/assets` and `/healthz`, so `upload-dashboard.js` refuses those survey names, and the
re-render counts a stored week with one of them as failed and never uploads it.
