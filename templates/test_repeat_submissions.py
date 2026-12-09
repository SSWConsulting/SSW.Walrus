#!/usr/bin/env python3
"""Self-check: a person who submits the form twice is counted once, and their
later submission is the one kept. Every tally, base, profile and quote check
uses one row per person, so the dashboard matches the cross-survey history
(walrus.db keeps the later answer too).
Run: python3 templates/test_repeat_submissions.py

The cast is fictional (this repo is public).
"""
import csv
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
from contextlib import redirect_stderr, redirect_stdout

spec = importlib.util.spec_from_file_location(
    "bc", os.path.join(os.path.dirname(__file__), "build-consolidated.py"))
bc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bc)

HEADERS = ["ID", "Start time", "Completion time", "Name", "Email", "Rate the rule",
           "Which is your favourite CLI?", "What did you build with it?"]
ROWS = [
    # Jane's LATER submission sits first in the file: the time decides, not the order.
    ["3", "2026-06-12 10:40:00", "2026-06-12 10:41:00", "Jane Citizen", "jane@example.com",
     "5", "6. Claude Code", "A release-notes generator."],
    ["1", "2026-06-12 09:00:00", "2026-06-12 09:01:00", "Jane Citizen [SSW]", " Jane@Example.com ",
     "2", "1. Copilot CLI", "Nothing yet."],
    # No email column value: the name identifies Bob. His later row wins.
    ["2", "2026-06-12 09:30:00", "2026-06-12 09:31:00", "Bob Jones", "",
     "3", "1. Copilot CLI", "Tried it once."],
    ["5", "2026-06-12 11:00:00", "2026-06-12 11:02:00", "Bob Jones", "",
     "4", "6. Claude Code", "A bicep linter hook."],
    ["4", "2026-06-12 10:00:00", "2026-06-12 10:01:00", "Cara Lee", "cara@example.com",
     "4", "6. Claude Code", "Migrated our test scripts."],
    # Two anonymous rows are two different people: never merged.
    ["6", "2026-06-12 12:00:00", "2026-06-12 12:01:00", "", "anonymous",
     "1", "1. Copilot CLI", "Not for me."],
    ["7", "2026-06-12 12:05:00", "2026-06-12 12:06:00", "", "anonymous",
     "5", "6. Claude Code", "Use it daily."],
]


def test_keep_latest_submissions_unit():
    rows = [dict(zip(HEADERS, r)) for r in ROWS]
    kept, dropped = bc.keep_latest_submissions(rows)
    assert dropped == 2, dropped
    # the kept rows stay in file order
    assert [r["ID"] for r in kept] == ["3", "5", "4", "6", "7"], [r["ID"] for r in kept]


def test_completion_time_as_excel_serial():
    rows = [{"Name": "Ann", "Completion time": "45821.5", "Rate": "2"},
            {"Name": "Ann", "Completion time": "45821.25", "Rate": "5"}]
    kept, dropped = bc.keep_latest_submissions(rows)
    assert dropped == 1 and kept[0]["Rate"] == "2", kept


def test_no_time_column_keeps_the_last_row():
    rows = [{"Name": "Ann", "Rate": "2"}, {"Name": "Ann", "Rate": "5"}]
    kept, _ = bc.keep_latest_submissions(rows)
    assert kept == [{"Name": "Ann", "Rate": "5"}], kept


def run():
    root = tempfile.mkdtemp()
    adir = os.path.join(root, "analysis")
    os.makedirs(adir)
    with open(os.path.join(root, "data.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(HEADERS)
        w.writerows(ROWS)
    for name, obj in (("quantitative.json", {"metadata": {"topic": "AI CLI tools"}}),
                      ("qualitative.json", {"themes": []})):
        with open(os.path.join(adir, name), "w") as f:
            json.dump(obj, f)
    argv = sys.argv
    sys.argv = ["build-consolidated.py", adir, "--no-photos", "--topic", "AI CLI tools"]
    try:
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            bc.main()
    finally:
        sys.argv = argv
    with open(os.path.join(adir, "consolidated.json")) as f:
        return json.load(f)


def question(c, text):
    return next(q for q in c["questionBreakdown"] if text in q["text"])


def test_rating_counts_each_person_once(c):
    q = question(c, "Rate the rule")
    values = {r["respondent"]: r["value"] for r in q["individualResponses"]}
    assert len(q["individualResponses"]) == 5, q["individualResponses"]
    assert values["Jane Citizen"] == 5, values   # her later submission
    assert values["Bob Jones"] == 4, values
    assert q["responseCount"] == 5, q["responseCount"]


def test_choice_base_counts_each_person_once(c):
    q = question(c, "favourite CLI")
    assert q["base"] == 5, q["base"]
    assert q["distribution"].get("Claude Code") == 4, q["distribution"]
    assert q["distribution"].get("Copilot CLI") == 1, q["distribution"]


def test_free_text_keeps_the_later_answer(c):
    ft = next(q for q in c["freeTextQuestions"] if "build" in q["text"])
    texts = [r["text"] for r in ft["responses"]]
    assert "Nothing yet." not in texts and "Tried it once." not in texts, texts
    assert "A release-notes generator." in texts and "A bicep linter hook." in texts, texts


def test_header_and_bases_agree(c):
    assert c["metadata"]["responseCount"] == 5, c["metadata"]["responseCount"]


def test_one_profile_per_person(c):
    names = [p["name"] for p in c["people"]["respondents"]]
    assert sorted(n for n in names if n != "—") == ["Bob Jones", "Cara Lee", "Jane Citizen"], names


def test_repeat_submissions_are_noted(c):
    notes = c["consolidationNotes"]
    assert notes.get("repeatSubmissions") == 2, notes.get("repeatSubmissions")
    assert any("repeat submission" in a for a in notes["dataHandlingActions"]), notes["dataHandlingActions"]


def test_question_catalogue_counts_each_person_once():
    """The agents take their headline numbers from this catalogue, so it must
    count a repeat submitter once too."""
    root = tempfile.mkdtemp()
    path = os.path.join(root, "data.csv")
    with open(path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(HEADERS)
        w.writerows(ROWS)
    out = subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                                       "question-catalogue.py"), path],
                         capture_output=True, text=True, check=True).stdout
    q = next(q for q in json.loads(out)["questions"] if "favourite" in q["text"])
    assert q["base"] == 5, q["base"]
    assert q["percentages"] == {"Copilot CLI": 20, "Claude Code": 80}, q["percentages"]


def main():
    test_keep_latest_submissions_unit()
    test_question_catalogue_counts_each_person_once()
    test_completion_time_as_excel_serial()
    test_no_time_column_keeps_the_last_row()
    c = run()
    test_rating_counts_each_person_once(c)
    test_choice_base_counts_each_person_once(c)
    test_free_text_keeps_the_later_answer(c)
    test_header_and_bases_agree(c)
    test_one_profile_per_person(c)
    test_repeat_submissions_are_noted(c)
    print("test_repeat_submissions: OK")


if __name__ == "__main__":
    sys.exit(main())
