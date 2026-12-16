const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const load = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'infra', 'logicapp', name), 'utf8'));
// workflow.json runs one week given its date; weekly.json is the Monday schedule that calls it.
const def = load('workflow.json');
const weekly = load('weekly.json');

// Depth-first search through actions, If/else branches and scopes.
function findAction(node, name) {
  const pools = [node.actions, node.else && node.else.actions].filter(Boolean);
  for (const pool of pools) {
    for (const [key, action] of Object.entries(pool)) {
      if (key === name) return action;
      const hit = findAction(action, name);
      if (hit) return hit;
    }
  }
  return null;
}

function allActions(node, out = []) {
  const pools = [node.actions, node.else && node.else.actions].filter(Boolean);
  for (const pool of pools) {
    for (const [key, action] of Object.entries(pool)) {
      out.push([key, action]);
      allActions(action, out);
    }
  }
  return out;
}

test('test_trigger_is_monday_8am_aest', () => {
  const trigger = weekly.triggers.Weekly;
  assert.equal(trigger.type, 'Recurrence');
  assert.deepEqual(trigger.recurrence, {
    frequency: 'Week',
    interval: 1,
    schedule: { weekDays: ['Monday'], hours: ['8'], minutes: [0] },
    timeZone: 'AUS Eastern Standard Time',
  });
});

test('test_trigger_runs_one_at_a_time', () => {
  assert.equal(weekly.triggers.Weekly.runtimeConfiguration.concurrency.runs, 1);
});

test('test_week_run_takes_a_date_or_a_file_and_runs_one_at_a_time', () => {
  const trigger = def.triggers.manual;
  assert.equal(trigger.type, 'Request');
  assert.equal(trigger.operationOptions, 'EnableSchemaValidation');
  // A date, or an exact file name for exports whose name does not start with the date.
  assert.deepEqual(trigger.inputs.schema.required, []);
  assert.equal(trigger.inputs.schema.properties.file.type, 'string');
  assert.equal(trigger.inputs.schema.properties.email.type, 'boolean');
  assert.equal(trigger.inputs.schema.properties.alerts.type, 'boolean');
  // Logic Apps refuses 'pattern' in a Request trigger schema when schema validation is on,
  // so the date format is checked by the caller (rerun-survey-weeks.yml), not here.
  assert.equal(trigger.inputs.schema.properties.date.type, 'string');
  assert.ok(!JSON.stringify(trigger.inputs.schema).includes('"pattern'));
  // Back-filled weeks queue behind each other instead of starting the job in parallel.
  assert.equal(trigger.runtimeConfiguration.concurrency.runs, 1);
  // rerun-survey-weeks.yml refuses a batch larger than this.
  assert.equal(trigger.runtimeConfiguration.concurrency.maximumWaitingRuns, 50);
  assert.equal(findAction(def, 'Survey_date').inputs, "@triggerBody()?['date']");
});

test('test_monday_schedule_calls_the_week_run_with_email', () => {
  const call = weekly.actions.Run_week;
  assert.equal(call.type, 'Workflow');
  assert.equal(call.inputs.host.triggerName, 'manual');
  // logicApp.bicep replaces the placeholder with the week run's resource ID.
  assert.equal(call.inputs.host.workflow.id, '__RUN_WORKFLOW_ID__');
  assert.deepEqual(call.inputs.body, { date: "@outputs('Survey_date')", email: true });
  assert.deepEqual(call.runAfter, { Survey_date: ['Succeeded'] });
});

test('test_week_run_replies_at_once_so_the_schedule_call_succeeds', () => {
  // A Workflow action fails with NestedWorkflowDoesNotContainResponseAction when the
  // called workflow never replies. Azure refuses a Response action on a trigger with a
  // concurrency limit unless the Response is asynchronous: the trigger then replies 202
  // with the run ID at once, and the caller polls until this action runs.
  const reply = def.actions.Accepted;
  assert.equal(reply.type, 'Response');
  assert.equal(reply.operationOptions, 'Asynchronous');
  assert.equal(reply.inputs.statusCode, 200);
  assert.deepEqual(reply.runAfter, { Survey_date: ['Succeeded'] });
});

test('test_survey_date_is_most_recent_friday_in_aest', () => {
  // dayOfWeek: Sun=0 … Sat=6. (day + 2) % 7 is the days back to Friday: Mon → 3.
  const date = weekly.actions.Survey_date.inputs;
  assert.ok(date.includes("convertFromUtc(utcNow(), 'AUS Eastern Standard Time')"));
  assert.ok(date.includes('mod(add(dayOfWeek('));
  assert.ok(date.includes(", 2), 7)"));
  assert.ok(date.includes("'yyyy-MM-dd'"));
});

test('test_filter_picks_only_last_fridays_survey', () => {
  // General holds every CTF export since 2019; only the one named for last Friday counts.
  const where = findAction(def, 'Filter_surveys').inputs.where;
  for (const needle of ['IsFolder', "startsWith(item()?['Name'], coalesce(outputs('Survey_date'), ''))", 'toLower', "'.csv'", "'.xlsx'"]) {
    assert.ok(where.includes(needle), `where clause missing ${needle}`);
  }
});

test('test_filter_takes_an_exact_file_instead_of_the_date', () => {
  // A file name picks that one export, so a name with a sort prefix ("zz2024-…") can
  // run, and a date with two exports runs only the one asked for.
  const where = findAction(def, 'Filter_surveys').inputs.where;
  // The Monday run sends no 'file'. Logic Apps may evaluate both sides of if(), so every input that can
  // be missing goes through coalesce: replace(null, …) would fail the run.
  const date = "coalesce(outputs('Survey_date'), '')";
  assert.ok(where.includes(`if(empty(coalesce(triggerBody()?['file'], '')), and(not(empty(${date})), startsWith(item()?['Name'], ${date}))`));
  assert.ok(!where.includes("replace(triggerBody()"));
  // SharePoint names often hold a non-breaking space; a typed name has a plain one.
  const nbsp = "decodeUriComponent('%C2%A0')";
  assert.ok(where.includes(`equals(replace(item()?['Name'], ${nbsp}, ' '), replace(coalesce(triggerBody()?['file'], ''), ${nbsp}, ' '))`));
});

test('test_alerts_off_records_failures_and_cancels_the_run', () => {
  // A back-fill of hundreds of weeks sends no alert emails. Each failure goes in a list,
  // and the run ends Cancelled with that list, so the run history still shows it. Not Failed: the
  // Azure Monitor runs-failed alert would email the people alerts:false is meant to leave alone.
  const init = def.actions.Init_failures;
  assert.equal(init.type, 'InitializeVariable');
  assert.deepEqual(init.inputs.variables, [{ name: 'failures', type: 'array', value: [] }]);
  assert.deepEqual(def.actions.Get_folder.runAfter, { Init_failures: ['Succeeded'] });
  for (const [wrapper, alert] of [
    ['Alerts_on_failure', 'Alert_on_failure'], ['Alerts_on_run', 'Send_run_alert'], ['Alerts_on_no_file', 'Send_no_file_notice'],
  ]) {
    const gate = findAction(def, wrapper);
    // A run with no 'alerts' value (the Monday schedule) still alerts.
    assert.deepEqual(gate.expression, { and: [{ not: { equals: ["@coalesce(triggerBody()?['alerts'], true)", false] } }] }, wrapper);
    assert.deepEqual(gate.actions[alert].runAfter, {}, alert);
    const record = gate.else.actions[`Record_${alert}`];
    assert.equal(record.type, 'AppendToArrayVariable', wrapper);
    assert.equal(record.inputs.name, 'failures');
  }
  const report = def.actions.Report_failures;
  assert.deepEqual(report.runAfter, { Any_surveys: ['Succeeded'] });
  assert.ok(JSON.stringify(report.expression).includes("length(variables('failures'))"));
  assert.equal(report.actions.Failed_weeks.inputs, "@variables('failures')");
  const stop = report.actions.Stop_with_failures;
  assert.equal(stop.type, 'Terminate');
  assert.deepEqual(stop.inputs, { runStatus: 'Cancelled' });
  assert.deepEqual(stop.runAfter, { Failed_weeks: ['Succeeded'] });
  // Terminate is not allowed inside a loop, so it must stay at the top level.
  assert.ok(!findAction(def.actions.Any_surveys, 'Stop_with_failures'));
});

test('test_alerts_off_records_a_week_that_was_not_stored', () => {
  // The dashboard can ship while storing the week fails. A back-fill is run for the stored data.
  const gate = findAction(def, 'Succeeded_with_dashboard').actions.Week_not_stored;
  assert.deepEqual(gate.runAfter, {});
  assert.deepEqual(gate.expression.and[0], { equals: ["@coalesce(triggerBody()?['alerts'], true)", false] });
  assert.ok(JSON.stringify(gate.expression.and[1]).includes('historyWarning'));
  assert.equal(gate.actions.Record_week_not_stored.inputs.name, 'failures');
});

test('test_failure_alerts_name_the_file_a_run_was_given', () => {
  for (const name of ['Send_run_alert', 'Alert_on_failure']) {
    assert.ok(findAction(def, name).inputs.body.Body.includes("concat('file ', coalesce(triggerBody()?['file'], ''))"), name);
  }
});

test('test_empty_folder_sends_notice', () => {
  const branch = findAction(def, 'Any_surveys');
  assert.ok(JSON.stringify(branch.expression).includes("length(body('Filter_surveys'))"));
  const notice = branch.else.actions.Alerts_on_no_file.actions.Send_no_file_notice;
  assert.ok(notice.inputs.body.Subject.startsWith('No survey file found for '));
  assert.ok(notice.inputs.body.Subject.includes("concat('Friday ', outputs('Survey_date'))"));
  assert.ok(notice.inputs.body.Subject.includes("triggerBody()?['file']"));
});

test('test_files_processed_sequentially_with_unique_result_blob', () => {
  const forEach = findAction(def, 'For_each');
  assert.equal(forEach.runtimeConfiguration.concurrency.repetitions, 1);
  const resultBlob = findAction(def, 'Result_blob').inputs;
  assert.ok(resultBlob.includes('workflow().run.name'));
  assert.ok(resultBlob.includes("items('For_each')?['Name']"));
});

test('test_slug_and_blob_url_are_encoded', () => {
  const slug = findAction(def, 'Survey_name').inputs;
  assert.ok(slug.indexOf('toLower(') < slug.indexOf(".xlsx'"), 'lowercase before stripping the extension');
  assert.ok(slug.includes("' ','-'"));
  for (const name of ['Upload_to_inbox', 'Get_result']) {
    assert.ok(findAction(def, name).inputs.uri.includes('encodeUriComponent('), `${name} must encode the blob name`);
  }
});

test('test_wait_covers_replica_timeout', () => {
  const wait = findAction(def, 'Wait_for_job');
  assert.equal(wait.limit.timeout, 'PT2H30M');
  assert.ok(wait.limit.count >= 45);
});

test('test_all_http_actions_use_managed_identity', () => {
  const http = allActions(def).filter(([, a]) => a.type === 'Http');
  assert.ok(http.length >= 5);
  for (const [name, action] of http) {
    assert.equal(action.inputs.authentication.type, 'ManagedServiceIdentity', name);
  }
  assert.ok(findAction(def, 'Start_job').operationOptions.includes('DisableAsyncPattern'));
});

test('test_never_moves_or_writes_sharepoint_files', () => {
  // The folder is the CTF team's archive; Walrus only reads it.
  assert.ok(!JSON.stringify(def).includes('movefileasync'));
  assert.ok(!('archivePath' in def.parameters));
});

test('test_done_files_are_skipped', () => {
  const check = findAction(def, 'Check_done');
  assert.equal(check.inputs.method, 'GET');
  assert.ok(check.inputs.uri.includes("survey-results/@{encodeUriComponent(outputs('Done_blob'))}"));
  assert.ok(findAction(def, 'Done_blob').inputs.includes("'processed/'"));
  const done = findAction(def, 'Already_done');
  // A missing marker is a 404, which fails Check_done; the branch must still run.
  assert.deepEqual(done.runAfter, { Check_done: ['Succeeded', 'Failed'] });
  assert.ok(JSON.stringify(done.expression).includes("outputs('Check_done')?['statusCode']"));
  // Only an emailing run skips a week that was already sent: a re-run without email rebuilds it.
  assert.ok(JSON.stringify(done.expression).includes("equals(triggerBody()?['email'], true)"));
  assert.deepEqual(done.actions, {});
  assert.ok(done.else.actions.Process_file);
  assert.ok(done.else.actions.Alerts_on_failure.actions.Alert_on_failure);
});

test('test_null_dashboard_url_alerts_and_does_not_mark_done', () => {
  const cond = findAction(def, 'Succeeded_with_dashboard');
  assert.ok(JSON.stringify(cond.expression).includes('dashboardUrl'));
  assert.ok(cond.actions.Email_requested.actions.Mark_done, 'mark done only on the success branch');
  assert.ok(!cond.else.actions.Mark_done);
  const marks = allActions(def).filter(([name]) => name === 'Mark_done');
  assert.equal(marks.length, 1);
  assert.ok(cond.else.actions.Alerts_on_run.actions.Send_run_alert);
});

test('test_mark_done_writes_the_marker_check_done_reads', () => {
  const mark = findAction(def, 'Mark_done');
  assert.equal(mark.inputs.method, 'PUT');
  assert.equal(mark.inputs.uri, findAction(def, 'Check_done').inputs.uri);
  assert.equal(mark.inputs.headers['x-ms-blob-type'], 'BlockBlob');
  assert.deepEqual(mark.runAfter, { Send_result_email: ['Succeeded'] });
});

test('test_missing_result_blob_still_alerts', () => {
  const alert = findAction(def, 'Alerts_on_failure');
  assert.ok(alert.runAfter.Process_file.includes('Failed'));
  assert.ok(alert.runAfter.Process_file.includes('TimedOut'));
});

test('test_mark_done_failure_sends_distinct_alert', () => {
  const alert = findAction(def, 'Send_mark_done_alert');
  assert.ok(alert, 'a failed marker needs its own alert');
  assert.deepEqual(alert.runAfter, { Mark_done: ['Failed', 'TimedOut'] });
  assert.ok(alert.inputs.body.Subject.includes('not marked done'));
  assert.ok(alert.inputs.body.Body.includes('re-sent'));
});

test('test_failure_alerts_link_the_portal_and_execution', () => {
  for (const name of ['Send_run_alert', 'Alert_on_failure']) {
    const body = findAction(def, name).inputs.body.Body;
    assert.ok(body.includes('https://portal.azure.com/#resource@{workflow().id}'), `${name} needs the portal link`);
    assert.ok(body.includes("--execution @{body('Start_job')?['name']}"), `${name} needs the execution name`);
  }
});

test('test_file_content_is_not_reencoded', () => {
  assert.equal(findAction(def, 'Get_file_content').inputs.queries.inferContentType, false);
});

test('test_start_job_sends_only_name_image_resources_env', () => {
  const container = findAction(def, 'Start_job').inputs.body.containers[0];
  assert.equal(typeof container, 'object');
  assert.deepEqual(Object.keys(container).sort(), ['env', 'image', 'name', 'resources']);
  assert.ok(container.env.includes("outputs('Run_env')"));
});

test('test_email_and_done_marker_only_when_asked', () => {
  const ok = findAction(def, 'Succeeded_with_dashboard');
  assert.deepEqual(Object.keys(ok.actions), ['Email_requested', 'Week_not_stored']);
  const gate = ok.actions.Email_requested;
  assert.deepEqual(gate.expression, { and: [{ equals: ["@equals(triggerBody()?['email'], true)", true] }] });
  for (const name of ['Send_result_email', 'Mark_done', 'Send_mark_done_alert']) {
    assert.ok(gate.actions[name], `${name} must sit behind the email flag`);
  }
  const emails = allActions(def).filter(([name]) => name === 'Send_result_email');
  assert.equal(emails.length, 1);
});

const ALERTS = ['Send_mark_done_alert', 'Send_run_alert', 'Alert_on_failure', 'Send_no_file_notice'];
const MAIL = ['Send_result_email', 'Send_blocker_email', ...ALERTS];

test('test_every_email_goes_through_the_outlook_connection', () => {
  for (const name of MAIL) {
    const { inputs, type } = findAction(def, name);
    assert.equal(type, 'ApiConnection', name);
    assert.equal(inputs.host.connection.name, "@parameters('$connections')['office365']['connectionId']", name);
    assert.equal(inputs.path, '/v2/Mail', name);
  }
  const result = findAction(def, 'Send_result_email').inputs.body;
  assert.equal(result.To, "@{join(parameters('resultTo'), ';')}");
  assert.equal(result.Bcc, "@{join(parameters('resultBcc'), ';')}");
  assert.equal(result.Subject, "CTF Results - @{outputs('Survey_date')} - @{body('Get_result')?['topic']}");
  for (const name of ALERTS) {
    assert.equal(findAction(def, name).inputs.body.To, "@{join(parameters('alertTo'), ';')}", name);
  }
});

test('test_each_blocker_gets_their_own_email_after_the_result', () => {
  const gate = findAction(def, 'Email_requested');
  const loop = gate.actions.Send_blocker_emails;
  assert.equal(loop.type, 'Foreach');
  assert.deepEqual(loop.runAfter, { Send_result_email: ['Succeeded'] });
  assert.equal(loop.foreach, "@coalesce(body('Get_result')?['blockerEmails'], json('[]'))");
  const msg = loop.actions.Send_blocker_email.inputs.body;
  const it = "items('Send_blocker_emails')";
  // dev mode redirects every one; else Adam for "Yes", the Bench Masters for no
  // known blocker, and the blocker's own address for everyone else
  assert.equal(msg.To, `@{join(if(empty(parameters('blockersRedirectTo')), if(equals(${it}?['role'], 'owner'), parameters('blockersOwnerTo'), if(equals(${it}?['role'], 'unmatched'), parameters('blockersCc'), ${it}?['to'])), parameters('blockersRedirectTo')), ';')}`);
  assert.equal(msg.Cc, `@{join(if(or(not(empty(parameters('blockersRedirectTo'))), equals(${it}?['role'], 'unmatched')), json('[]'), parameters('blockersCc')), ';')}`);
  assert.equal(msg.Bcc, undefined, 'never Bcc the whole company with who is blocked');
  assert.equal(msg.Body, `@{${it}?['html']}`);
  assert.equal(msg.Subject, `CTF Blockers - @{outputs('Survey_date')} - @{${it}?['subject']}`);
  for (const name of ['blockersOwnerTo', 'blockersCc', 'blockersRedirectTo']) {
    assert.equal(def.parameters[name].type, 'Array', name);
  }
  // the done marker follows the result email alone, so a failed blocker email
  // never makes a re-run send the all-staff result again
  assert.deepEqual(gate.actions.Mark_done.runAfter, { Send_result_email: ['Succeeded'] });
});

test('test_rerun_action_batch_limit_matches_the_queue', () => {
  // A batch larger than the queue gets refused part-way, so the action checks first.
  const yml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'rerun-survey-weeks.yml'), 'utf8');
  const max = Number(/MAX_WEEKS: (\d+)/.exec(yml)[1]);
  assert.equal(max, def.triggers.manual.runtimeConfiguration.concurrency.maximumWaitingRuns);
  // Newest first, and both inputs reach the run.
  assert.ok(yml.includes('sort_by(.date) | reverse'));
  for (const field of ['file:', 'alerts: $alerts', 'email: $email']) assert.ok(yml.includes(field), field);
  // A name with no date would be stored as if it was run today.
  assert.ok(yml.includes('has no real YYYY-MM-DD date in its name'));
});
