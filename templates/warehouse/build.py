"""Build walrus.db from the stored weeks.

Input (a local copy of the private `data` container):

    DATA_DIR/weeks/{weekId}/week.json           manifest (weekId, surveyDate, dashboardSlug)
    DATA_DIR/weeks/{weekId}/consolidated.json   as built by build-consolidated.py
    DATA_DIR/derived/question-groups.json       optional AI labels (code-checked here)
    DATA_DIR/derived/topic-tags.json            optional AI labels (code-checked here)
    DATA_DIR/roster.json                        optional office/role snapshot

The database is a disposable index: it is rebuilt from scratch every time, into a temp file that
is renamed over the old one only once it is complete. Every number in it comes from code over
the stored answers. Email addresses never reach it — people are keyed by personKey (a sha256 of
the email, or "name:" + normalised name for old exports with no email).
"""
import hashlib
import json
import os
import re
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

from . import stats

SCHEMA_PATH = Path(__file__).resolve().parent / "schema.sql"

# The same test build-dashboard.py uses to spot the rule + video content ratings
# (_CONTENT_RATING_RE there). test_about_classification pins the two together.
CONTENT_RATING_RE = re.compile(r"^\W*(\(optional\)\s*)?(read the rule|watch this video)|\bvideo\b", re.I)
_RULE_URL_RE = re.compile(r"https?://(?:www\.)?ssw\.com\.au/rules/[^\s)\"'<>]+", re.I)
_RULE_WORD_RE = re.compile(r"\brule\b", re.I)
_TASK_RE = re.compile(r"\btask\b", re.I)
_TYPES = {"rating", "single-select", "multi-select", "free-text"}
MAX_TAGS, MAX_TAG_LEN = 3, 40
MIN_OPTION_OVERLAP = 0.6


def log(msg):
    sys.stderr.write(f"[build-warehouse] {msg}\n")


def classify_about(qtype, text):
    """What a rating rates: the week's 'rule', 'video' or 'task', else 'topic'."""
    if qtype != "rating":
        return "topic"
    text = text or ""
    if CONTENT_RATING_RE.search(text):
        return "video" if re.search(r"\bvideo\b", text, re.I) else "rule"
    if _RULE_URL_RE.search(text) or _RULE_WORD_RE.search(text):
        return "rule"
    if _TASK_RE.search(text):
        return "task"
    return "topic"


def normalise_name(name):
    """Lower-case, [SSW]-style tags stripped, whitespace collapsed (the name: key rule)."""
    s = re.sub(r"\s*\[[^\]]*\]\s*", " ", name or "")
    return re.sub(r"\s+", " ", s).strip().lower()


def name_key(name):
    return "name:" + normalise_name(name)


def slugify(name):
    s = normalise_name(name).replace("'", "").replace("’", "")
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    return s or "person"


def _load_json(path, default=None):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return default
    except (OSError, ValueError) as e:
        log(f"WARNING: could not read {path} ({e}); ignoring it")
        return default


def _strip_number(option):
    """Strip the form's N. prefix, as options_json does: '3. Not a dev' -> 'Not a dev'."""
    return re.sub(r"^\s*\d+\.\s*", "", str(option)).strip()


def _qnum_int(number):
    m = re.search(r"\d+", str(number or ""))
    return int(m.group()) if m else 0


def _as_list(x):
    return x if isinstance(x, list) else []


def _dumps(x):
    return json.dumps(x, ensure_ascii=False)


# ---------------------------------------------------------------------------
# reading the stored weeks
# ---------------------------------------------------------------------------

def load_weeks(data_dir):
    """[(manifest, consolidated)] sorted by surveyDate then weekId, plus skipped weekIds."""
    weeks, skipped = [], []
    root = Path(data_dir) / "weeks"
    for d in sorted(p for p in root.glob("*") if p.is_dir()) if root.is_dir() else []:
        manifest = _load_json(d / "week.json")
        cons = _load_json(d / "consolidated.json")
        if not isinstance(manifest, dict) or not isinstance(cons, dict):
            log(f"WARNING: skipping {d.name}: week.json or consolidated.json missing or unreadable")
            skipped.append(d.name)
            continue
        manifest = dict(manifest)
        manifest["weekId"] = manifest.get("weekId") or d.name
        if manifest["weekId"] != d.name:
            # the folder is weeks/{weekId}/ by contract; a manifest naming another week is a stray copy
            log(f"WARNING: skipping {d.name}: its week.json says weekId {manifest['weekId']!r}")
            skipped.append(d.name)
            continue
        m = re.search(r"\d{4}-\d{2}-\d{2}", manifest["weekId"])
        manifest["surveyDate"] = manifest.get("surveyDate") or (m.group() if m else "")
        weeks.append((manifest, cons))
    weeks.sort(key=lambda w: (w[0]["surveyDate"], w[0]["weekId"]))
    return weeks, skipped


# Shared mailboxes that answer a CTF. They are not people, so they get no row, no answers and no
# stats. Compared after normalise_name.
NOT_PEOPLE = {"info"}

# CTFs are compulsory, so someone SSW.People does not know who answered none of the newest this
# many stored weeks has left. Someone SSW.People knows keeps its isActive.
RECENT_WEEKS = 8


def _respondents(cons):
    out = []
    for p in _as_list((cons.get("people") or {}).get("respondents")):
        name = str(p.get("name") or "").strip()
        if not name or name == "—" or normalise_name(name) in NOT_PEOPLE:
            continue
        if "personKey" in p and not p["personKey"]:
            continue  # anonymous / unidentifiable row: never a person (an old export has no field at all)
        pk = str(p.get("personKey") or "").strip() or name_key(name)
        out.append((name, pk, p))
    return out


def _shared_mailboxes(cons):
    return sum(1 for p in _as_list((cons.get("people") or {}).get("respondents"))
               if isinstance(p, dict) and normalise_name(str(p.get("name") or "")) in NOT_PEOPLE)


def resolve_identities(weeks):
    """Map every raw personKey to its final key.

    A "name:" key (an old export with no email) merges into the email key whose display name
    normalises to the same name — but only when exactly one email key has that name, so two
    different people who share a name are never merged.
    """
    names_by_email_key = {}
    for _, cons in weeks:
        for name, pk, _ in _respondents(cons):
            if not pk.startswith("name:"):
                names_by_email_key.setdefault(normalise_name(name), set()).add(pk)
    alias = {}
    for _, cons in weeks:
        for name, pk, _ in _respondents(cons):
            if pk.startswith("name:"):
                owners = names_by_email_key.get(pk[5:]) or names_by_email_key.get(normalise_name(name)) or set()
                alias[pk] = next(iter(owners)) if len(owners) == 1 else pk
            else:
                alias[pk] = pk
    return alias


# ---------------------------------------------------------------------------
# the build
# ---------------------------------------------------------------------------

def build_warehouse(data_dir, out_db):
    data_dir, out_db = Path(data_dir), Path(out_db)
    weeks, skipped = load_weeks(data_dir)
    groups_doc = _load_json(data_dir / "derived" / "question-groups.json", {}) or {}
    tags_doc = _load_json(data_dir / "derived" / "topic-tags.json", {}) or {}
    roster_doc = _load_json(data_dir / "roster.json", {}) or {}

    out_db.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_db.with_name(out_db.name + ".tmp")
    if tmp.exists():
        tmp.unlink()
    db = sqlite3.connect(tmp)
    try:
        db.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))
        alias = resolve_identities(weeks)
        weeks = _insert_weeks(db, weeks, alias, skipped)
        _insert_people(db, weeks, alias, roster_doc)
        _insert_groups(db, groups_doc)
        _insert_tags(db, tags_doc, alias)
        stats.compute_all(db, tags_doc)
        db.execute("INSERT INTO build_info VALUES (?, ?, ?)", (
            datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), len(weeks),
            roster_doc.get("fetchedAt") if isinstance(roster_doc, dict) else None))
        db.commit()
        summary = {t: db.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
                   for t in ("weeks", "questions", "people", "answers", "quotes", "blockers",
                             "question_groups", "topic_tags", "stats_contrarian", "stats_twins",
                             "stats_topic_gaps")}
        check = db.execute("PRAGMA integrity_check").fetchone()[0]
        if check != "ok":
            raise RuntimeError(f"integrity_check failed: {check}")
    except BaseException:
        db.close()
        tmp.unlink(missing_ok=True)
        raise
    db.close()
    os.replace(tmp, out_db)
    summary["skipped"] = skipped
    return summary


def _insert_weeks(db, weeks, alias, skipped):
    """One malformed week is skipped (and reported), never fatal to every other week."""
    kept = []
    for manifest, cons in weeks:
        db.execute("SAVEPOINT week")
        try:
            _insert_week(db, manifest, cons, alias)
        except Exception as e:  # noqa: BLE001
            db.execute("ROLLBACK TO week")
            log(f"WARNING: skipping {manifest['weekId']}: {type(e).__name__}: {e}")
            skipped.append(manifest["weekId"])
        else:
            kept.append((manifest, cons))
        db.execute("RELEASE week")
    return kept


def _insert_week(db, manifest, cons, alias):
    wid = manifest["weekId"]
    meta = cons.get("metadata") or {}
    ctx = cons.get("context") or {}
    rule = ctx.get("rule") if isinstance(ctx.get("rule"), dict) else {}
    exec_sum = cons.get("executiveSummary") or {}
    beats = _as_list((cons.get("story") or {}).get("beats"))
    headline = next((b.get("headline") for b in beats if isinstance(b, dict) and b.get("headline")), None) \
        or next(iter(_as_list(exec_sum.get("bullets"))), None)
    respondents = _respondents(cons)
    week_rule_url = meta.get("ruleUrl") or rule.get("url")
    db.execute("INSERT INTO weeks VALUES (?,?,?,?,?,?,?,?,?,?,?)", (
        wid, manifest["surveyDate"], manifest.get("dashboardSlug") or None,
        meta.get("topic") or meta.get("surveyName") or wid, ctx.get("idea") or None,
        week_rule_url or None, meta.get("ruleTitle") or rule.get("title") or None,
        int(meta.get("responseCount") or len(respondents)) - _shared_mailboxes(cons),
        cons.get("overallGrade") or None, exec_sum.get("overallVerdict") or None, headline))

    # N/A options ("Not a dev") per choice question: left out of every base, like the dashboards
    na_by_qid = {}
    for b in _as_list(cons.get("questionBreakdown")):
        if isinstance(b, dict) and b.get("id"):
            na_by_qid[b["id"]] = [_strip_number(o) for o in _as_list(b.get("naOptions")) if str(o).strip()]
    qids, by_number = set(), {}
    for q in _as_list(ctx.get("questions")):
        if not isinstance(q, dict) or not q.get("qid"):
            continue
        qtype = q.get("type") if q.get("type") in _TYPES else "free-text"
        text = str(q.get("text") or "")
        about = classify_about(qtype, text)
        m = _RULE_URL_RE.search(text)
        rule_url = m.group().rstrip(".,;") if m else (week_rule_url if about == "rule" else None)
        choice = qtype in ("single-select", "multi-select")
        options = [str(o) for o in _as_list(q.get("options"))] if choice else []
        na = [o for o in na_by_qid.get(q["qid"], []) if o in options] if choice else []
        db.execute(
            "INSERT OR REPLACE INTO questions (week_id, qid, number, type, about, text, summary, options_json,"
            " rule_url, na_options_json) VALUES (?,?,?,?,?,?,?,?,?,?)", (
                wid, q["qid"], _qnum_int(q.get("number")), qtype, about, text,
                q.get("summary") or None, _dumps(options), rule_url, _dumps(na)))
        qids.add(q["qid"])
        by_number[str(q.get("number"))] = q["qid"]

    keys_by_name = {}
    for name, pk, p in respondents:
        final = alias.get(pk, pk)
        keys_by_name[name] = final
        keys_by_name.setdefault(normalise_name(name), final)
        for a in _as_list(p.get("answers")):
            if not isinstance(a, dict) or a.get("qid") not in qids:
                continue
            value, text, options = a.get("value"), a.get("text"), a.get("options")
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                value = None
            text = text.strip() if isinstance(text, str) and text.strip() else None
            options = [str(o) for o in options] if isinstance(options, list) and options else None
            if value is None and text is None and options is None:
                continue
            db.execute("INSERT OR REPLACE INTO answers VALUES (?,?,?,?,?,?)", (
                wid, a["qid"], final, value, text, _dumps(options) if options else None))

    _insert_quotes(db, wid, cons, keys_by_name, by_number)
    _insert_blockers(db, wid, cons.get("blockers"), keys_by_name, alias)


def _person_for(keys_by_name, name):
    name = str(name or "").strip()
    return keys_by_name.get(name) or keys_by_name.get(normalise_name(name))


def _insert_quotes(db, wid, cons, keys_by_name, by_number):
    """Quotes the analysis surfaced. Text is stored exactly as consolidated.json carries it —
    build-consolidated.py has already verified it against the person's own answer cell."""
    seen = set()

    def add(q, source, theme=None, field="text"):
        if not isinstance(q, dict):
            return
        text = q.get(field)
        pk = _person_for(keys_by_name, q.get("name") or q.get("respondent"))
        if not isinstance(text, str) or not text.strip() or not pk:
            return
        qid = by_number.get(str(q.get("qnum")))
        row = (wid, qid, pk, text, source, theme)
        if row not in seen:
            seen.add(row)
            db.execute("INSERT INTO quotes VALUES (?,?,?,?,?,?)", row)

    themes = cons.get("themes")
    if isinstance(themes, dict):  # older shape: {"themes": [...], "notableQuotes": [...]}
        notable = themes.get("notableQuotes")
        themes = themes.get("themes")
    else:
        notable = cons.get("notableQuotes")
    for t in _as_list(themes):
        if isinstance(t, dict):
            for q in _as_list(t.get("allQuotes")):
                add(q, "theme", t.get("name") or None)
    for q in _as_list(notable):
        add(q, "notable", (q.get("theme") or None) if isinstance(q, dict) else None)
    standouts = cons.get("standoutResponses")
    if standouts is None:
        standouts = (cons.get("overview") or {}).get("standoutResponses")
    for q in _as_list(standouts):
        add(q, "standout", field="response")
    story = cons.get("story") or {}
    for b in _as_list(story.get("beats")):
        for q in _as_list((b or {}).get("quotes")):
            add(q, "story")
    for d in _as_list(story.get("debates")):
        for side in _as_list((d or {}).get("sides")):
            for q in _as_list((side or {}).get("quotes")):
                add(q, "story")


def _insert_blockers(db, wid, blockers, keys_by_name, alias):
    if not isinstance(blockers, dict):
        return

    def key_of(item):
        if "personKey" in item and not item["personKey"]:
            return None  # no name and no email: cannot be attributed
        if normalise_name(str(item.get("respondent") or "")) in NOT_PEOPLE:
            return None
        pk = str(item.get("personKey") or "").strip()
        return alias.get(pk, pk) if pk else _person_for(keys_by_name, item.get("respondent"))

    for b in _as_list(blockers.get("people")):
        if isinstance(b, dict) and key_of(b):
            db.execute("INSERT INTO blockers VALUES (?,?,?,?,?,0)", (
                wid, key_of(b), b.get("severity") or None, b.get("blockedBy") or None, b.get("detail") or None))
    for b in _as_list(blockers.get("needsReview")):
        if isinstance(b, dict) and key_of(b):
            # The person's own words, as typed into "Other" (+ the follow-up box). Never classified.
            detail = " — ".join(s for s in (str(b.get("answer") or "").strip(),
                                            str(b.get("detail") or "").strip()) if s)
            db.execute("INSERT INTO blockers VALUES (?,?,NULL,NULL,?,1)", (wid, key_of(b), detail or None))


def _key_hex(person_key):
    """Hex for a person's slug suffix: the email sha256 itself, or a hash of a "name:" key."""
    if re.fullmatch(r"[0-9a-f]{64}", person_key or ""):
        return person_key
    return hashlib.sha256(str(person_key).encode("utf-8")).hexdigest()


def _insert_people(db, weeks, alias, roster_doc):
    """One row per final key. Newest week's display name and photo win."""
    info = {}  # final key -> dict
    for order, (manifest, cons) in enumerate(weeks):
        for name, pk, p in _respondents(cons):
            final = alias.get(pk, pk)
            cur = info.setdefault(final, {"first": order, "name": name, "photo": None,
                                          "aliases": set(), "weeks": set()})
            cur["name"] = re.sub(r"\s*\[[^\]]*\]\s*", " ", name).strip() or name
            cur["photo"] = p.get("photoUrl") or cur["photo"]
            cur["aliases"].add(pk)
    for final, wid in db.execute("SELECT DISTINCT person_key, week_id FROM answers"):
        if final in info:
            info[final]["weeks"].add(wid)

    roster = (roster_doc.get("people") if isinstance(roster_doc, dict) else None) or {}
    recent = {m["weekId"] for m, _ in weeks[-RECENT_WEEKS:]}
    used = set()
    for final in sorted(info, key=lambda k: (info[k]["first"], k)):
        cur = info[final]
        base = slugify(cur["name"])
        # The first to answer keeps the plain name. A later namesake gets a suffix from their own
        # key, so another namesake arriving never renumbers anyone's /people link.
        slug, n = base, 6
        while slug in used:
            slug, n = f"{base}-{_key_hex(final)[:n]}", n + 2
        used.add(slug)
        r = roster.get(final) or next((roster[a] for a in sorted(cur["aliases"]) if a in roster), None) or {}
        current = r.get("current")
        if current is None:
            current = bool(cur["weeks"] & recent)
        db.execute("INSERT INTO people VALUES (?,?,?,?,?,?,?,?,?,?)", (
            final, cur["name"], slug, cur["photo"], r.get("office") or None, r.get("role") or None,
            r.get("jobTitle") or None, r.get("sswPeopleSlug") or None, len(cur["weeks"]),
            None if current is None else int(bool(current))))


def _comparable(questions):
    """The same check the enrichment gate makes, repeated here so a stale cache entry can never
    put unlike questions side by side: one type, and for choice questions every pair of option
    sets overlapping by >= 60% (|A & B| / max(|A|, |B|), lower-cased)."""
    if len({t for t, _ in questions}) != 1:
        return False
    for i, (t, a) in enumerate(questions):
        for _, b in questions[i + 1:]:
            if t in ("single-select", "multi-select") and (a or b):
                if len(a & b) / max(len(a), len(b)) < MIN_OPTION_OVERLAP:
                    return False
    return True


def _insert_groups(db, doc):
    """Question groups from the AI cache, kept only where every member is a stored question.
    A question sits in at most one group (first group, by id, wins)."""
    groups = doc.get("groups") if isinstance(doc, dict) else None
    if not isinstance(groups, dict):
        return
    stored = {(w, q): (t, {o.lower() for o in json.loads(opts)}) for w, q, t, opts in
              db.execute("SELECT week_id, qid, type, options_json FROM questions")}
    taken = set()
    for gid in sorted(groups):
        g = groups[gid] or {}
        basis = g.get("basis") if g.get("basis") in ("ai+options", "rule-url") else None
        members = [(m.get("weekId"), m.get("qid")) for m in _as_list(g.get("members")) if isinstance(m, dict)]
        if not basis or not members or any(m not in stored for m in members):
            if members:
                log(f"skipping question group {gid}: unknown basis or a member that is not stored")
            continue
        if not _comparable([stored[m] for m in members]):
            log(f"skipping question group {gid}: its questions differ in type or options")
            continue
        members = [m for m in dict.fromkeys(members) if m not in taken]
        if len(members) < 2:
            continue
        for wid, qid in members:
            db.execute("INSERT INTO question_groups VALUES (?,?,?,?)", (gid, wid, qid, basis))
            taken.add((wid, qid))


def _clean_tags(tags):
    out = []
    for t in _as_list(tags):
        if isinstance(t, str) and t.strip() and len(t.strip()) <= MAX_TAG_LEN and t.strip() not in out:
            out.append(t.strip())
    return out[:MAX_TAGS]


def _insert_tags(db, doc, alias):
    """AI topic tags on free-text answers, kept only for a stored free-text answer."""
    answers = doc.get("answers") if isinstance(doc, dict) else None
    if not isinstance(answers, dict):
        return
    free_text = set(db.execute(
        "SELECT a.week_id, a.qid, a.person_key FROM answers a JOIN questions q "
        "ON q.week_id = a.week_id AND q.qid = a.qid WHERE q.type = 'free-text'").fetchall())
    seen = set()
    for k in sorted(answers):
        parts = k.split("/", 2)
        if len(parts) != 3:
            continue
        wid, qid, pk = parts
        final = alias.get(pk, pk)
        if (wid, qid, final) not in free_text:
            continue
        for tag in _clean_tags(answers[k]):
            row = (wid, qid, final, tag)
            if row not in seen:
                seen.add(row)
                db.execute("INSERT INTO topic_tags VALUES (?,?,?,?)", row)
