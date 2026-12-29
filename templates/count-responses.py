#!/usr/bin/env python3
"""
count-responses.py — print how many response rows a survey export has.

processor.js runs this before Claude, to stop on an export with headers only.
It counts with load_rows, so blank rows and test rows do not count, as on the
dashboard.

Usage: python3 count-responses.py <data.csv|data.xlsx>
"""
import importlib.util
import os
import sys

spec = importlib.util.spec_from_file_location(
    "bc", os.path.join(os.path.dirname(os.path.abspath(__file__)), "build-consolidated.py"))
bc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bc)


def main():
    if len(sys.argv) != 2:
        sys.stderr.write("usage: count-responses.py <data.csv|data.xlsx>\n")
        return 1
    print(len(bc.load_rows(sys.argv[1])))
    return 0


if __name__ == "__main__":
    sys.exit(main())
