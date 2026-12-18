---
name: deliver
description: Deliver a Walrus change end to end and get it live on sswwalrus.com - pick up the GitHub issue (or a plain request), plan, build, test, review it locally, commit to a GitButler lane, publish with butpub, open the PR, squash-merge it, watch the prod deploy, check the change on the live portal with evidence, and close the issue. Use when Brady says "/deliver", "deliver this", "ship this", "get this live", or gives a Walrus issue URL or number to do end to end.
---

# deliver (SSW.Walrus)

Take one Walrus change from request to **live on prod**. Building it is half the job: the job ends when
Brady can see it on https://sswwalrus.com and the issue is closed with evidence.

In this repo, **you merge**. Walrus PRs have no CI checks and no AI reviewer, and Brady merges his own
PRs. When Brady runs `/deliver`, that is his approval to merge and deploy. The local tests and the local
review (steps 4 and 5) are the only gates, so do not skip them.

## Facts about this repo

| What | Value |
|---|---|
| GitHub | `SSWConsulting/SSW.Walrus`. Issues, no project board. YakShaver bug reports arrive as issues with the `YakShaver` label. |
| Version control | GitButler. Never run mutating `git`. Use the `gitbutler` skill. |
| Publishing | **butpub** (`butpub.enabled` is `true`). Never `but push` or `but pr new`. Use the `butpub` skill. |
| Merge | Squash only (`gh pr merge <n> --squash`). Merge commits are off. |
| Deploy | Every push to `main` runs `.github/workflows/azure-deploy.yml` and deploys **prod** (`WALRUS_ENVIRONMENT=prod`, resource group `SSW.Walrus.Prod`). There is no staging step. About 9 minutes. |
| What the deploy ships | The processor image (ACR), the Bicep, the portal code, and a re-render of every stored dashboard with the new `templates/build-dashboard.py`. |
| What the deploy does **not** ship | A new `walrus.db`. The People, Rules and Insights pages read it. See "Changes to walrus.db" below. |
| Live site | https://sswwalrus.com, behind SSW sign-in. Open it in the `SSW` profile of the `browser` CLI. |
| Rules for the code | `.claude/skills/process-survey/survey-rules.md` (the dashboard contract), `docs/how-it-works.md`, and the code comments rule in `~/.agents/AGENTS.md`. |

## Workflow

1. **Understand.** For an issue: `gh issue view <n>`, then assign Brady
   (`gh issue edit <n> --add-assignee bradystroud`). For a plain request, there may be no issue. Do not
   make one unless Brady asks. Write down the acceptance criteria and which area the change is in:
   - **Portal** (`portal/`): the pages at sswwalrus.com.
   - **Dashboard** (`templates/build-dashboard.py`, `templates/survey-dashboard.html`): each week's page.
   - **Pipeline** (`processor*.js`, `templates/build-consolidated.py`, the agents and skills): the weekly run.
   - **Warehouse** (`templates/build-warehouse.py`, `templates/warehouse/`): `walrus.db`.
   - **Infra** (`infra/`, `.github/workflows/`): Azure.
2. **Plan.** Find the code and the existing pattern to copy. For example, the filters on the People page
   copy the year list and search on the Chewing the Fats list. Skip the plan for a small fix.
3. **Build.** Make the change and add a test for it. Keep the CSP rule: no inline styles and no inline
   scripts in portal pages (the tests check this with `assertCspSafe`).
4. **Test.** Run every suite that the change can touch, and all of them when you are not sure:
   - Portal: `cd portal && node --test test/*.test.js`
   - Root (processor, Bicep, Dockerfile, warehouse rebuild): `node --test test/*.test.js`
   - Python: `for t in templates/test_*.py; do python3 "$t" || echo "FAIL $t"; done`
   All must pass. A failure that was there before your change: say so, and do not hide it.
5. **Review it locally.** Read the whole diff yourself. Then get a second opinion:
   `codex review --uncommitted` when Codex is installed, else the `code-review` skill at `medium`. Fix what is
   real. This is the only review the change gets before prod.
6. **See it.** For a portal or dashboard change, look at the page before you commit:
   - Portal page: render the route with the fixture db (`portal/test/helpers.js` `fixtureDb()`), put the
     CSS from `portal/public/` inline in a copy of the HTML (the private browser does not load `file://`
     stylesheets), and take a screenshot with the `capturing-screenshots` skill.
   - Dashboard: `python3 templates/build-dashboard.py <consolidated.json> templates/survey-dashboard.html <out>/index.html`
     with a real week from `surveys/`, then take a screenshot.
   Keep the images in the scratchpad for the PR and the issue.
7. **Commit.** Make a new lane (`but branch new <name>`) and commit only the files this task changed
   (`but commit <lane> -m ... --changes <ids>`). Other lanes and other uncommitted work belong to other
   tasks: leave them. Use the `commit` skill rules for the message, with the attribution lines.
8. **Publish and open the PR.** `butpub publish <lane>`, then
   `gh pr create --head <lane>-pub --base <base from butpub status>`. In the body: what changed and why,
   the tests, `Closes #<n>` when there is an issue, and the step-6 images (`--attach`).
9. **Merge.** `gh pr merge <n> --squash`. Do not wait for checks: there are none.
10. **Watch the deploy.** Find the run: `gh run list --workflow azure-deploy.yml --limit 3`. Its title is the
    PR title with `(#<n>)`. Watch it in the background: `gh run watch <id> --exit-status --interval 30`.
    - It fails: `gh run view <id> --log-failed`. Fix it, and deliver the fix the same way (new commit,
      publish, PR, merge). Prod stays on the last good deploy until then. Tell Brady at once.
    - Deploys run one at a time (the workflow's `concurrency` group). A run that shows `pending` waits
      for the one before it. The newest run holds every change on `main`.
    - "Re-render stored dashboards" fails only when every week failed. Read its summary for single weeks.
11. **Check it live.** Open the changed page on https://sswwalrus.com in the `SSW` profile
    (`browser page open <url> --profile SSW --headless ...`) and test each acceptance criterion on real
    data. Take a screenshot as evidence. A page that needs the new `walrus.db` cannot pass yet: see below.
12. **Close.** With an issue: use the `close-issue` skill with the live screenshot. Then report to Brady:
    the PR, the deploy result, what you saw live, and what you left alone (for example a `walrus.db` rebuild
    that still waits).

## Changes to walrus.db

The portal reads `data/walrus.db` from blob storage. The weekly job rebuilds it after each CTF
(`scripts/rebuild-warehouse.js`). A deploy does not.

- A **portal-only** change that reads columns the db already has: live at the deploy.
- A change to **the builder or the schema**: the portal must work with the old db until the next rebuild
  (the People page does this for the `current` column, for example). Test that case.
  It goes fully live at the next job run: the job rebuilds `walrus.db` with the image of the latest deploy.
  To make it live sooner, ask Brady, then run the **Rebuild walrus.db** workflow
  (`gh workflow run rebuild-warehouse.yml`, `-f enrich=true` to run the AI labels too). It rewrites the db
  that everyone reads. Nobody needs a blob data role for it.
- Before a manual rebuild, find out if job runs are rebuilding (`az containerapp job execution list`, or ask
  the agent that runs a back-fill). A rebuild holds the `walrus.lock` lease, and a job run that waits more
  than 2 minutes for it gives up and ends Cancelled. While job runs come every few minutes, do not
  rebuild by hand: the next job run already uses the new builder.

## Things that are not yours to do

- Do not run the weekly pipeline (`processor.js`, `rerun-survey-weeks.yml`), and do not send email.
  `WALRUS_EMAIL_MODE` is `dev` for a reason.
- Do not change the GitHub repo variables or the Azure resources by hand.
- Do not merge or touch other lanes and PRs.
