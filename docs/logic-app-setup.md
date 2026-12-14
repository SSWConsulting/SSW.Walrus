# Logic App Setup

The weekly run is two Consumption Logic Apps, deployed by `infra/modules/logicApp.bicep`:

- `logic-walrus-{env}-run` processes **one week**, given its date
  (`{"date": "2026-11-28", "email": true}`). Definition: `infra/logicapp/workflow.json`.
- `logic-walrus-{env}` is the **Monday schedule**. It works out last Friday and calls the
  run workflow with `email: true`. Definition: `infra/logicapp/weekly.json`.

It needs **no Entra app registration**. SharePoint goes through a managed API
connection that someone authorises once. Calls to Azure (blob storage, starting the
job) use the managed identity `id-walrus-{env}`. Email goes through Microsoft Graph
`sendMail` from a shared mailbox (`senderMailbox`), as a second managed identity,
`id-walrus-mail-{env}`, that only the Logic App holds.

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
workflow can't send its own alert (the mailbox grant is missing, say). It
bills per rule; there is no Log Analytics.

## One-time: authorise the SharePoint connection

The Bicep creates `conn-sharepoint-walrus-{env}`. It starts out unauthenticated.

1. Portal → resource group → open the connection → **Edit API connection**.
2. **Authorize** → sign in → **Save**. The status should show **Connected**.
3. Sign in as an account that can read the Free Lunch document library.

That's a one-off. You only redo it if that account's sign-in stops working
(password reset, account disabled, sessions revoked). If a redeploy turns out to
reset the connection to *unauthenticated*, set the repo variable
`WALRUS_DEPLOY_CONNECTIONS=false`. CI then leaves it alone.

## One-time: let the mail identity send from the shared mailbox

The email comes **from** the shared mailbox in `senderMailbox`
(`infra/{env}.bicepparam`), never from a person. A shared mailbox needs no licence.
The deploy creates the identity `id-walrus-mail-{env}`. Its IDs are the deployment
outputs `mailIdentityClientId` (app ID) and `mailIdentityPrincipalId` (object ID).

An Exchange / Entra admin (SSW SysAdmins) does this once per environment:

1. Create the shared mailbox, for example `walrus@ssw.com.au`.
2. Let `id-walrus-mail-{env}` send as that mailbox only, with Exchange Online RBAC
   for Applications:

   ```powershell
   Connect-ExchangeOnline
   New-ServicePrincipal -AppId <mailIdentityClientId> -ObjectId <mailIdentityPrincipalId> -DisplayName id-walrus-mail-prod
   New-ManagementScope -Name "Walrus mailbox" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'walrus@ssw.com.au'"
   New-ManagementRoleAssignment -App <mailIdentityClientId> -Role "Application Mail.Send" -CustomResourceScope "Walrus mailbox"
   ```

   Do **not** also grant Graph `Mail.Send` to the identity in Entra. Entra and
   Exchange grants add together, so an Entra grant lets it send as **every**
   mailbox and the scope above no longer limits anything.
3. Check it: `Test-ServicePrincipalAuthorization -Identity <mailIdentityClientId> -Resource walrus@ssw.com.au`
   shows `InScope: True`. A change can take up to an hour to apply.

Until this is done, every email action fails with 403 and the Azure Monitor alert
reports the failed run. To reuse this for another app, give that app its own
identity and its own scope. Do not share `id-walrus-mail-{env}`.

## Recipients

`resultEmailTo` and `alertEmailTo` in `infra/{env}.bicepparam` are lists. A deploy
fails until each has at least one address. Both are just Eddie for now.

- **Report:** to send it to SSWAll, edit `resultEmailTo` and redeploy.
- **Alerts:** add or remove people in `alertEmailTo` and redeploy. The same list
  gets the workflow's own alert emails and the Azure Monitor "run failed" alert.

No code changes either way. The emails are sent from the shared mailbox in
`senderMailbox`.

## Running it by hand

Use the GitHub Action **Re-run survey weeks** (Actions → *Re-run survey weeks* → Run
workflow), or from a terminal:

```bash
gh workflow run rerun-survey-weeks.yml -f dates="2026-11-28 2026-11-21" -f email=false
```

- **dates:** one or more Fridays, `YYYY-MM-DD`. Each date picks the export whose name
  starts with it, as the Monday run does. The runs queue and go one at a time
  (each takes about 15-30 minutes).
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
