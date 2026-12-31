"""What makes a dashboard draw fast and right on first paint.

Run: python3 templates/test_dashboard_load.py
"""

import importlib.util
import io
import os
import re
import shutil
import sys
import tempfile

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


def mobile_chapter_row_is_styled_before_alpine_runs():
    # Below 1024px the row shows instead of the sidebar. With its look only in :class, the
    # chips were bare text until Alpine started, then gained borders and shifted.
    html = bd.render_chapter_tabs(["topic", "team"], [("people", "People")])
    buttons = re.findall(r"<button[^>]*>", html)
    assert len(buttons) == 4, buttons   # Info is always the last chip
    for b in buttons:
        static = re.search(r' class="([^"]*)"', b).group(1).split()
        assert {"bg-white", "border", "border-ssw-gray-200", "text-ssw-charcoal"} <= set(static), b
        assert ":class=\"{ '!bg-ssw-red !text-white !border-ssw-red': activeTab ===" in b, b


def scripts_are_pinned_and_chart_js_does_not_block_the_page():
    assert "cdn.tailwindcss.com" not in TEMPLATE, "the Play CDN is only the renderer's fallback"
    assert "@3.x.x" not in TEMPLATE and "npm/chart.js\"" not in TEMPLATE, "versions must be pinned"
    for tag in re.findall(r"<script[^>]+cdn\.jsdelivr\.net[^>]*>", TEMPLATE):
        assert re.search(r"@\d+\.\d+\.\d+/", tag), tag
        assert 'integrity="sha384-' in tag and 'crossorigin="anonymous"' in tag, tag
    head, body = TEMPLATE.split("</head>", 1)
    assert "chart.js@" not in head, "Chart.js in <head> holds the whole page back"
    # Deferred, so Alpine (also deferred) never waits for it: a blocking tag at the end of
    # <body> still holds back the end of parsing, and every chapter is x-cloak until Alpine runs.
    chart_tag = re.search(r"<script[^>]+chart\.js@[^>]*>", body).group(0)
    assert " defer " in chart_tag, chart_tag
    # DOMContentLoaded fires after every deferred script, so Chart exists by then.
    start = body.index("DOMContentLoaded', function () {")
    handler = body[start:body.index("});", start)]
    assert "{{CHART_SCRIPTS}}" in handler, "chart setup must wait for Chart.js"
    guard = re.search(r"if \(window\.Chart\) \{[^}]*Chart\.defaults[^}]*\}", handler)
    assert guard, handler
    # After the guard, not in it: the chart script must run with no Chart.js, to hide its card.
    assert "{{CHART_SCRIPTS}}" in handler[guard.end():], handler
    # With no Chart.js (CDN blocked, integrity check failed) the stance card hides itself
    # instead of showing a heading over an empty canvas.
    script = bd.render_chart_scripts({"sentimentOverview": {"emotionalBreakdown": {"enthusiasm": 60}}})
    assert "if (_radarEl && window.Chart && _radarData.some(" in script, script
    assert "} else if (_radarEl) {" in script, script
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
    # Never in the shared temp dir, where another user on the machine could plant the file.
    cache = bd._tailwind_cache_path()
    assert not os.path.abspath(cache).startswith(os.path.abspath(tempfile.gettempdir()) + os.sep), cache
    assert os.path.isfile(cache), cache


def an_old_cache_file_is_removed_when_the_css_changes():
    if not shutil.which("node") or not os.path.isfile(bd.TAILWIND_CLI):
        print("  skip: Tailwind CLI not installed (npm install at the repo root)")
        return
    cache = bd._tailwind_cache_path()
    os.makedirs(os.path.dirname(cache), exist_ok=True)
    stale = os.path.join(os.path.dirname(cache), "0000000000000000.css")
    with open(stale, "w", encoding="utf-8") as f:
        f.write(".old{}")
    if os.path.isfile(cache):
        os.remove(cache)
    assert bd.tailwind_block().startswith("<style>")
    assert not os.path.exists(stale), "an older renderer's CSS must not pile up"
    assert os.path.isfile(cache)


def an_old_cache_file_another_render_removed_is_not_an_error():
    if not shutil.which("node") or not os.path.isfile(bd.TAILWIND_CLI):
        print("  skip: Tailwind CLI not installed (npm install at the repo root)")
        return
    cache = bd._tailwind_cache_path()
    folder = os.path.dirname(cache)
    os.makedirs(folder, exist_ok=True)
    gone, kept = os.path.join(folder, "0000000000000001.css"), os.path.join(folder, "0000000000000002.css")
    for p in (gone, kept):
        with open(p, "w", encoding="utf-8") as f:
            f.write(".old{}")
    if os.path.isfile(cache):
        os.remove(cache)
    saved_remove, saved_stderr = bd.os.remove, bd.sys.stderr

    def racing_remove(path):
        if path == gone:  # a parallel render got there first
            saved_remove(path)
            raise FileNotFoundError(path)
        saved_remove(path)
    bd.os.remove = racing_remove
    bd.sys.stderr = io.StringIO()
    try:
        bd.tailwind_block()
        log = bd.sys.stderr.getvalue()
    finally:
        bd.os.remove, bd.sys.stderr = saved_remove, saved_stderr
    assert "not cached" not in log, log
    assert not os.path.exists(kept), "the other old files must still be removed"
    assert os.path.isfile(cache)


def a_cache_that_cannot_be_written_still_gives_the_css():
    if not shutil.which("node") or not os.path.isfile(bd.TAILWIND_CLI):
        print("  skip: Tailwind CLI not installed (npm install at the repo root)")
        return
    cache = bd._tailwind_cache_path()
    if os.path.isfile(cache):
        os.remove(cache)
    saved = bd.os.replace

    def refuse(*_):
        raise PermissionError("read-only")
    bd.os.replace = refuse
    try:
        block = bd.tailwind_block()
    finally:
        bd.os.replace = saved
    assert block.startswith("<style>"), block[:120]
    leftovers = [n for n in os.listdir(os.path.dirname(cache)) if n.startswith(os.path.basename(cache) + ".")]
    assert not leftovers, leftovers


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
    mobile_chapter_row_is_styled_before_alpine_runs()
    scripts_are_pinned_and_chart_js_does_not_block_the_page()
    tailwind_is_compiled_from_the_renderer_source()
    an_old_cache_file_is_removed_when_the_css_changes()
    an_old_cache_file_another_render_removed_is_not_an_error()
    a_cache_that_cannot_be_written_still_gives_the_css()
    without_the_cli_it_falls_back_to_the_play_cdn()
    print("test_dashboard_load: OK")


if __name__ == "__main__":
    sys.exit(main())
