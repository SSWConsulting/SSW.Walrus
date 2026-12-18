"""What makes a dashboard draw fast and right on first paint.

Run: python3 templates/test_dashboard_load.py
"""

import importlib.util
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("bd", os.path.join(HERE, "build-dashboard.py"))
bd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bd)

with open(os.path.join(HERE, "survey-dashboard.html"), encoding="utf-8") as f:
    TEMPLATE = f.read()


def nav_icons_are_sized_before_alpine_runs():
    # Alpine starts last. Until then a button with only a :class binding has no class, the
    # .ds-navitem svg rule matches nothing, and each icon fills the sidebar.
    html = bd.render_chapter_nav(["topic", "team"], [("people", "People")])
    buttons = re.findall(r"<button[^>]*>\s*<svg[^>]*>", html)
    assert len(buttons) == 3, buttons
    for b in buttons:
        assert ' class="ds-navitem"' in b, b
        assert 'width="18" height="18"' in b, b
        # Alpine adds only the active state, so nothing is highlighted twice.
        assert ":class=\"{ 'ds-navitem--active': activeTab ===" in b, b


def scripts_are_pinned_and_chart_js_does_not_block_the_page():
    assert "cdn.tailwindcss.com" not in TEMPLATE, "the Play CDN is only the renderer's fallback"
    assert "@3.x.x" not in TEMPLATE and "npm/chart.js\"" not in TEMPLATE, "versions must be pinned"
    for tag in re.findall(r"<script[^>]+cdn\.jsdelivr\.net[^>]*>", TEMPLATE):
        assert re.search(r"@\d+\.\d+\.\d+/", tag), tag
        assert 'integrity="sha384-' in tag and 'crossorigin="anonymous"' in tag, tag
    head, body = TEMPLATE.split("</head>", 1)
    assert "chart.js@" not in head, "Chart.js in <head> holds the whole page back"
    assert body.index("chart.js@") < body.index("Chart.defaults"), "Chart.js must load before the chart setup"
    # Last in <head>, where the Play CDN put its CSS, so it wins the same ties with the template's <style>.
    assert head.rstrip().endswith("{{TAILWIND}}"), head[-200:]


def tailwind_is_compiled_from_the_renderer_source():
    if not shutil.which("node") or not os.path.isfile(bd.TAILWIND_CLI):
        print("  skip: Tailwind CLI not installed (npm install at the repo root)")
        return
    block = bd.tailwind_block()
    assert block.startswith("<style>") and block.endswith("</style>"), block[:80]
    assert "cdn.tailwindcss.com" not in block
    css = block[len("<style>"):-len("</style>")]
    assert "</" not in css
    # The SSW theme from tailwind.config.js, and classes that appear only in the renderer source.
    assert ".bg-ssw-red{" in css and ".rounded-ds-sm{" in css
    assert ".bg-ssw-red-50{" in css and ".border-amber-400{" in css
    assert bd.tailwind_block() == block, "a second render must give the same CSS"


def without_the_cli_it_falls_back_to_the_play_cdn():
    saved = bd.TAILWIND_CLI
    bd.TAILWIND_CLI = os.path.join(HERE, "no-such-dir", "cli.js")
    try:
        block = bd.tailwind_block()
    finally:
        bd.TAILWIND_CLI = saved
    assert block.startswith(bd.TAILWIND_PLAY_CDN), block[:120]
    # The config runs inside a function, so `module` never leaks to window, where Chart.js's
    # UMD wrapper would export to it instead of to window.Chart.
    assert "(function () { var module = {};" in block and "tailwind.config = module.exports; })();" in block
    assert "'ssw-red'" in block


def main():
    nav_icons_are_sized_before_alpine_runs()
    scripts_are_pinned_and_chart_js_does_not_block_the_page()
    tailwind_is_compiled_from_the_renderer_source()
    without_the_cli_it_falls_back_to_the_play_cdn()
    print("test_dashboard_load: OK")


if __name__ == "__main__":
    sys.exit(main())
