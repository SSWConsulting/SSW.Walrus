#!/usr/bin/env python3
"""Refresh DATA_DIR/roster.json (office / role / job title by personKey) from public SSW.People data.

Usage:
    python3 templates/fetch-roster.py DATA_DIR

Reads the respondents from DATA_DIR/weeks/*/consolidated.json. If SSW.People cannot be read the
previous roster.json is left untouched and the command still exits 0 (the warehouse builds
without office/role lenses). Never writes an email address, billing rate or social link.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from warehouse.roster import fetch_roster  # noqa: E402


def main(argv):
    if len(argv) != 1 or argv[0] in ("-h", "--help"):
        sys.stderr.write(__doc__)
        return 2
    data_dir = Path(argv[0])
    if not (data_dir / "weeks").is_dir():
        sys.stderr.write(f"[fetch-roster] {data_dir}/weeks not found\n")
        return 1
    doc = fetch_roster(data_dir)
    print(f"roster: {len(doc.get('people') or {})} people, fetched {doc.get('fetchedAt')}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
