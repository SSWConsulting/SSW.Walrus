#!/usr/bin/env python3
"""Self-check for the cross-survey AI enrichment (question groups + topic tags).
Run: python3 templates/test_enrich.py

No real AI calls: every test that needs the AI passes a fake runner. The people
are made up on purpose (this repo is public).
"""
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from warehouse_enrich import candidates, gate  # noqa: E402

RULE = "https://www.ssw.com.au/rules/ai-cli-tools"


def q(week, qid, type_, text, options=None):
    return {"weekId": week, "qid": qid, "type": type_, "text": text,
            "options": options or []}


def week(questions, rule_url=None):
    """A consolidated.json shaped just enough for the enrichment."""
    return {"context": {"rule": {"url": rule_url, "title": "Do you use AI CLI tools?"} if rule_url else None,
                        "questions": questions}}


def ctxq(qid, type_, text, options=None):
    return {"qid": qid, "type": type_, "text": text, "options": options or []}


# ---------------------------------------------------------------- Task 3.1

def test_candidates_by_token_overlap():
    w1 = candidates.week_questions("2026-01-02-ctf-a", week([
        ctxq("q1", "single-select", "Which AI CLI tool do you use most?", ["Claude Code", "Copilot CLI"]),
    ]))
    w2 = candidates.week_questions("2026-02-06-ctf-b", week([
        ctxq("q2", "single-select", "Which AI CLI tool do you use the most often?", ["Claude Code"]),
        ctxq("q3", "multi-select", "Which AI CLI tool do you use most?", ["Claude Code"]),
        ctxq("q4", "single-select", "How do you deploy your Bicep templates?", ["Pipelines"]),
        ctxq("q5", "single-select", "Which AI CLI tool would you recommend most?", ["Claude Code"]),
    ]))
    pairs = candidates.candidate_pairs(w1 + w2)
    keys = {p["key"] for p in pairs}
    assert "2026-01-02-ctf-a/q1|2026-02-06-ctf-b/q2" in keys, keys
    # same words, different type -> never a candidate
    assert not any("q3" in k for k in keys), keys
    # different subject -> low overlap
    assert not any("q4" in k for k in keys), keys
    # two questions of the same week are never paired
    assert not any(k.count("2026-02-06-ctf-b") == 2 for k in keys), keys
    assert all(p["why"] == "text" for p in pairs)
    assert candidates.jaccard({"a", "b"}, {"b", "c"}) == 1 / 3


def test_pair_keys_are_sorted():
    a = q("2026-02-06-ctf-b", "q2", "rating", "x")
    b = q("2026-01-02-ctf-a", "q9", "rating", "x")
    assert candidates.pair_key(a, b) == "2026-01-02-ctf-a/q9|2026-02-06-ctf-b/q2"
    assert candidates.pair_key(b, a) == candidates.pair_key(a, b)


def test_candidates_by_rule_url():
    w1 = candidates.week_questions("2026-01-02-ctf-a", week([
        ctxq("q1", "rating", "Read the rule and rate it out of 5"),
    ], rule_url=RULE))
    w2 = candidates.week_questions("2026-06-05-ctf-b", week([
        ctxq("q1", "rating", "(Optional) Read the rule - how useful was it? " + RULE),
    ]))
    assert w1[0]["ruleUrl"] == RULE and w2[0]["ruleUrl"] == RULE
    pairs = candidates.candidate_pairs(w1 + w2)
    assert [(p["key"], p["why"]) for p in pairs] == [
        ("2026-01-02-ctf-a/q1|2026-06-05-ctf-b/q1", "rule-url")], pairs


def test_video_and_task_ratings_are_never_candidates():
    # Same wording every week, but each week rates a different video / task.
    w1 = candidates.week_questions("2026-01-02-ctf-a", week([
        ctxq("q1", "rating", "Watch this video and rate it"),
        ctxq("q2", "rating", "Rate the value of this week's task"),
    ]))
    w2 = candidates.week_questions("2026-02-06-ctf-b", week([
        ctxq("q1", "rating", "Watch this video and rate it"),
        ctxq("q2", "rating", "Rate the value of this week's task"),
    ]))
    assert candidates.candidate_pairs(w1 + w2) == []


def test_free_text_is_never_grouped():
    w1 = candidates.week_questions("2026-01-02-ctf-a", week([
        ctxq("qt1", "free-text", "Any other comments?")]))
    w2 = candidates.week_questions("2026-02-06-ctf-b", week([
        ctxq("qt1", "free-text", "Any other comments?")]))
    assert candidates.candidate_pairs(w1 + w2) == []


def test_code_gate_rejects_low_option_overlap():
    a = q("w1", "q1", "single-select", "t", ["Claude Code", "Copilot CLI", "Gemini CLI", "Codex"])
    b = q("w2", "q1", "single-select", "t", ["claude code", "copilot cli", "Aider", "Cursor"])
    assert gate.option_overlap(a["options"], b["options"]) == 0.5
    assert gate.gate(a, b) == "fail:options"
    c = q("w3", "q1", "single-select", "t", ["CLAUDE CODE", "Copilot CLI", "Gemini CLI", "Aider"])
    assert gate.gate(a, c) == "pass"          # 3 of 4 = 75%
    # a choice question with no options can never prove overlap
    assert gate.gate(a, q("w4", "q1", "single-select", "t", [])) == "fail:options"


def test_code_gate_rejects_type_mismatch():
    a = q("w1", "q1", "single-select", "t", ["A", "B"])
    b = q("w2", "q1", "multi-select", "t", ["A", "B"])
    assert gate.gate(a, b) == "fail:type"
    assert gate.gate(q("w1", "q2", "rating", "t"), q("w2", "q2", "rating", "t")) == "pass"


def test_rule_ratings_group_by_rule_url_without_ai():
    w1 = candidates.week_questions("2026-01-02-ctf-a", week([
        ctxq("q1", "rating", "Read the rule and rate it")], rule_url=RULE))
    w2 = candidates.week_questions("2026-06-05-ctf-b", week([
        ctxq("q3", "rating", "Read the rule and rate it")], rule_url=RULE))
    groups = gate.build_groups(w1 + w2, decisions={})
    assert len(groups) == 1, groups
    (gid, g), = groups.items()
    assert re.fullmatch(r"g-[0-9a-f]{12}", gid), gid
    assert g["basis"] == "rule-url"
    assert g["members"] == [{"weekId": "2026-01-02-ctf-a", "qid": "q1"},
                            {"weekId": "2026-06-05-ctf-b", "qid": "q3"}]


def _same(*keys):
    return {k: {"same": True, "reason": "same question", "gate": "pass"} for k in keys}


def test_groups_are_transitive_and_exclusive():
    opts = ["Claude Code", "Copilot CLI", "Gemini CLI"]
    A = q("2026-01-02-a", "q1", "single-select", "t", opts)
    B = q("2026-02-06-b", "q2", "single-select", "t", opts)
    C = q("2026-03-06-c", "q1", "single-select", "t", opts)
    k = candidates.pair_key
    groups = gate.build_groups([A, B, C], decisions=_same(k(A, B), k(B, C)))
    assert len(groups) == 1, groups
    (g,) = groups.values()
    assert g["basis"] == "ai+options"
    members = [(m["weekId"], m["qid"]) for m in g["members"]]
    assert members == [("2026-01-02-a", "q1"), ("2026-02-06-b", "q2"), ("2026-03-06-c", "q1")], members
    # stable id: same input -> same id
    assert gate.build_groups([A, B, C], decisions=_same(k(A, B), k(B, C))).keys() == groups.keys()

    # A second question of week A that the AI also calls "same" as C: a question
    # is never in two groups, and a group never holds two questions of one week.
    A2 = q("2026-01-02-a", "q4", "single-select", "t", opts)
    groups = gate.build_groups([A, B, C, A2], decisions=_same(k(A, B), k(B, C), k(C, A2)))
    seen = [(m["weekId"], m["qid"]) for gg in groups.values() for m in gg["members"]]
    assert len(seen) == len(set(seen)), groups
    for gg in groups.values():
        weeks = [m["weekId"] for m in gg["members"]]
        assert len(weeks) == len(set(weeks)), gg


def test_transitive_chain_never_joins_questions_that_fail_the_gate():
    # A~B and B~C each pass, but A and C share only 2 of 4 options: the chain
    # must not drag A and C into one comparison.
    A = q("2026-01-02-a", "q1", "single-select", "t", ["w", "x", "y", "z"])
    B = q("2026-02-06-b", "q1", "single-select", "t", ["w", "x", "y", "v"])
    C = q("2026-03-06-c", "q1", "single-select", "t", ["w", "x", "u", "v"])
    k = candidates.pair_key
    groups = gate.build_groups([A, B, C], decisions=_same(k(A, B), k(B, C)))
    assert len(groups) == 1
    (g,) = groups.values()
    assert len(g["members"]) == 2, g


def test_ai_same_but_gate_fail_is_not_grouped():
    A = q("2026-01-02-a", "q1", "single-select", "t", ["w", "x"])
    B = q("2026-02-06-b", "q1", "single-select", "t", ["y", "z"])
    assert gate.build_groups([A, B], decisions=_same(candidates.pair_key(A, B))) == {}


TESTS = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]


def main():
    failed = 0
    for t in TESTS:
        try:
            t()
            print(f"ok   {t.__name__}")
        except Exception as e:  # noqa: BLE001 - report every failure, keep going
            failed += 1
            print(f"FAIL {t.__name__}: {type(e).__name__}: {e}")
    print(f"{len(TESTS) - failed}/{len(TESTS)} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
