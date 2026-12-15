#!/usr/bin/env python3
"""Self-check for the YakShaver "Report a bug" widget hooks in the dashboard template: the context
metas render escaped, and the dashboard loads the widget only through the portal's /auth/me, so a
dashboard file never holds a widget key.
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


def context_metas_render_escaped():
    c = copy.deepcopy(chapters.FIXTURE)
    c["metadata"]["surveyName"] = 'AI "config" <b>&</b>'
    html = chapters.render(c)
    assert '<meta name="walrus-survey" content="AI &quot;config&quot; &lt;b&gt;&amp;&lt;/b&gt;" />' in html, "survey meta"
    assert '<meta name="walrus-date" content="23/10/2026" />' in html, "date meta"


def widget_loads_only_from_auth_me():
    html = chapters.render(copy.deepcopy(chapters.FIXTURE))
    assert "yak_pub_" not in html and "data-yak-key" not in html, "no key in the dashboard"
    assert "embed.js" not in html, "the dashboard never names the widget script itself"
    callback = html[html.index("fetch('/auth/me'"):]
    assert re.search(r"if \(me\.yakshaver\) \{\s+var y = document\.createElement\('script'\);\s+y\.src = '/yakshaver\.js';", callback)


def main():
    context_metas_render_escaped()
    widget_loads_only_from_auth_me()
    print("test_yakshaver_widget: OK")


if __name__ == "__main__":
    sys.exit(main())
