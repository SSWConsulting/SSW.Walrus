#!/usr/bin/env python3
"""Self-check for the dashboard's cross-survey hooks (build-dashboard.py):
the hidden "Last time we asked" slot per question in each beat, the
data-person markers on every rendered name and face, and the inlined
walrus-history.js. The script itself is tested in test/walrus-history.test.js.
Run: python3 templates/test_dashboard_history.py
"""
import copy
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import test_dashboard_chapters as tdc  # noqa: E402  (reuses its fixture + render())

FIXTURE = tdc.FIXTURE
render = tdc.render
chapter = tdc.chapter


QNUM = {"q1": "Q1", "q2": "Q2", "q3": "Q3", "q4": "Q4"}


def slot(qid):
    return f'<div class="walrus-history" data-qid="{qid}" data-qnum="{QNUM[qid]}" hidden></div>'


def with_blockers():
    c = copy.deepcopy(FIXTURE)
    c["blockers"] = {
        "question": "Are you currently blocked by me or anyone else?",
        "responseCount": 40, "blockedCount": 1, "blockedBy": "Adam",
        "severityCounts": {"high": 1},
        "people": [{"respondent": "Hana Ito", "blockedBy": "Adam", "severity": "high",
                    "severityLabel": "More than a day", "detail": "Waiting on access.",
                    "photoUrl": None}],
        "needsReview": [{"respondent": "Ivy Moss", "answer": "Other", "detail": "Sort of."}],
    }
    return c


def test_each_beat_has_history_slot_per_qid(html):
    team = chapter(html, "team")
    beats = re.findall(r'<article class="ssw-card beat .*?</article>', team, re.S)
    assert beats, "no beats rendered"
    # the q4 beat (story), the q2 beat (story) and the uncovered q3 beat each
    # carry one hidden slot per question they cover
    for qid in ("q2", "q3", "q4"):
        owning = [b for b in beats if slot(qid) in b]
        assert len(owning) == 1, (qid, len(owning))
    # the rule rating (q1) is in the quiet ratings card, with its own slot
    assert team.count(slot("q1")) == 1
    # one slot per qid across the whole page, and every slot starts hidden
    for qid in ("q1", "q2", "q3", "q4"):
        assert html.count(f'data-qid="{qid}"') == 1, qid
    assert not re.search(r'class="walrus-history"(?![^>]*\bhidden\b)', html)


def test_multi_question_beat_gets_a_slot_each():
    c = copy.deepcopy(FIXTURE)
    c["story"]["beats"] = [{"headline": "Two at once", "qids": ["q2", "q4"], "quotes": []}]
    team = chapter(render(c), "team")
    beat = re.search(r'<article class="ssw-card beat .*?Two at once.*?</article>', team, re.S).group(0)
    assert slot("q2") in beat and slot("q4") in beat


def test_a_question_never_gets_two_slots():
    # a story beat that also covers the rule rating, and two beats sharing a question
    c = copy.deepcopy(FIXTURE)
    c["story"]["beats"] = [{"headline": "Root and rule", "qids": ["q4", "q1"], "quotes": []},
                           {"headline": "Root again", "qids": ["q4", "q2"], "quotes": []}]
    html = render(c)
    for qid in ("q1", "q2", "q4"):
        assert html.count(f'data-qid="{qid}"') == 1, (qid, html.count(f'data-qid="{qid}"'))


def test_person_names_marked(html_with_blockers):
    html = html_with_blockers

    def marked(section, name):
        return section.count(f'data-person="{name}"')

    team = chapter(html, "team")
    # beat quote: the face and the attribution name
    assert marked(team, "Alice Smith") >= 2, marked(team, "Alice Smith")
    words = chapter(html, "words")
    # theme quotes (face + name) and the faces row
    assert marked(words, "Dan Wu") >= 3, marked(words, "Dan Wu")
    takes = chapter(html, "takes")
    # debate quotes and the standout card
    assert marked(takes, "Cara Lee") >= 2
    standout = re.search(r'<div class="standout-card.*?</blockquote>', takes, re.S).group(0)
    assert marked(standout, "Eve Park") == 2, standout
    assert html.count('data-person="Alice Smith"') >= 4   # beat (2) + people card (2)
    blockers = chapter(html, "blockers")
    assert marked(blockers, "Hana Ito") == 2, blockers
    assert marked(blockers, "Ivy Moss") == 1
    # names are escaped inside the attribute, never raw
    c = copy.deepcopy(FIXTURE)
    c["people"]["respondents"][0]["name"] = 'O"Neil <b>'
    out = render(c)
    assert 'data-person="O&quot;Neil &lt;b&gt;"' in out
    assert 'data-person="O"Neil' not in out


def test_response_lists_mark_names(html):
    team = chapter(html, "team")
    assert re.search(r'data-person="Bob Jones"[^>]*>Bob Jones<', team), "choice answer list"
    words = chapter(html, "words")
    assert re.search(r'data-person="Eve Park"[^>]*>Eve Park<', words), "free-text answer list"


def test_history_script_inlined_once(html):
    with open(os.path.join(HERE, "assets", "walrus-history.js"), encoding="utf-8") as f:
        src = f.read().strip()
    assert src, "walrus-history.js is empty"
    inlined = src.replace("</", "<\\/")      # the renderer splits "</" so it can't close the tag
    assert html.count(inlined) == 1, "script not inlined exactly once"
    assert html.count("walrusHistory") >= 1
    # inlined as a plain inline script (no external src the portal CSP would block)
    m = re.search(r'<script data-walrus-history>(.*?)</script>', html, re.S)
    assert m and inlined in m.group(1)
    # a placeholder never leaks
    assert "{{HISTORY_SCRIPT}}" not in html


def test_history_slot_styles_use_allowlist_colours():
    with open(os.path.join(HERE, "survey-dashboard.html"), encoding="utf-8") as f:
        tpl = f.read()
    css = re.search(r'/\* walrus-history \*/(.*?)/\* /walrus-history \*/', tpl, re.S)
    assert css, "walrus-history CSS block missing from the template"
    for bg in re.findall(r'background(?:-color)?:\s*([^;]+);', css.group(1)):
        assert bg.strip() in ("#fff", "#ffffff", "white", "var(--background-sunken)", "#fafafa",
                              "transparent"), bg


def main():
    html = render(FIXTURE)
    test_each_beat_has_history_slot_per_qid(html)
    test_multi_question_beat_gets_a_slot_each()
    test_a_question_never_gets_two_slots()
    test_person_names_marked(render(with_blockers()))
    test_response_lists_mark_names(html)
    test_history_script_inlined_once(html)
    test_history_slot_styles_use_allowlist_colours()
    print("test_dashboard_history: OK")


if __name__ == "__main__":
    sys.exit(main())
