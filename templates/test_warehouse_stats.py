#!/usr/bin/env python3
"""Self-check for the warehouse stats (contrarians, opinion twins, topic gaps).
Run: python3 templates/test_warehouse_stats.py

Builds small in-memory databases from templates/warehouse/schema.sql. People are p1, p2, ...
"""
import json
import sqlite3
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from warehouse import stats  # noqa: E402

SCHEMA = (HERE / "warehouse" / "schema.sql").read_text()


def new_db():
    db = sqlite3.connect(":memory:")
    db.executescript(SCHEMA)
    return db


def add_q(db, week, qid, qtype, options=(), na=()):
    db.execute("INSERT INTO questions (week_id, qid, number, type, about, text, summary, options_json, rule_url,"
               " na_options_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
               (week, qid, int(qid.strip("qt") or 0), qtype, "topic", qid, None, json.dumps(list(options)), None,
                json.dumps(list(na))))


def add_a(db, week, qid, person, value):
    if isinstance(value, (int, float)):
        row = (value, None, None)
    elif isinstance(value, list):
        row = (None, None, json.dumps(value))
    else:
        row = (None, None, json.dumps([value]))
    db.execute("INSERT INTO answers VALUES (?,?,?,?,?,?)", (week, qid, person, *row))


def contrarian(db, person):
    r = db.execute("SELECT answered, minority, score, examples_json FROM stats_contrarian WHERE person_key=?",
                   (person,)).fetchone()
    return r and (r[0], r[1], r[2], json.loads(r[3]))


def twins(db, a, b):
    return db.execute("SELECT shared, agreement FROM stats_twins WHERE person_key=? AND other_key=?",
                      (a, b)).fetchone()


def seed_contrarian(db, n_questions, odd_on):
    """p1 answers n_questions single-selects; on `odd_on` of them p1 is alone on "B" (1 of 8)."""
    for i in range(n_questions):
        add_q(db, "w1", f"q{i + 1}", "single-select", ["A", "B"])
        for p in range(2, 9):
            add_a(db, "w1", f"q{i + 1}", f"p{p}", "A")
        add_a(db, "w1", f"q{i + 1}", "p1", "B" if i < odd_on else "A")


def test_contrarian_score():
    db = new_db()
    seed_contrarian(db, 12, 3)
    stats.compute_all(db, {})
    answered, minority, score, examples = contrarian(db, "p1")
    assert (answered, minority, score) == (12, 3, 0.25), (answered, minority, score)
    assert len(examples) == 3
    assert examples[0] == {"weekId": "w1", "qid": "q1", "answer": "B", "majority": "A", "majorityPercent": 88}, examples[0]
    assert contrarian(db, "p2")[:3] == (12, 0, 0.0)


def test_contrarian_examples_capped_at_5():
    db = new_db()
    seed_contrarian(db, 12, 7)
    stats.compute_all(db, {})
    assert contrarian(db, "p1")[1] == 7 and len(contrarian(db, "p1")[3]) == 5


def test_contrarian_ratings_count():
    db = new_db()
    for i in range(10):
        add_q(db, "w1", f"q{i + 1}", "rating")
        for p in range(2, 10):
            add_a(db, "w1", f"q{i + 1}", f"p{p}", 4)
        add_a(db, "w1", f"q{i + 1}", "p1", 1 if i < 5 else 4)
    stats.compute_all(db, {})
    answered, minority, score, examples = contrarian(db, "p1")
    assert (answered, minority, score) == (10, 5, 0.5)
    assert examples[0]["answer"] == "1" and examples[0]["majority"] == "4" and examples[0]["majorityPercent"] == 89


def test_contrarian_ignores_multi_select_and_free_text():
    db = new_db()
    seed_contrarian(db, 10, 0)
    add_q(db, "w1", "q90", "multi-select", ["A", "B"])
    add_q(db, "w1", "qt1", "free-text")
    for p in range(1, 9):
        add_a(db, "w1", "q90", f"p{p}", ["A"])
        db.execute("INSERT INTO answers VALUES ('w1','qt1',?,NULL,'hi',NULL)", (f"p{p}",))
    stats.compute_all(db, {})
    assert contrarian(db, "p1")[0] == 10


def test_contrarian_plurality_is_never_minority():
    # A fragmented question: the top answer has only 20%. Picking it is agreeing with the most
    # common answer, so it is not a minority answer, even though 20% < 25%. Ties with the top
    # answer count as the top answer too.
    db = new_db()
    seed_contrarian(db, 10, 0)
    add_q(db, "w1", "q30", "single-select", list("ABCDEF"))
    picks = {"p1": "A", "p2": "A", "p3": "B", "p4": "B", "p5": "C", "p6": "C", "p7": "D", "p8": "D",
             "p9": "E", "p10": "F"}
    for p, o in picks.items():
        add_a(db, "w1", "q30", p, o)
    stats.compute_all(db, {})
    assert contrarian(db, "p1")[:2] == (11, 0), contrarian(db, "p1")
    assert contrarian(db, "p3")[1] == 0
    assert not any(e["qid"] == "q30" for e in contrarian(db, "p1")[3])


def test_contrarian_needs_10():
    db = new_db()
    seed_contrarian(db, 9, 3)
    stats.compute_all(db, {})
    assert contrarian(db, "p1") is None
    assert db.execute("SELECT COUNT(*) FROM stats_contrarian").fetchone()[0] == 0


def seed_pair(db, shared, same, qtype="single-select"):
    for i in range(shared):
        add_q(db, "w1", f"q{i + 1}", qtype, ["A", "B"])
        add_a(db, "w1", f"q{i + 1}", "p1", "A")
        add_a(db, "w1", f"q{i + 1}", "p2", "A" if i < same else "B")


def test_twins_agreement():
    db = new_db()
    seed_pair(db, 20, 16)
    stats.compute_all(db, {})
    assert twins(db, "p1", "p2") == (20, 0.8)
    assert twins(db, "p2", "p1") == (20, 0.8)


def test_twins_ratings_agree_on_equal_value():
    db = new_db()
    for i in range(15):
        add_q(db, "w1", f"q{i + 1}", "rating")
        add_a(db, "w1", f"q{i + 1}", "p1", 4)
        add_a(db, "w1", f"q{i + 1}", "p2", 4 if i < 12 else 5)
    stats.compute_all(db, {})
    assert twins(db, "p1", "p2") == (15, 0.8)


def test_twins_need_15_shared():
    db = new_db()
    seed_pair(db, 14, 14)
    stats.compute_all(db, {})
    assert twins(db, "p1", "p2") is None
    assert db.execute("SELECT COUNT(*) FROM stats_twins").fetchone()[0] == 0


def test_twins_ignore_free_text():
    db = new_db()
    seed_pair(db, 14, 14)
    add_q(db, "w1", "qt1", "free-text")
    for p in ("p1", "p2"):
        db.execute("INSERT INTO answers VALUES ('w1','qt1',?,NULL,'same words',NULL)", (p,))
    stats.compute_all(db, {})
    assert twins(db, "p1", "p2") is None


def test_multi_select_agreement_is_jaccard():
    db = new_db()
    for i in range(15):
        add_q(db, "w1", f"q{i + 1}", "multi-select", ["A", "B", "C"])
        add_a(db, "w1", f"q{i + 1}", "p1", ["A", "B"])
        add_a(db, "w1", f"q{i + 1}", "p2", ["A"] if i < 10 else ["A", "B", "C"])
    stats.compute_all(db, {})
    # 10 x |{A}|/|{A,B}| = 0.5, 5 x |{A,B}|/|{A,B,C}| = 2/3  -> (5 + 10/3) / 15
    shared, agreement = twins(db, "p1", "p2")
    assert shared == 15 and agreement == round((5 + 10 / 3) / 15, 4), agreement


def test_contrarian_leaves_na_answers_out():
    # p1 answers 10 questions; on 2 more p1 picked the N/A option ("Not a dev"), which is neither
    # majority nor minority, so those 2 are not "answered". On q11 five others also picked N/A:
    # the 3 left are the base, so p2's lone "B" is 1 of 3 (33%), not a minority.
    db = new_db()
    seed_contrarian(db, 10, 2)
    for i in (11, 12):
        add_q(db, "w1", f"q{i}", "single-select", ["A", "B", "Not a dev"], na=["Not a dev"])
        add_a(db, "w1", f"q{i}", "p1", "Not a dev")
    for p in range(3, 8):
        add_a(db, "w1", "q11", f"p{p}", "Not a dev")
    add_a(db, "w1", "q11", "p2", "B")
    add_a(db, "w1", "q11", "p8", "A")
    add_a(db, "w1", "q11", "p9", "A")
    stats.compute_all(db, {})
    answered, minority, score, examples = contrarian(db, "p1")
    assert (answered, minority, score) == (10, 2, 0.2), (answered, minority, score)
    assert contrarian(db, "p2")[:2] == (11, 0), contrarian(db, "p2")
    assert all(e["answer"] != "Not a dev" and e["majority"] != "Not a dev" for e in examples)


def test_contrarian_majority_ignores_na():
    # Most people picked N/A; the majority shown is the top real answer, on the N/A-free base.
    db = new_db()
    seed_contrarian(db, 10, 0)
    add_q(db, "w1", "q20", "single-select", ["A", "B", "N/A"], na=["N/A"])
    for p in range(2, 8):
        add_a(db, "w1", "q20", f"p{p}", "N/A")
    for p in ("p8", "p9", "p10", "p11"):
        add_a(db, "w1", "q20", p, "A")
    add_a(db, "w1", "q20", "p1", "B")
    stats.compute_all(db, {})
    ex = [e for e in contrarian(db, "p1")[3] if e["qid"] == "q20"]
    assert ex == [{"weekId": "w1", "qid": "q20", "answer": "B", "majority": "A", "majorityPercent": 80}], ex


def test_twins_leave_na_answers_out():
    # 15 shared real answers, all equal; on 5 more both picked N/A, on 5 more only p2 did.
    # None of those 10 is shared or counts as agreeing.
    db = new_db()
    seed_pair(db, 15, 15)
    for i in range(16, 26):
        add_q(db, "w1", f"q{i}", "single-select", ["A", "B", "Not a dev"], na=["Not a dev"])
        add_a(db, "w1", f"q{i}", "p1", "Not a dev" if i < 21 else "A")
        add_a(db, "w1", f"q{i}", "p2", "Not a dev")
    stats.compute_all(db, {})
    assert twins(db, "p1", "p2") == (15, 1.0)


def test_twins_multi_select_drops_na_options():
    db = new_db()
    for i in range(15):
        add_q(db, "w1", f"q{i + 1}", "multi-select", ["A", "B", "None of these"], na=["None of these"])
        add_a(db, "w1", f"q{i + 1}", "p1", ["A"])
        add_a(db, "w1", f"q{i + 1}", "p2", ["A", "None of these"])
    add_q(db, "w1", "q99", "multi-select", ["A", "None of these"], na=["None of these"])
    add_a(db, "w1", "q99", "p1", ["None of these"])
    add_a(db, "w1", "q99", "p2", ["None of these"])
    stats.compute_all(db, {})
    assert twins(db, "p1", "p2") == (15, 1.0)


def seed_tags(db, rows):
    """rows: (week, person, tag, text)"""
    weeks = sorted({r[0] for r in rows})
    for w in weeks:
        db.execute("INSERT INTO weeks (week_id, survey_date, topic, response_count) VALUES (?,?,?,?)",
                   (w, w, f"Topic of {w}", 10))
        add_q(db, w, "qt1", "free-text")
    for w, p, tag, text in rows:
        db.execute("INSERT OR IGNORE INTO answers VALUES (?,?,?,NULL,?,NULL)", (w, "qt1", p, text))
        db.execute("INSERT INTO topic_tags VALUES (?,?,?,?)", (w, "qt1", p, tag))


def test_topic_gaps_exclude_week_topics():
    db = new_db()
    seed_tags(db, [
        ("2026-01-01", "p1", "Aspire", "Aspire for local dev please"),
        ("2026-02-01", "p2", "Aspire", "We tried Aspire"),
        ("2026-03-01", "p3", "Aspire", "Aspire dashboards"),
        ("2026-03-01", "p4", "Aspire", "More Aspire"),
        ("2026-01-01", "p2", "Claude Code", "Claude Code all day"),
        ("2026-02-01", "p3", "Claude Code", "Claude Code"),
        ("2026-02-01", "p5", "Topic of 2026-03-01", "the week's own topic"),
        ("2026-03-01", "p6", "Topic Of 2026-03-01", "the week's own topic again"),
        ("2026-01-01", "p5", "Bicep", "Only one person says Bicep"),
    ])
    stats.compute_all(db, {"weekTopics": {"2026-01-01": ["claude code"]}})
    gaps = {r[0]: r[1:] for r in db.execute("SELECT tag, people, weeks, examples_json FROM stats_topic_gaps")}
    assert set(gaps) == {"Aspire"}, gaps
    people, weeks, examples = gaps["Aspire"]
    assert (people, weeks) == (4, 3)
    examples = json.loads(examples)
    assert len(examples) == 4 and examples[0]["weekId"] == "2026-03-01"
    assert set(examples[0]) == {"weekId", "qid", "personKey", "text"}
    assert {e["text"] for e in examples} >= {"Aspire for local dev please", "We tried Aspire"}


def test_topic_gap_keeps_every_person_and_week_that_raised_it():
    db = new_db()
    seed_tags(db, [("2026-01-01", "p1", "Aspire", "a"), ("2026-02-01", "p2", "Aspire", "b"),
                   ("2026-02-01", "p1", "aspire", "c")])
    stats.compute_all(db, {})
    mentions = json.loads(db.execute("SELECT mentions_json FROM stats_topic_gaps").fetchone()[0])
    assert mentions == [["p1", "2026-01-01"], ["p1", "2026-02-01"], ["p2", "2026-02-01"]], mentions


def test_topic_gap_examples_capped_at_5():
    db = new_db()
    seed_tags(db, [(f"2026-0{m}-01", f"p{m}{k}", "Aspire", f"Aspire {m}{k}") for m in range(1, 4) for k in range(3)])
    stats.compute_all(db, {})
    people, weeks, examples = db.execute("SELECT people, weeks, examples_json FROM stats_topic_gaps").fetchone()
    assert (people, weeks) == (9, 3) and len(json.loads(examples)) == 5


def test_topic_gap_tags_match_case_insensitively():
    db = new_db()
    seed_tags(db, [("2026-01-01", "p1", "Aspire", "a"), ("2026-02-01", "p2", "aspire", "b"),
                   ("2026-02-01", "p3", "Aspire", "c")])
    stats.compute_all(db, {})
    assert db.execute("SELECT tag, people, weeks FROM stats_topic_gaps").fetchall() == [("Aspire", 3, 2)]



def test_topic_gap_needs_two_weeks():
    """One CTF's own vocabulary is not a gap, however many people use it that week."""
    db = new_db()
    seed_tags(db, [("2026-07-23", f"p{k}", "Clap Method", f"clap {k}") for k in range(8)]
              + [("2026-01-01", "p1", "Figma", "Figma file"), ("2026-02-01", "p2", "Figma", "Figma again")])
    stats.compute_all(db, {})
    assert [r[0] for r in db.execute("SELECT tag FROM stats_topic_gaps")] == ["Figma"]


def test_topic_gap_excludes_a_tag_inside_a_week_topic():
    db = new_db()
    seed_tags(db, [("2026-01-01", "p1", "Private Networking", "a"), ("2026-02-01", "p2", "Private Networking", "b"),
                   ("2026-01-01", "p3", "Private Endpoint Costs", "c"), ("2026-02-01", "p4", "Private Endpoint Costs", "d")])
    stats.compute_all(db, {"weekTopics": {"2026-01-01": ["Azure Private Networking"]}})
    assert [r[0] for r in db.execute("SELECT tag FROM stats_topic_gaps")] == ["Private Endpoint Costs"]


def test_recompute_replaces_rows():
    db = new_db()
    seed_contrarian(db, 12, 3)
    stats.compute_all(db, {})
    stats.compute_all(db, {})
    assert db.execute("SELECT COUNT(*) FROM stats_contrarian WHERE person_key='p1'").fetchone()[0] == 1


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
