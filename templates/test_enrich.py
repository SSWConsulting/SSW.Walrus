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

import importlib.util  # noqa: E402
import shutil  # noqa: E402
import subprocess  # noqa: E402
import tempfile  # noqa: E402

from warehouse_enrich import candidates, claude, gate, tags  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
CLI = os.path.join(HERE, "enrich-warehouse.py")
FIXTURE = os.path.join(HERE, "fixtures", "enrich")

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


def _same(*qpairs, same=True):
    return {candidates.pair_key(a, b): {"same": same, "reason": "same question", "gate": "pass",
                                        "fp": gate.fingerprint(a, b)} for a, b in qpairs}


def test_groups_are_transitive_and_exclusive():
    opts = ["Claude Code", "Copilot CLI", "Gemini CLI"]
    A = q("2026-01-02-a", "q1", "single-select", "t", opts)
    B = q("2026-02-06-b", "q2", "single-select", "t", opts)
    C = q("2026-03-06-c", "q1", "single-select", "t", opts)
    k = candidates.pair_key
    groups = gate.build_groups([A, B, C], decisions=_same((A, B), (B, C)))
    assert len(groups) == 1, groups
    (g,) = groups.values()
    assert g["basis"] == "ai+options"
    members = [(m["weekId"], m["qid"]) for m in g["members"]]
    assert members == [("2026-01-02-a", "q1"), ("2026-02-06-b", "q2"), ("2026-03-06-c", "q1")], members
    # stable id: same input -> same id
    assert gate.build_groups([A, B, C], decisions=_same((A, B), (B, C))).keys() == groups.keys()

    # A second question of week A that the AI also calls "same" as C: a question
    # is never in two groups, and a group never holds two questions of one week.
    A2 = q("2026-01-02-a", "q4", "single-select", "t", opts)
    groups = gate.build_groups([A, B, C, A2], decisions=_same((A, B), (B, C), (C, A2)))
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
    groups = gate.build_groups([A, B, C], decisions=_same((A, B), (B, C)))
    assert len(groups) == 1
    (g,) = groups.values()
    assert len(g["members"]) == 2, g


def test_ai_same_but_gate_fail_is_not_grouped():
    A = q("2026-01-02-a", "q1", "single-select", "t", ["w", "x"])
    B = q("2026-02-06-b", "q1", "single-select", "t", ["y", "z"])
    assert gate.build_groups([A, B], decisions=_same((A, B))) == {}


# ---------------------------------------------------------------- Task 3.2

class FakeRunner:
    """Stands in for `claude -p --output-format json`: records each prompt and
    answers with whatever `reply(prompt)` returns (a Python value, or raw text)."""

    def __init__(self, reply):
        self.reply = reply
        self.prompts = []
        self.args = []

    def __call__(self, args, prompt):
        self.args.append(args)
        self.prompts.append(prompt)
        out = self.reply(prompt)
        result = out if isinstance(out, str) else json.dumps(out)
        return json.dumps({"type": "result", "is_error": False, "result": result})


def _pairs(n, opts=("A", "B")):
    out = []
    for i in range(n):
        a = q(f"2026-01-{i:03d}-a", "q1", "single-select", "Pick one", list(opts))
        b = q(f"2026-02-{i:03d}-b", "q1", "single-select", "Pick one", list(opts))
        out.append({"key": candidates.pair_key(a, b), "a": a, "b": b, "why": "text"})
    return out


def _keys_in(prompt):
    return set(re.findall(r"2026-\d\d-\d{3}-a/q1\|2026-\d\d-\d{3}-b/q1", prompt))


def _all_same(prompt, same=True):
    return [{"pair": k, "same": same, "reason": "r"} for k in sorted(_keys_in(prompt))]


def test_only_uncached_pairs_sent():
    pairs = _pairs(3)
    decisions = {pairs[0]["key"]: {"same": True, "reason": "cached", "gate": "pass",
                                   "fp": gate.fingerprint(pairs[0]["a"], pairs[0]["b"])}}
    runner = FakeRunner(_all_same)
    ai = claude.Claude(runner=runner)
    gate.judge_pairs(pairs, decisions, ai)
    assert len(runner.prompts) == 1
    assert _keys_in(runner.prompts[0]) == {pairs[1]["key"], pairs[2]["key"]}
    assert decisions[pairs[0]["key"]]["reason"] == "cached"
    assert decisions[pairs[1]["key"]] == {"same": True, "reason": "r", "gate": "pass",
                                          "fp": gate.fingerprint(pairs[1]["a"], pairs[1]["b"])}
    # a second run sends nothing
    gate.judge_pairs(pairs, decisions, ai)
    assert len(runner.prompts) == 1


def test_gate_failures_are_never_sent():
    a = q("2026-01-02-a", "q1", "single-select", "Pick one", ["w", "x"])
    b = q("2026-02-06-b", "q1", "single-select", "Pick one", ["y", "z"])
    pairs = [{"key": candidates.pair_key(a, b), "a": a, "b": b, "why": "text"}]
    runner = FakeRunner(_all_same)
    decisions = {}
    gate.judge_pairs(pairs, decisions, claude.Claude(runner=runner))
    assert runner.prompts == []
    assert decisions[pairs[0]["key"]]["gate"] == "fail:options"
    assert decisions[pairs[0]["key"]]["same"] is False


def test_ai_no_is_respected_even_if_gate_passes():
    pairs = _pairs(1)
    decisions = {}
    gate.judge_pairs(pairs, decisions, claude.Claude(runner=FakeRunner(lambda p: _all_same(p, False))))
    assert decisions[pairs[0]["key"]]["same"] is False
    assert gate.build_groups([pairs[0]["a"], pairs[0]["b"]], decisions) == {}


def test_malformed_ai_json_skips_pair():
    pairs = _pairs(3)
    decisions = {}
    # not JSON at all -> nothing decided, no crash
    gate.judge_pairs(pairs, decisions, claude.Claude(runner=FakeRunner(lambda p: "Sure! They look the same.")))
    assert decisions == {}
    # fenced JSON with one good item, one non-bool "same", one unknown pair
    good, bad = pairs[0]["key"], pairs[1]["key"]

    def reply(_):
        return "```json\n" + json.dumps([
            {"pair": good, "same": True, "reason": "both ask which CLI"},
            {"pair": bad, "same": "yes", "reason": "?"},
            {"pair": "nope|nope", "same": True},
            "garbage",
        ]) + "\n```"
    gate.judge_pairs(pairs, decisions, claude.Claude(runner=FakeRunner(reply)))
    assert set(decisions) == {good}, decisions
    # the outer envelope itself broken, or an error result
    for raw in ["not json", json.dumps({"is_error": True, "result": "overloaded"})]:
        d = {}
        gate.judge_pairs(pairs, d, claude.Claude(runner=lambda args, prompt, raw=raw: raw))
        assert d == {}


def test_max_calls_caps_batches():
    pairs = _pairs(85)
    runner = FakeRunner(_all_same)
    decisions = {}
    ai = claude.Claude(runner=runner, max_calls=2)
    gate.judge_pairs(pairs, decisions, ai)
    assert len(runner.prompts) == 2
    assert all(len(_keys_in(p)) <= 40 for p in runner.prompts)
    assert len(decisions) == 80
    assert ai.calls == 2 and not ai.can_call()


def test_missing_claude_is_not_a_crash():
    pairs = _pairs(85)
    ai = claude.Claude(runner=claude.subprocess_runner, command="walrus-no-such-claude-binary")
    decisions = {}
    gate.judge_pairs(pairs, decisions, ai)
    assert decisions == {}
    assert not ai.available and ai.calls == 1   # gave up after the first failure


def test_claude_command_line():
    runner = FakeRunner(lambda p: [])
    claude.Claude(runner=runner, model="claude-sonnet-5-5").ask("hi")
    assert runner.args[0] == ["claude", "-p", "--output-format", "json", "--tools", "",
                              "--no-session-persistence", "--model", "claude-sonnet-5-5"], runner.args
    assert runner.prompts == ["hi"]


def test_saves_after_every_batch():
    pairs = _pairs(45)
    saved = []
    gate.judge_pairs(pairs, {}, claude.Claude(runner=FakeRunner(_all_same)),
                     on_batch=lambda d: saved.append(len(d)))
    assert saved == [40, 45], saved


# ---------------------------------------------------------------- Task 3.3

W = "2026-01-09-ctf-ai-cli-tools"


def tag_week_doc():
    return {
        "metadata": {"topic": "AI CLI tools"},
        "context": {"rule": {"url": RULE, "title": "Do you use AI CLI tools?"}, "questions": [
            ctxq("q1", "rating", "Read the rule and rate it"),
            ctxq("q2", "single-select", "Which CLI?", ["Claude Code", "Copilot CLI"]),
            ctxq("qt1", "free-text", "How do you use AI CLI tools?"),
        ]},
        "people": {"respondents": [
            {"name": "Alex Example", "personKey": "k-alex", "answers": [
                {"qid": "q1", "value": 4, "text": None, "options": None},
                {"qid": "q2", "value": None, "text": None, "options": ["Claude Code"]},
                {"qid": "qt1", "value": None, "text": "Scaffolding Aspire apps and Bicep files", "options": None}]},
            {"name": "Blair Sample", "personKey": "k-blair", "answers": [
                {"qid": "qt1", "value": None, "text": "N/A", "options": None}]},
            {"name": "Casey Placeholder", "personKey": "k-casey", "answers": [
                {"qid": "qt1", "value": None, "text": "Reviewing pull requests with Claude Code", "options": None}]},
        ]},
    }


def _ids_in(prompt):
    return re.findall(r'"id":\s*"(a\d+)"', prompt)


def _tag_reply(tags_by_text):
    """Answer each prompt item whose text contains a known phrase."""
    def reply(prompt):
        items = json.loads(prompt[prompt.index("ITEMS:") + len("ITEMS:"):])
        out = []
        for it in items:
            for phrase, t in tags_by_text.items():
                if phrase in it["text"]:
                    out.append({"id": it["id"], "tags": t})
        return out
    return reply


def test_tags_title_case_max_3():
    assert tags.clean_tags(["aspire", "  dotnet   aspire ", "GitHub Copilot", "bicep"]) == [
        "Aspire", "Dotnet Aspire", "GitHub Copilot"]
    assert tags.clean_tags(["AI", "ai", "x" * 41, 7, None, "", "azure devOps"]) == ["AI", "Azure DevOps"]
    assert tags.clean_tags("Aspire") == []          # not a list -> nothing
    doc = {"version": 1, "answers": {}, "weekTopics": {}}
    runner = FakeRunner(_tag_reply({"Aspire": ["aspire", "bicep", "azure", "github actions"],
                                    "pull requests": ["code review", "claude code"]}))
    tags.tag_week(W, tag_week_doc(), doc, claude.Claude(runner=runner))
    assert doc["answers"][f"{W}/qt1/k-alex"] == ["Aspire", "Bicep", "Azure"], doc
    assert doc["answers"][f"{W}/qt1/k-casey"] == ["Code Review", "Claude Code"], doc


def test_tags_only_for_free_text_answers():
    doc = {"version": 1, "answers": {}, "weekTopics": {}}
    runner = FakeRunner(_tag_reply({"Aspire": ["Aspire"], "pull requests": ["Code Review"]}))
    tags.tag_week(W, tag_week_doc(), doc, claude.Claude(runner=runner))
    assert len(runner.prompts) == 1                  # one call for the whole week
    sent = json.loads(runner.prompts[0][runner.prompts[0].index("ITEMS:") + 6:])
    texts = sorted(i["text"] for i in sent)
    # the ratings, the choice and the "N/A" filler are never sent
    assert texts == ["Reviewing pull requests with Claude Code", "Scaffolding Aspire apps and Bicep files"], texts
    assert all(k.split("/")[1] == "qt1" for k in doc["answers"]), doc["answers"]
    # the AI only ever sees answer text and short ids, never names or person keys
    assert "Alex" not in runner.prompts[0] and "k-alex" not in runner.prompts[0]


def test_existing_tags_not_resent():
    doc = {"version": 1, "answers": {f"{W}/qt1/k-alex": ["Aspire"]}, "weekTopics": {},
           "textHashes": {f"{W}/qt1/k-alex": tags.text_hash("Scaffolding Aspire apps and Bicep files")}}
    runner = FakeRunner(_tag_reply({"pull requests": ["Code Review"]}))
    tags.tag_week(W, tag_week_doc(), doc, claude.Claude(runner=runner))
    sent = json.loads(runner.prompts[0][runner.prompts[0].index("ITEMS:") + 6:])
    assert [i["text"] for i in sent] == ["Reviewing pull requests with Claude Code"], sent
    assert doc["answers"][f"{W}/qt1/k-alex"] == ["Aspire"]
    assert doc["answers"][f"{W}/qt1/k-casey"] == ["Code Review"]
    # everything tagged -> no call at all
    tags.tag_week(W, tag_week_doc(), doc, claude.Claude(runner=runner))
    assert len(runner.prompts) == 1
    # an answer the AI left out is asked again next run; an empty list is an answer
    doc = {"version": 1, "answers": {}, "weekTopics": {}}
    runner = FakeRunner(lambda p: [{"id": _ids_in(p)[0], "tags": []}])
    tags.tag_week(W, tag_week_doc(), doc, claude.Claude(runner=runner))
    assert list(doc["answers"].values()) == [[]], doc
    tags.tag_week(W, tag_week_doc(), doc, claude.Claude(runner=runner))
    assert len(_ids_in(runner.prompts[1])) == 1


def test_week_topics_from_topic_and_rule_title():
    assert tags.week_topics(tag_week_doc()) == ["AI CLI tools", "Do you use AI CLI tools?"]
    no_rule = dict(tag_week_doc(), context={"rule": None, "questions": []})
    assert tags.week_topics(no_rule) == ["AI CLI tools"]
    # set even when the AI is unavailable
    doc = {"version": 1, "answers": {}, "weekTopics": {}}
    tags.tag_week(W, tag_week_doc(), doc, claude.Claude(runner=claude.subprocess_runner,
                                                        command="walrus-no-such-claude-binary"))
    assert doc["weekTopics"][W] == ["AI CLI tools", "Do you use AI CLI tools?"]
    assert doc["answers"] == {}
    # the AI's short labels for the topic itself are added (so a tag that is the
    # week's own subject is never reported as a topic gap)
    doc = {"version": 1, "answers": {}, "weekTopics": {}}

    def reply(prompt):
        return [{"id": "topic", "tags": ["ai cli tools", "Claude Code"]}]
    tags.tag_week(W, tag_week_doc(), doc, claude.Claude(runner=FakeRunner(reply)))
    assert doc["weekTopics"][W] == ["AI CLI tools", "Do you use AI CLI tools?", "Claude Code"], doc


def _load_cli():
    spec = importlib.util.spec_from_file_location("enrich_cli", CLI)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _fixture_copy():
    d = tempfile.mkdtemp(prefix="walrus-enrich-")
    shutil.copytree(os.path.join(FIXTURE, "weeks"), os.path.join(d, "weeks"))
    return d


def _fixture_reply(prompt):
    if "ITEMS:" in prompt:
        items = json.loads(prompt[prompt.index("ITEMS:") + 6:])
        return [{"id": i["id"], "tags": ["Bicep"] if "Bicep" in i.get("text", "") else ["Claude Code"]}
                for i in items]
    return _pair_reply(prompt)


def _pair_reply(prompt):
    return [{"pair": k, "same": True, "reason": "both ask which AI CLI tool people use most"}
            for k in re.findall(r"- pair: (\S+)", prompt)]


def test_cli_run_writes_contract_files_and_caches():
    cli = _load_cli()
    d = _fixture_copy()
    try:
        runner = FakeRunner(_fixture_reply)
        summary = cli.run(d, claude.Claude(runner=runner), log=lambda m: None)
        groups = json.load(open(os.path.join(d, "derived", "question-groups.json")))
        tagdoc = json.load(open(os.path.join(d, "derived", "topic-tags.json")))
        assert groups["version"] == 1 and tagdoc["version"] == 1
        got = sorted((g["basis"], [(m["weekId"], m["qid"]) for m in g["members"]])
                     for g in groups["groups"].values())
        w1, w2 = "2026-01-09-ctf-ai-cli-tools", "2026-03-06-ctf-ai-cli-tools-revisited"
        assert got == [("ai+options", [(w1, "q2"), (w2, "q2")]),
                       ("rule-url", [(w1, "q1"), (w2, "q1")])], got
        key = f"{w1}/q2|{w2}/q2"
        assert groups["decisions"][key]["same"] is True and groups["decisions"][key]["gate"] == "pass"
        # 4 real free-text answers (two are "N/A"/"none" filler); 1 pair call + 2 week calls
        assert len(tagdoc["answers"]) == 4, tagdoc["answers"]
        assert all(re.fullmatch(r"[^/]+/qt1/[^/]+", k) for k in tagdoc["answers"])
        assert set(tagdoc["weekTopics"]) == {w1, w2}
        assert len(runner.prompts) == 3, len(runner.prompts)
        assert w2 in runner.prompts[1] or "revisited" in runner.prompts[1], "newest week first"
        assert summary["aiCalls"] == 3
        # second run: everything cached -> no AI call, same files
        before = (open(os.path.join(d, "derived", "question-groups.json")).read(),
                  open(os.path.join(d, "derived", "topic-tags.json")).read())
        cli.run(d, claude.Claude(runner=FakeRunner(lambda p: (_ for _ in ()).throw(AssertionError("called")))),
                log=lambda m: None)
        after = (open(os.path.join(d, "derived", "question-groups.json")).read(),
                 open(os.path.join(d, "derived", "topic-tags.json")).read())
        assert before == after
    finally:
        shutil.rmtree(d)


def test_cli_exits_0_without_claude():
    d = _fixture_copy()
    try:
        # an empty PATH: `claude` cannot be found, so no real AI call can happen
        out = subprocess.run([sys.executable, CLI, d, "--max-calls", "5"],
                             capture_output=True, text=True, env={"PATH": "/nonexistent"})
        assert out.returncode == 0, out.stderr
        assert "AI unavailable" in out.stderr, out.stderr
        groups = json.load(open(os.path.join(d, "derived", "question-groups.json")))
        # the rule-url group needs no AI; the AI-judged one is not made
        assert [g["basis"] for g in groups["groups"].values()] == ["rule-url"], groups
        tagdoc = json.load(open(os.path.join(d, "derived", "topic-tags.json")))
        assert tagdoc["answers"] == {} and len(tagdoc["weekTopics"]) == 2
    finally:
        shutil.rmtree(d)


def test_cli_survives_corrupt_cache_and_bad_week():
    cli = _load_cli()
    d = _fixture_copy()
    try:
        os.makedirs(os.path.join(d, "derived"))
        open(os.path.join(d, "derived", "question-groups.json"), "w").write("{not json")
        bad = os.path.join(d, "weeks", "2026-05-01-broken")
        os.makedirs(bad)
        open(os.path.join(bad, "consolidated.json"), "w").write("[]")
        msgs = []
        cli.run(d, claude.Claude(runner=FakeRunner(_fixture_reply)), log=msgs.append)
        groups = json.load(open(os.path.join(d, "derived", "question-groups.json")))
        assert len(groups["groups"]) == 2
        assert any("question-groups.json" in m for m in msgs), msgs
    finally:
        shutil.rmtree(d)


def test_claude_runs_outside_the_repo():
    # The repo's CLAUDE.md is survey-analysis instructions; a labelling call must
    # not load it, so the CLI runs from a neutral folder.
    out = claude.subprocess_runner(["pwd"], "")
    assert not os.path.realpath(out.strip()).startswith(os.path.realpath(os.path.dirname(HERE))), out


# ---------------------------------------------------------------- final-review fixes

AI_Q = "How confident are you using AI CLI tools at work?"


def test_ai_different_blocks_a_chain():
    # Ratings: the code gate only checks the type, so the AI's explicit "different"
    # for A|C must stop A~B~C from becoming one comparison.
    A = q("2026-01-02-a", "q1", "rating", AI_Q)
    B = q("2026-02-06-b", "q1", "rating", AI_Q)
    C = q("2026-03-06-c", "q1", "rating", AI_Q)
    decisions = {**_same((A, B), (B, C)), **_same((A, C), same=False)}
    groups = gate.build_groups([A, B, C], decisions)
    for g in groups.values():
        refs = {(m["weekId"], m["qid"]) for m in g["members"]}
        assert not {("2026-01-02-a", "q1"), ("2026-03-06-c", "q1")} <= refs, groups


def test_stale_decision_is_ignored_and_resent():
    # A week re-run moved its qids: q2 is now a different question. The old "same"
    # must not group it, and the pair is asked again.
    A = q("2026-01-02-a", "q2", "rating", AI_Q)
    B_old = q("2026-02-06-b", "q2", "rating", AI_Q)
    B_new = q("2026-02-06-b", "q2", "rating", "How confident are you using AI to write Bicep at work?")
    decisions = _same((A, B_old))
    assert gate.build_groups([A, B_new], decisions) == {}
    runner = FakeRunner(lambda p: [{"pair": candidates.pair_key(A, B_new), "same": False, "reason": "r"}])
    gate.judge_pairs([{"key": candidates.pair_key(A, B_new), "a": A, "b": B_new, "why": "text"}],
                     decisions, claude.Claude(runner=runner))
    assert len(runner.prompts) == 1
    assert decisions[candidates.pair_key(A, B_new)]["same"] is False


def test_changed_answer_is_retagged_and_removed_answer_pruned():
    doc = {"version": 1, "answers": {}, "weekTopics": {}}
    runner = FakeRunner(_tag_reply({"Aspire": ["Aspire"], "pull requests": ["Code Review"],
                                    "Terraform": ["Terraform"]}))
    tags.tag_week(W, tag_week_doc(), doc, claude.Claude(runner=runner))
    rerun = tag_week_doc()
    alex = rerun["people"]["respondents"][0]["answers"][2]
    alex["text"] = "Now mostly Terraform plans"
    rerun["people"]["respondents"][2]["answers"] = []           # Casey's answer is gone
    tags.tag_week(W, rerun, doc, claude.Claude(runner=runner))
    assert doc["answers"] == {f"{W}/qt1/k-alex": ["Terraform"]}, doc["answers"]
    assert set(doc["textHashes"]) == {f"{W}/qt1/k-alex"}


def test_ai_prompt_carries_week_context():
    cons = week([ctxq("q1", "single-select", "How often do you use it?", ["Daily", "Weekly"])], rule_url=RULE)
    cons["metadata"] = {"topic": "AI CLI tools"}
    cons["context"]["idea"] = "Which terminal AI tools the team uses."
    (a,) = candidates.week_questions("2026-01-02-a", cons)
    b = dict(a, weekId="2026-02-06-b", weekTopic="Bicep", weekRule=None, weekIdea=None)
    prompt = gate.pair_prompt([{"key": candidates.pair_key(a, b), "a": a, "b": b, "why": "text"}])
    assert "AI CLI tools" in prompt and "Do you use AI CLI tools?" in prompt and "Bicep" in prompt, prompt
    assert "Which terminal AI tools" in prompt



def test_tag_prompt_offers_known_tags_most_used_first():
    doc = {"answers": {"w/qt1/a": ["Aspire", "Bicep"], "w/qt1/b": ["Aspire"], "w/qt2/c": ["Figma"]}}
    known = tags.known_tags(doc)
    assert known == ["Aspire", "Bicep", "Figma"], known
    prompt = tags.tag_prompt(["AI CLI tools"], [{"id": "a1", "text": "x"}], vocabulary=known)
    assert '["Aspire", "Bicep", "Figma"]' in prompt and "reuse one of these exact spellings" in prompt
    assert "earlier weeks" not in tags.tag_prompt(["AI CLI tools"], [{"id": "a1", "text": "x"}])


def test_task_and_video_choice_questions_are_never_candidates():
    qs = [ctxq("q1", "single-select", "Did you do this week's task?", ["Yes", "No", "Partly"]),
          ctxq("q2", "single-select", "Did you watch the whole video?", ["Yes", "No"])]
    w1 = candidates.week_questions("2026-01-02-a", week(qs))
    w2 = candidates.week_questions("2026-02-06-b", week(qs))
    assert candidates.candidate_pairs(w1 + w2) == []


def test_only_read_the_rule_ratings_group_by_rule_url():
    w1 = candidates.week_questions("2026-01-02-a", week([
        ctxq("q1", "rating", "Read the rule and rate it"),
        ctxq("q2", "rating", "Watch this video about " + RULE)], rule_url=RULE))
    w2 = candidates.week_questions("2026-02-06-b", week([
        ctxq("q1", "rating", "How often does your team break this rule?"),
        ctxq("q2", "rating", "Watch this video about " + RULE)], rule_url=RULE))
    assert [p for p in candidates.candidate_pairs(w1 + w2) if p["why"] == "rule-url"] == []
    assert w1[1]["content"] == "video"
    # same `about` as the warehouse: a rule-mentioning rating is still about the rule
    assert w2[0]["content"] == "rule"
    # trailing punctuation is not part of the URL
    w3 = candidates.week_questions("2026-03-06-c", week([
        ctxq("q1", "rating", "Read the rule " + RULE + ". Rate it out of 5")]))
    assert w3[0]["ruleUrl"] == RULE
    assert [p["why"] for p in candidates.candidate_pairs(w1 + w3)] == ["rule-url"]


def test_rating_scales_must_match():
    def rated(week_id, values):
        cons = week([ctxq("q1", "rating", AI_Q)])
        cons["people"] = {"respondents": [{"personKey": f"k{i}", "answers": [{"qid": "q1", "value": v}]}
                                          for i, v in enumerate(values)]}
        return candidates.week_questions(week_id, cons)[0]
    five, ten, five_b = rated("2026-01-02-a", [3, 5, 4]), rated("2026-02-06-b", [7, 9, 2]), rated("2026-03-06-c", [1, 2])
    assert five["scale"] == 5 and ten["scale"] == 10
    assert gate.gate(five, ten) == "fail:scale"
    assert gate.gate(five, five_b) == "pass"


def test_timeout_skips_one_call_not_the_run():
    calls = []

    def runner(args, prompt):
        calls.append(prompt)
        if len(calls) == 1:
            raise claude.AITimeout("timed out")
        return FakeRunner(_all_same)(args, prompt)
    pairs = _pairs(85)
    decisions = {}
    ai = claude.Claude(runner=runner)
    gate.judge_pairs(pairs, decisions, ai)
    assert len(calls) == 3 and len(decisions) == 45 and ai.available

    def always_slow(args, prompt):
        calls.append(prompt)
        raise claude.AITimeout("timed out")
    calls.clear()
    ai = claude.Claude(runner=always_slow)
    gate.judge_pairs(_pairs(200), {}, ai)
    assert len(calls) == claude.MAX_TIMEOUTS and not ai.available


def test_unrunnable_claude_is_not_a_crash():
    d = tempfile.mkdtemp()
    try:
        fake = os.path.join(d, "claude")
        open(fake, "w").write("not a program")        # exists, not executable
        ai = claude.Claude(runner=claude.subprocess_runner, command=fake)
        assert ai.ask("✨ hi") is None and not ai.available
    finally:
        shutil.rmtree(d)


def test_big_week_is_tagged_in_chunks():
    cons = tag_week_doc()
    cons["people"]["respondents"] = [
        {"personKey": f"k{i}", "answers": [{"qid": "qt1", "text": f"Answer number {i} about Aspire"}]}
        for i in range(130)]
    doc = {"version": 1, "answers": {}, "weekTopics": {}}
    runner = FakeRunner(_tag_reply({"Aspire": ["Aspire"]}))
    tags.tag_week(W, cons, doc, claude.Claude(runner=runner))
    sizes = [len(json.loads(p[p.index("ITEMS:") + 6:])) for p in runner.prompts]
    assert sizes == [60, 60, 10], sizes
    assert len(doc["answers"]) == 130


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
