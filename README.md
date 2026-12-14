# SSW.Walrus

Turn a survey export (CSV/XLSX, e.g. Microsoft Forms) into a full report in one
command: a branded HTML dashboard told in chapters — attributed responses, themes,
per-person profiles, who is blocked and what by, recommendations — plus a
narrated recap video, deployed to a public URL.

## Install

**Claude Code is the recommended way to run Walrus** — it's the only environment
that gets the full pipeline (parallel analysis agents, recap video, deploy):

```
/plugin marketplace add SSWConsulting/SSW.Walrus
/plugin install walrus@ssw-walrus
```

## Use

In any project, point the one entry-point skill at a survey export:

```
/walrus:generate-report path/to/survey.xlsx
/walrus:generate-report culture.csv worklife.csv focus on burnout
```

That runs everything — four analysis agents in parallel, deterministic
consolidation (bulk data extracted from the raw file, quotes verified against
it), the chaptered HTML dashboard, the narrated recap video, and a surge.sh
deploy — and writes it all to `surveys/<name>/<date>/` in your current
directory. The stages are also installed individually so you can iterate on one
without re-running the rest:

- `/walrus:process-survey` — analysis → dashboard → deploy
- `/walrus:record-walkthrough` — recap video only (e.g. re-record after narration tweaks)
- `/walrus:list-surveys` — what's been processed

## Requirements

| Needed for | Requirement |
|---|---|
| Everything | `python3` |
| XLSX input | `pip install openpyxl` (CSV needs nothing) |
| Recap video (optional) | `ffmpeg`, `npm install` + `npx playwright install chromium` in the plugin dir |
| Narrated voice (optional) | `ELEVENLABS_API_KEY` env var — absent ⇒ captioned silent video. `LOGBOOK_VOICE` picks the ElevenLabs voice id (a default voice is used when unset) |
| Public dashboard URL (optional) | `npx surge login` once (free) or `SURGE_LOGIN` + `SURGE_TOKEN` env vars — absent ⇒ the dashboard is reported as a local `index.html` path |

Everything optional degrades gracefully: with nothing but `python3` you still
get the full dashboard as a local `index.html`.

## Other environments

The skills use the portable SKILL.md format, so Claude Code is not a hard
requirement. Any TUI coding agent with shell access — **OpenCode, Codex, Hermes
Agent, Cursor CLI, Cline, and the rest** — runs the whole pipeline fine: they
execute the same scripts, record the same video, and deploy to surge just like
Claude Code does. Install into whatever agents you use with one command:

```
npx skills add SSWConsulting/SSW.Walrus
```

(via [skills.sh](https://www.skills.sh/), which detects the agents on your
machine). Claude Code stays the *recommended* path only because it runs the four
analysis agents as parallel subagents; other agents run the same analyses
sequentially — same output, a slower analysis phase.

| | Claude Code | Other TUI agents¹ | Claude Cowork | claude.ai chat |
|---|---|---|---|---|
| Install | plugin (above) | `npx skills add SSWConsulting/SSW.Walrus` | Customize → Skills → upload | Settings → Capabilities → upload |
| Analysis + dashboard | ✅ parallel agents | ✅ sequential | ✅ sequential | ⚠️ needs a self-contained skill bundle² |
| Recap video | ✅ | ✅ (if ffmpeg/Chromium present) | ⚠️ maybe (installable in its VM) | ❌ no ffmpeg/Chromium |
| Surge deploy | ✅ | ✅ | ⚠️ awkward (token must reach the env) | ❌ no network |

¹ OpenCode, Codex, Hermes Agent, Cursor CLI, Cline, … These installs ship only
the skill folders, so on first run the skills fetch their helper scripts into
`~/.cache/ssw-walrus` (one shallow clone).

² claude.ai's code-execution sandbox has no network and no runtime package
installs, so the skills' script-fetch fallback can't work there — the skill
folder would need `templates/` bundled inside it before upload. Not currently
packaged; ask if you need it.

Cloning this repo also works — the same skills are picked up from
`.claude/skills/` when you run Claude Code inside it.

## How it works

[`docs/how-it-works.md`](docs/how-it-works.md) walks the pipeline end to end
(analysis → dashboard → recap → email), including the SSW branding and the
SSW.People profile-photo resolution used on the People list and in the video.

## Developing this repo

```bash
# Process a local survey file
SURVEY_FILE=path/to/survey.csv docker compose up

# Or run Claude Code directly
claude -p "/process-survey path/to/survey.csv"
```

Local runs deploy to surge.sh (after a one-time `npx surge login`); without surge
auth the dashboard is generated under `surveys/{name}/{date}/dashboard/` and
reported as a local path rather than published. The notify step is Azure-pipeline-only.

---

# The automated Azure pipeline (optional)

Everything below is the **hands-off weekly automation** SSW runs internally — none
of it is needed to use the skills above. Every Monday at 8am AEST, a Logic App
sweeps a SharePoint folder for new survey files, hands each one to an Azure
Container App Job running the Claude Code CLI, waits for it, and emails the
deployed dashboard link.

SharePoint goes through the Logic App's managed connector (authorised once). Email
goes through Microsoft Graph from a shared mailbox, as the Logic App's own managed
identity, so it never comes from a person and needs no licensed service account. An
Entra admin grants that identity send rights on the one mailbox — see
[`docs/logic-app-setup.md`](docs/logic-app-setup.md).

## Architecture

```
Monday 8am AEST
       │
       ▼
┌───────────────────────────────────┐
│  Logic App  logic-walrus-{env}     │   Recurrence trigger (Mon 8am AEST)
│  Find last Friday's export         │   (name starts with the date)
│  Skip it if already marked done    │
│    → blob: survey-inbox/{file}     │
│    → start the Container App Job   │   (ARM, managed identity)
│    → poll until it finishes        │
└───────────────┬───────────────────┘
                ▼
┌───────────────────────────────────┐
│  Container App Job (processor.js)  │
│  1. Download survey-inbox blob     │
│  2. Claude Code /process-survey    │
│  3. Dashboard → Azure $web         │
│  4. /record-walkthrough recap      │   (only when recapEnabled; off for now)
│  5. blob: survey-results/{run}.json│
└───────────────┬───────────────────┘
                ▼
┌───────────────────────────────────┐
│  Logic App (same run)              │
│  Read the result → email the link  │
│  → mark done in survey-results/    │   (dedup; failures alert, retry by hand)
└───────────────────────────────────┘
```

## Azure Resources

| Resource | Naming | Purpose |
|----------|--------|---------|
| Managed Identity | `id-walrus-{env}` | Auth for all Azure services |
| Key Vault | `kv-walrus-{env}` | Secrets storage (RBAC-enabled) |
| Storage Account | `sawalrus{env}` | Blobs `survey-inbox` (the week's file) + `survey-results` (the run's result JSON) |
| Dashboard Storage | `sawalrus{env}web` | Static website (`$web`) hosting for dashboards |
| Container App Env | `ce-walrus-{env}` | Container runtime environment |
| Container App Job | `job-walrus-{env}` | Claude Code processor |
| Logic Apps | `logic-walrus-{env}-run`, `logic-walrus-{env}` | Run one week (SharePoint → job → email), and the Monday schedule that calls it. Re-run past weeks with the *Re-run survey weeks* GitHub Action |
| API connection | `conn-sharepoint-walrus-{env}` | SharePoint, authorised once |
| Mail identity | `id-walrus-mail-{env}` | Held only by the Logic App. Sends the email from the shared mailbox through Graph |
| Failed-run alert | `alert-walrus-{env}-runs-failed` + `ag-walrus-{env}` | Emails the alert list if a run fails |

The managed identity (shared by the job and the Logic App) is granted **Storage
Blob Data Contributor** on `sawalrus{env}` and `sawalrus{env}web`, and Contributor on
the job (to start it and read its executions) — no keys anywhere.

## Logic App

The SharePoint ingress and the email delivery are one Logic App. Authorising its
SharePoint connection, the sender mailbox, running it by hand, recipients, alerts and turning the recap back
on are all in [`docs/logic-app-setup.md`](docs/logic-app-setup.md).

## Key Vault Secrets

After deployment, populate these in `kv-walrus-{env}`:

| Secret | Value |
|---|---|
| `anthropic-oauth-token` | Claude Code OAuth token |
| `elevenlabs-api-key` | ElevenLabs TTS key (optional — the recap also needs `recapEnabled = true`) |
| `portal-session-key` | 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts the Walrus portal sign-in cookie. Required, or the portal does not start |

## Infrastructure Deployment

### Prerequisites

- Azure CLI installed and logged in
- Resource group created

### Deploy

```bash
# Create resource group
az group create --name rg-walrus-staging --location australiaeast

# Deploy infrastructure
az deployment group create \
  --resource-group rg-walrus-staging \
  --template-file infra/main.bicep \
  --parameters infra/staging.bicepparam   # or infra/prod.bicepparam
```

### Post-Deployment

1. Populate Key Vault secrets (see table above).
2. Register the `ssw-walrus-portal` client in SSW IdentityServer and move the old public
   dashboards — see [The Walrus portal](docs/how-it-works.md#the-walrus-portal-ssw-sign-in).
   (The deploy workflow enables the static website, which now holds only redirects at the
   old dashboard links.)
3. Authorise the SharePoint connection (once), and ask an Entra admin to let the mail
   identity send from the shared mailbox — see [`docs/logic-app-setup.md`](docs/logic-app-setup.md).

## GitHub Actions

The `azure-deploy.yml` workflow builds the image server-side with `az acr build`
(keyless, via GitHub OIDC) and deploys the Bicep (job + Logic App + Walrus portal) and the portal code on pushes to
`main`.

Which subscription it deploys into is driven entirely by repo variables, so
moving environments is a variable flip rather than a code change:

| Repo variable | Default | Notes |
|---|---|---|
| `WALRUS_ENVIRONMENT` | `staging` | Also selects `infra/{env}.bicepparam` |
| `AZURE_RESOURCE_GROUP` | `rg-walrus-staging` | Must already exist |
| `AZURE_SUBSCRIPTION_ID` | — | Target subscription |
| `AZURE_CLIENT_ID` | — | Deploy identity holding the federated credential |
| `AZURE_TENANT_ID` | — | SSW tenant |
| `WALRUS_DEPLOY_CONNECTIONS` | `true` | Set `false` once the SharePoint connection is authorised, if redeploys reset it |
| `WALRUS_EMAIL_MODE` | `dev` | `dev`: the result email goes to `resultEmailTo` only. `prod`: it also goes Bcc to `allStaffEmailBcc` (SSWAll). Run the deploy workflow after you change it |

`ACR_NAME` is derived from `WALRUS_ENVIRONMENT` using the
same naming convention as `infra/modules/*.bicep`, so they never drift.

## Environment Variables

### Container App Job

| Variable | Source | Description |
|----------|--------|-------------|
| `INBOX_BLOB` | Logic App (per run) | Blob name in `survey-inbox` to process |
| `SURVEY_NAME` | Logic App (per run) | Sanitized survey name |
| `FILE_NAME` | Logic App (per run) | Original file name (with extension) |
| `RESULT_BLOB` | Logic App (per run) | Where to write the result JSON in `survey-results` |
| `STORAGE_ACCOUNT` | Bicep | Main storage account (inbox/results) |
| `WALRUS_RECAP_ENABLED` | Bicep (`recapEnabled`) | `true` records the recap video (also needs the ElevenLabs key) |
| `DASHBOARD_STORAGE_ACCOUNT` | Bicep | Storage account that holds the private `reports` container |
| `DASHBOARD_CONTAINER` | Bicep | Private container the dashboards go to (`reports`) |
| `DASHBOARD_BASE_URL` | Bicep | Walrus portal host used to build the dashboard URL |
| `KEY_VAULT_URL` | Bicep | Key Vault URL (for the Claude OAuth token) |
| `CLAUDE_MODEL` | Bicep | Claude model (default: claude-opus-5-5) |
| `AZURE_CLIENT_ID` | Bicep | Managed identity client ID |
