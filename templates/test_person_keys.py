#!/usr/bin/env python3
"""Self-check for the cross-week identity stamped into consolidated.json:
people.respondents[].personKey + answers[], and personKey on blockers.
Run: python3 templates/test_person_keys.py

The cast is fictional (this repo is public).
"""
import csv
import hashlib
import importlib.util
import io
import json
import os
import re
import sys
import tempfile
from contextlib import redirect_stderr, redirect_stdout

spec = importlib.util.spec_from_file_location(
    "bc", os.path.join(os.path.dirname(__file__), "build-consolidated.py"))
bc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bc)

STANDING = ('Are you currently blocked by me or anyone else? Tip: "blocked" means you '
            'have tried to reach out - say 2 times over 2 days')
FOLLOWUP = "1. Who + what was blocking you? 2. Include the related email subject"
HEADERS = ["Id", "Name", "Email", "Rate the rule", "Which CLIs have you tried?",
           "Which is your favourite?", "What did you build with it?", STANDING, FOLLOWUP]
ROWS = [
    ["1", "Jane Citizen [SSW]", " Jane@Example.com ", "4", "1. Copilot CLI;6. Claude Code;",
     "6. Claude Code", "A release-notes generator for our sprint review.",
     "1. Yes - for more than a day", "Waiting on a PR review"],
    ["2", "Bob Jones", "bob@example.com", "5", "6. Claude Code;", "6. Claude Code",
     "Nothing yet, still reading the docs.", "5. No - had a good week", ""],
    ["3", "Cara Lee", "", "3", "1. Copilot CLI;", "1. Copilot CLI", "",
     "No - But I was during the week", "no reply on chat"],
    ["4", "Dan Wu", "anonymous", "5", "1. Copilot CLI;6. Claude Code;", "6. Claude Code",
     "A bicep linter hook that runs before every commit.", "5. No - had a good week", ""],
    ["5", "Eve Park", "eve@example.com", "4", "6. Claude Code;", "6. Claude Code",
     "Migrated our test scripts to a skill.", "5. No - had a good week", ""],
    # an anonymous Forms row: no name, Email "anonymous"
    ["6", "", "anonymous", "2", "1. Copilot CLI;", "1. Copilot CLI",
     "Not for me.", "5. No - had a good week", ""],
    ["7", "", "anonymous", "5", "6. Claude Code;", "6. Claude Code",
     "Use it daily.", "5. No - had a good week", ""],
    # a single-select "Other" write-in that happens to contain ";"
    ["8", "Finn Hale", "finn@example.com", "4", "6. Claude Code;", "Aider; with a local model",
     "", "5. No - had a good week", ""],
]
QUANT = {"metadata": {"topic": "AI CLI tools"}}
QUAL = {"themes": []}


def sha(s):
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def make_run():
    root = tempfile.mkdtemp()
    adir = os.path.join(root, "analysis")
    os.makedirs(adir)
    with open(os.path.join(root, "data.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(HEADERS)
        w.writerows(ROWS)
    for name, obj in (("quantitative.json", QUANT), ("qualitative.json", QUAL)):
        with open(os.path.join(adir, name), "w") as f:
            json.dump(obj, f)
    return adir


def run(adir):
    out = os.path.join(adir, "consolidated.json")
    argv = sys.argv
    sys.argv = ["build-consolidated.py", adir, "--no-photos", "--topic", "AI CLI tools",
                "--blocked-by", "Adam"]
    try:
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            bc.main()
    finally:
        sys.argv = argv
    with open(out) as f:
        return f.read()


def person(c, name):
    return next(p for p in c["people"]["respondents"] if p["name"] == name)


def test_person_key_is_sha256_of_lower_trimmed_email():
    assert bc.person_key(" Jane@SSW.com.au ", "Jane Citizen") == sha("jane@ssw.com.au")


def test_person_key_name_fallback_strips_ssw_tag():
    assert bc.person_key("", "Jane Citizen [SSW]") == "name:jane citizen"
    assert bc.person_key(None, "  Jane   Citizen ") == "name:jane citizen"
    # Forms writes "anonymous" in the Email column — not an address, so the name is used
    assert bc.person_key("anonymous", "Dan Wu") == "name:dan wu"


def test_answers_cover_every_answered_qid(c):
    qids = {q["qid"]: q for q in c["context"]["questions"]}
    jane = person(c, "Jane Citizen [SSW]")
    by_type = {qids[a["qid"]]["type"]: a for a in jane["answers"]}
    assert set(by_type) == {"rating", "multi-select", "single-select", "free-text"}, by_type
    assert by_type["rating"] == {"qid": "q1", "value": 4, "text": None, "options": None}, by_type
    assert by_type["multi-select"]["options"] == ["Copilot CLI", "Claude Code"], by_type
    assert by_type["multi-select"]["value"] is None and by_type["multi-select"]["text"] is None
    assert by_type["single-select"]["options"] == ["Claude Code"], by_type
    assert by_type["free-text"]["text"] == "A release-notes generator for our sprint review."
    assert by_type["free-text"]["value"] is None and by_type["free-text"]["options"] is None
    # every qid is a real catalogue qid and appears once
    assert all(a["qid"] in qids for a in jane["answers"])
    assert len({a["qid"] for a in jane["answers"]}) == len(jane["answers"])
    # an unanswered question is left out, not stored as an empty answer
    cara = person(c, "Cara Lee")
    assert not any(qids[a["qid"]]["type"] == "free-text" for a in cara["answers"]), cara["answers"]
    assert len(cara["answers"]) == 3


def test_respondent_person_keys(c):
    assert person(c, "Jane Citizen [SSW]")["personKey"] == sha("jane@example.com")
    assert person(c, "Cara Lee")["personKey"] == "name:cara lee"
    assert person(c, "Dan Wu")["personKey"] == "name:dan wu"


def test_nameless_rows_get_no_person_key(c):
    # never one fake person "—" spanning every anonymous week
    assert bc.person_key("anonymous", "—") is None
    assert bc.person_key("", "") is None
    assert bc.person_key(None, "[SSW]") is None
    nameless = [p for p in c["people"]["respondents"] if p["name"] == "—"]
    for p in nameless:
        assert p["personKey"] is None and p["answers"] == [], p
    assert all(p["personKey"] for p in c["people"]["respondents"] if p["name"] != "—")


def test_single_select_write_in_is_one_option(c):
    qids = {q["qid"]: q for q in c["context"]["questions"]}
    finn = person(c, "Finn Hale")
    single = [a for a in finn["answers"] if qids[a["qid"]]["type"] == "single-select"]
    assert [a["options"] for a in single] == [["Aider; with a local model"]], single


def test_blockers_carry_person_key(c):
    b = c["blockers"]
    assert [p["personKey"] for p in b["people"]] == [sha("jane@example.com")], b["people"]
    assert [p["personKey"] for p in b["needsReview"]] == ["name:cara lee"], b["needsReview"]


def test_email_never_in_output(raw):
    found = re.findall(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+", raw)
    assert not found, found
    assert "anonymous" not in raw.lower()


def main():
    test_person_key_is_sha256_of_lower_trimmed_email()
    test_person_key_name_fallback_strips_ssw_tag()
    raw = run(make_run())
    c = json.loads(raw)
    test_answers_cover_every_answered_qid(c)
    test_respondent_person_keys(c)
    test_nameless_rows_get_no_person_key(c)
    test_single_select_write_in_is_one_option(c)
    test_blockers_carry_person_key(c)
    test_email_never_in_output(raw)
    print("test_person_keys: OK")


if __name__ == "__main__":
    sys.exit(main())
