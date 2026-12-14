#!/usr/bin/env python3
"""
blocker-contacts.py — print {name: email} for every named blocker, as JSON.

The blocker emails go to the person doing the blocking. consolidated.json holds
no addresses (they never reach a dashboard), so this reads them back from the
raw survey file. Output goes to stdout only; the processor passes it straight
to the Logic App and never writes it to disk.

A name maps to an address only when every row with that name carries the same
one. Two people with one name, or a row without an address, map to nothing, and
the processor sends that block to the Bench Masters instead.

Usage: python3 blocker-contacts.py <data.csv|data.xlsx> <consolidated.json>
"""
import importlib.util
import json
import os
import sys

spec = importlib.util.spec_from_file_location(
    "bc", os.path.join(os.path.dirname(os.path.abspath(__file__)), "build-consolidated.py"))
bc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bc)


def contacts(rows, blockers):
    wanted = {n for p in (blockers or {}).get("people") or [] for n in p.get("blockedByNames") or []}
    if not wanted or not rows:
        return {}
    headers = bc._header_union(rows)
    name_col, email_col = bc._find_name_col(headers), bc._find_email_col(headers)
    if not name_col or not email_col:
        return {}
    seen = {}
    for r in rows:
        name = (r.get(name_col) or "").strip()
        if name in wanted:
            seen.setdefault(name, set()).add((r.get(email_col) or "").strip().lower())
    return {n: next(iter(a)) for n, a in seen.items() if len(a) == 1 and "@" in next(iter(a))}


def main():
    if len(sys.argv) != 3:
        sys.stderr.write("usage: blocker-contacts.py <data.csv|data.xlsx> <consolidated.json>\n")
        return 1
    rows, _ = bc.load_survey_rows(sys.argv[1])
    with open(sys.argv[2], encoding="utf-8") as f:
        blockers = json.load(f).get("blockers")
    json.dump(contacts(rows, blockers), sys.stdout)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
