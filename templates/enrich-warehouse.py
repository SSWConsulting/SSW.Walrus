#!/usr/bin/env python3
"""Label the stored weeks for the cross-survey warehouse (AI labels only, cached).

    python3 templates/enrich-warehouse.py DATA_DIR [--model M] [--max-calls N]

Reads   DATA_DIR/weeks/*/week.json + consolidated.json
Updates DATA_DIR/derived/question-groups.json  (same-question groups + the AI's cached decisions,
                                               each stamped with a fingerprint of the two questions)
        DATA_DIR/derived/topic-tags.json       (free-text topic tags + each week's own topics, plus
                                               textHashes so a changed answer is tagged again)

Only items not already in the caches are sent to `claude -p`. Two questions are
grouped only when the AI says "same" AND the code gate agrees (same type, ≥ 60%
option overlap); ratings of the same SSW rule group on the rule URL alone.

Exits 0 even when `claude` is missing or failing: it writes what it could and
says why on stderr. The caches are saved after every AI call, so a run cut short
keeps what it already paid for.
"""
import argparse
import json
import os
import sys
import tempfile
import traceback
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from warehouse_enrich import candidates, claude, gate, tags  # noqa: E402

DEFAULT_MODEL = "claude-sonnet-5-5"
GROUPS_FILE = "question-groups.json"
TAGS_FILE = "topic-tags.json"


def _stderr(msg):
    print(f"enrich-warehouse: {msg}", file=sys.stderr, flush=True)


def read_cache(path, keys, log):
    """A cache file as a dict holding `keys` (each a dict); fresh when missing or broken."""
    fresh = {"version": 1, **{k: {} for k in keys}}
    if not path.exists():
        return fresh
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        log(f"{path.name} unreadable ({e}); starting it afresh")
        return fresh
    if not isinstance(doc, dict):
        log(f"{path.name} is not an object; starting it afresh")
        return fresh
    for k in keys:
        if not isinstance(doc.get(k), dict):
            doc[k] = {}
    doc["version"] = 1
    return doc


def write_json(path, doc):
    """Atomic: a reader never sees half a file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(doc, f, ensure_ascii=False, indent=1, sort_keys=True)
            f.write("\n")
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def load_weeks(data_dir, log):
    """[(weekId, consolidated)] in weekId order; a week that won't load is skipped."""
    out = []
    for d in sorted((data_dir / "weeks").glob("*/")):
        cons_path = d / "consolidated.json"
        if not cons_path.is_file():
            continue
        try:
            cons = json.loads(cons_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            log(f"skipping week {d.name}: consolidated.json unreadable ({e})")
            continue
        if not isinstance(cons, dict) or not isinstance(cons.get("context"), dict):
            log(f"skipping week {d.name}: consolidated.json has no context")
            continue
        week_id = d.name
        try:
            manifest = json.loads((d / "week.json").read_text(encoding="utf-8"))
            if isinstance(manifest, dict) and isinstance(manifest.get("weekId"), str) and manifest["weekId"].strip():
                week_id = manifest["weekId"].strip()
        except (OSError, ValueError):
            pass
        out.append((week_id, cons))
    return sorted(out, key=lambda w: w[0])


def run(data_dir, ai, log=_stderr):
    data_dir = Path(data_dir)
    derived = data_dir / "derived"
    weeks = load_weeks(data_dir, log)

    groups_doc = read_cache(derived / GROUPS_FILE, ("groups", "decisions"), log)
    decisions = groups_doc["decisions"]
    questions = [q for week_id, cons in weeks for q in candidates.week_questions(week_id, cons)]
    pairs = candidates.candidate_pairs(questions)

    def save_groups(_=None):
        write_json(derived / GROUPS_FILE, {"version": 1, "groups": gate.build_groups(questions, decisions),
                                           "decisions": decisions})

    judged = gate.judge_pairs(pairs, decisions, ai, on_batch=save_groups)
    save_groups()
    if judged["pending"] and not ai.can_call():
        log(f"{judged['pending']} question pair(s) still need the AI; they wait for the next run")

    tags_doc = read_cache(derived / TAGS_FILE, ("answers", "weekTopics", "textHashes"), log)
    untagged_weeks = 0
    for week_id, cons in reversed(weeks):          # newest first: this week's run never starves
        tags.tag_week(week_id, cons, tags_doc, ai, on_call=lambda doc: write_json(derived / TAGS_FILE, doc))
        hashes = tags_doc["textHashes"]
        if any(hashes.get(k) != tags.text_hash(t) for k, t in tags.free_text_answers(week_id, cons)):
            untagged_weeks += 1
    write_json(derived / TAGS_FILE, tags_doc)
    if untagged_weeks:
        log(f"{untagged_weeks} week(s) still have untagged answers; they wait for the next run")

    groups = gate.build_groups(questions, decisions)
    return {"weeks": len(weeks), "questions": len(questions), "candidatePairs": len(pairs),
            "groups": len(groups), "decisions": len(decisions),
            "answersTagged": len(tags_doc["answers"]), "aiCalls": ai.calls, "aiAvailable": ai.available}


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("data_dir")
    p.add_argument("--model", default=DEFAULT_MODEL)
    p.add_argument("--max-calls", type=int, default=None, help="cap on AI calls this run")
    args = p.parse_args(argv)
    if not (Path(args.data_dir) / "weeks").is_dir():
        _stderr(f"no weeks/ folder under {args.data_dir}; nothing to enrich")
        return 0
    ai = claude.Claude(model=args.model, max_calls=args.max_calls, log=_stderr)
    try:
        summary = run(args.data_dir, ai)
    except Exception:  # noqa: BLE001 - a bug here must not take the weekly job down
        _stderr("failed:\n" + traceback.format_exc())
        return 1
    print(json.dumps(summary))
    return 0


if __name__ == "__main__":
    sys.exit(main())
