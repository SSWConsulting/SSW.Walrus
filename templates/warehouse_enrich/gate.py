"""The code gate and the grouping. The AI may say two questions are the same;
code still has to agree before they are ever compared."""
import hashlib
import json

from . import candidates

OPTION_OVERLAP = 0.6
CHOICE_TYPES = {"single-select", "multi-select"}


def _opts(options):
    return {str(o).strip().lower() for o in options or [] if str(o).strip()}


def option_overlap(a, b):
    """|A∩B| / max(|A|, |B|) on lower-cased options."""
    sa, sb = _opts(a), _opts(b)
    if not sa or not sb:
        return 0.0
    return len(sa & sb) / max(len(sa), len(sb))


def gate(a, b):
    """"pass", "fail:type", "fail:options" or "fail:scale" (a 1-5 rating is never
    compared with a 1-10 one)."""
    if a["type"] != b["type"]:
        return "fail:type"
    if a["type"] in CHOICE_TYPES and option_overlap(a["options"], b["options"]) < OPTION_OVERLAP:
        return "fail:options"
    if a.get("scale") and b.get("scale") and a["scale"] != b["scale"]:
        return "fail:scale"
    return "pass"


def fingerprint(a, b):
    """What the two questions were when a decision was made. A week re-run that
    changes a question (or moves its qid) changes this, so the old decision is
    neither used nor kept from being asked again."""
    def side(q):
        return [candidates.ref(q), q["type"], q["text"], sorted(_opts(q["options"])), q.get("scale")]
    sides = sorted((side(a), side(b)), key=lambda x: x[0])
    return hashlib.sha256(json.dumps(sides, ensure_ascii=False).encode("utf-8")).hexdigest()[:12]


def _current(d, a, b):
    """A cached AI answer that still applies to these two questions."""
    return isinstance(d, dict) and isinstance(d.get("same"), bool) and d.get("gate") == "pass" \
        and d.get("fp") == fingerprint(a, b)


def _group_id(members):
    first = min(f"{m['weekId']}/{m['qid']}" for m in members)
    return "g-" + hashlib.sha256(first.encode("utf-8")).hexdigest()[:12]


def build_groups(questions, decisions):
    """Same-question groups: transitive, exclusive, never two questions of one
    week in a group, every pair inside a group passes the code gate, and no pair
    inside a group is one the AI called different (so a chain A~B~C cannot pull
    together an A and C that differ). Only AI answers whose fingerprint matches
    the questions as they are now count."""
    by_ref = {candidates.ref(q): q for q in questions}
    edges, different = [], set()
    for p in candidates.candidate_pairs(questions):
        if p["why"] == "rule-url":
            edges.append((0, p["key"], "rule-url"))
    for key, d in sorted((decisions or {}).items()):
        refs = key.split("|")
        if len(refs) != 2 or not all(r in by_ref for r in refs):
            continue
        if not _current(d, by_ref[refs[0]], by_ref[refs[1]]):
            continue
        if d["same"]:
            edges.append((1, key, "ai"))
        else:
            different.add(key)

    comp = {r: {"members": [r], "basis": set()} for r in by_ref}
    for _, key, kind in sorted(edges):
        ra, rb = key.split("|")
        ca, cb = comp[ra], comp[rb]
        if ca is cb:
            ca["basis"].add(kind)
            continue
        weeks_a = {by_ref[r]["weekId"] for r in ca["members"]}
        if any(by_ref[r]["weekId"] in weeks_a for r in cb["members"]):
            continue
        cross = [(x, y) for x in ca["members"] for y in cb["members"]]
        if any(gate(by_ref[x], by_ref[y]) != "pass" for x, y in cross):
            continue
        if any("|".join(sorted((x, y))) in different for x, y in cross):
            continue                      # the AI said these two differ: no chain overrides that
        ca["members"] += cb["members"]
        ca["basis"] |= cb["basis"] | {kind}
        for r in cb["members"]:
            comp[r] = ca

    groups = {}
    seen = set()
    for c in comp.values():
        if id(c) in seen or len(c["members"]) < 2:
            continue
        seen.add(id(c))
        members = sorted(({"weekId": by_ref[r]["weekId"], "qid": by_ref[r]["qid"]} for r in c["members"]),
                         key=lambda m: (m["weekId"], m["qid"]))
        basis = "rule-url" if c["basis"] == {"rule-url"} else "ai+options"
        groups[_group_id(members)] = {"members": members, "basis": basis}
    return dict(sorted(groups.items()))


# ----------------------------------------------------------------------------
# the AI judge (cached): only pairs that pass the gate and have no answer yet
# ----------------------------------------------------------------------------

BATCH_SIZE = 40
_REASON_MAX = 300

PAIR_PROMPT = """You are matching questions from SSW's weekly "Chewing the Fat" staff tech polls.
Two questions are the SAME only when a person's answers to both could fairly be compared
side by side: they ask the same thing about the same subject, with the same kind of answer.
Similar wording about a different subject (a different tool, rule, video or task) is NOT the same.
Each question comes with its week's topic: "it" or "this week's ..." means that week's subject.
When unsure, answer false: a wrong comparison is worse than none.

For each pair below, reply with ONLY a JSON array, one item per pair, nothing else:
[{{"pair": "<pair key exactly as given>", "same": true or false, "reason": "<one short sentence>"}}]

Pairs:
{pairs}
"""


def _describe(q):
    week = [f'week {q["weekId"]}']
    for label, field in (("topic", "weekTopic"), ("rule", "weekRule"), ("idea", "weekIdea")):
        if q.get(field):
            week.append(f'{label}: {q[field]}')
    parts = ["; ".join(week), f'{q["type"]}: "{q["text"]}"']
    if q.get("options"):
        parts.append("options: " + "; ".join(q["options"]))
    if q.get("scale"):
        parts.append(f'scale 1-{q["scale"]}')
    return " | ".join(parts)


def pair_prompt(batch):
    lines = []
    for p in batch:
        lines.append(f'- pair: {p["key"]}\n  A: {_describe(p["a"])}\n  B: {_describe(p["b"])}')
    return PAIR_PROMPT.format(pairs="\n".join(lines))


def _settled(d, current_gate, fp):
    """A cached decision needs no new AI call: it was made on these exact
    questions, and either the AI answered it or the gate still fails as it did."""
    return isinstance(d, dict) and isinstance(d.get("same"), bool) and d.get("fp") == fp and (
        d.get("gate") == "pass" or d.get("gate") == current_gate)


def judge_pairs(pairs, decisions, ai, batch_size=BATCH_SIZE, on_batch=None):
    """Ask the AI about every text candidate it has not answered yet, ≤ batch_size
    pairs per call. Mutates `decisions`; `on_batch(decisions)` runs after each
    answered call so a run cut short keeps what it paid for."""
    pending = []
    for p in pairs:
        if p.get("why") != "text":
            continue                      # rule-url pairs need no AI
        g = gate(p["a"], p["b"])
        fp = fingerprint(p["a"], p["b"])
        d = decisions.get(p["key"])
        if g != "pass":
            if not _settled(d, g, fp):
                decisions[p["key"]] = {"same": False, "reason": f"Not sent to the AI: code gate {g}.",
                                       "gate": g, "fp": fp}
            elif d.get("gate") != g:
                d["gate"] = g
            continue
        if not _settled(d, g, fp):
            pending.append(p)

    sent = 0
    for i in range(0, len(pending), batch_size):
        if not ai.can_call():
            break
        batch = pending[i:i + batch_size]
        reply = ai.ask(pair_prompt(batch))
        sent += 1
        if not isinstance(reply, list):
            continue
        by_key = {p["key"]: p for p in batch}
        for item in reply:
            if not isinstance(item, dict) or item.get("pair") not in by_key or not isinstance(item.get("same"), bool):
                continue
            p = by_key[item["pair"]]
            decisions[item["pair"]] = {"same": item["same"],
                                       "reason": str(item.get("reason") or "")[:_REASON_MAX],
                                       "gate": "pass", "fp": fingerprint(p["a"], p["b"])}
        if on_batch:
            on_batch(decisions)
    return {"pending": len(pending), "calls": sent}
