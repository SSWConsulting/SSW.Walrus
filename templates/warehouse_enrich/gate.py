"""The code gate and the grouping. The AI may say two questions are the same;
code still has to agree before they are ever compared."""
import hashlib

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
    """"pass", "fail:type" or "fail:options"."""
    if a["type"] != b["type"]:
        return "fail:type"
    if a["type"] in CHOICE_TYPES and option_overlap(a["options"], b["options"]) < OPTION_OVERLAP:
        return "fail:options"
    return "pass"


def _group_id(members):
    first = min(f"{m['weekId']}/{m['qid']}" for m in members)
    return "g-" + hashlib.sha256(first.encode("utf-8")).hexdigest()[:12]


def build_groups(questions, decisions):
    """Same-question groups: transitive, exclusive, never two questions of one
    week in a group, and every pair inside a group passes the code gate (so a
    chain A~B~C cannot pull together an A and C that differ)."""
    by_ref = {candidates.ref(q): q for q in questions}
    edges = []
    for p in candidates.candidate_pairs(questions):
        if p["why"] == "rule-url":
            edges.append((0, p["key"], "rule-url"))
    for key, d in sorted((decisions or {}).items()):
        if not isinstance(d, dict) or d.get("same") is not True:
            continue
        refs = key.split("|")
        if len(refs) != 2 or not all(r in by_ref for r in refs):
            continue
        edges.append((1, key, "ai"))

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
        if any(gate(by_ref[x], by_ref[y]) != "pass" for x in ca["members"] for y in cb["members"]):
            continue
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
