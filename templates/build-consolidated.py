#!/usr/bin/env python3
"""
build-consolidated.py — deterministic consolidator for Chewing the Fat surveys.

Assembles consolidated.json — the single input the dashboard renderer, result
email, and recap video bind to — from two sources:

1. THE RAW SURVEY FILE (CSV/XLSX next to the analysis dir) — the source of
   truth for ALL bulk data: individual responses, tallies, means, distributions,
   people profiles, response counts. Extracted in code (`extract_survey`);
   no LLM is in this path.
2. The four analysis-agent outputs (quantitative / qualitative / sentiment /
   red-flags JSON) — synthesis only: themes, quotes, commentary, signals.
   Every quote they surface is verified against the raw file (`QuoteGrounder`).

WHY: LLM agents asked to re-emit bulk survey data fabricate it — a deployed run
was found with 95% of attributed quotes invented (real names, fake words).
Bulk data must come from the file; the LLM only analyses, never transcribes.

Usage:
  python3 build-consolidated.py <analysis-dir> \
      [--survey-name NAME] [--topic TOPIC] [--date DD/MM/YYYY] \
      [--rule-url URL] [--focus TEXT] [--data survey.csv|.xlsx] [--out PATH]

Reads  <analysis-dir>/{quantitative,qualitative,sentiment,red-flags}.json
       + the raw survey file (--data, or *.csv/*.xlsx next to <analysis-dir>)
Writes <analysis-dir>/consolidated.json (or --out).
"""

import argparse
import csv
import datetime
import difflib
import glob
import hashlib
import json
import os
import re
import sys
import unicodedata
from collections import Counter, OrderedDict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ssw_people  # noqa: E402  (local module, same dir as this script)


# ----------------------------------------------------------------------------
# small helpers — defensive access (agents are LLMs; shapes drift)
# ----------------------------------------------------------------------------

def load(path):
    if not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (json.JSONDecodeError, OSError) as exc:
        sys.stderr.write(f"[build-consolidated] warning: could not read {path}: {exc}\n")
        return {}


def first(d, *keys, default=None):
    """Return the first present, non-None key from a dict."""
    if not isinstance(d, dict):
        return default
    for k in keys:
        if k in d and d[k] is not None:
            return d[k]
    return default


def as_list(v):
    if v is None:
        return []
    if isinstance(v, list):
        return v
    return [v]


def name_of(obj):
    """Pull a respondent name out of a quote/response object regardless of key."""
    if not isinstance(obj, dict):
        return ""
    return str(first(obj, "respondent", "name", "author", default="") or "").strip()


STANCE_KEYS = ["enthusiasm", "pragmatism", "curiosity", "skepticism", "frustration", "indifference"]


def _num(v):
    """Coerce 38 / "38" / "38%" / 0.38 -> float; None on failure."""
    if isinstance(v, (int, float)):
        return float(v)
    if isinstance(v, str):
        m = re.search(r"-?\d+(?:\.\d+)?", v)
        if m:
            return float(m.group())
    return None


def extract_stance_breakdown(sentiment):
    """Find the six-stance breakdown wherever the sentiment agent put it.

    The agent spec is topicStance.spectrum.breakdown, but runs vary (nested under
    stance, top-level, alternate key). Search known spots, normalise keys to the
    six canonical stances, and return {} if nothing usable is found so the radar
    section can hide itself rather than draw an empty hexagon.
    """
    stance = sentiment.get("topicStance") or {}
    spectrum = stance.get("spectrum") or {}
    candidates = [
        spectrum.get("breakdown"),
        stance.get("breakdown"),
        stance.get("stanceProfile"),
        sentiment.get("breakdown"),
        sentiment.get("stanceProfile"),
        sentiment.get("emotionalBreakdown"),
    ]
    for cand in candidates:
        if not isinstance(cand, dict) or not cand:
            continue
        norm = {str(k).strip().lower(): v for k, v in cand.items()}
        got = {k: (_num(norm.get(k)) or 0) for k in STANCE_KEYS}
        if any(v for v in got.values()):
            return got
    return {}


def round1(x):
    try:
        return round(float(x) + 1e-9, 1)
    except (TypeError, ValueError):
        return None


# ----------------------------------------------------------------------------
# source-of-truth extraction — bulk data comes from the survey file, NOT the LLM
# ----------------------------------------------------------------------------
# Every hard fact in the dashboard (individual responses, tallies, means,
# distributions, people profiles) is extracted from the raw CSV/XLSX by this
# code. The analysis agents only contribute synthesis (themes, insights,
# commentary), and any quote text they reference is verified by QuoteGrounder.

# The CTF process seeds each week's workbook with a dummy answer
# ("TEST RESPONSE - created to generate the Excel workbook - delete me").
_TEST_ROW_RE = re.compile(r"\btest response\b", re.I)


def _is_test_row(row):
    return any(_TEST_ROW_RE.search(v) for v in row.values())


def load_rows(path):
    """Read a survey export (CSV or XLSX) -> list of {header: str-value} rows."""
    if path.lower().endswith((".xlsx", ".xls")):
        import openpyxl
        ws = openpyxl.load_workbook(path, read_only=True, data_only=True).active
        vals = ws.iter_rows(values_only=True)
        headers = [re.sub(r"\s+", " ", str(h or "")).strip() for h in next(vals)]
        rows = [
            {h: ("" if v is None else str(v).strip()) for h, v in zip(headers, row)}
            for row in vals if any(v is not None and str(v).strip() for v in row)
        ]
    else:
        with open(path, newline="", encoding="utf-8-sig") as f:
            rows = [
                {re.sub(r"\s+", " ", k or "").strip(): str(v or "").strip() for k, v in row.items()}
                for row in csv.DictReader(f)
            ]
    return [r for r in rows if not _is_test_row(r)]


_EXCEL_EPOCH = datetime.datetime(1899, 12, 30)


def _submitted_at(value):
    """A Completion time as a comparable number (Excel serial days), or None.
    XLSX cells arrive as "2026-06-12 10:41:00"; a raw serial ("45821.5") also works."""
    v = str(value or "").strip()
    if not v:
        return None
    try:
        return float(v)
    except ValueError:
        pass
    try:
        dt = datetime.datetime.fromisoformat(v.replace("Z", ""))
    except ValueError:
        return None
    return (dt.replace(tzinfo=None) - _EXCEL_EPOCH).total_seconds() / 86400


def keep_latest_submissions(rows):
    """One row per person: when someone submitted the form more than once, keep
    their LATER submission (by Completion time, else file order) and drop the rest.
    A person is who person_key() says (the email, else the name). Rows with
    neither (anonymous Forms rows) are never merged. Returns (kept rows in file
    order, number of rows dropped)."""
    if not rows:
        return rows, 0
    headers = _header_union(rows)
    name_col, email_col = _find_name_col(headers), _find_email_col(headers)
    time_col = next((h for h in headers if h.strip().lower() == "completion time"), None)
    latest = {}  # person -> (sort key, row index)
    for i, r in enumerate(rows):
        key = person_key(r.get(email_col) if email_col else None, r.get(name_col) if name_col else None)
        if key is None:
            continue
        t = _submitted_at(r.get(time_col)) if time_col else None
        rank = (t if t is not None else float("-inf"), i)
        if key not in latest or rank > latest[key][0]:
            latest[key] = (rank, i)
    keep = {i for _, i in latest.values()}
    kept = [r for i, r in enumerate(rows)
            if i in keep or person_key(r.get(email_col) if email_col else None,
                                       r.get(name_col) if name_col else None) is None]
    return kept, len(rows) - len(kept)


def load_survey_rows(path):
    """The rows every count is made from: load_rows, then one row per person
    (keep_latest_submissions). Returns (rows, repeat submissions dropped).
    question-catalogue.py uses it too, so the agents' numbers match the dashboard's."""
    return keep_latest_submissions(load_rows(path))


_META_RE = re.compile(r"^(id|start time|completion time|last modified.*|email.*|name)$", re.I)
_ADMIN_RE = re.compile(r"free lunch|order form|retreat", re.I)
# Fallback only: used when the standing blocked question could not be located by
# find_blocker_cols, so an undetected one is demoted rather than shown as a
# topic question. When it IS located it goes to the Blockers tab instead.
_BLOCKED_ADMIN_RE = re.compile(
    r"are you currently blocked"
    r"|(?:was|am|were) i blocking you"
    r"|if i blocked you"
    r"|who \+ what was blocking you", re.I)
_OPT_PREFIX = re.compile(r"^\s*\d+\.\s*")
# context-only fields (which project you're on) — not topic data, never numbered.
# Only the name field: "Current project - Why aren't you using…" is a real question.
_CONTEXT_RE = re.compile(r"^\W*(your )?(current )?project\s*(-\s*)?name\b", re.I)
_NA_RE = re.compile(r"N/?A\b", re.I)
# Forms cuts exported headers (200 chars in the 23/10 export). A long header
# that doesn't end a sentence was cut.
_TRUNCATED_LEN = 195


def _is_truncated(header):
    return len(header) >= _TRUNCATED_LEN and not re.search(r"[.?!)]$", header)


def _clean_option(v):
    return re.sub(r"\s+", " ", _OPT_PREFIX.sub("", str(v))).strip()


def _find_name_col(headers):
    for h in headers:
        if h.strip().lower() == "name":
            return h
    for h in headers:
        if "name" in h.strip().lower() and "project" not in h.lower():
            return h
    return None


def _option_number(raw):
    m = re.match(r"^\s*(\d+)\.", str(raw))
    return int(m.group(1)) if m else None


def _add_option_stats(q, raw_answers):
    """Option order (by the form's `N.` prefix, write-ins last) and percentages
    on a base that leaves out N/A options. raw_answers: one list of raw option
    strings per respondent who answered."""
    numbers = OrderedDict()
    for opts in raw_answers:
        for raw in opts:
            o = _clean_option(raw)
            if o and o not in numbers:
                numbers[o] = _option_number(raw)
            elif o and numbers[o] is None:
                numbers[o] = _option_number(raw)
    numbered = sorted((o for o, n in numbers.items() if n is not None), key=lambda o: numbers[o])
    write_ins = [o for o, n in numbers.items() if n is None]
    if not numbered:          # a form without N. prefixes: every answer is an option
        numbered, write_ins = write_ins, []
    na = [o for o in numbers if _NA_RE.match(o)]
    picked = [{_clean_option(r) for r in opts} - {""} for opts in raw_answers]
    counted = [p - set(na) for p in picked]
    counted = [p for p in counted if p]
    base = len(counted)
    pct = OrderedDict()
    if base:
        for o in numbered + write_ins:
            if o not in na:
                pct[o] = whole(100 * sum(1 for p in counted if o in p) / base)
    other = sum(1 for p in counted if p & set(write_ins))
    q["optionOrder"] = numbered + write_ins
    q["optionNumbers"] = dict(numbers)
    # one-off "Other" answers: shown as one row, never as form options
    q["writeIns"] = write_ins
    q["otherCount"] = other
    q["otherPercent"] = whole(100 * other / base) if base else 0
    q["naOptions"] = na
    q["base"] = base
    q["baseLabel"] = "devs" if any(re.search(r"not a dev", o, re.I) for o in na) else "who answered"
    q["percentages"] = pct


def extract_survey(rows, blocker_cols=()):
    """Deterministically classify each column and extract the real responses.

    Returns {"questions": [...], "freeText": [...], "excluded": [...],
             "respondents": [names]} — the ground truth the dashboard binds to.

    blocker_cols are the raw headers of the standing blocked question, which is
    reported on its own tab (extract_blockers) and so is kept out of the
    topic questions here.
    """
    if not rows:
        return None
    blocker_cols = set(blocker_cols)
    headers = list(rows[0].keys())
    name_col = _find_name_col(headers)
    respondents = [r.get(name_col, "").strip() for r in rows] if name_col else []

    questions, free_text, excluded = [], [], []
    total = len(rows)
    for col, h in enumerate(headers):
        head_line = h.split("\n")[0].strip()
        if _META_RE.match(head_line):
            continue
        answered = [(r.get(name_col, "").strip() or "—", r[h]) for r in rows if r.get(h, "").strip()]
        if not answered:
            continue
        vals = [v for _, v in answered]
        skip_rate = whole(100 * (total - len(answered)) / total) or 0
        qtext = re.sub(r"\s+", " ", h).strip()
        if h in blocker_cols:
            excluded.append({"text": qtext, "column": col, "kind": "admin",
                             "reason": "Standing blocked question — reported on the Blockers tab"})
            continue
        is_admin = bool(_ADMIN_RE.search(h)) or bool(_BLOCKED_ADMIN_RE.search(h))

        numeric = [v for v in vals if re.fullmatch(r"\d+(\.\d+)?", v)]
        if len(numeric) == len(vals) and max(float(v) for v in vals) <= 10:
            scores = [float(v) for v in vals]
            dist = {}
            for s in scores:
                key = str(whole(s))
                dist[key] = dist.get(key, 0) + 1
            q = {
                "kind": "rating", "text": qtext,
                "scaleMax": 5 if max(scores) <= 5 else 10,
                "mean": round1(sum(scores) / len(scores)),
                "distribution": OrderedDict(sorted(dist.items(), key=lambda kv: int(kv[0]))),
                "skipRate": skip_rate, "responseCount": len(answered),
                "individualResponses": [{"respondent": nm, "value": float(v)} for nm, v in answered],
            }
        elif sum(1 for v in vals if ";" in v) >= max(1, len(vals) // 3):
            tally = OrderedDict()
            per_person = []
            for nm, v in answered:
                opts = [_clean_option(p) for p in v.split(";") if _clean_option(p)]
                for o in opts:
                    tally[o] = tally.get(o, 0) + 1
                per_person.append({"respondent": nm, "value": "; ".join(opts)})
            tally = OrderedDict(sorted(tally.items(), key=lambda kv: -kv[1]))
            q = {
                "kind": "multi-select", "text": qtext,
                "distribution": tally,
                "tally": [{"option": o, "count": c} for o, c in tally.items()],
                "skipRate": skip_rate, "responseCount": len(answered),
                "individualResponses": per_person,
            }
            _add_option_stats(q, [[p for p in v.split(";") if p.strip()] for _, v in answered])
        else:
            cleaned = [(nm, _clean_option(v)) for nm, v in answered]
            counts = OrderedDict()
            for _, v in cleaned:
                counts[v] = counts.get(v, 0) + 1
            top = sorted(counts.values(), reverse=True)[:8]
            # long one-off "Other" answers don't disqualify a choice question —
            # only the repeated options must look like fixed options, and a
            # choice question must actually have repeats (else it's free text)
            short = all(len(o) <= 120 for o, c in counts.items() if c >= 2)
            if (short and max(counts.values()) >= 2 and len(cleaned) >= 5
                    and sum(top) >= 0.7 * len(cleaned) and len(counts) <= max(10, total // 4)):
                tally = OrderedDict(sorted(counts.items(), key=lambda kv: -kv[1]))
                q = {
                    "kind": "single-select", "text": qtext,
                    "distribution": tally,
                    "tally": [{"option": o, "count": c} for o, c in tally.items()],
                    "skipRate": skip_rate, "responseCount": len(answered),
                    "individualResponses": [{"respondent": nm, "value": v} for nm, v in cleaned],
                }
                _add_option_stats(q, [[v] for _, v in answered])
            else:
                if is_admin:
                    excluded.append({"text": qtext, "column": col, "kind": "admin",
                                     "reason": "Admin/logistics question (auto-demoted)"})
                    continue
                free_text.append({
                    "text": qtext, "column": col, "truncated": _is_truncated(qtext),
                    "responseCount": len(answered),
                    "participationRate": whole(100 * len(answered) / total) or 0,
                    "responses": [{"respondent": nm, "text": v} for nm, v in answered],
                })
                continue
        if is_admin:
            excluded.append({"text": qtext, "column": col, "kind": "admin",
                             "reason": "Admin/logistics question (auto-demoted)"})
            continue
        q["column"] = col
        q["truncated"] = _is_truncated(qtext)
        questions.append(q)

    # ids first (agents already reference q{n}/qt{n} by this order), then pull
    # out context-only fields such as the project name
    for i, q in enumerate(questions):
        q["id"] = f"q{i+1}"
    for i, q in enumerate(free_text):
        q["id"] = f"qt{i+1}"
    for q in questions + free_text:
        if _CONTEXT_RE.search(q["text"]):
            excluded.append({"text": q["text"], "column": q["column"], "kind": "context",
                             "reason": "Context-only field (not topic data)"})
    questions = [q for q in questions if not _CONTEXT_RE.search(q["text"])]
    free_text = [q for q in free_text if not _CONTEXT_RE.search(q["text"])]
    excluded.sort(key=lambda e: e["column"])
    for n, q in enumerate(sorted(questions + free_text, key=lambda q: q["column"]), 1):
        q["number"] = f"Q{n}"
    return {"questions": questions, "freeText": free_text,
            "excluded": excluded, "respondents": respondents}


_CATALOGUE_TYPES = {"rating": "rating", "single-select": "single-select",
                    "multi-select": "multi-select"}


def build_question_catalogue(extracted):
    """Every topic question in form order with its Q number, type and options
    — the skeleton Chapter 1 ("What we asked") and the agents work from."""
    items = sorted(extracted["questions"] + extracted["freeText"], key=lambda q: q["column"])
    return {
        "questions": [_catalogue_entry(q) for q in items],
        "excluded": [{"text": e["text"], "kind": e["kind"]} for e in extracted["excluded"]],
    }


def _catalogue_entry(q):
    write_ins = q.get("writeIns") or []
    options = [o for o in q.get("optionOrder") or [] if o not in write_ins]
    entry = {
        "qid": q["id"], "number": q["number"],
        "type": _CATALOGUE_TYPES.get(q.get("kind"), "free-text"),
        "text": q["text"], "truncated": q["truncated"],
        "options": options, "hasOther": bool(write_ins),
    }
    if "base" in q:           # choice: the numbers a headline may quote
        dist = q.get("distribution") or {}
        entry.update({
            "counts": {o: dist.get(o, 0) for o in options},
            "percentages": {o: p for o, p in q["percentages"].items() if o not in write_ins},
            "base": q["base"], "baseLabel": q["baseLabel"],
            "otherCount": q["otherCount"], "otherPercent": q["otherPercent"],
        })
    elif q.get("mean") is not None:
        entry.update({"mean": q["mean"], "responseCount": q.get("responseCount")})
    return entry


# ----------------------------------------------------------------------------
# the standing "was anyone blocking you?" question -> the Blockers tab
# ----------------------------------------------------------------------------
# Every CTF form carries one question that is not about the week's topic: a
# standing escalation valve asking whether the respondent was blocked, plus a
# free-text follow-up naming who and what. It is about people rather than the
# topic, so it gets its own tab instead of being demoted with the free-lunch
# logistics.
#
# Columns are located by header text AND answer vocabulary, never by position.
# Two things break position-based reads: the columns move between years (index
# 20-21 in 2026 forms, 18-19 in 2024 ones), and on some weeks the week's own
# topic question also contains the word "block" (e.g. "How often are you blocked
# waiting on a UI/UX decision?").

_BLOCK_RE = re.compile(r"block", re.I)

# Answer vocabulary that identifies the standing question — phrases only its own
# options contain. "N/A" is deliberately absent: it is ordinary filler that any
# free-text column collects, and counting it let two columns qualify wrongly. A
# plain survey asking "what is blocking your team from adopting Bicep?" answered
# mostly "N/A" would otherwise grow a Blockers tab, footnoted with claims about a
# form it never came from; and the standing question's own free-text follow-up
# would qualify as a second standing question and consume itself.
_STANDING_RE = re.compile(
    r"had a good week|someone else was blocking|yes\s*-\s*for", re.I)

_NUMBERED_RE = re.compile(r"^\s*\d+\s*[.)]")

_SEVERITY_RE = [
    (re.compile(r"more than a day", re.I), "high", "Blocked for more than a day"),
    (re.compile(r"few hours", re.I), "moderate", "Blocked for a few hours"),
    (re.compile(r"about an hour|\ban hour\b", re.I), "low", "Blocked for about an hour"),
]


def _header_union(rows):
    """Every header across every row, in first-seen order.

    Multi-file input concatenates rows whose header sets differ, so reading
    headers from rows[0] alone silently drops the other files' respondents.
    """
    seen = OrderedDict()
    for r in rows:
        for h in r:
            seen.setdefault(h, None)
    return list(seen)


def _column_values(rows, h):
    return [v for v in (str(r.get(h, "") or "").strip() for r in rows) if v]


def _is_choice_column(vals):
    """True when a column's answers look like a fixed option set, not prose.

    Deliberately NOT a numbered-prefix test. The standing question's follow-up is
    itself numbered — "1. Who + what was blocking you? 2. Include the email
    subject" — and respondents echo that numbering when they answer, so a prefix
    test rejects the very column it is meant to find. Repetition is the honest
    signal: a fixed option set repeats, prose does not. Filler is discounted
    first, or a follow-up answered "N/A" by most people would look like a choice.
    """
    meaningful = [v for v in vals if v.strip().lower().rstrip(".") not in _LOW_SIGNAL]
    # Too few real answers to judge repetition — a follow-up on a quiet week may
    # hold only one or two. Absent evidence of a fixed option set, it is prose.
    if len(meaningful) < 4:
        return False
    if any(len(v) > 120 for v in meaningful):
        return False
    distinct = {v.lower() for v in meaningful}
    return len(distinct) <= max(2, len(meaningful) // 3)


def find_blocker_cols(rows):
    """[(answer_header, detail_header|None), ...] for the standing blocked question.

    A list, not one pair: multi-file input concatenates rows whose headers differ,
    and the question is re-worded between years, so one survey can carry the same
    standing question under two headers. Empty when there is none — the common
    case for any survey that is not a CTF form.

    Columns are found by header text AND answer vocabulary, never by position.
    They move between years (index 20-21 in 2026 forms, 18-19 in 2024), and some
    weeks the week's own topic question also contains the word "block".
    """
    if not rows:
        return []
    headers = _header_union(rows)
    block_cols = [h for h in headers if _BLOCK_RE.search(h)]
    if not block_cols:
        return []

    # The standing question is the one whose ANSWERS use its fixed vocabulary,
    # and it must show at least one strong marker to qualify at all.
    standing = []
    for h in block_cols:
        vals = _column_values(rows, h)
        if not vals:
            continue
        strong = sum(1 for v in vals if _STANDING_RE.search(v))
        if strong / len(vals) >= 0.5:
            standing.append((strong / len(vals), h))
    standing = [h for _, h in sorted(standing, reverse=True)]
    if not standing:
        return []

    used = set(standing)
    pairs = []
    for answer_col in standing:
        answer_idx = headers.index(answer_col)

        # The follow-up sits next to the question. Rank candidates by distance,
        # preferring the column AFTER it — a topic question elsewhere in the file
        # that merely says "block" must never win the detail slot, because its
        # answers would then be printed as what is blocking that person.
        def rank(h):
            delta = headers.index(h) - answer_idx
            return (abs(delta), 0 if delta > 0 else 1)

        candidates = sorted((h for h in block_cols if h not in used), key=rank)
        nxt = headers[answer_idx + 1] if answer_idx + 1 < len(headers) else None
        if nxt and nxt not in used and nxt not in candidates:
            candidates.append(nxt)      # a follow-up whose header omits "block"

        detail = None
        for h in candidates:
            vals = _column_values(rows, h)
            if vals and not _is_choice_column(vals):
                detail = h
                used.add(h)
                break
        pairs.append((answer_col, detail))
    return pairs


def classify_blocked(ans):
    """yes | no | other-person | na | other-text, or None for an empty answer.

    Only the form's own numbered options are classified. Anything typed into the
    "Other" box comes back as other-text for a human to read, because the prose
    regularly contradicts the word it opens with — one real answer began "No"
    and continued "But I was during the week... [he] was not responsive".
    """
    a = re.sub(r"\s+", " ", str(ans or "")).strip()
    if not a:
        return None
    al = a.lower()
    if not _NUMBERED_RE.match(a):
        return "na" if al.startswith("n/a") else "other-text"
    if "someone else" in al:
        return "other-person"
    if "n/a" in al:
        return "na"
    if re.search(r"\byes\b", al):
        return "yes"
    if re.search(r"\bno\b", al):
        return "no"
    return "other-text"


def _blocked_severity(ans):
    """(severity, label), or (None, "") when the answer states no duration.

    The "someone else was blocking me" option carries no duration, so it gets no
    severity rather than a made-up middle one.
    """
    for rx, sev, label in _SEVERITY_RE:
        if rx.search(ans):
            return sev, label
    return None, ""


def _names_in(text, roster, unique_firsts):
    """Roster names that appear in a free-text answer.

    Full name always matches. A bare first name matches only when exactly one
    person in the survey has it — two Toms must never resolve to one of them.
    """
    if not text:
        return []
    found = []
    for full in roster:
        parts = full.split()
        if not parts:
            continue
        if re.search(r"\b" + re.escape(full) + r"\b", text, re.I):
            found.append(full)
        elif parts[0].lower() in unique_firsts and re.search(
                r"\b" + re.escape(parts[0]) + r"\b", text, re.I):
            found.append(full)
    return found


def extract_blockers(rows, blocked_by=None):
    """Extract who is blocked and what is blocking them, from the raw file.

    Returns None when the survey has no standing blocked question, in which case
    the dashboard omits the Blockers tab entirely.

    blocked_by names the person the question is asked in the voice of ("was I
    blocking you?"), since the file itself never says who "I" is. Left unset,
    that group is labelled neutrally.
    """
    pairs = find_blocker_cols(rows)
    if not pairs:
        return None

    headers = _header_union(rows)
    name_col = _find_name_col(headers)
    email_col = _find_email_col(headers)
    roster = sorted({(r.get(name_col) or "").strip() for r in rows} - {""}) if name_col else []
    first_counts = Counter(n.split()[0].lower() for n in roster if n.split())
    unique_firsts = {f for f, c in first_counts.items() if c == 1}

    owner = (blocked_by or "").strip() or "the person who asked"

    counts = Counter()
    people, needs_review = [], []
    answered = 0
    for r in rows:
        # one row answers whichever wording its own file used
        for answer_col, detail_col in pairs:
            ans = re.sub(r"\s+", " ", str(r.get(answer_col, "") or "")).strip()
            if ans:
                break
        else:
            continue
        kind = classify_blocked(ans)
        if kind is None:
            continue
        answered += 1
        counts[kind] += 1
        name = (r.get(name_col) or "").strip() if name_col else ""
        key = person_key(r.get(email_col) if email_col else None, name or "—")
        detail = re.sub(r"\s+", " ", str(r.get(detail_col, "") or "")).strip() if detail_col else ""
        # "N/A" typed into the follow-up box means no detail was given, not a
        # detail that reads "N/A" (same filler set the free-text curation uses).
        if detail.strip().lower().rstrip(".") in _LOW_SIGNAL:
            detail = ""
        if kind == "other-text":
            needs_review.append({"respondent": name or "—", "personKey": key,
                                 "answer": ans, "detail": detail})
            continue
        if kind not in ("yes", "other-person"):
            continue
        severity, severity_label = _blocked_severity(ans)
        named = [] if kind == "yes" else _names_in(detail, roster, unique_firsts)
        if kind == "yes":
            blocked_by_who = owner
        else:
            blocked_by_who = ", ".join(named) if named else "Someone else"
        people.append({
            "respondent": name or "—",
            "personKey": key,
            "blockedBy": blocked_by_who,
            # True when they picked the form's own "Yes" (blocked by the owner);
            # blockedByNames are the roster names matched in their words, which
            # the blocker emails look up in the raw file to reach each blocker.
            "byOwner": kind == "yes",
            "blockedByNames": named,
            "severity": severity,
            "severityLabel": severity_label,
            "answer": ans,
            "detail": detail,
            "photoUrl": None,
        })

    rank = {"high": 0, "moderate": 1, "low": 2}
    people.sort(key=lambda p: (rank.get(p["severity"], 3), p["respondent"].lower()))
    # severity is a property of the answer, not of the person — an unstated
    # duration stays unstated rather than being rounded to the middle option.

    answer_col, detail_col = pairs[0]
    return {
        "question": re.sub(r"\s+", " ", answer_col).strip(),
        "detailQuestion": re.sub(r"\s+", " ", detail_col).strip() if detail_col else "",
        "sourceColumns": [c for pair in pairs for c in pair if c],
        "blockedBy": owner,
        "responseCount": answered,
        "blockedCount": len(people),
        "blockedRate": (whole(100 * len(people) / answered) or 0) if answered else 0,
        "byOwner": counts["yes"],
        "bySomeoneElse": counts["other-person"],
        "notBlocked": counts["no"],
        "notApplicable": counts["na"],
        "severityCounts": {s: sum(1 for p in people if p["severity"] == s)
                           for s in ("high", "moderate", "low")},
        "people": people,
        "needsReview": needs_review,
    }


# quote grounding — anti-hallucination gate against the raw survey data
# ----------------------------------------------------------------------------
# Every quote the agents emit (theme quotes, notable quotes, standouts) is
# checked against the respondent's actual cells in the raw data. Verbatim
# (after normalisation) passes; a near-match (agent fixed a typo / trimmed) is
# REPAIRED back to the real cell text; anything else is DROPPED and reported.
# This is the single chokepoint — the dashboard, result email, and recap video
# all render from consolidated.json.

def _norm_text(s):
    s = unicodedata.normalize("NFKD", str(s or ""))
    s = s.lower()
    s = re.sub(r"[^a-z0-9 ]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def _name_key(name):
    """Respondent lookup key. Some exports add a tag to the Name column
    ("Brady Stroud [SSW]") and the agents write the plain name, so both forms
    must give the same key."""
    return _norm_text(re.sub(r"\s*\[[^\]]*\]", " ", str(name or "")))


class QuoteGrounder:
    def __init__(self, paths):
        self.sources = [os.path.basename(p) for p in paths]
        self.by_name = {}      # normalised respondent name -> [raw cell, ...]
        self.cells_by_name = {}  # normalised respondent name -> [(header, raw cell), ...]
        self.rows = []
        cells = []
        self.repeat_submissions = 0
        for path in paths:
            # one row per person (the later submission), so every tally, base,
            # profile and quote check below counts each person once
            rows, dropped = load_survey_rows(path)
            self.repeat_submissions += dropped
            self.rows.extend(rows)
            for row in rows:
                name_col = _find_name_col(list(row.keys()))
                nm = _name_key(row.get(name_col, "") if name_col else "")
                for h, v in row.items():
                    v = str(v or "").strip()
                    if v:
                        cells.append(v)
                        if nm:
                            self.by_name.setdefault(nm, []).append(v)
                            self.cells_by_name.setdefault(nm, []).append((h, v))
        self.global_corpus = " ||| ".join(_norm_text(c) for c in cells)
        self.checked = self.repaired = self.dropped = 0
        self.dropped_items = []

    def _corpus_for(self, name):
        cells = self.by_name.get(_name_key(name))
        if cells:
            return cells, " ||| ".join(_norm_text(c) for c in cells)
        return None, self.global_corpus

    def ground(self, name, text):
        """Return text verbatim if traceable to the source data, the real cell
        text if it's a near-match (repair), or None if it can't be traced."""
        t = _norm_text(text)
        if not t:
            return text
        self.checked += 1
        cells, corpus = self._corpus_for(name)
        if t in corpus:
            return text
        # spliced excerpt ("..." joins, or non-adjacent sentences run together) —
        # keep only if EVERY substantial sentence is verbatim from this person
        parts = re.split(r"\.\.\.|…|(?<=[.!?])\s+", str(text))
        if len(parts) > 1:
            frags = [_norm_text(p) for p in parts if len(_norm_text(p)) >= 12]
            if frags and all(f in corpus for f in frags):
                return text
        # near-match against the respondent's own cells -> repair to the truth
        if cells:
            # same answer, silently edited (identical long opening) -> real full cell
            if len(t) >= 80:
                for c in cells:
                    if t[:80] in _norm_text(c):
                        self.repaired += 1
                        return c.strip()
            best = max(cells, key=lambda c: difflib.SequenceMatcher(None, t, _norm_text(c)).ratio())
            if difflib.SequenceMatcher(None, t, _norm_text(best)).ratio() >= 0.8:
                self.repaired += 1
                return best.strip()
        self.dropped += 1
        self.dropped_items.append({"name": str(name or ""), "text": str(text)[:120]})
        sys.stderr.write(f"[build-consolidated] DROPPED unverifiable quote ({name}): {str(text)[:80]!r}\n")
        return None

    def locate(self, name, text):
        """Header of the one cell of this respondent's that holds the (grounded)
        text, or None — a quote spliced across cells has no single question."""
        t = _norm_text(text)
        if not t:
            return None
        for h, v in self.cells_by_name.get(_name_key(name), []):
            if t in _norm_text(v):
                return h
        return None

    def holds(self, name, text, header):
        """True when every fragment of text (split on an ellipsis) sits in this
        respondent's answer to that header."""
        cell = next((v for h, v in self.cells_by_name.get(_name_key(name), [])
                     if re.sub(r"\s+", " ", h).strip() == header), None)
        if cell is None:
            return False
        frags = [_norm_text(f) for f in re.split(r"\u2026|\.\.\.", str(text))]
        return all(f in _norm_text(cell) for f in frags if f)

    def summary(self):
        return {
            "groundedAgainst": self.sources,
            "checked": self.checked,
            "repaired": self.repaired,
            "dropped": self.dropped,
            "droppedItems": self.dropped_items[:20],
        }


def ground_quote_obj(grounder, obj, key="text"):
    """Ground obj[key] in place; returns False if the quote must be dropped."""
    g = grounder.ground(obj.get("name") or obj.get("respondent"), obj.get(key, ""))
    if g is None:
        return False
    obj[key] = g
    if key != "text" and "text" in obj:
        obj["text"] = g
    return True


def whole(x):
    try:
        return int(round(float(x)))
    except (TypeError, ValueError):
        return None


# ----------------------------------------------------------------------------
# data-first builders — real responses from the file, agent JSON for synthesis
# ----------------------------------------------------------------------------

def _agent_question_lut(*question_lists):
    lut = {}
    for qs in question_lists:
        for q in as_list(qs):
            if isinstance(q, dict):
                key = _norm_text(first(q, "text", "question", default=""))[:40]
                if key and key not in lut:
                    lut[key] = q
    return lut


def build_question_breakdown_from_data(extracted, quant):
    """questionBreakdown with responses/stats from the raw file; only the
    interpretive fields (commentary, flags, benchmark) come from the agent."""
    lut = _agent_question_lut(quant.get("ratingQuestions"), quant.get("choiceQuestions"))
    out = []
    for q in extracted["questions"]:
        a = lut.get(_norm_text(q["text"])[:40], {})
        entry = dict(q)
        entry["benchmark"] = first(a, "benchmark", default="")
        entry["flags"] = as_list(a.get("flags"))
        insight = first(a, "commentary", "insight", "headline", default="")
        entry["insight"] = insight
        entry["commentary"] = insight
        out.append(entry)
    return out


def build_free_text_from_data(extracted, qual):
    """freeTextQuestions with every response verbatim from the raw file; the
    agent only influences which responses are curated as 'most insightful'."""
    surfaced = _surfaced_quote_keys(qual)
    out = []
    for q in extracted["freeText"]:
        entry = dict(q)
        entry["curated"] = _curate(q["responses"], surfaced)
        entry["individualResponses"] = q["responses"]
        out.append(entry)
    return out


# ----------------------------------------------------------------------------
# questionBreakdown — ratings + choice questions
# (LEGACY fallback: used only when no raw survey file is available)
# ----------------------------------------------------------------------------

def build_question_breakdown(quant):
    out = []

    for q in as_list(quant.get("ratingQuestions")):
        if not isinstance(q, dict):
            continue
        responses = []
        for r in as_list(q.get("individualResponses")):
            nm = name_of(r)
            if not nm:
                continue
            responses.append({"respondent": nm, "value": first(r, "value", "score", "rating")})
        scale = q.get("scaleRange") or [1, 5]
        out.append({
            "id": first(q, "id", default=f"r{len(out)+1}"),
            "kind": "rating",
            "text": first(q, "text", "question", default=""),
            "scaleMax": (scale[1] if isinstance(scale, list) and len(scale) > 1 else 5),
            "mean": round1(q.get("mean")),
            "distribution": q.get("distribution") or {},
            "skipRate": whole(q.get("skipRate")) or 0,
            "responseCount": q.get("responseCount") or len(responses),
            "benchmark": first(q, "benchmark", default=""),
            "flags": as_list(q.get("flags")),
            "insight": first(q, "commentary", "insight", default=""),
            "commentary": first(q, "commentary", "insight", default=""),
            "individualResponses": responses,
        })

    for q in as_list(quant.get("choiceQuestions")):
        if not isinstance(q, dict):
            continue
        # tally -> distribution dict (option -> count), preserving order
        distribution = OrderedDict()
        for t in as_list(q.get("tally")):
            if isinstance(t, dict):
                opt = str(first(t, "option", "label", "name", default="")).strip()
                if opt:
                    distribution[opt] = whole(first(t, "count", "value", default=0)) or 0
        if not distribution and isinstance(q.get("distribution"), dict):
            distribution = q["distribution"]
        responses = []
        for r in as_list(q.get("individualResponses")):
            nm = name_of(r)
            if not nm:
                continue
            responses.append({"respondent": nm, "value": first(r, "value", "text", default="")})
        out.append({
            "id": first(q, "id", default=f"c{len(out)+1}"),
            "kind": first(q, "kind", default="single-select"),
            "text": first(q, "text", "question", default=""),
            "distribution": distribution,
            "tally": q.get("tally") or [],
            "skipRate": whole(q.get("skipRate")) or 0,
            "responseCount": q.get("responseCount") or len(responses),
            "flags": as_list(q.get("flags")),
            "insight": first(q, "headline", "insight", "commentary", default=""),
            "individualResponses": responses,
        })

    return out


# ----------------------------------------------------------------------------
# freeTextQuestions
# ----------------------------------------------------------------------------

_LOW_SIGNAL = {"n/a", "na", "none", "no", "nil", "nothing", "-", "—", "nope", "n/a not a dev"}


def _surfaced_quote_keys(qual):
    """Prefixes of every response the qualitative agent already surfaced as
    notable (standouts, notable quotes, theme quotes) — our 'AI-picked' signal."""
    keys = set()

    def add(t):
        t = re.sub(r"\s+", " ", str(t or "").strip().lower())
        if len(t) >= 12:
            keys.add(t[:60])
    for s in as_list(qual.get("standoutResponses")):
        add(first(s, "response", "text"))
    for q in as_list(qual.get("notableQuotes")):
        add(q.get("text"))
    for t in as_list(qual.get("themes")):
        for q in as_list(t.get("allQuotes")):
            add(q.get("text"))
        rq = t.get("representativeQuote")
        if isinstance(rq, dict):
            add(rq.get("text"))
    return keys


def _substance(txt):
    """Cheap opinion/insight score — length + opinion markers; 0 for filler."""
    t = txt.strip().lower()
    if t in _LOW_SIGNAL or len(t) < 12:
        return 0
    wc = len(re.findall(r"\w+", t))
    markers = ("but ", "however", "because", "should", "need", "wish", "annoying",
               "great", "love", "hate", "prefer", "issue", "bug", "problem",
               "better", "worse", "!", "painful", "awesome", "confusing")
    op = sum(t.count(m) for m in markers)
    return wc + op * 4


def _curate(responses, surfaced, want=6, cap=8):
    """Pick the most insightful/opinionated responses: agent-surfaced first, then
    by substance score. Returns a curated subset (the raw list stays available)."""
    curated, seen = [], set()

    def take(r):
        k = (r["respondent"], r["text"][:40])
        if k not in seen and _substance(r["text"]) > 0:
            seen.add(k)
            curated.append(r)
    for r in responses:  # agent-surfaced picks first
        key = re.sub(r"\s+", " ", r["text"].strip().lower())[:60]
        if key in surfaced:
            take(r)
    if len(curated) < want:  # top up by substance
        for r in sorted(responses, key=lambda r: _substance(r["text"]), reverse=True):
            take(r)
            if len(curated) >= want:
                break
    return curated[:cap]


def build_free_text(qual, grounder=None):
    out = []
    surfaced = _surfaced_quote_keys(qual)
    questions = first(qual, "questions", "freeTextQuestions", default=[])
    for q in as_list(questions):
        if not isinstance(q, dict):
            continue
        responses = []
        src = first(q, "individualResponses", "responses", default=[])
        for r in as_list(src):
            nm = name_of(r)
            txt = str(first(r, "text", "value", "response", default="") or "").strip()
            if not txt:
                continue
            if grounder is not None:
                txt = grounder.ground(nm, txt)
                if txt is None:
                    continue
            responses.append({"respondent": nm or "—", "text": txt})
        curated = _curate(responses, surfaced)
        out.append({
            "id": first(q, "id", default=f"qt{len(out)+1}"),
            "text": first(q, "text", "question", default=""),
            "responseCount": q.get("responseCount") or len(responses),
            "participationRate": whole(q.get("participationRate")) or 0,
            # `curated` = the insightful/opinionated picks the dashboard leads with;
            # `responses` = every raw response (behind a "Show all" toggle).
            "curated": curated,
            "responses": responses,
            "individualResponses": responses,
        })
    return out


# ----------------------------------------------------------------------------
# themes / notable quotes / standouts
# ----------------------------------------------------------------------------

def _question_text_lookup(free_text):
    lut = {}
    for q in free_text:
        lut[q.get("id")] = q.get("text", "")
    return lut


def build_themes(qual, free_text):
    qlut = _question_text_lookup(free_text)
    out = []
    for t in as_list(qual.get("themes")):
        if not isinstance(t, dict):
            continue
        appears_ids = as_list(first(t, "appearsInQuestions", "appearsIn", default=[]))
        appears_text = [qlut.get(i, i) for i in appears_ids]
        ctx_q = appears_text[0] if appears_text else ""

        def mk_quote(qobj):
            if not isinstance(qobj, dict):
                return None
            nm = name_of(qobj)
            return {
                "text": str(first(qobj, "text", "quote", default="")).strip(),
                "respondent": nm,
                "name": nm,
                "question": first(qobj, "question", default=ctx_q),
            }

        rep = mk_quote(t.get("representativeQuote")) or {"text": "", "respondent": "", "name": "", "question": ctx_q}
        all_quotes = [mk_quote(q) for q in as_list(t.get("allQuotes"))]
        all_quotes = [q for q in all_quotes if q and q["text"]]
        out.append({
            "id": first(t, "id", default=f"t{len(out)+1}"),
            "name": first(t, "name", default=""),
            "frequency": whole(first(t, "frequency", default=len(all_quotes))) or len(all_quotes),
            "frequencyPercent": whole(t.get("frequencyPercent")) or 0,
            "sentiment": first(t, "sentiment", default="neutral"),
            "intensity": first(t, "intensity", default=""),
            "appearsIn": appears_text,
            "representativeQuote": rep,
            "allQuotes": all_quotes,
            "actionability": first(t, "takeaway", "actionability", default=""),
            "importance": first(t, "importance", default="medium"),
        })
    return out


def build_notable_quotes(qual, theme_lut):
    out = []
    for q in as_list(qual.get("notableQuotes")):
        if not isinstance(q, dict):
            continue
        nm = name_of(q)
        out.append({
            "text": str(first(q, "text", "quote", default="")).strip(),
            "respondent": nm,
            "name": nm,
            "question": first(q, "question", default=""),
            "theme": theme_lut.get(q.get("theme"), q.get("theme", "")),
        })
    return [q for q in out if q["text"]]


def build_standouts(qual):
    out = []
    for s in as_list(qual.get("standoutResponses")):
        if not isinstance(s, dict):
            continue
        nm = name_of(s)
        resp = str(first(s, "response", "text", default="")).strip()
        out.append({
            "respondent": nm,
            "name": nm,
            "question": first(s, "question", default=""),
            "response": resp,
            "text": resp,
            "whyStandout": first(s, "whyStandout", "whySelected", "reason", default=""),
        })
    return [s for s in out if s["response"]]


# ----------------------------------------------------------------------------
# cross-week identity — personKey + answers[] (read by the warehouse builder)
# ----------------------------------------------------------------------------
# The email is the identity key across weeks but is never written out: only its
# sha256 is. A row without a usable address (an old export, or Forms' own
# "anonymous") falls back to the normalised display name.

def _find_email_col(headers):
    for h in headers:
        if re.match(r"^email\b", h.strip(), re.I):
            return h
    return None


def person_key(email, name):
    """sha256(lower(trim(email))) hex, else "name:" + normalised name
    (lower-case, [SSW]-style tag stripped, whitespace collapsed).

    None when there is neither an address nor a name (an anonymous Forms row,
    shown as "—"): such rows must never merge into one fake person across weeks."""
    e = str(email or "").strip().lower()
    if "@" in e:
        return hashlib.sha256(e.encode("utf-8")).hexdigest()
    n = re.sub(r"\s*\[[^\]]*\]", " ", str(name or ""))
    n = re.sub(r"\s+", " ", n).strip().lower()
    if not n or n == "—":
        return None
    return "name:" + n


def email_by_name(rows):
    """Display name -> the first usable email on that person's rows (internal
    only; used to compute personKey, never written to output)."""
    headers = _header_union(rows)
    name_col, email_col = _find_name_col(headers), _find_email_col(headers)
    out = {}
    if not (name_col and email_col):
        return out
    for r in rows:
        nm = (r.get(name_col) or "").strip()
        em = (r.get(email_col) or "").strip()
        if nm and "@" in em:
            out.setdefault(nm, em)
    return out


def _answer_value(v):
    v = float(v)
    return int(v) if v.is_integer() else v


def build_answers(extracted, name):
    """One {qid, value, text, options} per topic question this person answered,
    in form order, from the code-extracted survey (never from agent output).
    Rating -> value; single-/multi-select -> options (N. prefix stripped);
    free-text -> text. A repeat submission keeps the later answer."""
    if not extracted:
        return []
    by_qid = OrderedDict()
    items = sorted(extracted["questions"] + extracted["freeText"], key=lambda q: q["column"])
    for q in items:
        kind = q.get("kind")
        if kind is None:                      # free text
            for r in q.get("responses", []):
                if r.get("respondent") == name and str(r.get("text") or "").strip():
                    by_qid[q["id"]] = {"qid": q["id"], "value": None,
                                       "text": r["text"], "options": None}
            continue
        for r in q.get("individualResponses", []):
            if r.get("respondent") != name:
                continue
            raw = r.get("value")
            if kind == "rating":
                ans = {"qid": q["id"], "value": _answer_value(raw), "text": None, "options": None}
            elif kind == "multi-select":
                opts = [o.strip() for o in str(raw or "").split(";") if o.strip()]
                if not opts:
                    continue
                ans = {"qid": q["id"], "value": None, "text": None, "options": opts}
            else:                                 # single-select: one option, even with a ";"
                opt = str(raw or "").strip()
                if not opt:
                    continue
                ans = {"qid": q["id"], "value": None, "text": None, "options": [opt]}
            by_qid[q["id"]] = ans
    return list(by_qid.values())


# ----------------------------------------------------------------------------
# people — pivot per-question responses into per-person profiles
# ----------------------------------------------------------------------------

def build_people(question_breakdown, free_text, survey_label, extracted=None, emails=None):
    people = {}

    def ensure(name):
        if name not in people:
            people[name] = {"name": name, "numericResponses": [], "textResponses": []}
        return people[name]

    for q in question_breakdown:
        qtext = q.get("text", "")
        if q.get("kind") == "rating":
            for r in q.get("individualResponses", []):
                nm = r.get("respondent")
                val = r.get("value")
                if not nm or val is None:
                    continue
                try:
                    val = float(val)
                except (TypeError, ValueError):
                    continue
                ensure(nm)["numericResponses"].append(
                    {"question": qtext, "value": val, "surveyLabel": survey_label})
        else:
            # choice / categorical answers shown as text responses (not 1-5 scores)
            for r in q.get("individualResponses", []):
                nm = r.get("respondent")
                val = str(r.get("value") or "").strip()
                if not nm or not val:
                    continue
                ensure(nm)["textResponses"].append(
                    {"question": qtext, "text": val, "surveyLabel": survey_label})

    for q in free_text:
        qtext = q.get("text", "")
        for r in q.get("responses", []):
            nm = r.get("respondent")
            txt = r.get("text")
            if not nm or nm == "—" or not txt:
                continue
            ensure(nm)["textResponses"].append(
                {"question": qtext, "text": txt, "surveyLabel": survey_label})

    respondents = []
    for p in people.values():
        nums = [r["value"] for r in p["numericResponses"]]
        avg = round1(sum(nums) / len(nums)) if nums else None
        p["averageScore"] = avg
        p["responseCount"] = len(p["numericResponses"]) + len(p["textResponses"])
        p["flags"] = []
        p["personKey"] = person_key((emails or {}).get(p["name"]), p["name"])
        # "—" pools every nameless row, so it has no identity and no answers to keep
        p["answers"] = build_answers(extracted, p["name"]) if p["personKey"] else []
        respondents.append(p)

    # mechanical flags: highest / lowest average among those with numeric answers
    scored = [p for p in respondents if p["averageScore"] is not None]
    if scored:
        hi = max(scored, key=lambda p: p["averageScore"])
        lo = min(scored, key=lambda p: p["averageScore"])
        if hi["averageScore"] != lo["averageScore"]:
            hi["flags"].append("highest scorer")
            lo["flags"].append("most critical")
    if respondents:
        most = max(respondents, key=lambda p: p["responseCount"])
        if most["responseCount"] > 0:
            most["flags"].append("most-engaged")
    # light topic flags from text
    for p in respondents:
        blob = " ".join(r["text"].lower() for r in p["textResponses"])
        if re.search(r"subagent|daily driver|every day|power.?user", blob):
            p["flags"].append("power-user")
        if re.search(r"web (ui|interface|is better)|not convinced|skeptic|prefer the", blob):
            p["flags"].append("skeptic")

    respondents.sort(key=lambda p: p["name"].lower())
    return {"respondents": respondents}


# ----------------------------------------------------------------------------
# signals (redFlags) / adoption gaps / recommendations / hard truths
# ----------------------------------------------------------------------------

def build_red_flags(rf):
    out = []
    for s in as_list(rf.get("skeptics")):
        if not isinstance(s, dict):
            continue
        voices = ", ".join(as_list(s.get("voices")))
        out.append({
            "flag": first(s, "stance", "flag", default="Skeptic worth hearing"),
            "severity": "low",
            "evidence": first(s, "evidence", default=""),
            "prediction": first(s, "worthHearing", "prediction", default=""),
            "timeToAct": "Note in the rule" + (f" — {voices}" if voices else ""),
        })
    for g in as_list(rf.get("adoptionGaps")):
        if not isinstance(g, dict):
            continue
        out.append({
            "flag": first(g, "gap", "flag", default="Adoption gap"),
            "severity": "moderate",
            "evidence": first(g, "evidence", default=""),
            "prediction": first(g, "opportunity", "prediction", default=""),
            "timeToAct": "This quarter",
        })
    for c in as_list(rf.get("contentIssues")):
        if not isinstance(c, dict):
            continue
        out.append({
            "flag": first(c, "issue", "flag", default="Content issue"),
            "severity": "low",
            "evidence": first(c, "evidence", default=""),
            "prediction": first(c, "suggestion", "prediction", default=""),
            "timeToAct": "Next time this topic runs",
        })
    # No blocker signal here: the Blockers tab owns that subject, and it is built
    # from the raw file (extract_blockers) rather than from an agent's count.
    return out


def build_adoption_gaps(rf):
    out = []
    for g in as_list(rf.get("adoptionGaps")):
        if not isinstance(g, dict):
            continue
        out.append({
            "gap": first(g, "gap", default=""),
            "evidence": first(g, "evidence", default=""),
            "opportunity": first(g, "opportunity", default=""),
        })
    return out


def build_recommendations(rf, sentiment):
    recs = rf.get("recommendations") or {}
    one_thing = sentiment.get("oneThing") or {}
    default_owners = {
        "immediate": "Free Lunch host",
        "shortTerm": "A team power-user",
        "strategic": "Rules owner",
    }

    def tier(key):
        items = []
        for r in as_list(recs.get(key)):
            if not isinstance(r, dict):
                continue
            items.append({
                "action": first(r, "action", default=""),
                "owner": first(r, "owner", default=default_owners.get(key, "TBD")),
                "rationale": first(r, "rationale", default=""),
                "successMetric": first(r, "successMetric", "impact", default=""),
            })
        return items

    immediate = tier("immediate")
    short_term = tier("shortTerm")
    strategic = tier("strategic")
    # backstop: if short-term empty but sentiment surfaced a "one thing", use it
    if not short_term and one_thing.get("action"):
        short_term = [{
            "action": one_thing.get("action", ""),
            "owner": default_owners["shortTerm"],
            "rationale": one_thing.get("rationale", ""),
            "successMetric": one_thing.get("impact", ""),
        }]
    return {"immediate": immediate, "shortTerm": short_term, "strategic": strategic}


def build_hard_truths(rf, sentiment):
    truths = []
    ht = first(rf, "honestTake", default="")
    if isinstance(ht, str) and ht.strip():
        truths.append(ht.strip())
    depth = (sentiment.get("adoptionDepth") or {}).get("note")
    if isinstance(depth, str) and depth.strip() and len(truths) < 2:
        truths.append(depth.strip())
    return truths[:2]


# ----------------------------------------------------------------------------
# overview synthesis — exec summary, verdict, grade, key metrics
# ----------------------------------------------------------------------------

def _grade_from_mean(mean, scale_max=5):
    if mean is None:
        return "B"
    pct = mean / (scale_max or 5)
    if pct >= 0.9:
        return "A"
    if pct >= 0.82:
        return "A-"
    if pct >= 0.74:
        return "B"
    if pct >= 0.6:
        return "C"
    if pct >= 0.5:
        return "D"
    return "F"


def build_overview(quant, qual, sentiment, rf, question_breakdown):
    reception = quant.get("topicReception") or {}
    narrative = qual.get("overallNarrative") or {}
    rule_mean = round1(first(reception, "ruleRating", default=None))
    if rule_mean is None:
        ratings = [q["mean"] for q in question_breakdown if q.get("kind") == "rating" and q.get("mean")]
        rule_mean = round1(sum(ratings) / len(ratings)) if ratings else None

    bullets = []
    for cand in [
        reception.get("verdict"),
        narrative.get("headline"),
        reception.get("adoptionHeadline"),
        narrative.get("keyTheme"),
        narrative.get("emergingPractice"),
        (sentiment.get("topicStance") or {}).get("insight"),
    ]:
        if isinstance(cand, str) and cand.strip() and cand.strip() not in bullets:
            bullets.append(cand.strip())
    bullets = bullets[:5]

    grade = _grade_from_mean(rule_mean)
    verdict = first(reception, "verdict", default="") or first(rf, "honestTake", default="")

    return {
        "bullets": bullets,
        "overallVerdict": verdict,
        "overallGrade": grade,
    }


def build_key_metrics(quant, question_breakdown, rf):
    """Headline metric cards. Deliberately led by the OPINION + ADOPTION signal —
    the video/rule content ratings are NOT featured here (they rarely carry the
    insight and would just be two near-identical 4.x/5 numbers). Those still live
    in the Responses tab. Cards: top pick, adoption frontier, task value, + one
    more opinion signal (else response count)."""
    metrics = []
    reception = quant.get("topicReception") or {}

    # 1. Top pick from the first choice question (what the team actually chose)
    first_choice_text = None
    for q in question_breakdown:
        if q.get("kind") in ("single-select", "multi-select") and q.get("distribution"):
            top = max(q["distribution"].items(), key=lambda kv: kv[1])
            first_choice_text = q.get("text", "")[:60]
            metrics.append({"label": "Top pick", "value": top[0], "status": "good",
                            "context": first_choice_text})
            break

    # 2. Adoption frontier — where uptake is thin (first gap %)
    gaps = as_list(rf.get("adoptionGaps"))
    if gaps and isinstance(gaps[0], dict):
        ev = gaps[0].get("evidence", "")
        m = re.search(r"(\d+\s*%)", ev)
        metrics.append({"label": "Adoption frontier", "value": m.group(1) if m else "See gaps",
                        "status": "watch", "context": gaps[0].get("gap", "")[:60]})

    # 3. Task value — the one content rating that reflects the exercise's worth
    task_value = round1(reception.get("taskValueRating"))
    if task_value is not None:
        metrics.append({"label": "Task value", "value": f"{task_value}/5",
                        "status": "good" if task_value >= 4 else "watch"})

    # 4. A second opinion signal from another choice question, else response count
    if len(metrics) < 4:
        for q in question_breakdown:
            if (q.get("kind") in ("single-select", "multi-select") and q.get("distribution")
                    and q.get("text", "")[:60] != first_choice_text):
                top = max(q["distribution"].items(), key=lambda kv: kv[1])
                metrics.append({"label": "Also notable", "value": top[0], "status": "good",
                                "context": q.get("text", "")[:60]})
                break
    if len(metrics) < 4:
        rc = whole(first(quant.get("metadata") or {}, "totalResponses", "responseCount", default=None))
        if rc:
            metrics.append({"label": "Responses", "value": str(rc), "status": "good",
                            "context": "100% of the team"})
    return metrics[:4]


# ----------------------------------------------------------------------------
# story — Chapter 1 context, Chapter 2 beats, Chapter 4 debates, question tags
# ----------------------------------------------------------------------------

def build_context(extracted, ctx_json, rule_url):
    """Chapter 1 priming: the code-built catalogue plus the skill's
    context.json (idea, rule, video, task, a plain-words summary per qid)."""
    cat = build_question_catalogue(extracted) if extracted else {"questions": [], "excluded": []}
    per_q = ctx_json.get("questions") if isinstance(ctx_json.get("questions"), dict) else {}
    questions = []
    for q in cat["questions"]:
        extra = per_q.get(q["qid"]) or {}
        questions.append(dict(q, summary=str(extra.get("summary") or "").strip(),
                              missingOptions=[str(o) for o in as_list(extra.get("missingOptions"))]))
    rule = ctx_json.get("rule") if isinstance(ctx_json.get("rule"), dict) else None
    if rule_url:
        rule = dict(rule or {"title": None, "summary": None})
        rule["url"] = rule.get("url") or rule_url
    return {
        "idea": ctx_json.get("idea") or None,
        "rule": rule,
        "video": ctx_json.get("video") if isinstance(ctx_json.get("video"), dict) else None,
        "task": ctx_json.get("task") if isinstance(ctx_json.get("task"), dict) else None,
        "questions": questions,
        "excluded": cat["excluded"],
    }


class _Tagger:
    """Gives a quote its question number: the cell the grounded text came from,
    else the agent's question text matched against the catalogue."""

    def __init__(self, grounder, catalogue):
        self.grounder = grounder
        self.by_text = {q["text"]: q for q in catalogue}
        self.by_norm = [(_norm_text(q["text"]), q) for q in catalogue]
        self.dropped = 0

    def question_for(self, name, text, question=""):
        h = self.grounder.locate(name, text) if self.grounder else None
        if h is not None:
            return self.by_text.get(re.sub(r"\s+", " ", h).strip())
        nq = _norm_text(question)[:40]
        if len(nq) >= 12:
            for norm, q in self.by_norm:
                if norm.startswith(nq) or nq.startswith(norm[:40]):
                    # with the raw file, the label must hold the whole quote
                    if self.grounder and not self.grounder.holds(name, text, q["text"]):
                        return None
                    return q
        return None

    def tag(self, obj, key="text"):
        """Stamp qnum (+ the real question text) in place; False -> drop it."""
        q = self.question_for(name_of(obj), obj.get(key, ""), obj.get("question", ""))
        if q is None:
            self.dropped += 1
            sys.stderr.write(f"[build-consolidated] DROPPED untagged quote ({name_of(obj)}): "
                             f"{str(obj.get(key, ''))[:80]!r} — no single question holds it\n")
            return False
        obj["qnum"] = q["number"]
        obj["question"] = q["text"]
        return True


def _story_quote(grounder, tagger, raw):
    if not isinstance(raw, dict):
        return None
    nm = name_of(raw)
    q = {"respondent": nm, "name": nm,
         "text": str(first(raw, "text", "quote", default="")).strip(),
         "question": first(raw, "question", default="")}
    if not q["text"] or (grounder is not None and not ground_quote_obj(grounder, q)):
        return None
    return q if tagger.tag(q) else None


def build_story(quant, qual, grounder, tagger, catalogue):
    qids = {q["qid"] for q in catalogue}
    beats = []
    for b in as_list(quant.get("beats")):
        if not isinstance(b, dict) or not str(b.get("headline") or "").strip():
            continue
        bq = [i for i in as_list(b.get("qids")) if i in qids]
        if not bq:
            continue
        quotes = [_story_quote(grounder, tagger, r) for r in as_list(b.get("quotes"))]
        beats.append({"headline": str(b["headline"]).strip(), "qids": bq,
                      "quotes": [q for q in quotes if q]})
    debates = []
    for d in as_list(qual.get("debates")):
        if not isinstance(d, dict):
            continue
        sides = []
        for side in as_list(d.get("sides")):
            if not isinstance(side, dict):
                continue
            quotes = [_story_quote(grounder, tagger, r) for r in as_list(side.get("quotes"))]
            quotes = [q for q in quotes if q]
            if quotes:
                sides.append({"label": str(side.get("label") or "").strip(), "quotes": quotes})
        if len(sides) >= 2:
            debates.append({"qids": [i for i in as_list(d.get("qids")) if i in qids],
                            "question": str(d.get("question") or "").strip(), "sides": sides})
    return {"beats": beats, "debates": debates}


def stamp_qnums(themes, notable, standouts, tagger):
    """Every theme/notable/standout quote gets its qnum; untaggable ones go."""
    for t in themes:
        t["allQuotes"] = [q for q in t["allQuotes"] if tagger.tag(q)]
        rep = t.get("representativeQuote") or {}
        if rep.get("text") and not tagger.tag(rep):
            t["representativeQuote"] = (dict(t["allQuotes"][0]) if t["allQuotes"]
                                        else {"text": "", "respondent": "", "name": "", "question": ""})
    notable[:] = [q for q in notable if tagger.tag(q)]
    standouts[:] = [s for s in standouts if tagger.tag(s, key="response")]


def check_beat_numbers(story, extracted):
    """A single-question beat's headline percentages must be numbers the code
    computed for that question. Mismatches are flagged (stderr), not dropped."""
    pct = {q["id"]: set((q.get("percentages") or {}).values()) | {q.get("otherPercent")}
           for q in (extracted["questions"] if extracted else [])}
    checked, unmatched = 0, []
    for b in story["beats"]:
        if len(b["qids"]) != 1:
            continue
        for m in re.findall(r"(\d+)\s*%", b["headline"]):
            checked += 1
            if int(m) not in pct.get(b["qids"][0], set()):
                unmatched.append({"headline": b["headline"], "number": f"{m}%"})
                sys.stderr.write(f"[build-consolidated] NUMBER CHECK: {m}% in {b['headline']!r} "
                                 f"is not a computed percentage for {b['qids'][0]}\n")
    return {"checked": checked, "unmatched": unmatched}


# ----------------------------------------------------------------------------
# main
# ----------------------------------------------------------------------------

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("analysis_dir")
    ap.add_argument("--survey-name", default=None)
    ap.add_argument("--topic", default=None)
    ap.add_argument("--date", default=None)
    ap.add_argument("--rule-url", default=None)
    ap.add_argument("--focus", default=None)
    ap.add_argument("--out", default=None)
    ap.add_argument("--data", action="append", default=None,
                    help="the raw survey CSV/XLSX (default: the one *.csv/*.xlsx "
                         "next to the analysis dir). One survey file per run.")
    ap.add_argument("--blocked-by", default=None,
                    help="who the standing blocked question is asked in the voice of "
                         "(SSW CTF forms: Adam). The file never says who \"me\" is.")
    ap.add_argument("--no-photos", action="store_true",
                    help="skip SSW.People profile-photo resolution (offline/local runs)")
    args = ap.parse_args()

    d = args.analysis_dir
    quant = load(os.path.join(d, "quantitative.json"))
    qual = load(os.path.join(d, "qualitative.json"))
    sentiment = load(os.path.join(d, "sentiment.json"))
    rf = load(os.path.join(d, "red-flags.json"))

    if not (quant or qual):
        sys.stderr.write("[build-consolidated] error: no quantitative/qualitative input found\n")
        sys.exit(1)

    qmeta = quant.get("metadata") or {}
    topic = args.topic or first(qmeta, "topic", default=None) or first(qual.get("metadata") or {}, "topic", default="Survey")
    survey_name = args.survey_name or topic
    survey_label = survey_name

    # Source of truth: the raw survey file. Bulk data (individual responses,
    # tallies, means, people) is extracted from it in code — no LLM in the loop.
    parent = os.path.dirname(os.path.abspath(d))
    data_paths = args.data or sorted(
        glob.glob(os.path.join(parent, "*.csv")) + glob.glob(os.path.join(parent, "*.xlsx")))
    if len(data_paths) > 1:
        sys.stderr.write(f"[build-consolidated] error: one survey file per run (found {len(data_paths)})\n")
        sys.exit(1)
    grounder = QuoteGrounder(data_paths) if data_paths else None
    # The standing blocked question is pulled out first so extract_survey can
    # hold its columns back — it owns the Blockers tab, not the Responses tab.
    blockers = extract_blockers(grounder.rows, args.blocked_by) if grounder else None
    extracted = extract_survey(
        grounder.rows, blockers["sourceColumns"] if blockers else ()) if grounder else None

    if extracted and (extracted["questions"] or extracted["freeText"]):
        question_breakdown = build_question_breakdown_from_data(extracted, quant)
        free_text = build_free_text_from_data(extracted, qual)
    else:
        sys.stderr.write(
            "[build-consolidated] WARNING: no raw survey file (*.csv/*.xlsx) found next to "
            "the analysis dir — falling back to UNVERIFIED agent-emitted bulk data. "
            "Fix the data path; do not ship this.\n")
        question_breakdown = build_question_breakdown(quant)
        free_text = build_free_text(qual, grounder)
    themes = build_themes(qual, free_text)
    theme_lut = {t["id"]: t["name"] for t in themes}
    notable = build_notable_quotes(qual, theme_lut)
    standouts = build_standouts(qual)
    if grounder is not None:
        for t in themes:
            t["allQuotes"] = [q for q in t["allQuotes"] if ground_quote_obj(grounder, q)]
            rep = t.get("representativeQuote") or {}
            if rep.get("text") and not ground_quote_obj(grounder, rep):
                t["representativeQuote"] = (t["allQuotes"][0] if t["allQuotes"]
                                            else {"text": "", "respondent": "", "name": "", "question": ""})
        notable = [q for q in notable if ground_quote_obj(grounder, q)]
        standouts = [s for s in standouts if ground_quote_obj(grounder, s, key="response")]
    context = build_context(extracted, load(os.path.join(d, "context.json")), args.rule_url)
    tagger = _Tagger(grounder, context["questions"])
    if extracted:
        stamp_qnums(themes, notable, standouts, tagger)
    story = build_story(quant, qual, grounder, tagger, context["questions"])
    number_check = check_beat_numbers(story, extracted)
    people = build_people(question_breakdown, free_text, survey_label, extracted,
                          email_by_name(grounder.rows) if grounder else None)

    # Resolve each respondent's name to an SSW.People profile photo (best-effort;
    # unresolved names -> None -> renderers show initials). One central map keyed
    # by display name; renderers (dashboard + video plan) look names up in it.
    quote_names = (
        [q.get("name") for t in themes for q in t.get("allQuotes", [])]
        + [t.get("representativeQuote", {}).get("name") for t in themes]
        + [q.get("name") for q in notable]
        + [s.get("name") for s in standouts]
    )
    blocker_names = [b["respondent"] for b in (blockers or {}).get("people", [])]
    all_names = [p["name"] for p in people["respondents"]] + quote_names + blocker_names
    photos = {} if args.no_photos else ssw_people.build_photo_map(all_names)
    for p in people["respondents"]:
        p["photoUrl"] = photos.get(p["name"])
    for b in (blockers or {}).get("people", []):
        b["photoUrl"] = photos.get(b["respondent"])
    resolved = sum(1 for v in photos.values() if v)

    # sentiment overview
    stance = sentiment.get("topicStance") or {}
    spectrum = stance.get("spectrum") or {}
    alignment = sentiment.get("alignment") or {}
    sentiment_overview = {
        "spectrumScore": round1(spectrum.get("score")),
        "spectrumLabel": first(spectrum, "label", default=""),
        "dominantStance": first(stance, "dominantStance", default=""),
        "secondaryStance": first(stance, "secondaryStance", default=""),
        "emotionalBreakdown": extract_stance_breakdown(sentiment),
        "candorLevel": "high",
        "quantQualDissonance": whole(first(alignment, "coolDissonance", default=0)) or 0,
        "keyInsight": first(stance, "insight", default=""),
        "alignment": alignment,
        "adoptionDepth": sentiment.get("adoptionDepth") or {},
    }

    overview = build_overview(quant, qual, sentiment, rf, question_breakdown)

    if extracted:
        # one row per person (keep_latest_submissions), anonymous rows included:
        # the same people every question's base is drawn from
        response_count = len(grounder.rows)
    else:
        response_count = whole(first(qmeta, "totalResponses", "responseCount", default=None))
    if not response_count:
        names = {r["respondent"] for q in question_breakdown for r in q.get("individualResponses", [])}
        names |= {p["name"] for p in people["respondents"]}
        response_count = len(names)

    consolidated = OrderedDict()
    consolidated["metadata"] = {
        "surveyName": survey_name,
        "topic": topic,
        "ruleUrl": args.rule_url or first(qmeta, "ruleUrl", default=None),
        "ruleTitle": first(qmeta, "ruleTitle", default=None),
        # the weekly video the team was asked to watch + rate {title, url}
        "videoWatched": qmeta.get("videoWatched") or None,
        "responseCount": response_count,
        "completionRate": whole(first(qmeta, "completionRate", default=100)) or 100,
        "dateRange": args.date or "",
        # For the Info tab. The job sets FILE_NAME to the export's own name; the
        # local copy is renamed (data.xlsx), so it is never used as the source.
        "sourceFile": os.environ.get("FILE_NAME") or None,
        "processedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "qualityScore": 90,
        "focusArea": args.focus,
        "surveyGroups": None,
    }
    consolidated["executiveSummary"] = {
        "bullets": overview["bullets"],
        "overallVerdict": overview["overallVerdict"],
    }
    consolidated["overallGrade"] = overview["overallGrade"]
    consolidated["focusSummary"] = (
        {"summary": args.focus} if args.focus else None
    )
    consolidated["keyMetrics"] = build_key_metrics(quant, question_breakdown, rf)
    consolidated["context"] = context
    consolidated["story"] = story
    consolidated["questionBreakdown"] = question_breakdown
    consolidated["freeTextQuestions"] = free_text
    consolidated["themes"] = themes
    consolidated["notableQuotes"] = notable
    consolidated["standoutResponses"] = standouts
    consolidated["sentimentOverview"] = sentiment_overview
    consolidated["people"] = people
    consolidated["photos"] = photos
    consolidated["blockers"] = blockers
    consolidated["redFlags"] = build_red_flags(rf)
    consolidated["adoptionGaps"] = build_adoption_gaps(rf)
    consolidated["recommendations"] = build_recommendations(rf, sentiment)
    consolidated["hardTruths"] = build_hard_truths(rf, sentiment)
    excluded_questions = extracted["excluded"] if extracted else as_list(quant.get("excludedQuestions"))
    consolidated["excludedQuestions"] = excluded_questions
    consolidated["crossSurveySynthesis"] = None
    consolidated["questionCoverageReport"] = {
        "numericQuestions": sum(1 for q in question_breakdown if q.get("kind") == "rating"),
        "choiceQuestions": sum(1 for q in question_breakdown if q.get("kind") != "rating"),
        "freeTextQuestions": len(free_text),
        "excludedQuestions": len(excluded_questions),
        "peopleProfiles": len(people["respondents"]),
    }
    consolidated["consolidationNotes"] = {
        "assembledBy": "build-consolidated.py (deterministic)",
        "bulkDataSource": ("raw survey file: " + ", ".join(grounder.sources)) if extracted
                          else "agent JSON (UNVERIFIED — no raw survey file found)",
        "dataHandlingActions": [
            "Excluded email addresses (never carried from agent outputs)",
            "Demoted logistics questions",
            f"Assembled {len(people['respondents'])} people profiles",
        ] + ([f"Kept the later of {grounder.repeat_submissions} repeat submission(s): "
              f"each person counts once"] if grounder and grounder.repeat_submissions else [])
          + ([f"Extracted {blockers['blockedCount']} blocked people from the standing "
              f"blocked question (Blockers tab)"] if blockers else []),
        "qualityScore": 90,
        "quoteVerification": grounder.summary() if grounder else {"status": "SKIPPED — no raw survey file found"},
        "numberCheck": number_check,
        "untaggedDropped": tagger.dropped,
        # rows dropped because the same person submitted again (the later one is kept)
        "repeatSubmissions": grounder.repeat_submissions if grounder else 0,
    }

    out_path = args.out or os.path.join(d, "consolidated.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(consolidated, f, indent=2, ensure_ascii=False)

    print(f"[build-consolidated] wrote {out_path}")
    if extracted:
        print(f"  bulk data: extracted from {', '.join(grounder.sources)} "
              f"({response_count} respondents) — no LLM in the data path")
    else:
        print("  bulk data: LEGACY agent JSON (no raw survey file found) — UNVERIFIED")
    if grounder:
        print(f"  quote verification: {grounder.checked} checked, "
              f"{grounder.repaired} repaired to source text, {grounder.dropped} dropped")
    print(f"  story: {len(story['beats'])} beats, {len(story['debates'])} debates; "
          f"{tagger.dropped} untagged quotes dropped; "
          f"{len(number_check['unmatched'])}/{number_check['checked']} headline numbers unmatched")
    print(f"  questions: {len(question_breakdown)} structured, {len(free_text)} free-text")
    print(f"  themes: {len(themes)}  people: {len(people['respondents'])}  "
          f"signals: {len(consolidated['redFlags'])}  responses: {response_count}")
    if blockers:
        print(f"  blockers: {blockers['blockedCount']} blocked "
              f"({blockers['byOwner']} by {blockers['blockedBy']}, "
              f"{blockers['bySomeoneElse']} by someone else, "
              f"{blockers['severityCounts']['high']} for more than a day)"
              + (f" — {len(blockers['needsReview'])} free-text answers need a read"
                 if blockers["needsReview"] else ""))
    else:
        print("  blockers: no standing blocked question in this survey — tab omitted")
    if not args.no_photos:
        print(f"  photos: resolved {resolved}/{len(photos)} names to SSW profile photos")


if __name__ == "__main__":
    main()
