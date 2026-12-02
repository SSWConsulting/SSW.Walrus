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
        $web static site (dashboard + recap video)  +  survey-results/{run}.json
                              │
                 Logic App (same run) ─▶ email (branded HTML, dashboard link)
```

`processor.js` is the orchestrator. It downloads the inbox blob, runs the two Claude
Code skill phases, deploys to the `$web` static-website container, and writes the
result JSON (`survey-results/{RESULT_BLOB}`) that the Logic App reads back and emails.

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
   dashboard to the `$web` container under a per-survey prefix and prints
   `DEPLOYED_URL=…`, which `processor.js` parses.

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
Hot takes → What's next, then People (and **Blockers**, when the survey carries the standing
blocked question) below a divider — in an **SSW Design System
app-shell**: a left sidebar nav + top bar (not top tabs), with the
Tailwind config + `:root` tokens aligned to the DS (primary `#CD4242`, DS radius/shadows,
Inter + IBM Plex Mono). `.ssw-card` is redefined to inherit DS chrome so generated cards
pick it up automatically. Renderer notes worth knowing:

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

The **email** can't use a data URI (Outlook strips them), so `upload-dashboard.js`
publishes `ssw-logo.png` to the web root (`/ssw-logo.png`) on every deploy and
`processor.js` references it by absolute URL derived from the dashboard origin.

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
