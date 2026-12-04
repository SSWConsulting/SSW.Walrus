#!/usr/bin/env python3
"""Build walrus.db from a local copy of the `data` container.

Usage:
    python3 templates/build-warehouse.py DATA_DIR [OUT_DB]

OUT_DB defaults to DATA_DIR/walrus.db. Prints a one-line JSON summary (row counts per table and
any week folders it skipped) on stdout; exits non-zero if the build fails, leaving any existing
OUT_DB untouched.
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from warehouse.build import build_warehouse  # noqa: E402


def main(argv):
    if not argv or argv[0] in ("-h", "--help") or len(argv) > 2:
        sys.stderr.write(__doc__)
        return 2
    data_dir = Path(argv[0])
    out_db = Path(argv[1]) if len(argv) > 1 else data_dir / "walrus.db"
    if not (data_dir / "weeks").is_dir():
        sys.stderr.write(f"[build-warehouse] {data_dir}/weeks not found\n")
        return 1
    try:
        summary = build_warehouse(data_dir, out_db)
    except Exception as e:  # noqa: BLE001 — report and fail; the old DB is left in place
        sys.stderr.write(f"[build-warehouse] build failed: {type(e).__name__}: {e}\n")
        return 1
    print(json.dumps(summary))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
