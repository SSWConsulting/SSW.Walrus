"""Topic tags for free-text answers (labels only), plus each week's own topics.

Counts over tags (topic gaps) are computed later in code by the warehouse
builder; nothing here counts. The AI sees answer text and short ids only, never
a name or a person key.
"""
import hashlib
import json
import re

MAX_TAGS = 3
MAX_TAG_LEN = 40
_PROMPT_TEXT_MAX = 1000
CHUNK = 60            # answers per AI call: keeps a big week well inside the call timeout

# Answers that say nothing are never sent (and never tagged).
_FILLER = {"", "n/a", "na", "n.a.", "none", "nil", "no", "nope", "nothing", "nothing to add",
           "no comment", "no comments", "-", "--", ".", "...", "ok", "yes", "all good", "nah"}

TAG_PROMPT = """You are labelling answers from SSW's weekly "Chewing the Fat" staff tech poll.
This week's topic: {topic}

For each answer, give 0 to 3 short topic tags naming the specific technologies, tools, practices
or subjects it talks about (for example "Aspire", "Bicep", "GitHub Copilot", "Code Review").
Use the common name of the thing, 1 to 4 words, at most 40 characters. No sentiment, no opinions,
no people's names. An answer that names no subject gets [].{vocabulary}{topic_ask}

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


_TOPIC_ASK = '\nAlso give up to 3 tags naming this week\'s topic itself, as the item with id "topic".'


_VOCABULARY = ("\nTags already used in earlier weeks (reuse one of these exact spellings when it names the same "
               "thing, so the same subject gets the same tag across weeks): {tags}")
VOCABULARY_MAX = 150


def known_tags(doc, limit=VOCABULARY_MAX):
    """The most-used tags so far, most used first, so new weeks reuse the same spelling."""
    counts = {}
    for tags in (doc.get("answers") or {}).values():
        for t in tags if isinstance(tags, list) else []:
            counts[t] = counts.get(t, 0) + 1
    return [t for t, _ in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:limit]]


def tag_prompt(topics, items, ask_topic=True, vocabulary=()):
    topic = " / ".join(topics) or "(not given)"
    vocab = _VOCABULARY.format(tags=json.dumps(list(vocabulary), ensure_ascii=False)) if vocabulary else ""
    return TAG_PROMPT.format(topic=topic, topic_ask=_TOPIC_ASK if ask_topic else "", vocabulary=vocab,
                             items=json.dumps(items, ensure_ascii=False, indent=0))


def text_hash(text):
    return hashlib.sha256(str(text).strip().encode("utf-8")).hexdigest()[:12]


def tag_week(week_id, consolidated, doc, ai, on_call=None):
    """Tag the week's untagged (or changed) free-text answers, ≤ CHUNK per AI call;
    drop tags of the week's answers that are gone; always (re)set the week's
    topics. Mutates `doc`; `on_call(doc)` runs after each call. Returns True
    when a call was made."""
    answers = doc.setdefault("answers", {})
    hashes = doc.setdefault("textHashes", {})
    topics_by_week = doc.setdefault("weekTopics", {})
    topics = _dedupe(week_topics(consolidated) + list(topics_by_week.get(week_id) or []))
    topics_by_week[week_id] = topics

    current = free_text_answers(week_id, consolidated)
    keep = {k for k, _ in current}
    for k in [k for k in answers if k.startswith(week_id + "/") and k not in keep]:
        del answers[k]
    for k in [k for k in hashes if k.startswith(week_id + "/") and k not in keep]:
        del hashes[k]

    pending = [(k, t) for k, t in current if k not in answers or hashes.get(k) != text_hash(t)]
    called = False
    for start in range(0, len(pending), CHUNK):
        if not ai.can_call():
            break
        chunk = pending[start:start + CHUNK]
        ids = {f"a{i + 1}": (key, text) for i, (key, text) in enumerate(chunk)}
        items = [{"id": i, "text": text[:_PROMPT_TEXT_MAX]} for i, (_, text) in ids.items()]
        reply = ai.ask(tag_prompt(topics, items, ask_topic=start == 0, vocabulary=known_tags(doc)))
        called = True
        for item in reply if isinstance(reply, list) else []:
            if not isinstance(item, dict) or not isinstance(item.get("tags"), list):
                continue
            if item.get("id") == "topic" and start == 0:
                topics_by_week[week_id] = topics = _dedupe(topics + clean_tags(item["tags"]))
            elif item.get("id") in ids:
                key, text = ids[item["id"]]
                answers[key] = clean_tags(item["tags"])
                hashes[key] = text_hash(text)
        if on_call:
            on_call(doc)
    return called
