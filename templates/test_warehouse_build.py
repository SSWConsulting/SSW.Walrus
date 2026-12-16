#!/usr/bin/env python3
"""Self-check for the warehouse builder (weeks/*.json -> walrus.db).
Run: python3 templates/test_warehouse_build.py

Every person here is made up. The fixture weeks live in templates/fixtures/warehouse/.
"""
import glob
import hashlib
import importlib.util
import json
import os
import shutil
import sqlite3
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from warehouse import build as wb  # noqa: E402

FIXTURE = HERE / "fixtures" / "warehouse"
SCHEMA_TABLES = ["weeks", "questions", "people", "answers", "quotes", "blockers", "question_groups",
                 "topic_tags", "stats_contrarian", "stats_twins", "stats_topic_gaps", "build_info"]


def key(email):
    return hashlib.sha256(email.strip().lower().encode()).hexdigest()


def build(data_dir):
    out = Path(tempfile.mkdtemp()) / "walrus.db"
    summary = wb.build_warehouse(Path(data_dir), out)
    return sqlite3.connect(out), summary


def count(db, table, where="", args=()):
    return db.execute(f"SELECT COUNT(*) FROM {table} {where}", args).fetchone()[0]


def write_week(root, week_id, questions, respondents, **extra):
    """A minimal week in the contract's format. respondents: [(name, personKey, {qid: answer})]."""
    d = Path(root) / "weeks" / week_id
    d.mkdir(parents=True, exist_ok=True)
    (d / "week.json").write_text(json.dumps({
        "version": 1, "weekId": week_id, "surveyDate": week_id[:10], "dashboardSlug": week_id[11:],
        "dashboardUrl": "", "fileName": "", "processedAt": ""}))
    people = []
    for name, pk, ans in respondents:
        rows = []
        for qid, v in ans.items():
            if isinstance(v, (int, float)):
                rows.append({"qid": qid, "value": v, "text": None, "options": None})
            elif isinstance(v, list):
                rows.append({"qid": qid, "value": None, "text": None, "options": v})
            else:
                rows.append({"qid": qid, "value": None, "text": v, "options": None})
        people.append({"name": name, "personKey": pk, "photoUrl": None, "answers": rows})
    cons = {"metadata": {"topic": extra.get("topic", week_id), "responseCount": len(respondents)},
            "context": {"questions": [
                {"qid": qid, "number": f"Q{i + 1}", "type": typ, "text": text, "options": opts}
                for i, (qid, typ, text, opts) in enumerate(questions)]},
            "people": {"respondents": people}}
    (d / "consolidated.json").write_text(json.dumps(cons))


def fixture_answer_count():
    n = 0
    for f in glob.glob(str(FIXTURE / "weeks" / "*" / "consolidated.json")):
        for p in json.load(open(f))["people"]["respondents"]:
            n += len(p["answers"])
    return n


def test_builds_all_tables_from_fixture_weeks():
    db, summary = build(FIXTURE)
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert set(SCHEMA_TABLES) <= tables, tables
    assert db.execute("PRAGMA user_version").fetchone()[0] == 1
    assert count(db, "weeks") == 3
    assert count(db, "answers") == fixture_answer_count() == 53
    assert summary["weeks"] == 3 and summary["answers"] == 53
    w = db.execute("SELECT survey_date, dashboard_slug, topic, idea, rule_url, rule_title, response_count,"
                   " grade, verdict, headline FROM weeks WHERE week_id='2026-11-27-ctf-ai-cli-tools'").fetchone()
    assert w == ("2026-11-27", "ai-cli-tools", "AI CLI tools (again)", "Six months on: which AI CLI?",
                 "https://www.ssw.com.au/rules/ai-cli-tools", "Do you use AI CLI tools?", 6, "A",
                 "Claude Code is now near-universal.", "5 of 6 now pick Claude Code"), w
    # questions: integer Q number, options kept, rule url pulled from the header
    q = db.execute("SELECT number, type, about, options_json, rule_url, summary FROM questions "
                   "WHERE week_id='2026-05-02-ctf-ai-cli-tools' AND qid='q2'").fetchone()
    assert q == (2, "single-select", "topic", '["Claude Code", "Copilot CLI", "Gemini CLI", "None"]', None,
                 "Favourite AI CLI"), q
    q1 = db.execute("SELECT about, rule_url FROM questions WHERE week_id='2026-05-02-ctf-ai-cli-tools' "
                    "AND qid='q1'").fetchone()
    assert q1 == ("rule", "https://www.ssw.com.au/rules/ai-cli-tools"), q1
    # answers in the right columns
    ava = key("ava.nguyen@example.com")
    rows = dict(((r[0]), r[1:]) for r in db.execute(
        "SELECT qid, value_num, value_text, options_json FROM answers "
        "WHERE week_id='2026-05-02-ctf-ai-cli-tools' AND person_key=?", (ava,)))
    assert rows["q1"] == (5.0, None, None)
    assert rows["q2"] == (None, None, '["Claude Code"]')
    assert rows["q3"] == (None, None, '["Claude Code", "Copilot CLI"]')
    assert rows["qt1"][1].startswith("I run Claude Code")
    # people: roster applied, photos kept, weeks answered counted
    p = db.execute("SELECT display_name, name_slug, photo_url, office, role, job_title, ssw_people_slug,"
                   " weeks_answered FROM people WHERE person_key=?", (ava,)).fetchone()
    assert p[:2] == ("Ava Nguyen", "ava-nguyen") and p[2].endswith("Ava-Nguyen-Profile.jpg"), p
    assert p[3:] == ("Sydney", "Developers", "Senior Software Engineer", "ava-nguyen", 3), p
    assert count(db, "people") == 6
    finn = db.execute("SELECT name_slug, office, weeks_answered FROM people WHERE display_name=?",
                      ("Finn O'Brien",)).fetchone()
    assert finn == ("finn-obrien", None, 2), finn
    # current staff from the roster; past staff 0; someone SSW.People does not know who answered
    # a recent week is current
    current = dict(db.execute("SELECT ssw_people_slug, current FROM people WHERE ssw_people_slug IS NOT NULL"))
    assert current["ava-nguyen"] == 1 and current["dan-wright"] == 0, current
    assert db.execute("SELECT current FROM people WHERE display_name=?", ("Finn O'Brien",)).fetchone() == (1,)
    # quotes from every source, keyed to a person and a qid
    srcs = {r[0]: r[1] for r in db.execute("SELECT source, COUNT(*) FROM quotes GROUP BY source")}
    assert srcs == {"theme": 1, "standout": 1, "notable": 1, "story": 1}, srcs
    assert db.execute("SELECT theme, qid FROM quotes WHERE source='theme'").fetchone() == ("Daily use", "qt1")
    assert count(db, "quotes", "WHERE person_key IS NULL OR qid IS NULL") == 0
    # blockers incl. one typed into "Other"
    assert count(db, "blockers") == 3
    assert count(db, "blockers", "WHERE needs_review=1") == 1
    b = db.execute("SELECT severity, blocked_by, detail FROM blockers WHERE week_id='2026-11-27-ctf-ai-cli-tools'"
                   " AND needs_review=0").fetchone()
    assert b == ("high", "Adam", "Waiting on access to the client repo for 3 days."), b
    nr = db.execute("SELECT severity, blocked_by, detail FROM blockers WHERE needs_review=1").fetchone()
    assert nr == (None, None, "No, but the build server was slow most of the week."), nr
    # derived labels
    assert count(db, "question_groups") == 4
    assert count(db, "question_groups", "WHERE group_id='g-bbbbbbbbbbbb' AND basis='rule-url'") == 2
    assert count(db, "topic_tags") == 5
    info = db.execute("SELECT week_count, roster_at FROM build_info").fetchall()
    assert info == [(3, "2026-12-01T00:20:00Z")], info


def test_no_email_address_in_db():
    db, _ = build(FIXTURE)
    dump = "\n".join(db.iterdump())
    assert "@" not in dump.replace("example.com", "") and "example.com" not in dump


def test_rebuild_is_idempotent():
    tmp = Path(tempfile.mkdtemp()) / "walrus.db"
    wb.build_warehouse(FIXTURE, tmp)
    first = {t: sorted(sqlite3.connect(tmp).execute(f"SELECT * FROM {t}").fetchall())
             for t in SCHEMA_TABLES if t != "build_info"}
    wb.build_warehouse(FIXTURE, tmp)  # over the top of the old file
    db = sqlite3.connect(tmp)
    second = {t: sorted(db.execute(f"SELECT * FROM {t}").fetchall()) for t in SCHEMA_TABLES if t != "build_info"}
    assert first == second
    assert count(db, "build_info") == 1
    assert not list(tmp.parent.glob("*.tmp")), "temp file left behind"


def test_name_fallback_merges_with_email_key():
    root = tempfile.mkdtemp()
    qs = [("q1", "rating", "How good?", []), ("qt1", "free-text", "Why?", [])]
    jane = key("jane@example.com")
    write_week(root, "2026-01-02-ctf-a", qs, [("Jane Citizen [SSW]", "name:jane citizen",
                                              {"q1": 4, "qt1": "Aspire made it easy."}),
                                             ("Bob Lee", key("bob@example.com"), {"q1": 3})])
    write_week(root, "2026-02-02-ctf-b", qs, [("Jane Citizen", jane, {"q1": 5})])
    tags = Path(root) / "derived"
    tags.mkdir()
    (tags / "topic-tags.json").write_text(json.dumps({"version": 1, "weekTopics": {}, "answers": {
        "2026-01-02-ctf-a/qt1/name:jane citizen": ["Aspire"]}}))
    db, _ = build(root)
    people = db.execute("SELECT person_key, display_name, name_slug, weeks_answered FROM people "
                        "WHERE display_name LIKE 'Jane%'").fetchall()
    assert people == [(jane, "Jane Citizen", "jane-citizen", 2)], people
    assert count(db, "answers", "WHERE person_key LIKE 'name:%'") == 0
    assert count(db, "answers", "WHERE person_key=?", (jane,)) == 3
    assert count(db, "topic_tags", "WHERE person_key=?", (jane,)) == 1


def test_name_fallback_without_email_match_stays_name_key():
    root = tempfile.mkdtemp()
    write_week(root, "2026-01-02-ctf-a", [("q1", "rating", "How good?", [])],
               [("Old Timer", "name:old timer", {"q1": 4})])
    db, _ = build(root)
    assert db.execute("SELECT person_key, name_slug FROM people").fetchall() == [("name:old timer", "old-timer")]


def test_null_person_key_rows_are_skipped():
    # Anonymous Forms rows pool into one "—" respondent with personKey null; a blocker with no name
    # and no email also has personKey null. Neither may become a person. A respondent from an old
    # export with no personKey field at all still falls back to a name: key.
    root = tempfile.mkdtemp()
    qs = [("q1", "rating", "How good?", [])]
    for wid in ("2026-01-02-ctf-a", "2026-02-02-ctf-b"):
        write_week(root, wid, qs, [("Ann Lee", key("ann@example.com"), {"q1": 4}),
                                   ("Pat Kim", None, {"q1": 2})])
        path = Path(root) / "weeks" / wid / "consolidated.json"
        cons = json.loads(path.read_text())
        cons["people"]["respondents"].append({"name": "—", "personKey": None, "answers": []})
        cons["blockers"] = {"people": [
            {"respondent": "—", "personKey": None, "severity": "high", "blockedBy": "Adam", "detail": "x"},
            {"respondent": "Pat Kim", "personKey": None, "severity": "low", "blockedBy": "Adam", "detail": "y"}],
            "needsReview": [{"respondent": "Pat Kim", "personKey": None, "answer": "Other", "detail": ""}]}
        path.write_text(json.dumps(cons))
    old = Path(root) / "weeks" / "2026-01-02-ctf-a" / "consolidated.json"
    cons = json.loads(old.read_text())
    del cons["people"]["respondents"][0]["personKey"]          # an export from before personKey
    old.write_text(json.dumps(cons))
    db, _ = build(root)
    keys = sorted(r[0] for r in db.execute("SELECT person_key FROM people"))
    assert keys == [key("ann@example.com")], keys   # the old no-key row merged by name
    assert count(db, "answers", "WHERE person_key IS NULL") == 0
    assert count(db, "answers") == 2
    assert count(db, "blockers") == 0
    assert count(db, "people", "WHERE display_name IN ('—', 'Pat Kim')") == 0


def test_unknown_person_with_no_recent_answer_is_past_staff():
    # 9 weeks. Old Timer answered only the first, so none of the newest 8. The roster says Kept
    # Around is current although they stopped answering: SSW.People wins for someone it knows.
    root = tempfile.mkdtemp()
    qs = [("q1", "rating", "How good?", [])]
    kept = key("kept@example.com")
    for i in range(9):
        people = [("New Starter", key("new@example.com"), {"q1": 4})]
        if i == 0:
            people += [("Old Timer", key("old@example.com"), {"q1": 3}), ("Kept Around", kept, {"q1": 5})]
        write_week(root, f"2026-{i + 1:02d}-01-ctf-w{i}", qs, people)
    (Path(root) / "roster.json").write_text(json.dumps({"version": 1, "people": {
        kept: {"office": "Sydney", "role": "Admins", "sswPeopleSlug": "kept-around", "current": True}}}))
    db, _ = build(root)
    current = dict(db.execute("SELECT display_name, current FROM people"))
    assert current == {"New Starter": 1, "Old Timer": 0, "Kept Around": 1}, current


def test_shared_mailbox_is_not_a_person():
    root = tempfile.mkdtemp()
    write_week(root, "2026-11-20-ctf-a", [("q1", "rating", "How good?", [])],
               [("Ann Lee", key("ann@example.com"), {"q1": 4}), ("Info", key("info@example.com"), {"q1": 1})])
    path = Path(root) / "weeks" / "2026-11-20-ctf-a" / "consolidated.json"
    cons = json.loads(path.read_text())
    cons["blockers"] = {"people": [{"respondent": "Info", "personKey": key("info@example.com"),
                                    "severity": "low", "blockedBy": "Adam", "detail": "x"}]}
    path.write_text(json.dumps(cons))
    db, _ = build(root)
    assert [r[0] for r in db.execute("SELECT display_name FROM people")] == ["Ann Lee"]
    assert count(db, "answers") == 1 and count(db, "blockers") == 0
    assert db.execute("SELECT response_count FROM weeks").fetchone() == (1,)


def test_name_slug_collision_gets_suffix():
    root = tempfile.mkdtemp()
    qs = [("q1", "rating", "How good?", [])]
    a, b, c = key("sam.smith@example.com"), key("sam.smith2@example.com"), key("sam.smith3@example.com")
    write_week(root, "2026-01-02-ctf-a", qs, [("Sam Smith", a, {"q1": 4})])
    write_week(root, "2026-02-02-ctf-b", qs, [("Sam Smith", b, {"q1": 2})])
    db, _ = build(root)
    slugs = dict(db.execute("SELECT person_key, name_slug FROM people"))
    # the first to answer keeps the name; a later namesake's suffix comes from their own key
    assert slugs == {a: "sam-smith", b: f"sam-smith-{b[:6]}"}, slugs
    # deterministic across rebuilds
    db2, _ = build(root)
    assert dict(db2.execute("SELECT person_key, name_slug FROM people")) == slugs
    # a third Sam Smith later on leaves the other two links as they were
    write_week(root, "2026-03-02-ctf-c", qs, [("Sam Smith", c, {"q1": 3})])
    db3, _ = build(root)
    slugs3 = dict(db3.execute("SELECT person_key, name_slug FROM people"))
    assert slugs3[a] == slugs[a] and slugs3[b] == slugs[b], slugs3
    assert slugs3[c] == f"sam-smith-{c[:6]}", slugs3


def test_about_classification():
    spec = importlib.util.spec_from_file_location("bd", HERE / "build-dashboard.py")
    bd = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bd)
    assert wb.CONTENT_RATING_RE.pattern == bd._CONTENT_RATING_RE.pattern
    cases = [
        ("rating", "Read the rule https://www.ssw.com.au/rules/ai-cli-tools and rate it", "rule"),
        ("rating", "(Optional) Watch this video and give it a rating", "video"),
        ("rating", "How useful was the video?", "video"),
        ("rating", "Rate the rule https://www.ssw.com.au/rules/dotnet-aspire", "rule"),
        ("rating", "Rate the value of this week's task", "task"),
        ("rating", "How confident are you with Bicep?", "topic"),
        ("single-select", "Which video tool do you use?", "topic"),
        ("free-text", "Read the rule and tell us what you think", "topic"),
    ]
    for typ, text, want in cases:
        assert wb.classify_about(typ, text) == want, (typ, text, wb.classify_about(typ, text))


def test_missing_derived_files_ok():
    root = tempfile.mkdtemp()
    shutil.copytree(FIXTURE / "weeks", Path(root) / "weeks")
    db, summary = build(root)
    assert count(db, "weeks") == 3
    assert count(db, "question_groups") == 0 and count(db, "topic_tags") == 0
    assert count(db, "people", "WHERE office IS NOT NULL") == 0
    assert db.execute("SELECT roster_at FROM build_info").fetchone() == (None,)


def test_week_without_manifest_is_skipped():
    root = tempfile.mkdtemp()
    shutil.copytree(FIXTURE / "weeks", Path(root) / "weeks")
    os.remove(Path(root) / "weeks" / "2026-08-14-ctf-dotnet-aspire" / "week.json")
    db, summary = build(root)
    assert count(db, "weeks") == 2
    assert summary["skipped"] == ["2026-08-14-ctf-dotnet-aspire"], summary


def test_malformed_week_is_skipped_not_fatal():
    root = tempfile.mkdtemp()
    shutil.copytree(FIXTURE, root, dirs_exist_ok=True)
    bad = Path(root) / "weeks" / "2026-08-14-ctf-dotnet-aspire" / "consolidated.json"
    cons = json.loads(bad.read_text())
    cons["metadata"]["responseCount"] = "six"
    bad.write_text(json.dumps(cons))
    # a copy of a week whose manifest claims an existing weekId
    dup = Path(root) / "weeks" / "2026-12-01-ctf-copy"
    shutil.copytree(Path(root) / "weeks" / "2026-05-02-ctf-ai-cli-tools", dup)
    db, summary = build(root)
    assert sorted(summary["skipped"]) == ["2026-08-14-ctf-dotnet-aspire", "2026-12-01-ctf-copy"], summary
    assert count(db, "weeks") == 2
    assert count(db, "answers", "WHERE week_id='2026-08-14-ctf-dotnet-aspire'") == 0
    assert count(db, "questions", "WHERE week_id='2026-08-14-ctf-dotnet-aspire'") == 0
    assert count(db, "blockers", "WHERE week_id='2026-08-14-ctf-dotnet-aspire'") == 0


def test_group_members_missing_from_db_are_dropped():
    root = tempfile.mkdtemp()
    shutil.copytree(FIXTURE, root, dirs_exist_ok=True)
    gpath = Path(root) / "derived" / "question-groups.json"
    g = json.loads(gpath.read_text())
    g["groups"]["g-cccccccccccc"] = {"basis": "ai+options", "members": [
        {"weekId": "2026-05-02-ctf-ai-cli-tools", "qid": "q3"}, {"weekId": "2099-01-01-gone", "qid": "q1"}]}
    gpath.write_text(json.dumps(g))
    db, _ = build(root)
    assert count(db, "question_groups", "WHERE group_id='g-cccccccccccc'") == 0


def test_group_of_unlike_questions_is_dropped():
    # A stale cache entry (say a re-run reused a qid) must never put unlike questions side by side.
    root = tempfile.mkdtemp()
    shutil.copytree(FIXTURE, root, dirs_exist_ok=True)
    gpath = Path(root) / "derived" / "question-groups.json"
    g = json.loads(gpath.read_text())
    g["groups"]["g-dddddddddddd"] = {"basis": "ai+options", "members": [   # rating vs single-select
        {"weekId": "2026-08-14-ctf-dotnet-aspire", "qid": "q1"}, {"weekId": "2026-11-27-ctf-ai-cli-tools", "qid": "q2"}]}
    g["groups"]["g-eeeeeeeeeeee"] = {"basis": "ai+options", "members": [   # options barely overlap
        {"weekId": "2026-05-02-ctf-ai-cli-tools", "qid": "q2"}, {"weekId": "2026-08-14-ctf-dotnet-aspire", "qid": "q2"}]}
    del g["groups"]["g-aaaaaaaaaaaa"]
    gpath.write_text(json.dumps(g))
    db, _ = build(root)
    groups = {r[0] for r in db.execute("SELECT DISTINCT group_id FROM question_groups")}
    assert groups == {"g-bbbbbbbbbbbb"}, groups


def test_bad_tags_are_rejected():
    root = tempfile.mkdtemp()
    shutil.copytree(FIXTURE, root, dirs_exist_ok=True)
    tpath = Path(root) / "derived" / "topic-tags.json"
    t = json.loads(tpath.read_text())
    k = next(iter(t["answers"]))
    t["answers"][k] = ["Ok", "x" * 41, "", 7, "Two", "Three"]
    tpath.write_text(json.dumps(t))
    db, _ = build(root)
    week_id, qid, pk = k.split("/", 2)
    got = [r[0] for r in db.execute("SELECT tag FROM topic_tags WHERE week_id=? AND qid=? AND person_key=?"
                                    " ORDER BY rowid", (week_id, qid, pk))]
    assert got == ["Ok", "Two", "Three"], got


def test_build_fills_stats_and_rebuild_keeps_them():
    root = tempfile.mkdtemp()
    qs = [(f"q{i}", "single-select", f"Pick {i}", ["A", "B"]) for i in range(1, 9)]
    for week in ("2026-01-02-ctf-a", "2026-02-02-ctf-b"):
        people = [(f"Person {p}", key(f"p{p}@example.com"),
                   {q[0]: ["B" if (p == 1 and q[0] in ("q1", "q2")) else "A"] for q in qs}) for p in range(1, 9)]
        write_week(root, week, qs, people)
    out = Path(tempfile.mkdtemp()) / "walrus.db"
    wb.build_warehouse(Path(root), out)
    db = sqlite3.connect(out)
    p1 = key("p1@example.com")
    assert db.execute("SELECT answered, minority, score FROM stats_contrarian WHERE person_key=?",
                      (p1,)).fetchone() == (16, 4, 0.25)
    assert count(db, "stats_twins") == 8 * 7
    before = sorted(db.execute("SELECT * FROM stats_twins").fetchall())
    wb.build_warehouse(Path(root), out)
    assert sorted(sqlite3.connect(out).execute("SELECT * FROM stats_twins").fetchall()) == before


def test_na_options_carried_from_question_breakdown():
    db, _ = build(FIXTURE)
    na = dict(db.execute("SELECT qid, na_options_json FROM questions WHERE week_id='2026-08-14-ctf-dotnet-aspire'"))
    assert na["q2"] == '["Not a dev"]', na
    assert na["q1"] == "[]" and na["qt1"] == "[]"
    # the N. prefix is stripped like options_json, and only a real option of the question is kept
    root = tempfile.mkdtemp()
    write_week(root, "2026-01-02-ctf-a", [("q1", "single-select", "Pick", ["A", "N/A"])],
               [("Bob Lee", key("bob@example.com"), {"q1": ["A"]})])
    path = Path(root) / "weeks" / "2026-01-02-ctf-a" / "consolidated.json"
    cons = json.loads(path.read_text())
    cons["questionBreakdown"] = [{"id": "q1", "naOptions": ["2. N/A", "Ghost"]}]
    path.write_text(json.dumps(cons))
    db, _ = build(root)
    assert db.execute("SELECT na_options_json FROM questions").fetchone() == ('["N/A"]',)


def test_cli_builds_db():
    import subprocess
    out = Path(tempfile.mkdtemp()) / "walrus.db"
    r = subprocess.run([sys.executable, str(HERE / "build-warehouse.py"), str(FIXTURE), str(out)],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert json.loads(r.stdout.strip().splitlines()[-1])["weeks"] == 3
    assert count(sqlite3.connect(out), "weeks") == 3
    bad = subprocess.run([sys.executable, str(HERE / "build-warehouse.py")], capture_output=True, text=True)
    assert bad.returncode != 0


def main():
    tests = [(n, f) for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f)]
    failed = 0
    for name, fn in tests:
        try:
            fn()
            print(f"PASS {name}")
        except Exception as e:  # noqa: BLE001
            failed += 1
            print(f"FAIL {name}: {type(e).__name__}: {e}")
    print(f"\n{len(tests) - failed}/{len(tests)} passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
