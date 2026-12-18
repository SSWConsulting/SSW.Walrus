"""Code-computed cross-week stats, written into the stats_* tables of walrus.db.

Nothing here is AI output. The AI only labels (topic tags); every count, share and score is
computed below from the stored answers.

- Contrarian: over the single-select (incl. categorical scales) and rating questions a person
  answered, the share where their answer is held by under 25% of that question's respondents.
  Ranked only with at least 10 such questions answered. Copy elsewhere calls this "answers
  differently from most of the team" — a tech-opinion trait, nothing more.
- Opinion twins: for each pair, the mean agreement over the structured questions both answered
  (single-select / rating: 1 when equal else 0; multi-select: Jaccard of the option sets).
  Listed only with at least 15 shared questions.
- N/A options (questions.na_options_json, e.g. "Not a dev") are left out of both, the way the
  dashboards leave them out of every percentage base.
- Topic gaps: topic tags on free-text answers, counted by distinct people and weeks, minus tags
  that match a week's own topic (topic-tags.json weekTopics, plus weeks.topic / rule_title).
  Listed only when at least 2 people raised it.
"""
import json
import re
from collections import Counter, defaultdict
from itertools import combinations

MINORITY_SHARE = 0.25
MIN_ANSWERED = 10
MIN_SHARED = 15
MIN_GAP_PEOPLE = 2
# A gap is something that *keeps* coming up: mentioned in at least this many different weeks.
# One CTF's own vocabulary ("Clap Method", "Clap Cue" in the video week) is not a gap.
MIN_GAP_WEEKS = 2
MAX_EXAMPLES = 5


def _whole(x):
    return int(x + 0.5)


def _norm(s):
    return re.sub(r"[^a-z0-9]+", " ", str(s or "").lower()).strip()


def _fmt_num(v):
    return str(int(v)) if float(v).is_integer() else str(v)


def _structured_answers(db):
    """{(week, qid): (type, {person: answer})} for every structured question.
    single-select / rating answers are a string; multi-select answers are a frozenset.

    N/A options (questions.na_options_json, e.g. "Not a dev") are left out, exactly as the
    dashboards leave them out of every base: a person who picked one has not answered that
    question for contrarian or twin purposes — neither majority, minority nor agreeing."""
    out = {}
    rows = db.execute(
        "SELECT a.week_id, a.qid, q.type, q.na_options_json, a.person_key, a.value_num, a.options_json "
        "FROM answers a JOIN questions q ON q.week_id = a.week_id AND q.qid = a.qid "
        "WHERE q.type IN ('single-select', 'multi-select', 'rating')")
    for week, qid, qtype, na_json, person, num, options_json in rows:
        if qtype == "rating":
            if num is None:
                continue
            ans = _fmt_num(num)
        else:
            na = set(map(str, _json_list(na_json)))
            opts = [o for o in map(str, _json_list(options_json)) if o not in na]
            if not opts:
                continue
            ans = frozenset(opts) if qtype == "multi-select" else opts[0]
        out.setdefault((week, qid), (qtype, {}))[1][person] = ans
    return out


def _json_list(text):
    try:
        v = json.loads(text) if text else []
    except ValueError:
        return []
    return v if isinstance(v, list) else []


def compute_contrarian(db, structured):
    answered, minority, examples = Counter(), Counter(), defaultdict(list)
    for (week, qid), (qtype, by_person) in sorted(structured.items()):
        if qtype == "multi-select":
            continue
        n = len(by_person)
        counts = Counter(by_person.values())
        majority, majority_n = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[0]
        for person, ans in by_person.items():
            answered[person] += 1
            # under 25%, and not the (joint) most common answer: on a fragmented question the
            # top answer can itself be under 25%, and picking it is agreeing with the most people
            if counts[ans] / n < MINORITY_SHARE and counts[ans] < majority_n:
                minority[person] += 1
                examples[person].append({"weekId": week, "qid": qid, "answer": ans, "majority": majority,
                                         "majorityPercent": _whole(100 * majority_n / n)})
    db.execute("DELETE FROM stats_contrarian")
    for person in sorted(answered):
        if answered[person] < MIN_ANSWERED:
            continue
        ex = sorted(examples[person], key=lambda e: (-e["majorityPercent"], _neg(e["weekId"]), e["qid"]))
        db.execute("INSERT INTO stats_contrarian VALUES (?,?,?,?,?)", (
            person, answered[person], minority[person], round(minority[person] / answered[person], 4),
            json.dumps(ex[:MAX_EXAMPLES], ensure_ascii=False)))


def _neg(s):
    """Sort key that orders strings descending inside an ascending tuple sort."""
    return tuple(-ord(c) for c in s)


def _agreement(qtype, a, b):
    if qtype == "multi-select":
        union = a | b
        return len(a & b) / len(union) if union else 1.0
    return 1.0 if a == b else 0.0


def compute_twins(db, structured):
    shared, total = Counter(), Counter()
    for (_, _), (qtype, by_person) in structured.items():
        people = sorted(by_person)
        for p, o in combinations(people, 2):
            shared[(p, o)] += 1
            total[(p, o)] += _agreement(qtype, by_person[p], by_person[o])
    db.execute("DELETE FROM stats_twins")
    for (p, o), n in sorted(shared.items()):
        if n < MIN_SHARED:
            continue
        agreement = round(total[(p, o)] / n, 4)
        db.execute("INSERT INTO stats_twins VALUES (?,?,?,?)", (p, o, n, agreement))
        db.execute("INSERT INTO stats_twins VALUES (?,?,?,?)", (o, p, n, agreement))


def compute_topic_gaps(db, tags_doc):
    excluded = set()
    week_topics = (tags_doc or {}).get("weekTopics") if isinstance(tags_doc, dict) else None
    for topics in (week_topics or {}).values():
        for t in topics if isinstance(topics, list) else []:
            excluded.add(_norm(t))
    for topic, rule_title in db.execute("SELECT topic, rule_title FROM weeks"):
        excluded.update(_norm(x) for x in (topic, rule_title) if x)
    excluded.discard("")
    # A tag whose words all sit inside one week's topic phrase is that topic ("Private Networking"
    # inside "Azure Private Networking"), not a gap.
    excluded_words = [set(x.split()) for x in excluded]

    def is_week_topic(key):
        words = set(key.split())
        return key in excluded or any(words <= w for w in excluded_words)

    mentions = defaultdict(list)  # normalised tag -> [(week, qid, person, text)]
    spellings = defaultdict(Counter)
    rows = db.execute(
        "SELECT t.tag, t.week_id, t.qid, t.person_key, a.value_text FROM topic_tags t "
        "JOIN answers a ON a.week_id = t.week_id AND a.qid = t.qid AND a.person_key = t.person_key")
    for tag, week, qid, person, text in rows:
        key = _norm(tag)
        if key and not is_week_topic(key) and text:
            mentions[key].append((week, qid, person, text))
            spellings[key][tag] += 1

    db.execute("DELETE FROM stats_topic_gaps")
    for key in sorted(mentions):
        ms = sorted(set(mentions[key]))
        tag = sorted(spellings[key].items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
        people = {m[2] for m in ms}
        if len(people) < MIN_GAP_PEOPLE or len({m[0] for m in ms}) < MIN_GAP_WEEKS:
            continue
        # newest first, one example per person before anyone gets a second
        ordered = sorted(ms, key=lambda m: (_neg(m[0]), m[1], m[2]))
        seen, first, rest = set(), [], []
        for m in ordered:
            (rest if m[2] in seen else first).append(m)
            seen.add(m[2])
        examples = [{"weekId": w, "qid": q, "personKey": p, "text": t} for w, q, p, t in (first + rest)[:MAX_EXAMPLES]]
        who_when = sorted({(m[2], m[0]) for m in ms})
        db.execute("INSERT INTO stats_topic_gaps VALUES (?,?,?,?,?)", (
            tag, len(people), len({m[0] for m in ms}), json.dumps(examples, ensure_ascii=False),
            json.dumps([list(m) for m in who_when])))


def compute_all(db, tags_doc):
    structured = _structured_answers(db)
    compute_contrarian(db, structured)
    compute_twins(db, structured)
    compute_topic_gaps(db, tags_doc)
