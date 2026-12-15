#!/usr/bin/env python3
"""Self-check for the YakShaver "Report a bug" widget hook in the dashboard template: the dashboard
loads the widget only through the portal's /auth/me, so a dashboard file never holds a widget key.
Run: python3 templates/test_yakshaver_widget.py
"""
import copy
import importlib.util
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("chapters", os.path.join(HERE, "test_dashboard_chapters.py"))
chapters = importlib.util.module_from_spec(spec)
spec.loader.exec_module(chapters)


def widget_loads_only_from_auth_me():
    html = chapters.render(copy.deepcopy(chapters.FIXTURE))
    assert "yak_pub_" not in html and "data-yak-key" not in html, "no key in the dashboard"
    assert "embed.js" not in html, "the dashboard never names the widget script itself"
    callback = html[html.index("fetch('/auth/me'"):]
    assert re.search(r"if \(me\.yakshaver\) \{\s+var y = document\.createElement\('script'\);\s+y\.src = '/yakshaver\.js';", callback)


def main():
    widget_loads_only_from_auth_me()
    print("test_yakshaver_widget: OK")


if __name__ == "__main__":
    sys.exit(main())
