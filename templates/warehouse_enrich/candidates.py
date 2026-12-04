"""Which questions from different weeks might ask the same thing (code only).

A candidate pair is only a *question* for the AI judge (or, for rule ratings,
for the rule URL). Nothing here decides that two questions are the same.
"""
import re

# Only structured questions are compared across weeks: the portal's compare page
# and "Last time we asked" summarise choices and ratings. A free-text box such as
# "Any other comments?" repeats every week and would chain every week into one
# meaningless group.
GROUPABLE_TYPES = {"rating", "single-select", "multi-select"}

TEXT_OVERLAP = 0.4   # token Jaccard on normalised question text

_URL_RE = re.compile(r"https?://\S+", re.I)
_RULE_URL_RE = re.compile(r"https?://(?:www\.)?ssw\.com\.au/rules/[^\s)\"'<>?#]+", re.I)
_TOKEN_RE = re.compile(r"[a-z0-9#+]+")
_VIDEO_RE = re.compile(r"\bvideo\b", re.I)
_TASK_RE = re.compile(r"\btask\b", re.I)
_RULE_RE = re.compile(r"\brules?\b", re.I)

_STOPWORDS = set("""
a about after all also am an and any are as at be been before being but by can could
did do does doing for from had has have how i if in into is it its just me more my no
not of on or our out over please rate rated rating should so some than that the their
them then there these they this those to too up us very was we were what when where
which while who why will with would you your yours optional important ssw
""".split())


def normalise_rule_url(url):
    if not url:
        return None
    u = str(url).strip().lower().split("#")[0].split("?")[0].rstrip("/")
    u = re.sub(r"^http://", "https://", u)
    return re.sub(r"^https://ssw\.com\.au", "https://www.ssw.com.au", u)


def tokens(text):
    text = _URL_RE.sub(" ", str(text or "").lower())
    return {t for t in _TOKEN_RE.findall(text) if len(t) > 1 and t not in _STOPWORDS}


def jaccard(a, b):
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def _content(type_, text, week_rule_url):
    """What a rating rates: the rule, the video, the task, or the topic itself.
    Returns (content, ruleUrl)."""
    if type_ != "rating":
        return "topic", None
    m = _RULE_URL_RE.search(text)
    if m:
        return "rule", normalise_rule_url(m.group(0))
    if _VIDEO_RE.search(text):
        return "video", None
    if _TASK_RE.search(text):
        return "task", None
    if _RULE_RE.search(text):
        return "rule", normalise_rule_url(week_rule_url)
    return "topic", None


def week_questions(week_id, consolidated):
    """The week's topic questions in the shape the enrichment works on."""
    ctx = (consolidated or {}).get("context") or {}
    rule = ctx.get("rule") if isinstance(ctx.get("rule"), dict) else {}
    out = []
    for cq in ctx.get("questions") or []:
        if not isinstance(cq, dict) or not cq.get("qid"):
            continue
        type_ = str(cq.get("type") or "free-text")
        text = str(cq.get("text") or "")
        content, rule_url = _content(type_, text, rule.get("url"))
        out.append({
            "weekId": week_id, "qid": str(cq["qid"]), "type": type_, "text": text,
            "options": [str(o) for o in cq.get("options") or []],
            "content": content, "ruleUrl": rule_url, "tokens": tokens(text),
        })
    return out


def ref(q):
    return f"{q['weekId']}/{q['qid']}"


def pair_key(a, b):
    return "|".join(sorted((ref(a), ref(b))))


def _why(a, b):
    if a["weekId"] == b["weekId"]:
        return None
    if a["type"] not in GROUPABLE_TYPES or a["type"] != b["type"]:
        return None
    ca, cb = a.get("content", "topic"), b.get("content", "topic")
    if ca == "rule" or cb == "rule":
        same_rule = ca == cb == "rule" and a.get("ruleUrl") and a.get("ruleUrl") == b.get("ruleUrl")
        return "rule-url" if same_rule else None
    if ca != "topic" or cb != "topic":
        return None          # each week's video / task is a different piece of content
    a_tok = a.get("tokens") if a.get("tokens") is not None else tokens(a["text"])
    b_tok = b.get("tokens") if b.get("tokens") is not None else tokens(b["text"])
    return "text" if jaccard(a_tok, b_tok) >= TEXT_OVERLAP else None


def candidate_pairs(questions):
    """[{key, a, b, why}] sorted by key; why is "text" or "rule-url"."""
    out = []
    for i, a in enumerate(questions):
        for b in questions[i + 1:]:
            why = _why(a, b)
            if why:
                lo, hi = (a, b) if ref(a) < ref(b) else (b, a)
                out.append({"key": pair_key(a, b), "a": lo, "b": hi, "why": why})
    return sorted(out, key=lambda p: p["key"])
