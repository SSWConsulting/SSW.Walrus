-- A tiny walrus.db for portal tests: 3 weeks, 6 made-up people (no real staff), applied on top of
-- templates/warehouse/schema.sql. Week 1 and week 3 ask the same "favourite AI CLI" question
-- (group g-aaaaaaaaaaaa) and rate the same rule (group g-bbbbbbbbbbbb). Finn joined after week 1.
-- Eve and Finn have no roster entry (office/role NULL). Dan's role is empty in SSW.People ("Unknown").
-- Eve's week-1 answer contains HTML, and Finn's name an apostrophe, to test escaping.

INSERT INTO weeks VALUES
 ('2026-05-02-ctf-ai-cli-tools', '2026-05-02', 'ai-cli-tools-may', 'AI CLI tools', 'Which AI CLI does the team reach for?',
  'https://www.ssw.com.au/rules/ai-cli-tools', 'Do you use AI CLI tools?', 5, 'B', 'Most of the team lives in Claude Code.', 'Claude Code leads with 3 of 5'),
 ('2026-08-14-ctf-dotnet-aspire', '2026-08-14', 'dotnet-aspire', '.NET Aspire', 'Is Aspire in our projects yet?',
  'https://www.ssw.com.au/rules/dotnet-aspire', 'Do you use .NET Aspire?', 6, 'C', 'Interest is high, production use is low.', 'Only 1 of 6 runs Aspire in production'),
 ('2026-11-27-ctf-ai-cli-tools', '2026-11-27', 'ai-cli-tools', 'AI CLI tools (again)', 'Six months on: which AI CLI?',
  'https://www.ssw.com.au/rules/ai-cli-tools', 'Do you use AI CLI tools?', 6, 'A', 'Claude Code is now near-universal.', '5 of 6 now pick Claude Code');

INSERT INTO questions VALUES
 ('2026-05-02-ctf-ai-cli-tools', 'q1', 1, 'rating', 'rule', 'Rate the rule https://www.ssw.com.au/rules/ai-cli-tools', 'How useful was the rule?', '[]', 'https://www.ssw.com.au/rules/ai-cli-tools', '[]'),
 ('2026-05-02-ctf-ai-cli-tools', 'q2', 2, 'single-select', 'topic', 'Which AI CLI do you use most?', 'Favourite AI CLI', '["Claude Code","Copilot CLI","Gemini CLI","None"]', NULL, '[]'),
 ('2026-05-02-ctf-ai-cli-tools', 'qt1', 3, 'free-text', 'topic', 'Tell us about your experience with AI CLIs', 'Your experience', '[]', NULL, '[]'),
 ('2026-08-14-ctf-dotnet-aspire', 'q1', 1, 'rating', 'rule', 'Rate the rule https://www.ssw.com.au/rules/dotnet-aspire', 'How useful was the rule?', '[]', 'https://www.ssw.com.au/rules/dotnet-aspire', '[]'),
 ('2026-08-14-ctf-dotnet-aspire', 'q2', 2, 'single-select', 'topic', 'Have you used .NET Aspire?', 'Aspire use', '["Yes, in production","Yes, side project","No","Not a dev"]', NULL, '["Not a dev"]'),
 ('2026-08-14-ctf-dotnet-aspire', 'qt1', 3, 'free-text', 'topic', 'What would make you use Aspire?', 'What would help', '[]', NULL, '[]'),
 ('2026-11-27-ctf-ai-cli-tools', 'q1', 1, 'rating', 'rule', 'Rate the rule https://www.ssw.com.au/rules/ai-cli-tools', 'How useful was the rule?', '[]', 'https://www.ssw.com.au/rules/ai-cli-tools', '[]'),
 ('2026-11-27-ctf-ai-cli-tools', 'q2', 2, 'single-select', 'topic', 'Which AI CLI is your favourite?', 'Favourite AI CLI', '["Claude Code","Copilot CLI","Gemini CLI","None"]', NULL, '[]'),
 ('2026-11-27-ctf-ai-cli-tools', 'qt1', 3, 'free-text', 'topic', 'Any comments on AI CLIs?', 'Comments', '[]', NULL, '[]');

INSERT INTO people VALUES
 ('pk_ava',  'Ava Nguyen',   'ava-nguyen',   'https://raw.githubusercontent.com/SSWConsulting/SSW.People.Profiles/main/Ava-Nguyen/Images/Ava-Nguyen-Profile.jpg', 'Sydney', 'Developers', 'Senior Software Engineer', 'ava-nguyen', 3, 1),
 ('pk_ben',  'Ben Carter',   'ben-carter',   NULL, 'Brisbane', 'Developers', 'Software Engineer', 'ben-carter', 3, 1),
 ('pk_chloe','Chloe Patel',  'chloe-patel',  NULL, 'Melbourne', 'Designers', 'UX Designer', 'chloe-patel', 3, 1),
 ('pk_dan',  'Dan Wright',   'dan-wright',   NULL, 'Sydney', 'Unknown', 'Solution Architect', 'dan-wright', 3, 0),
 ('pk_eve',  'Eve Moreau',   'eve-moreau',   NULL, NULL, NULL, NULL, NULL, 3, NULL),
 ('pk_finn', 'Finn O''Brien','finn-obrien',  NULL, NULL, NULL, NULL, NULL, 2, NULL);

INSERT INTO answers VALUES
 ('2026-05-02-ctf-ai-cli-tools', 'q1', 'pk_ava', 5, NULL, NULL),
 ('2026-05-02-ctf-ai-cli-tools', 'q1', 'pk_ben', 4, NULL, NULL),
 ('2026-05-02-ctf-ai-cli-tools', 'q1', 'pk_chloe', 4, NULL, NULL),
 ('2026-05-02-ctf-ai-cli-tools', 'q1', 'pk_dan', 3, NULL, NULL),
 ('2026-05-02-ctf-ai-cli-tools', 'q1', 'pk_eve', 2, NULL, NULL),
 ('2026-05-02-ctf-ai-cli-tools', 'q2', 'pk_ava', NULL, NULL, '["Claude Code"]'),
 ('2026-05-02-ctf-ai-cli-tools', 'q2', 'pk_ben', NULL, NULL, '["Claude Code"]'),
 ('2026-05-02-ctf-ai-cli-tools', 'q2', 'pk_chloe', NULL, NULL, '["Copilot CLI"]'),
 ('2026-05-02-ctf-ai-cli-tools', 'q2', 'pk_dan', NULL, NULL, '["Claude Code"]'),
 ('2026-05-02-ctf-ai-cli-tools', 'q2', 'pk_eve', NULL, NULL, '["None"]'),
 ('2026-05-02-ctf-ai-cli-tools', 'qt1', 'pk_ava', NULL, 'I run Claude Code for every PR now, and Bicep templates too.', NULL),
 ('2026-05-02-ctf-ai-cli-tools', 'qt1', 'pk_eve', NULL, 'I still prefer the IDE <b>chat</b> to a terminal.', NULL),
 ('2026-08-14-ctf-dotnet-aspire', 'q1', 'pk_ava', 4, NULL, NULL),
 ('2026-08-14-ctf-dotnet-aspire', 'q1', 'pk_ben', 4, NULL, NULL),
 ('2026-08-14-ctf-dotnet-aspire', 'q1', 'pk_chloe', 3, NULL, NULL),
 ('2026-08-14-ctf-dotnet-aspire', 'q1', 'pk_dan', 5, NULL, NULL),
 ('2026-08-14-ctf-dotnet-aspire', 'q1', 'pk_eve', 2, NULL, NULL),
 ('2026-08-14-ctf-dotnet-aspire', 'q1', 'pk_finn', 4, NULL, NULL),
 ('2026-08-14-ctf-dotnet-aspire', 'q2', 'pk_ava', NULL, NULL, '["Yes, side project"]'),
 ('2026-08-14-ctf-dotnet-aspire', 'q2', 'pk_ben', NULL, NULL, '["No"]'),
 ('2026-08-14-ctf-dotnet-aspire', 'q2', 'pk_chloe', NULL, NULL, '["Not a dev"]'),
 ('2026-08-14-ctf-dotnet-aspire', 'q2', 'pk_dan', NULL, NULL, '["Yes, in production"]'),
 ('2026-08-14-ctf-dotnet-aspire', 'q2', 'pk_eve', NULL, NULL, '["No"]'),
 ('2026-08-14-ctf-dotnet-aspire', 'q2', 'pk_finn', NULL, NULL, '["Yes, side project"]'),
 ('2026-08-14-ctf-dotnet-aspire', 'qt1', 'pk_dan', NULL, 'We shipped it on a client project; the dashboard alone was worth it.', NULL),
 ('2026-08-14-ctf-dotnet-aspire', 'qt1', 'pk_finn', NULL, 'A Bicep deploy story that works with our pipelines.', NULL),
 ('2026-11-27-ctf-ai-cli-tools', 'q1', 'pk_ava', 5, NULL, NULL),
 ('2026-11-27-ctf-ai-cli-tools', 'q1', 'pk_ben', 5, NULL, NULL),
 ('2026-11-27-ctf-ai-cli-tools', 'q1', 'pk_chloe', 4, NULL, NULL),
 ('2026-11-27-ctf-ai-cli-tools', 'q1', 'pk_dan', 4, NULL, NULL),
 ('2026-11-27-ctf-ai-cli-tools', 'q1', 'pk_eve', 3, NULL, NULL),
 ('2026-11-27-ctf-ai-cli-tools', 'q1', 'pk_finn', 5, NULL, NULL),
 ('2026-11-27-ctf-ai-cli-tools', 'q2', 'pk_ava', NULL, NULL, '["Claude Code"]'),
 ('2026-11-27-ctf-ai-cli-tools', 'q2', 'pk_ben', NULL, NULL, '["Claude Code"]'),
 ('2026-11-27-ctf-ai-cli-tools', 'q2', 'pk_chloe', NULL, NULL, '["Claude Code"]'),
 ('2026-11-27-ctf-ai-cli-tools', 'q2', 'pk_dan', NULL, NULL, '["Claude Code"]'),
 ('2026-11-27-ctf-ai-cli-tools', 'q2', 'pk_eve', NULL, NULL, '["Gemini CLI"]'),
 ('2026-11-27-ctf-ai-cli-tools', 'q2', 'pk_finn', NULL, NULL, '["Claude Code"]'),
 ('2026-11-27-ctf-ai-cli-tools', 'qt1', 'pk_chloe', NULL, 'Switched from Copilot CLI in September and never looked back.', NULL),
 ('2026-11-27-ctf-ai-cli-tools', 'qt1', 'pk_eve', NULL, 'Gemini CLI is free and good enough for scripts.', NULL);

INSERT INTO quotes VALUES
 ('2026-05-02-ctf-ai-cli-tools', 'qt1', 'pk_ava', 'I run Claude Code for every PR now, and Bicep templates too.', 'theme', 'Daily use'),
 ('2026-08-14-ctf-dotnet-aspire', 'qt1', 'pk_dan', 'We shipped it on a client project; the dashboard alone was worth it.', 'standout', NULL),
 ('2026-11-27-ctf-ai-cli-tools', 'qt1', 'pk_chloe', 'Switched from Copilot CLI in September and never looked back.', 'story', NULL);

INSERT INTO blockers VALUES
 ('2026-11-27-ctf-ai-cli-tools', 'pk_dan', 'high', 'Adam', 'Waiting on access to the client repo for 3 days.', 0),
 ('2026-08-14-ctf-dotnet-aspire', 'pk_dan', 'moderate', 'someone else', 'Needed a review from the infra team.', 0),
 ('2026-11-27-ctf-ai-cli-tools', 'pk_eve', NULL, NULL, 'No, but the build server was slow most of the week.', 1);

INSERT INTO question_groups VALUES
 ('g-aaaaaaaaaaaa', '2026-05-02-ctf-ai-cli-tools', 'q2', 'ai+options'),
 ('g-aaaaaaaaaaaa', '2026-11-27-ctf-ai-cli-tools', 'q2', 'ai+options'),
 ('g-bbbbbbbbbbbb', '2026-05-02-ctf-ai-cli-tools', 'q1', 'rule-url'),
 ('g-bbbbbbbbbbbb', '2026-11-27-ctf-ai-cli-tools', 'q1', 'rule-url');

INSERT INTO topic_tags VALUES
 ('2026-05-02-ctf-ai-cli-tools', 'qt1', 'pk_ava', 'Claude Code'),
 ('2026-05-02-ctf-ai-cli-tools', 'qt1', 'pk_ava', 'Bicep'),
 ('2026-08-14-ctf-dotnet-aspire', 'qt1', 'pk_finn', 'Bicep'),
 ('2026-11-27-ctf-ai-cli-tools', 'qt1', 'pk_eve', 'Gemini CLI');

INSERT INTO stats_contrarian VALUES
 ('pk_eve', 12, 5, 0.4167, '[{"weekId":"2026-11-27-ctf-ai-cli-tools","qid":"q2","answer":"Gemini CLI","majority":"Claude Code","majorityPercent":83},{"weekId":"2026-05-02-ctf-ai-cli-tools","qid":"q2","answer":"None","majority":"Claude Code","majorityPercent":60}]'),
 ('pk_dan', 12, 2, 0.1667, '[{"weekId":"2026-08-14-ctf-dotnet-aspire","qid":"q2","answer":"Yes, in production","majority":"No","majorityPercent":50}]'),
 ('pk_ava', 12, 0, 0.0, '[]');

INSERT INTO stats_twins VALUES
 ('pk_ava', 'pk_ben', 16, 0.9375), ('pk_ben', 'pk_ava', 16, 0.9375),
 ('pk_ava', 'pk_eve', 16, 0.25),   ('pk_eve', 'pk_ava', 16, 0.25),
 ('pk_chloe', 'pk_dan', 15, 0.8),  ('pk_dan', 'pk_chloe', 15, 0.8);

INSERT INTO stats_topic_gaps VALUES
 ('Bicep', 2, 2, '[{"weekId":"2026-05-02-ctf-ai-cli-tools","qid":"qt1","personKey":"pk_ava","text":"I run Claude Code for every PR now, and Bicep templates too."},{"weekId":"2026-08-14-ctf-dotnet-aspire","qid":"qt1","personKey":"pk_finn","text":"A Bicep deploy story that works with our pipelines."}]',
  '[["pk_ava","2026-05-02-ctf-ai-cli-tools"],["pk_finn","2026-08-14-ctf-dotnet-aspire"]]');

INSERT INTO build_info VALUES ('2026-12-01T00:30:00Z', 3, '2026-12-01T00:20:00Z');
