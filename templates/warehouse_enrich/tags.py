"""Topic tags for free-text answers (labels only), plus each week's own topics.

Counts over tags (topic gaps) are computed later in code by the warehouse
builder; nothing here counts. The AI sees answer text and short ids only, never
a name or a person key.
"""
import json
import re

MAX_TAGS = 3
MAX_TAG_LEN = 40
_PROMPT_TEXT_MAX = 1000

# Answers that say nothing are never sent (and never tagged).
_FILLER = {"", "n/a", "na", "n.a.", "none", "nil", "no", "nope", "nothing", "nothing to add",
           "no comment", "no comments", "-", "--", ".", "...", "ok", "yes", "all good", "nah"}

TAG_PROMPT = """You are labelling answers from SSW's weekly "Chewing the Fat" staff tech poll.
This week's topic: {topic}

For each answer, give 0 to 3 short topic tags naming the specific technologies, tools, practices
or subjects it talks about (for example "Aspire", "Bicep", "GitHub Copilot", "Code Review").
Use the common name of the thing, 1 to 4 words, at most 40 characters. No sentiment, no opinions,
no people's names. An answer that names no subject gets [].
Also give up to 3 tags naming this week's topic itself, as the item with id "topic".

Reply with ONLY a JSON array, nothing else:
[{{"id": "<id exactly as given>", "tags": ["...", "..."]}}]

ITEMS:{items}"""


def _title(word):
    return word[:1].upper() + word[1:]


def clean_tags(raw):
    """Title Case (acronyms and inner capitals kept), whitespace collapsed,
    ≤ 40 chars, de-duplicated ignoring case, at most 3."""
    if not isinstance(raw, list):
        return []
    out, seen = [], set()
    for t in raw:
        if not isinstance(t, str):
            continue
        t = " ".join(_title(w) for w in t.split())
        if not t or len(t) > MAX_TAG_LEN or t.lower() in seen:
            continue
        seen.add(t.lower())
        out.append(t)
        if len(out) == MAX_TAGS:
            break
    return out


def _is_filler(text):
    t = re.sub(r"\s+", " ", str(text or "")).strip().lower().rstrip("!. ")
    return t in _FILLER or len(t) < 3


def free_text_answers(week_id, consolidated):
    """[(key, text)] for every non-filler free-text answer; key weekId/qid/personKey."""
    ctx = (consolidated or {}).get("context") or {}
    free = {q.get("qid") for q in ctx.get("questions") or []
            if isinstance(q, dict) and q.get("type") == "free-text"}
    out = []
    for r in ((consolidated or {}).get("people") or {}).get("respondents") or []:
        if not isinstance(r, dict) or not r.get("personKey"):
            continue
        for a in r.get("answers") or []:
            if not isinstance(a, dict) or a.get("qid") not in free:
                continue
            text = a.get("text")
            if isinstance(text, str) and not _is_filler(text):
                out.append((f"{week_id}/{a['qid']}/{r['personKey']}", text.strip()))
    return out


def _dedupe(items):
    out, seen = [], set()
    for t in items:
        if isinstance(t, str) and t.strip() and t.strip().lower() not in seen:
            seen.add(t.strip().lower())
            out.append(t.strip())
    return out


def week_topics(consolidated):
    """The week's own subjects, from code: its topic and its rule's title."""
    meta = (consolidated or {}).get("metadata") or {}
    ctx = (consolidated or {}).get("context") or {}
    rule = ctx.get("rule") if isinstance(ctx.get("rule"), dict) else {}
    return _dedupe([meta.get("topic"), rule.get("title")])


def tag_prompt(topics, items):
    topic = " / ".join(topics) or "(not given)"
    return TAG_PROMPT.format(topic=topic, items=json.dumps(items, ensure_ascii=False, indent=0))


def tag_week(week_id, consolidated, doc, ai):
    """Tag the week's untagged free-text answers in one AI call; always (re)sets
    the week's topics. Mutates `doc`; returns True when a call was made."""
    answers = doc.setdefault("answers", {})
    topics_by_week = doc.setdefault("weekTopics", {})
    topics = _dedupe(week_topics(consolidated) + list(topics_by_week.get(week_id) or []))
    topics_by_week[week_id] = topics

    pending = [(k, t) for k, t in free_text_answers(week_id, consolidated) if k not in answers]
    if not pending or not ai.can_call():
        return False
    ids = {f"a{i + 1}": key for i, (key, _) in enumerate(pending)}
    items = [{"id": f"a{i + 1}", "text": text[:_PROMPT_TEXT_MAX]} for i, (_, text) in enumerate(pending)]
    reply = ai.ask(tag_prompt(topics, items))
    if not isinstance(reply, list):
        return True
    for item in reply:
        if not isinstance(item, dict) or not isinstance(item.get("tags"), list):
            continue
        if item.get("id") == "topic":
            topics_by_week[week_id] = _dedupe(topics + clean_tags(item["tags"]))
        elif item.get("id") in ids:
            answers[ids[item["id"]]] = clean_tags(item["tags"])
    return True
