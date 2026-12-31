#!/usr/bin/env python3
"""Self-check for the chapter dashboard renderer (build-dashboard.py): chapter
order, Next buttons, skipped chapters, the priming chapter and question tags.
Run: python3 templates/test_dashboard_chapters.py
"""
import copy
import importlib.util
import io
import json
import os
import re
import sys
import tempfile
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("bd", os.path.join(HERE, "build-dashboard.py"))
bd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bd)

CHAPTER_NAMES = ["The topic", "Where the team is at", "In their own words", "Hot takes", "What's next"]


def quote(name, text, qnum, question="Q text"):
    return {"respondent": name, "name": name, "text": text, "question": question, "qnum": qnum}


FIXTURE = {
    "metadata": {"surveyName": "AI config", "topic": "Treat your AI config as a living product",
                 "responseCount": 51, "completionRate": 100, "dateRange": "23/10/2026"},
    "executiveSummary": {"bullets": ["A bullet"], "overallVerdict": "Strong uptake, thin follow-through."},
    "overallGrade": "B",
    "context": {
        "idea": "Fix the config, not the chat.",
        "rule": {"title": "Do you run retros on your AI agent?", "url": "https://www.ssw.com.au/rules/x",
                 "summary": "Review sessions, fix repeats at the root."},
        "video": {"title": "Matt Pocock's New Skill", "url": "https://youtu.be/x", "length": "9 min",
                  "optional": True},
        "task": {"title": "Ship one fix", "summary": "Change one thing in your config."},
        "questions": [
            {"qid": "q1", "number": "Q1", "type": "rating", "text": "Read the rule and give it a rating",
             "truncated": True, "summary": "How useful was the rule?", "options": [], "missingOptions": []},
            {"qid": "q2", "number": "Q2", "type": "single-select", "text": "How often do you update it?",
             "truncated": False, "summary": "", "options": ["Every day", "Every week", "N/A - I'm not a dev"],
             "missingOptions": ["Never"]},
            {"qid": "q3", "number": "Q3", "type": "rating", "text": "Rate the value of this week's task",
             "truncated": False, "summary": "", "options": [], "missingOptions": []},
            {"qid": "q4", "number": "Q4", "type": "single-select", "text": "Same mistake twice?",
             "truncated": False, "summary": "", "options": ["Fix the root", "Correct in chat"],
             "missingOptions": []},
            {"qid": "qt2", "number": "Q5", "type": "free-text", "text": "What did you change?",
             "truncated": False, "summary": "", "options": [], "missingOptions": []},
        ],
        "excluded": [{"text": "Your current project - name", "kind": "context"},
                     {"text": "Are you currently blocked by me or anyone else?", "kind": "admin"}],
    },
    "story": {
        "beats": [
            {"headline": "77% of devs fix the config, not the chat", "qids": ["q4"],
             "quotes": [quote("Alice Smith", "I fixed it at the root.", "Q4")]},
            {"headline": "Most update weekly", "qids": ["q2"], "quotes": []},
        ],
        "debates": [{"qids": ["qt2"], "question": "Should an agent edit its own config?",
                     "sides": [{"label": "Let it propose", "quotes": [quote("Eve Park", "Propose only.", "Q5")]},
                               {"label": "Too risky", "quotes": [quote("Cara Lee", "Sounds risky.", "Q5")]}]}],
    },
    "questionBreakdown": [
        {"id": "q1", "number": "Q1", "kind": "rating", "text": "Read the rule and give it a rating",
         "mean": 4.2, "scaleMax": 5, "distribution": {"3": 5, "4": 20, "5": 26}, "responseCount": 51,
         "individualResponses": [{"respondent": "Alice Smith", "value": 5.0}], "insight": "Rule landed well."},
        {"id": "q2", "number": "Q2", "kind": "single-select", "text": "How often do you update it?",
         "distribution": {"Every day": 10, "Every week": 20, "N/A - I'm not a dev": 10},
         "optionOrder": ["Every day", "Every week", "N/A - I'm not a dev"],
         "naOptions": ["N/A - I'm not a dev"], "base": 30, "baseLabel": "devs",
         "percentages": {"Every day": 33, "Every week": 67}, "responseCount": 40,
         "individualResponses": [{"respondent": "Bob Jones", "value": "Every week"}],
         "insight": "Weekly tinkering is the norm."},
        {"id": "q3", "number": "Q3", "kind": "rating", "text": "Rate the value of this week's task",
         "mean": 3.9, "scaleMax": 5, "distribution": {"3": 15, "4": 25, "5": 11}, "responseCount": 51,
         "individualResponses": [], "insight": "Task value was middling."},
        {"id": "q4", "number": "Q4", "kind": "single-select", "text": "Same mistake twice?",
         "distribution": {"Fix the root": 31, "Correct in chat": 10},
         "optionOrder": ["Fix the root", "Correct in chat"], "naOptions": [], "base": 41,
         "baseLabel": "devs", "percentages": {"Fix the root": 77, "Correct in chat": 23},
         "responseCount": 41, "individualResponses": [], "insight": "Root-cause fixing dominates."},
    ],
    "freeTextQuestions": [
        {"id": "qt2", "number": "Q5", "text": "What did you change?", "responseCount": 2,
         "curated": [{"respondent": "Dan Wu", "text": "Added a hook."}],
         "responses": [{"respondent": "Dan Wu", "text": "Added a hook."},
                       {"respondent": "Eve Park", "text": "Removed stale rules."}]},
    ],
    "themes": [{"id": "t1", "name": "Fix it at the root", "frequency": 5, "frequencyPercent": 10,
                "sentiment": "positive",
                "representativeQuote": quote("Dan Wu", "Added a hook.", "Q5"),
                "allQuotes": [quote(n, f"Quote {i} from {n}.", "Q5") for i, n in
                              enumerate(["Dan Wu", "Eve Park", "Cara Lee", "Bob Jones", "Gus Hal"])]}],
    "notableQuotes": [],
    "standoutResponses": [{"respondent": "Eve Park", "name": "Eve Park", "question": "What did you change?",
                           "response": "Removed stale rules.", "text": "Removed stale rules.",
                           "whyStandout": "Contrarian", "qnum": "Q5"}],
    "sentimentOverview": {"spectrumLabel": "Strongly adopted", "dominantStance": "pragmatism",
                          "emotionalBreakdown": {"enthusiasm": 40, "pragmatism": 50}},
    "people": {"respondents": [{"name": "Alice Smith", "averageScore": 5.0, "responseCount": 2,
                                "numericResponses": [], "textResponses": [], "flags": [], "photoUrl": None}]},
    "photos": {},
    "redFlags": [{"flag": "Skeptic worth hearing", "severity": "low", "evidence": "Some doubt."}],
    "adoptionGaps": [{"gap": "Few retros", "evidence": "Only 10%", "opportunity": "Run a session"}],
    "recommendations": {"immediate": [{"action": "Share the top fixes", "owner": "Host"}],
                        "shortTerm": [], "strategic": []},
    "hardTruths": ["People say root cause, but few run retros."],
    "focusSummary": None,
}


def render(c):
    d = tempfile.mkdtemp()
    cp, out = os.path.join(d, "c.json"), os.path.join(d, "index.html")
    with open(cp, "w") as f:
        json.dump(c, f)
    argv = sys.argv
    sys.argv = ["build-dashboard.py", cp, os.path.join(HERE, "survey-dashboard.html"), out]
    try:
        with redirect_stdout(io.StringIO()):
            bd.main()
    finally:
        sys.argv = argv
    with open(out) as f:
        return f.read()


def chapter(html, cid):
    """The HTML of one chapter section (data-chapter="cid") up to the next."""
    m = re.search(rf'data-chapter="{cid}"(.*?)(?=data-chapter="|$)', html, re.S)
    return m.group(1) if m else None


def nav(html):
    m = re.search(r'<aside class="ds-sidebar.*?</aside>', html, re.S)
    return m.group(0)


def without(**drop):
    c = copy.deepcopy(FIXTURE)
    for k, v in drop.items():
        if v is None:
            c.pop(k, None)
        else:
            c[k] = v
    return c


def test_nav_order_and_people_last(html):
    n = nav(html)
    pos = [n.find(f">{bd.esc(name)}<") for name in CHAPTER_NAMES + ["People"]]
    assert all(p >= 0 for p in pos), pos
    assert pos == sorted(pos), pos


def test_next_buttons_chain(html):
    assert "Next: Where the team is at →" in chapter(html, "topic")
    assert "Next: In their own words →" in chapter(html, "team")
    assert "Next: Hot takes →" in chapter(html, "words")
    assert "Next: What&#x27;s next →" in chapter(html, "takes")
    assert "← Back to the start" in chapter(html, "next")


def test_takes_skipped_when_empty():
    c = without(standoutResponses=[], story={"beats": FIXTURE["story"]["beats"], "debates": []})
    html = render(c)
    assert ">Hot takes<" not in html
    assert chapter(html, "takes") is None
    assert "Next: What&#x27;s next →" in chapter(html, "words")


def test_topic_lists_questions_with_numbers_and_options(html):
    t = chapter(html, "topic")
    for n in ("Q1", "Q2", "Q3", "Q4", "Q5"):
        assert f">{n}<" in t, n
    assert "How useful was the rule?" in t           # summary shown for Q1
    assert "summarised" in t                          # Q1 was cut off in the export
    assert "Every week" in t and "Never" in t and "(deduced)" in t
    assert "Do you run retros on your AI agent?" in t and "9 min" in t and "Ship one fix" in t
    assert "Left out:" in t and "Your current project" in t
    assert "Friday 23/10/2026" in t and "51 people answered" in t


def missing_context_renders_topic_and_questions():
    html = render(without(context=None, story=None))
    t = chapter(html, "topic")
    assert "Treat your AI config as a living product" in t
    for n in ("Q1", "Q2", "Q3", "Q4", "Q5"):
        assert f">{n}<" in t, n
    assert "The rule they read" not in t


def test_no_responses_or_overview_tab(html):
    assert "activeTab === 'responses'" not in html
    assert "activeTab === 'overview'" not in html


def test_write_ins_grouped_as_other():
    c = copy.deepcopy(FIXTURE)
    q2 = c["questionBreakdown"][1]
    q2["distribution"]["My agents update them automatically"] = 1
    q2["optionOrder"].append("My agents update them automatically")
    q2["writeIns"] = ["My agents update them automatically"]
    q2["otherCount"], q2["otherPercent"] = 1, 3
    q2["percentages"]["My agents update them automatically"] = 3
    c["context"]["questions"][1]["hasOther"] = True
    html = render(c)
    t = chapter(html, "team")
    assert "Other (write-in)" in t and "3% · 1 of 30" in t
    assert t.count("My agents update them automatically") == 1   # only in See all answers
    assert "Other (write-in)" in chapter(html, "topic")


def test_adoption_gap_not_repeated_in_signals():
    c = copy.deepcopy(FIXTURE)
    c["redFlags"].append({"flag": "Few retros", "severity": "moderate", "evidence": "Only 10%"})
    n = chapter(render(c), "next")
    assert n.count("Few retros") == 1, n.count("Few retros")


def test_beat_shows_headline_tag_and_base(html):
    t = chapter(html, "team")
    assert "77% of devs fix the config, not the chat" in t
    assert ">Q4<" in t
    assert "of 41 devs" in t
    assert "I fixed it at the root." in t


def legacy_consolidated_falls_back_to_question_beats():
    t = chapter(render(without(story=None, context=None)), "team")
    for insight in ("Weekly tinkering is the norm.", "Root-cause fixing dominates.",
                    "Task value was middling.", "Rule landed well."):
        assert insight in t, insight


def truly_legacy_consolidated_renders():
    """A pre-chapters consolidated.json: no context/story/numbers, and
    excludedQuestions is a list of plain strings."""
    c = without(story=None, context=None)
    for q in c["questionBreakdown"] + c["freeTextQuestions"]:
        q.pop("number", None)
    for t in c["themes"]:
        for q in t["allQuotes"] + [t["representativeQuote"]]:
            q.pop("qnum", None)
    c["excludedQuestions"] = ["Your current project - name", "Are you currently blocked?"]
    html = render(c)
    topic = chapter(html, "topic")
    assert "Left out" in topic and "Are you currently blocked?" in topic, topic[-600:]
    assert "Weekly tinkering is the norm." in chapter(html, "team")


def all_na_question_gets_no_beat():
    c = copy.deepcopy(FIXTURE)
    c["questionBreakdown"].append(
        {"id": "q5", "number": "Q6", "kind": "single-select", "text": "Which IDE do you code in?",
         "distribution": {"N/A - I'm not a dev": 4}, "optionOrder": ["N/A - I'm not a dev"],
         "naOptions": ["N/A - I'm not a dev"], "base": 0, "baseLabel": "devs", "percentages": {},
         "responseCount": 4, "individualResponses": [{"respondent": "Bob Jones", "value": "N/A - I'm not a dev"}],
         "insight": "Nobody codes, apparently."})
    t = chapter(render(c), "team")
    assert not re.search(r"<h3[^>]*>Nobody codes, apparently\.</h3>", t), "hollow beat rendered"
    # still reachable: named with its tag and its answers behind See all
    assert "Which IDE do you code in?" in t and "Everyone answered N/A" in t, t[-800:]


def quotes_are_not_repeated_across_chapters():
    c = copy.deepcopy(FIXTURE)
    # the beat reuses a debate quote; a standout repeats the other side;
    # the theme's first pick is the beat's quote
    c["story"]["beats"][0]["quotes"].append(quote("Cara Lee", "Sounds risky.", "Q5"))
    c["standoutResponses"].append({"respondent": "Eve Park", "name": "Eve Park", "question": "Q text",
                                   "response": "Propose only.", "whyStandout": "Bold", "qnum": "Q5"})
    c["themes"][0]["allQuotes"].insert(0, quote("Alice Smith", "I fixed it at the root.", "Q4"))
    html = render(c)
    story = chapter(html, "team") + chapter(html, "words") + chapter(html, "takes")
    for text in ("Sounds risky.", "Propose only.", "I fixed it at the root."):
        assert story.count(text) == 1, (text, story.count(text))
    assert "Removed stale rules." in chapter(html, "takes"), "the unrepeated standout stays"


def left_out_label_skips_a_list_number():
    c = copy.deepcopy(FIXTURE)
    c["context"]["excluded"].append(
        {"text": "1. Who + what was blocking you? 2. Include the related email subject", "kind": "admin"})
    topic = chapter(render(c), "topic")
    assert "Who + what was blocking you?" in topic, topic[-500:]


def see_all_tally_uses_the_beat_base():
    """The "See all answers" tally must agree with the beat chart: N/A left out."""
    q2 = next(q for q in FIXTURE["questionBreakdown"] if q["id"] == "q2")
    card = bd.render_choice_card(q2)
    assert "10 (33%)" in card and "20 (67%)" in card, card
    assert "Share of 30 devs (10 N/A left out)" in card, card


def test_questions_without_a_beat_stay_reachable(html):
    # q3 (task value) has no story beat; its data must still be in Chapter 2
    assert "Task value was middling." in chapter(html, "team")


def test_rule_and_video_ratings_come_last(html):
    t = chapter(html, "team")
    rule = t.find("Read the rule and give it a rating")
    assert rule > 0
    for h in ("77% of devs fix the config", "Most update weekly", "Task value was middling."):
        assert 0 <= t.find(h) < rule, h


def test_theme_shows_three_quotes_and_more(html):
    w = chapter(html, "words")
    assert "Fix it at the root" in w and "+2 more" in w
    assert ">Q5<" in w
    assert "What did you change?" in w           # see-all free-text card


def test_debate_sides_render(html):
    t = chapter(html, "takes")
    for s in ("Should an agent edit its own config?", "Let it propose", "Too risky",
              "Propose only.", "Sounds risky.", "Removed stale rules.", "Contrarian"):
        assert s in t, s


def test_verdict_is_in_whats_next(html):
    n = chapter(html, "next")
    assert n.find("Hard Truths") < n.find("Share the top fixes") < n.find("Strong uptake, thin follow-through.")
    assert ">B<" in n


def headline_markup_is_escaped():
    c = copy.deepcopy(FIXTURE)
    c["story"]["beats"][0]["headline"] = "<script>x</script>{{THEME_CARDS}}"
    html = render(c)
    assert "<script>x</script>" not in html
    assert "&lt;script&gt;x&lt;/script&gt;{{THEME_CARDS}}" in html


def test_no_email_addresses(html):
    # a domain starts with a letter (so the "alpinejs@3.x.x" CDN URL isn't one)
    found = re.findall(r"[\w.+-]+@[A-Za-z][\w-]*(?:\.[A-Za-z][\w-]*)+", html)
    assert not found, found[:3]


def blockers_sit_below_the_divider_only_when_present(html):
    """The standing blocked question is about people, not the week's topic, so it
    sits outside the story beside People — and leaves no trace without one."""
    assert ">Blockers<" not in html
    assert "'blockers'" not in html
    c = dict(FIXTURE, blockers={
        "question": "Are you currently blocked?", "detailQuestion": "Who + what?",
        "blockedBy": "Sam", "responseCount": 3, "blockedCount": 1, "byOwner": 1,
        "bySomeoneElse": 0, "notBlocked": 2, "notApplicable": 0,
        "severityCounts": {"high": 1, "moderate": 0, "low": 0},
        "people": [{"respondent": "Alice Smith", "blockedBy": "Sam", "severity": "high",
                    "severityLabel": "Blocked for more than a day",
                    "answer": "1. Yes - for more than a day", "detail": "the pricing sign-off",
                    "photoUrl": None}],
        "needsReview": []})
    out = render(c)
    n = nav(out)
    assert n.find("ds-navdivider") < n.find(">People<") < n.find(">Blockers<"), n
    ids = json.loads(re.search(r"chapters: (\[.*?\])", out).group(1))
    assert ids[-3:] == ["people", "blockers", "info"], ids     # #blockers links directly
    section = chapter(out, "blockers")
    assert section and "the pricing sign-off" in section
    # outside the story: no Next button, and the story's last chapter still ends it
    assert "ds-nextbtn" not in section
    assert "← Back to the start" in chapter(out, "next")


def people_sort_orders_by_name_and_by_rating():
    """Each People card carries its rank in both orders; no average sorts last."""
    def person(name, avg):
        return {"name": name, "averageScore": avg, "responseCount": 1, "numericResponses": [],
                "textResponses": [], "flags": [], "photoUrl": None}
    html = bd.render_people_cards({"respondents": [
        person("cara Lee", 3.5), person("Bob Jones", None), person("Alice Smith", 4.0), person("Dan Wu", 4.0)]})
    ranks = re.findall(r"'--rank': peopleSort === 'rating' \? (\d+) : (\d+)", html)
    rating = [int(r) for r, _ in ranks]
    alpha = [int(a) for _, a in ranks]
    assert alpha == [2, 1, 0, 3], alpha      # Alice, Bob, cara, Dan (case ignored)
    assert rating == [2, 3, 0, 1], rating    # Alice 4.0, Dan 4.0, cara 3.5, Bob none


def all_questions_tab_lists_every_question_and_answer(html):
    """The raw view: every catalogue question in form order, every answer, and
    who left it blank. It sits below the divider, before People."""
    n = nav(html)
    assert n.find("ds-navdivider") < n.find(">All questions<") < n.find(">People<"), n
    ids = json.loads(re.search(r"chapters: (\[.*?\])", html).group(1))
    assert "questions" in ids and ids.index("questions") < ids.index("people"), ids
    section = chapter(html, "questions")
    assert section, "no All questions section"
    cards = re.findall(r'data-question-card="(Q\d+)"', section)
    assert cards == ["Q1", "Q2", "Q3", "Q4", "Q5"], cards          # Q3/Q4 have no beat quotes, still here
    # verbatim answers, a jump to the person, and the blanks named
    assert "Every week" in section and "Removed stale rules." in section
    assert "showPerson('bob-jones')" in section
    assert re.search(r'No answer \(<span x-text="listed\(names\)\.length">3</span>\)', section)                              # Q2: only Bob of 4 people
    assert "0 of 4 answered" in section                             # Q3 nobody answered
    assert "ds-nextbtn" not in section                              # outside the story


def people_cards_show_every_question_with_blanks(html):
    people = chapter(html, "people")
    alice = re.search(r'data-person-card="alice-smith".*?(?=data-person-card=|$)', people, re.S).group(0)
    assert "Answered 1 of 5 questions" in alice, alice[:400]
    assert alice.count("showQuestion(") == 5                         # a tag per question, Q1..Q5
    assert alice.count("No answer") == 4
    # people who only appear in the answers still get a card
    assert 'data-person-card="eve-park"' in people


def multi_select_answers_render_as_chips():
    c = copy.deepcopy(FIXTURE)
    c["context"]["questions"].append({"qid": "q6", "number": "Q6", "type": "multi-select",
                                      "text": "Which tools?", "options": ["A", "B"]})
    c["questionBreakdown"].append({"id": "q6", "number": "Q6", "kind": "multi-select", "text": "Which tools?",
                                   "responseCount": 1, "distribution": {"Copilot": 1, "Claude Code": 1},
                                   "individualResponses": [{"respondent": "Dan Wu", "value": "Copilot; Claude Code"}]})
    section = chapter(render(c), "questions")
    assert '<span class="opt-chip">Copilot</span>' in section
    # several picks each, so the shares are not parts of one whole: bars, not a pie
    card = section[section.index('data-question-card="Q6"'):]
    assert "answer-pie" not in card and "100% · 1 of 1" in card, card[:800]


def a_no_answer_carries_a_cross():
    """Every choice answer that is a No reads "❌ No", wherever the page prints it.
    Written answers stay verbatim unless the whole answer is "No"."""
    for text in ("No", "no", "No.", "No – I didn't get coaching", "No, but it looks interesting!"):
        assert bd.mark_no(text) == "❌ " + text, text
    assert bd.mark_no("1. No") == "1. ❌ No"
    for text in ("Yes", "None", "Not yet", "Nobody", "N/A", "No idea", "No preference", "", "❌ No"):
        assert bd.mark_no(text) == text, text
    assert bd.mark_no("No, I use clapping", whole=True) == "No, I use clapping"
    assert bd.mark_no("No", whole=True) == "❌ No"

    c = copy.deepcopy(FIXTURE)
    c["context"]["questions"].append({"qid": "q6", "number": "Q6", "type": "single-select",
                                      "text": "Do you set goals?", "options": ["Yes", "No"]})
    c["questionBreakdown"].append({
        "id": "q6", "number": "Q6", "kind": "single-select", "text": "Do you set goals?", "responseCount": 2,
        "distribution": {"Yes": 1, "No": 1},
        "individualResponses": [{"respondent": "Dan Wu", "value": "No"}, {"respondent": "Bob Jones", "value": "Yes"}]})
    html = render(c)
    for cid in ("topic", "team", "questions", "people"):
        section = chapter(html, cid)
        assert "❌ No" in section, cid
        assert not re.search(r">No[ <]", section.replace(">No answer", "")), cid


def what_we_asked_opens_every_answer(html):
    """Each question in "What we asked" opens its answers in place: the same
    list All questions shows, so the two can never disagree."""
    t = chapter(html, "topic")
    assert "Every week" in t and "Removed stale rules." in t
    assert "showPerson('bob-jones')" in t
    assert "1 of 4 answered" in t
    assert t.count("See 1 answer") >= 1
    # Q3 has no answers: nothing to open
    row = re.search(r'data-asked="Q3".*?</li>', t, re.S).group(0)
    assert "0 of 4 answered" in row and "<button" not in row
    # closed until clicked, and in a <template> so the page draws no faster or slower for it
    row = re.search(r'data-asked="Q2".*?</li>', t, re.S).group(0)
    assert "open: false" in row and '<template x-if="open">' in row


def choice_answers_get_the_right_chart():
    def q(dist, kind="single-select", **extra):
        return {"type": kind, "stats": dict({"kind": kind, "distribution": dist,
                                             "responseCount": sum(dist.values())}, **extra)}
    pie = bd._answers_chart(q({"Yes": 16, "No": 14, "Yes, kind of...": 28}))
    assert pie.count("<circle") == 3 and "❌ No" in pie and "28 · 48%" in pie, pie
    # slices fill the ring once: each starts where the last ended
    offsets = [float(o) for o in re.findall(r'stroke-dashoffset="([-\d.]+)"', pie)]
    # dash + gap must be the whole ring, or a slice that passes the start is cut short
    for dash, gap in re.findall(r'stroke-dasharray="([\d.]+) ([\d.]+)"', pie):
        assert abs(float(dash) + float(gap) - 100) < 0.02, (dash, gap)
    assert offsets == [25.0, round(25 - 1600 / 58, 2), round(25 - 3000 / 58, 2)], offsets
    # same N/A-free base as the beat, write-ins pooled in grey
    pooled = bd._answers_chart(q({"Yes": 3, "No": 1, "N/A": 2, "My own": 1}, percentages={"Yes": 60, "No": 20, "My own": 20},
                                 base=5, naOptions=["N/A"], writeIns=["My own"], otherCount=1, otherPercent=20))
    assert "Other (write-in)" in pooled and bd._PIE_OTHER in pooled and "My own" not in pooled
    assert "Share of 5 who answered (2 N/A left out)" in pooled
    # too many slices to tell apart, one answer only, ratings and free text
    assert "answer-pie" not in bd._answers_chart(q({c: 1 for c in "ABCDEF"}))
    assert "answer-pie" not in bd._answers_chart(q({"Yes": 4}))
    assert "Average" in bd._answers_chart(q({"5": 2, "4": 1}, "rating", mean=4.7))
    assert bd._answers_chart({"type": "free-text", "stats": None}) == ""


def the_oldest_runs_still_show_their_answers():
    """Runs with no catalogue stored no question numbers; the answers must still
    reach the numbers the page gives those questions."""
    c = without(context=None, story=None)
    for q in c["questionBreakdown"] + c["freeTextQuestions"]:
        q.pop("number", None)
    html = render(c)
    for cid in ("topic", "questions"):
        section = chapter(html, cid)
        assert "showPerson(" in section and "Removed stale rules." in section, cid


def info_tab_says_where_the_report_came_from():
    """Last button in the sidebar and the phone row. It states only what the
    report recorded, and tells the team's answers from the AI's writing."""
    html = render(FIXTURE)
    aside = re.search(r'<aside.*?</aside>', html, re.S).group(0)
    assert re.findall(r"go\('(\w+)'\)", aside)[-1] == "info"
    assert json.loads(re.search(r"chapters: (\[.*?\])", html).group(1))[-1] == "info"
    bare = chapter(html, "info")
    assert "Microsoft Forms" in bare and "51 people" in bare and "Written by AI" in bare
    assert "Page last updated" in bare and "no record of its quotes being checked" in bare
    for absent in ("File:", ">Analysed<", "Report ID", "repeat submission", "None"):
        assert absent not in bare, absent

    c = dict(FIXTURE, consolidationNotes={
        "bulkDataSource": "raw survey file: data.xlsx", "repeatSubmissions": 1,
        "quoteVerification": {"checked": 145, "repaired": 2, "dropped": 0}})
    week = {"weekId": "2026-10-23-ctf-ai", "fileName": "CTF <AI>.xlsx", "processedAt": "2026-10-25T21:05:00Z"}
    full = bd.render_info_tab(c, week, now="2026-12-31T00:00:00Z")
    assert "File: CTF &lt;AI&gt;.xlsx" in full and "2026-10-23-ctf-ai" in full
    assert 'datetime="2026-10-25T21:05:00Z"' in full and "25/10/2026 21:05 UTC" in full
    assert 'datetime="2026-12-31T00:00:00Z"' in full
    assert "1 repeat submission left out" in full
    assert "145 quotes checked against the export (2 corrected)." in full
    # a first render has no week.json: the consolidation's own record is used
    first = bd.render_info_tab(dict(c, metadata=dict(c["metadata"], sourceFile="week.xlsx",
                                                     processedAt="2026-10-25T21:00:00Z")))
    assert "File: week.xlsx" in first and "2026-10-25T21:00:00Z" in first


def alumni_can_be_sorted_last_and_hidden(html):
    """The page can't know who has left SSW; the portal says so when it opens. So
    each person's row and card is marked, and the box waits for that answer."""
    people, questions, topic = (chapter(html, cid) for cid in ("people", "questions", "topic"))
    assert 'data-person-card="alice-smith" data-respondent="Alice Smith"' in people
    for section in (questions, topic):
        assert re.search(r'class="raw-row" data-respondent="Bob Jones"', section)
    assert 'class="response-item" data-respondent="' in chapter(html, "words")
    boxes = re.findall(r'<label class="alumni-box[^>]*>', html)
    # What we asked, People, All questions and the story chapters' toolbar
    assert len(boxes) == 4 and all('x-show="alumni.length" x-cloak' in b for b in boxes), boxes


def show_all_reveals_every_response():
    """One flat list cut by CSS. It used to be an Alpine x-if holding many rows,
    which draws only the first of them: "Show 31 more" showed one."""
    items = [{"respondent": f"P{i}", "value": "Yes"} for i in range(25)]
    out = bd.paginated_responses(items, bd._text_response_item)
    assert out.count('class="response-item"') == 25 and "x-if" not in out
    assert "response-list--head" in out and "Show all 25 responses" in out
    short = bd.paginated_responses(items[:20], bd._text_response_item)
    assert "response-list--head" not in short and "<button" not in short


def back_to_portal_link_is_hidden_until_the_portal_answers(html):
    m = re.search(r'<a id="walrus-portal-link" href="/"[^>]*>', html)
    assert m and " hidden" in m.group(0), m
    assert "getElementById('walrus-portal-link').hidden = false" in html


def raw_answers_are_escaped():
    c = copy.deepcopy(FIXTURE)
    c["freeTextQuestions"][0]["responses"].append({"respondent": "Gus Hal", "text": "<script>x</script> it's \"fine\""})
    section = chapter(render(c), "questions")
    assert "<script>x" not in section and "&lt;script&gt;x" in section


def main():
    html = render(FIXTURE)
    all_questions_tab_lists_every_question_and_answer(html)
    people_cards_show_every_question_with_blanks(html)
    multi_select_answers_render_as_chips()
    a_no_answer_carries_a_cross()
    what_we_asked_opens_every_answer(html)
    choice_answers_get_the_right_chart()
    the_oldest_runs_still_show_their_answers()
    info_tab_says_where_the_report_came_from()
    alumni_can_be_sorted_last_and_hidden(html)
    show_all_reveals_every_response()
    back_to_portal_link_is_hidden_until_the_portal_answers(html)
    raw_answers_are_escaped()
    test_beat_shows_headline_tag_and_base(html)
    test_questions_without_a_beat_stay_reachable(html)
    test_rule_and_video_ratings_come_last(html)
    test_theme_shows_three_quotes_and_more(html)
    test_debate_sides_render(html)
    test_verdict_is_in_whats_next(html)
    test_no_email_addresses(html)
    legacy_consolidated_falls_back_to_question_beats()
    truly_legacy_consolidated_renders()
    see_all_tally_uses_the_beat_base()
    all_na_question_gets_no_beat()
    quotes_are_not_repeated_across_chapters()
    left_out_label_skips_a_list_number()
    headline_markup_is_escaped()
    test_write_ins_grouped_as_other()
    test_adoption_gap_not_repeated_in_signals()
    test_nav_order_and_people_last(html)
    people_sort_orders_by_name_and_by_rating()
    blockers_sit_below_the_divider_only_when_present(html)
    test_next_buttons_chain(html)
    test_topic_lists_questions_with_numbers_and_options(html)
    test_no_responses_or_overview_tab(html)
    test_takes_skipped_when_empty()
    missing_context_renders_topic_and_questions()
    print("test_dashboard_chapters: OK")


if __name__ == "__main__":
    sys.exit(main())
