-- walrus.db: every Chewing the Fat week, rebuilt from data/weeks/* after each run.
-- Built by templates/build-warehouse.py, read (read-only) by the portal. The contract is
-- docs/superpowers/plans/2026-12-04-walrus-cross-survey-portal.md. Bump user_version on any
-- breaking change: the portal refuses a file with a version it does not know.
PRAGMA user_version = 1;

-- One row per week. week_id is the Logic App's date-prefixed file-name slug (the dedupe key);
-- dashboard_slug is where the dashboard is served (/{dashboard_slug}/).
CREATE TABLE weeks (week_id TEXT PRIMARY KEY, survey_date TEXT NOT NULL, dashboard_slug TEXT,
  topic TEXT NOT NULL, idea TEXT, rule_url TEXT, rule_title TEXT, response_count INTEGER NOT NULL,
  grade TEXT, verdict TEXT, headline TEXT);

-- Topic questions in form order. qid is q{n} (structured) or qt{n} (free text); number is the Qn.
-- about: what a rating rates (the week's rule, video or task) or 'topic' for everything else.
CREATE TABLE questions (week_id TEXT NOT NULL, qid TEXT NOT NULL, number INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('rating','single-select','multi-select','free-text')),
  about TEXT NOT NULL CHECK (about IN ('topic','rule','video','task')),
  text TEXT NOT NULL, summary TEXT, options_json TEXT NOT NULL DEFAULT '[]', rule_url TEXT,
  na_options_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (week_id, qid));
-- na_options_json: the choice options that mean "not applicable" (e.g. "I'm not a dev"), copied from
-- consolidated.json questionBreakdown[].naOptions. Percentages leave these answers out of the base,
-- exactly as the dashboards do (survey-rules.md), so a history number matches that week's own dashboard.

-- person_key = sha256(lower(trim(email))) hex, or 'name:' + normalised name when an export has
-- no email. Never an email address. office/role/job_title come from the SSW.People roster.
-- current: 1 = on SSW staff now, 0 = past staff. SSW.People's isActive when the person is matched to it,
-- else whether they answered one of the newest 8 stored weeks. NULL only in a db built before that rule.
CREATE TABLE people (person_key TEXT PRIMARY KEY, display_name TEXT NOT NULL,
  name_slug TEXT NOT NULL UNIQUE, photo_url TEXT, office TEXT, role TEXT, job_title TEXT,
  ssw_people_slug TEXT, weeks_answered INTEGER NOT NULL DEFAULT 0, current INTEGER);

-- One row per answered cell. rating -> value_num; single/multi-select -> options_json (a JSON
-- list, N. prefix stripped); free text -> value_text.
CREATE TABLE answers (week_id TEXT NOT NULL, qid TEXT NOT NULL, person_key TEXT NOT NULL,
  value_num REAL, value_text TEXT, options_json TEXT, PRIMARY KEY (week_id, qid, person_key));

-- Quotes the analysis surfaced (already verified verbatim by build-consolidated.py).
CREATE TABLE quotes (week_id TEXT NOT NULL, qid TEXT, person_key TEXT NOT NULL, text TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('theme','standout','notable','story')), theme TEXT);

-- The standing "are you blocked?" question. needs_review = typed into "Other", never classified.
CREATE TABLE blockers (week_id TEXT NOT NULL, person_key TEXT NOT NULL, severity TEXT,
  blocked_by TEXT, detail TEXT, needs_review INTEGER NOT NULL DEFAULT 0);

-- Questions that ask the same thing across weeks. A question is in at most one group.
-- basis: 'ai+options' (AI said same AND options overlap) or 'rule-url' (ratings of one rule).
CREATE TABLE question_groups (group_id TEXT NOT NULL, week_id TEXT NOT NULL, qid TEXT NOT NULL,
  basis TEXT NOT NULL, PRIMARY KEY (week_id, qid));

-- AI topic labels on free-text answers (counts are always computed in SQL/code).
CREATE TABLE topic_tags (week_id TEXT NOT NULL, qid TEXT NOT NULL, person_key TEXT NOT NULL, tag TEXT NOT NULL);

-- Code-computed stats. score = minority / answered. agreement in 0..1.
-- examples_json shapes: contrarian [{weekId,qid,answer,majority,majorityPercent}] (<= 5);
-- topic gaps [{weekId,qid,personKey,text}] (<= 5). mentions_json: every [personKey, weekId] that raised
-- the gap, so the portal can count it again without past staff.
CREATE TABLE stats_contrarian (person_key TEXT PRIMARY KEY, answered INTEGER NOT NULL,
  minority INTEGER NOT NULL, score REAL NOT NULL, examples_json TEXT NOT NULL);
CREATE TABLE stats_twins (person_key TEXT NOT NULL, other_key TEXT NOT NULL, shared INTEGER NOT NULL,
  agreement REAL NOT NULL, PRIMARY KEY (person_key, other_key));
CREATE TABLE stats_topic_gaps (tag TEXT PRIMARY KEY, people INTEGER NOT NULL, weeks INTEGER NOT NULL,
  examples_json TEXT NOT NULL, mentions_json TEXT NOT NULL DEFAULT '[]');

CREATE TABLE build_info (built_at TEXT NOT NULL, week_count INTEGER NOT NULL, roster_at TEXT);

CREATE INDEX answers_person ON answers(person_key);
CREATE INDEX answers_question ON answers(week_id, qid);
CREATE INDEX groups_group ON question_groups(group_id);
CREATE INDEX quotes_person ON quotes(person_key);
CREATE INDEX tags_tag ON topic_tags(tag);
