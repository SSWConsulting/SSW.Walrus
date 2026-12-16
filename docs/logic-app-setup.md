# Logic App Setup

The weekly run is two Consumption Logic Apps, deployed by `infra/modules/logicApp.bicep`:

- `logic-walrus-{env}-run` processes **one week**, given its date
  (`{"date": "2026-11-28", "email": true}`) or an exact export name in `file`. `alerts: false`
  sends no email for a week that fails. Definition: `infra/logicapp/workflow.json`.
- `logic-walrus-{env}` is the **Monday schedule**. It works out last Friday and calls the
  run workflow with `email: true`. Definition: `infra/logicapp/weekly.json`.

It needs **no Entra app registration and no admin consent**. SharePoint and Outlook
go through managed API connections that someone authorises once. Calls to Azure
(blob storage, starting the job) use the existing managed identity `id-walrus-{env}`.

```
Mon 8am AEST ─ logic-walrus-{env}
   1. Work out last Friday's date (the CTF day), e.g. 2026-10-23
   → logic-walrus-{env}-run with {date, email: true}
   2. List /Shared Documents/General on the SSW Free Lunch site and keep the
      .csv/.xlsx whose name starts with that date
   3. For that file (with email, skipped if survey-results/processed/{file}.json exists):
        PUT survey-inbox/{file}  →  start job-walrus-{env}  →  poll every 2 min
        →  read survey-results/{run}-{file}.json
        →  success: with email, email the report and write
           survey-results/processed/{file}.json. Without email, nothing more.
        →  failure: email the alert list (no marker, so a re-run retries it)
   4. No file for that Friday: email "No survey file found for Friday {date}"
      to the alert list
```

`General` is the CTF team's archive of every export since 2019. Walrus only
reads it: it never moves, renames or edits a file there. The date in the file
name is what picks the week, so the export must keep the
`YYYY-MM-DD - {topic} - Chewing the Fat 📈.xlsx` naming. Answers that arrive
after Monday 8am aren't in the report.

Separately, an Azure Monitor alert (`alert-walrus-{env}-runs-failed`) emails the
alert list whenever a Logic App run fails outright. It catches the case where the
Outlook connection itself is broken, so the workflow can't send its own alert. It
bills per rule; there is no Log Analytics.

## One-time: authorise the connections

The Bicep creates two connections, `conn-sharepoint-walrus-{env}` and
`conn-office365-walrus-{env}`. They start out unauthenticated.

1. Portal → resource group → open each connection → **Edit API connection**.
2. **Authorize** → sign in → **Save**. The status should show **Connected**.
3. Sign in as the account that should own the run. It needs read/write on the
   Free Lunch document library. The result email is sent **from** whoever
   authorises the Outlook connection. For now that's Eddie; later, an SSW
   service account.

That's a one-off. You only redo it if that account's sign-in stops working
(password reset, account disabled, sessions revoked). If a redeploy turns out to
reset a connection to *unauthenticated*, set the repo variable
`WALRUS_DEPLOY_CONNECTIONS=false`. CI then leaves the connections alone.

## Recipients

`resultEmailTo` and `alertEmailTo` in `infra/{env}.bicepparam` are lists. A deploy
fails until each has at least one address. Both are just Eddie for now.

- **Report:** to send it to SSWAll, edit `resultEmailTo` and redeploy.
- **Alerts:** add or remove people in `alertEmailTo` and redeploy. The same list
  gets the workflow's own alert emails and the Azure Monitor "run failed" alert.

No code changes either way. The emails are sent from whoever
authorised the Outlook connection.

## Running it by hand

Use the GitHub Action **Re-run survey weeks** (Actions → *Re-run survey weeks* → Run
workflow), or from a terminal:

```bash
gh workflow run rerun-survey-weeks.yml -f dates="2026-11-28 2026-11-21" -f email=false
```

- **dates:** one or more Fridays, `YYYY-MM-DD`. Each date picks the export whose name
  starts with it, as the Monday run does. The runs queue and go one at a time
  (each takes about 15-30 minutes).
- **files:** exact export names, separated by `|`. Each one runs that file only. Use it for
  a name that does not start with its date (`zz2024-09-27 - …`) or for a date with two
  exports. A non-breaking space in the name matches a plain space. The name must hold a real
  date: the action refuses `2025-MM-DD - …`, because that week would be stored under the day it
  ran. Rename the export first.
- The action posts the weeks **newest first**. The Logic App holds at most **50** waiting
  runs, so the action refuses a larger batch. Send the next batch when the queue is short.
- **Keep Monday 8am clear.** The weekly run waits in the same queue, behind every week still in
  it. The action warns when a batch could still be running then, but it does not count the weeks
  that are already waiting.
- **alerts off:** sends no email for a week that fails. Its Logic App run ends **Cancelled**,
  with the file and the reason in the *Failed_weeks* step. That includes a week whose dashboard
  went live but whose data was not stored. Use it for a large back-fill, then check the run
  history for cancelled runs. The status is not *Failed* because the Azure Monitor alert emails
  the alert list for that. A run that breaks outright (SharePoint is unreachable, say) still
  ends *Failed* and still alerts.
- **email off (default):** always processes the week, deploys its dashboard to the portal,
  sends no email and writes no done marker. Use it to back-fill past weeks or to rebuild
  a dashboard after a template change.
- **email on:** the same as the Monday run. It sends the report and skips a week
  that already has its done marker.

Common cases:

- **Retry after a failure:** fix the cause, then re-run that date with email on. A failed
  run writes no done marker, so the report goes out.
- **Re-send a report that already went out:** delete
  `survey-results/processed/{file}.json` in the storage account, then re-run with email on.
- **Back-fill old weeks:** run batches of up to 50 dates with email off and alerts off,
  newest first. When an older week has the same topic as a newer one, its dashboard goes to
  `{slug}-{YYYY-MM-DD}`, because a dashboard folder holds one week (see *Dashboard folders*
  in `how-it-works.md`).
- **Run the schedule now:** Portal → `logic-walrus-{env}` → **Run trigger** → *Weekly*.
  It always picks the most recent Friday (on a Friday, that day's).
- **Staging** deploys the schedule **Disabled** (`scheduleEnabled = false`). The run
  workflow stays enabled, so re-running a date works there too.
- **Test without the live folder:** deploy with
  `sharePointFolderPath=/Shared Documents/General/Walrus-Test`, copy a past export
  in, re-run its date, then deploy again with the real path.

## When an alert arrives

The alert email names the file, the job status, the error the job reported (if it
got far enough to write one), the Logic App run id, and the job logs command:

```bash
az containerapp job execution list -n job-walrus-prod -g rg-walrus-prod -o table
az containerapp job logs show -n job-walrus-prod -g rg-walrus-prod --execution <name> --follow
```

The Logic App's **Run history** shows which step failed, and with what inputs and
outputs.

## Turning the recap video back on

The recap code is all still there, just switched off. Once SSW has an ElevenLabs key:

1. Add it to Key Vault as `elevenlabs-api-key`.
2. Set `param recapEnabled = true` in `infra/{env}.bicepparam`.
3. Redeploy. The job records the recap after the dashboard ships, and the email
   says "3-min recap inside" again.

Check the time budget first. Phase 1 (45 min) + phase 2 (25 min) + the recap (25 min)
can exceed the job's 90-minute `replicaTimeout`. Raise `replicaTimeout` in
`infra/modules/containerApp.bicep` (and the Logic App's `Wait_for_job` timeout) to
match.
