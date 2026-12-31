#!/usr/bin/env python3
"""
build-dashboard.py — deterministic dashboard renderer for Chewing the Fat surveys.

Renders the chapter dashboard (an "episode": The topic → Where the team is at →
In their own words → Hot takes → What's next, then People) from
consolidated.json + the template, the
same way generate-slides.py renders the PPTX. Replaces having the LLM generate
~hundreds of Alpine.js cards as output tokens (which does not scale — a
79-respondent People tab alone is thousands of lines of HTML).

Usage:
  python3 build-dashboard.py <consolidated.json> <template.html> <out/index.html>

The card markup matches the patterns documented inline in the template
(Alpine.js x-data cards, baked search indexes, score bars, severity badges).
"""

import base64
import copy
import datetime
import hashlib
import html
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
TAILWIND_CLI = os.path.join(HERE, "..", "node_modules", "tailwindcss", "lib", "cli.js")
TAILWIND_CONFIG = os.path.join(HERE, "tailwind.config.js")
# The compiled CSS is cached beside the CLI, never in the shared temp dir, where another user
# on the machine could plant a file under the same predictable name.
TAILWIND_CACHE_DIR = os.path.join(HERE, "..", "node_modules", ".cache", "walrus-tailwind")
# Every class on a dashboard is written in one of these files, so scanning them gives
# the same CSS for every week: it is compiled once and cached, not once per dashboard.
# Survey text is never scanned, so an answer can never add a rule to the page.
TAILWIND_SOURCES = [
    os.path.join(HERE, "survey-dashboard.html"),
    os.path.abspath(__file__),
    os.path.join(HERE, "assets", "walrus-history.js"),
]
TAILWIND_INPUT = "@tailwind base;\n@tailwind components;\n@tailwind utilities;\n"
# Only when the Tailwind CLI is missing (npm install not run): the browser builds the CSS.
TAILWIND_PLAY_CDN = '<script src="https://cdn.tailwindcss.com"></script>'


def _tailwind_cache_path():
    """A cache file named by everything the CSS depends on."""
    h = hashlib.sha256()
    for p in [TAILWIND_CONFIG, os.path.join(os.path.dirname(TAILWIND_CLI), "..", "package.json")] + TAILWIND_SOURCES:
        with open(p, "rb") as f:
            h.update(f.read())
    return os.path.join(TAILWIND_CACHE_DIR, f"{h.hexdigest()[:16]}.css")


def compile_tailwind():
    """The dashboard's Tailwind CSS, minified, or None when the CLI or node is missing."""
    node = shutil.which("node")
    if not node or not os.path.isfile(TAILWIND_CLI):
        return None
    try:
        cache = _tailwind_cache_path()
        if os.path.isfile(cache):
            with open(cache, encoding="utf-8") as f:
                return f.read()
        with tempfile.TemporaryDirectory() as work:
            src, out = os.path.join(work, "in.css"), os.path.join(work, "out.css")
            with open(src, "w", encoding="utf-8") as f:
                f.write(TAILWIND_INPUT)
            subprocess.run(
                [node, TAILWIND_CLI, "-c", TAILWIND_CONFIG, "-i", src, "-o", out, "--minify",
                 "--content", ",".join(TAILWIND_SOURCES)],
                check=True, capture_output=True, timeout=120,
            )
            with open(out, encoding="utf-8") as f:
                css = f.read()
        # Written whole and then renamed, so a parallel render never reads half a file.
        # A cache that can't be written costs the next render a compile, nothing more.
        tmp = f"{cache}.{os.getpid()}"
        try:
            os.makedirs(TAILWIND_CACHE_DIR, exist_ok=True)
            with open(tmp, "w", encoding="utf-8") as f:
                f.write(css)
            os.replace(tmp, cache)
            # One file per renderer version: an older version's CSS is never read again.
            for name in os.listdir(TAILWIND_CACHE_DIR):
                path = os.path.join(TAILWIND_CACHE_DIR, name)
                if name.endswith(".css") and path != cache:
                    try:
                        os.remove(path)
                    except FileNotFoundError:
                        pass  # another render removed it first
        except OSError as err:
            sys.stderr.write(f"[build-dashboard] Tailwind CSS not cached: {err}\n")
            if os.path.exists(tmp):
                os.remove(tmp)
        return css
    except (OSError, subprocess.SubprocessError) as err:
        detail = getattr(err, "stderr", b"") or b""
        sys.stderr.write(f"[build-dashboard] Tailwind compile failed: {err} {detail.decode(errors='replace')[:500]}\n")
        return None


def tailwind_block():
    """The page's Tailwind: a <style> of compiled CSS, or the Play CDN when it can't be compiled."""
    css = compile_tailwind()
    if css is not None:
        # "</" could end the <style> early.
        return "<style>" + css.replace("</", "<\\/") + "</style>"
    sys.stderr.write(
        "[build-dashboard] WARNING: Tailwind CLI not found (run `npm install` at the repo root) — "
        "falling back to the Play CDN, which builds the CSS in the browser and loads slowly.\n"
    )
    with open(TAILWIND_CONFIG, encoding="utf-8") as f:
        config = f.read()
    # In a function, so `module` never becomes a global: Chart.js's UMD wrapper would see it and
    # export itself to it instead of to window.Chart.
    return (TAILWIND_PLAY_CDN + "<script>(function () { var module = {};\n" + config
            + "\ntailwind.config = module.exports; })();</script>")


def inline_svg(name):
    """A logo from templates/assets as inline <svg> markup, so CSS can animate its parts."""
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "assets", name)
    try:
        with open(p, encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def history_script():
    """templates/assets/walrus-history.js, inlined so the dashboard stays one
    self-contained file. "</" is split so the source can never close the
    <script> tag it sits in."""
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "assets", "walrus-history.js")
    try:
        with open(p, encoding="utf-8") as f:
            return f.read().strip().replace("</", "<\\/")
    except OSError:
        return ""


def logo_data_uri(name="ssw-logo.png"):
    """Inline a logo from templates/assets as a base64 data URI (self-contained HTML)."""
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "assets", name)
    mime = "image/svg+xml" if name.endswith(".svg") else "image/png"
    try:
        with open(p, "rb") as f:
            return f"data:{mime};base64," + base64.b64encode(f.read()).decode("ascii")
    except OSError:
        return ""


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------

def esc(s):
    return html.escape(str(s if s is not None else ""))


def sidx(*parts):
    """Baked, attribute-safe lowercase search index (quotes stripped)."""
    text = " ".join(str(p) for p in parts if p)
    text = re.sub(r"[^a-z0-9 ]+", " ", text.lower())
    text = re.sub(r"\s+", " ", text).strip()
    return text[:500]


# "No", "No, but…", "No – I didn't…", "No I haven't" — not "No idea", "None" or "Not yet".
# An option can keep its form number ("1. No"); the cross goes after it.
_NO_RE = re.compile(r"^(\s*\d+\.\s*)?(?=no(?:\s*$|[.,;:!(]|\s*[–—]|\s+[-(]|\s+(?:i|we|but|and|not)\b))", re.I)


def mark_no(text, whole=False):
    """A choice answer that is a No, with a cross in front so it stands out from
    the Yeses. Display only: the stored answer never changes. `whole` is for
    written answers, which stay verbatim unless the whole answer is "No"."""
    text = "" if text is None else str(text)
    if whole and text.strip().rstrip(".!").lower() != "no":
        return text
    return _NO_RE.sub(lambda m: (m.group(1) or "") + "❌ ", text, count=1)


def score_class(pct):
    if pct >= 80:
        return "score-high"
    if pct >= 60:
        return "score-medium"
    return "score-low"


def initials(name):
    parts = [p for p in re.split(r"\s+", str(name).strip()) if p]
    if not parts:
        return "?"
    if len(parts) == 1:
        return parts[0][:2].upper()
    return (parts[0][0] + parts[-1][0]).upper()


def avatar_html(name, photo_url, px=36, link=True):
    """Round SSW-profile-photo avatar with an initials fallback.

    When photo_url is set, render an <img> tagged .js-avatar; the template's
    onerror handler swaps it for the initials placeholder if the photo 404s
    (non-SSW or unresolved names arrive with photo_url=None and skip the <img>
    entirely, so we never point at the wrong person). Mirrors SSW.Tiger.
    """
    ini = esc(initials(name))
    box = f'width:{px}px;height:{px}px'
    # data-person lets walrus-history.js link the face to the portal person
    # page; link=False when the face already sits inside a button.
    person = f' data-person="{esc(name)}"' if name and link else ""
    if photo_url:
        return (
            f'<div class="avatar"{person} style="{box}">'
            f'<img class="avatar-img js-avatar" data-initials="{ini}" loading="lazy" '
            f'src="{esc(photo_url)}" alt="{esc(name)}"></div>'
        )
    return f'<div class="avatar avatar-fallback"{person} style="{box}">{ini}</div>'


def person_name(name, cls=""):
    """A respondent's name, marked so walrus-history.js can link it to their
    portal person page. Plain text wherever that script finds no history."""
    if not name:
        return ""
    klass = f' class="{cls}"' if cls else ""
    return f'<span{klass} data-person="{esc(name)}">{esc(name)}</span>'


def history_slots(qs, slotted=None):
    """One hidden "Last time we asked" slot per question; walrus-history.js
    fills and shows it only when the portal's /api/history answers. `slotted`
    (a set shared across one render) keeps a question to one slot per page
    when two beats cover it. data-qnum tags the slot with this week's Qn."""
    out = []
    for q in qs:
        qid = q.get("id")
        if not qid or (slotted is not None and qid in slotted):
            continue
        if slotted is not None:
            slotted.add(qid)
        out.append(f'<div class="walrus-history" data-qid="{esc(qid)}" '
                   f'data-qnum="{esc(q.get("number") or "")}" hidden></div>')
    return "".join(out)


def respondent_attr(name):
    """Marks a row or card as one person's, so walrus-history.js can sort it last
    and hide it once the portal says they have left SSW."""
    return f' data-respondent="{esc(name)}"' if name else ""


def alumni_box():
    """The "Hide alumni" box. Shown only when the portal names alumni in this report;
    every box on the page is the same switch."""
    return ('<label class="alumni-box no-print" x-show="alumni.length" x-cloak '
            'title="People who have left SSW. Charts, counts and percentages still include them.">'
            '<input type="checkbox" x-model="hideAlumni"> '
            '<span x-text="`Hide alumni (${alumni.length})`">Hide alumni</span></label>')


def paginated_responses(items, render_item, noun="responses"):
    """A response list: first 20 visible, the rest behind a Show-all (Alpine showAll).
    One flat list, cut by CSS, so alumni can move to its real end."""
    rows = "".join(render_item(it) for it in items)
    if len(items) <= 20:
        return f'<div class="response-list">{rows}</div>'
    return (
        f'<div class="response-list" :class="{{ \'response-list--head\': !showAll }}">{rows}</div>'
        f'<button class="show-more-btn" x-show="!showAll" @click="showAll = true">Show all {len(items)} {noun}</button>'
    )


# ---------------------------------------------------------------------------
# shared sections (focus, standouts, recap, hard truths)
# ---------------------------------------------------------------------------

def render_focus_summary(focus):
    if not focus:
        return ""
    summary = focus.get("summary") if isinstance(focus, dict) else str(focus)
    if not summary:
        return ""
    return (
        '<section class="bg-amber-50 border-l-4 border-amber-400 rounded-r-xl p-6 mb-6">'
        '<h2 class="text-lg text-ssw-charcoal mb-2 font-bold">Focus Area</h2>'
        f'<p class="text-ssw-charcoal">{esc(summary)}</p>'
        '</section>'
    )


def render_standouts(standouts, photos=None):
    if not standouts:
        return ""
    photos = photos or {}
    cards = []
    for s in standouts:
        name = s.get("name") or s.get("respondent") or "Anonymous"
        why = s.get("whyStandout") or "Notable"
        resp = s.get("response") or s.get("text") or ""
        cards.append(
            '<div class="standout-card mb-4">'
            '<div class="flex items-center gap-3 mb-2 flex-wrap">'
            f'{avatar_html(name, photos.get(name), 32)}'
            f'{person_name(name, "font-semibold text-ssw-charcoal")}'
            f'{qtag(s.get("qnum"))}</div>'
            f'<p class="text-sm text-ssw-red-700 mb-2">{esc(why)}</p>'
            f'<blockquote class="quote-block text-lg">&ldquo;{esc(resp)}&rdquo;</blockquote>'
            '</div>'
        )
    return (
        '<section class="bg-white rounded-xl shadow-sm ssw-card p-6 mb-6">'
        '<h2 class="text-lg text-ssw-charcoal mb-4">Standout answers</h2>'
        + "".join(cards) + '</section>'
    )


def render_recap_video(out_html_path, video_name="walkthrough.mp4"):
    """Embed a recap player on Overview iff the walkthrough was rendered next to index.html."""
    d = os.path.dirname(os.path.abspath(out_html_path))
    if not os.path.exists(os.path.join(d, video_name)):
        return ""
    poster = video_name.rsplit(".", 1)[0] + "-poster.jpg"
    poster_attr = f' poster="{poster}"' if os.path.exists(os.path.join(d, poster)) else ""
    return (
        '<section class="bg-white rounded-xl shadow-sm ssw-card p-4 mb-6">'
        '<h2 class="text-lg text-ssw-charcoal mb-3 flex items-center">'
        '<span class="w-3 h-3 bg-ssw-red rounded-full mr-2"></span>This week\'s recap</h2>'
        f'<video controls preload="none"{poster_attr} class="w-full rounded-lg" style="max-height:540px;background:#1a1a1a">'
        f'<source src="{video_name}" type="video/mp4">'
        f'Your browser can\'t play this video — <a href="{video_name}" class="text-ssw-red underline">download the recap</a>.'
        '</video>'
        '<p class="text-xs text-ssw-gray-400 mt-2">A ~3-minute narrated recap of this week\'s responses.</p>'
        '</section>'
    )


def render_hard_truths(truths):
    # No hard truths -> no section. A box announcing it has nothing to say is
    # worse than absence, and forcing the section invites manufactured drama.
    if not truths:
        return ""
    items = "".join(
        '<div class="flex items-start">'
        f'<p class="text-ssw-charcoal">{esc(t)}</p></div>'
        for t in truths
    )
    return (
        '<section class="mb-6 bg-ssw-red-50 border-l-4 border-ssw-red rounded-r-ds p-6">'
        '<h2 class="text-lg text-ssw-red-700 mb-4 flex items-center font-bold">Hard Truths</h2>'
        f'<div class="space-y-2 text-ssw-charcoal">{items}</div>'
        '</section>'
    )


# ---------------------------------------------------------------------------
# question cards — the "See all answers" detail inside chapters 2 and 3
# ---------------------------------------------------------------------------

def _card_title(q):
    if q.get("number"):
        return f'<span class="qtag mr-2">{esc(q["number"])}</span>{esc(q.get("text", ""))}'
    return f'Q: {esc(q.get("text", ""))}'


def _rating_response_item(r):
    return (
        f'<div class="response-item flex items-center justify-between gap-3"{respondent_attr(r.get("respondent"))}>'
        f'{person_name(r.get("respondent"), "respondent-name text-ssw-charcoal") or "<span></span>"}'
        f'<span class="font-bold text-ssw-charcoal">{esc(r.get("value"))}</span></div>'
    )


def _text_response_item(r):
    # choice answers arrive as `value`, written ones as `text`
    answer = mark_no(r["text"], whole=True) if r.get("text") else mark_no(r.get("value"))
    return (
        f'<div class="response-item"{respondent_attr(r.get("respondent"))}>'
        f'<p class="respondent-name font-semibold text-ssw-charcoal text-xs mb-0.5">{person_name(r.get("respondent"))}</p>'
        f'<p class="text-ssw-gray-600">{esc(answer)}</p></div>'
    )


def render_distribution_minichart(distribution, ordered_keys=None):
    if not distribution:
        return ""
    keys = ordered_keys or list(distribution.keys())
    counts = [distribution.get(k, 0) or 0 for k in keys]
    mx = max(counts) if counts else 0
    if mx <= 0:
        return ""
    segs = []
    for k, c in zip(keys, counts):
        h = max(8, int(c / mx * 100))
        segs.append(
            f'<div class="distribution-bar-segment" style="height:{h}%" title="{esc(k)}: {c}"></div>'
        )
    return f'<div class="distribution-bar mb-3">{"".join(segs)}</div>'


def render_rating_card(q):
    text = q.get("text", "")
    mean = q.get("mean")
    scale = q.get("scaleMax") or 5
    pct = (float(mean) / scale * 100) if mean else 0
    cls = score_class(pct)
    flags = q.get("flags") or []
    flag_html = "".join(
        f'<span class="flag-badge">{esc(f if isinstance(f, str) else f.get("text", f))}</span>'
        for f in flags
    )
    responses = q.get("individualResponses") or []
    skip = q.get("skipRate", 0)
    rc = q.get("responseCount", len(responses))
    keys = [str(i) for i in range(1, int(scale) + 1)]
    idx = sidx(text, q.get("insight"), *[str(f) for f in flags])

    body = (
        '<template x-if="open"><div class="question-card-body p-4">'
        + (f'<p class="text-sm text-ssw-gray-600 mb-3">{esc(q.get("insight") or q.get("commentary"))}</p>'
           if (q.get("insight") or q.get("commentary")) else "")
        + render_distribution_minichart(q.get("distribution"), keys)
        + '<div class="flex flex-wrap gap-4 text-xs text-ssw-gray-500 mb-3">'
        + f'<span>Skip rate: {esc(skip)}%</span>'
        + f'<span>Responses: {esc(rc)}</span>'
        + (f'<span>Benchmark: {esc(q.get("benchmark"))}</span>' if q.get("benchmark") else "")
        + '</div>'
        + '<h4 class="text-sm font-semibold text-ssw-charcoal mt-4 mb-2">Individual Responses</h4>'
        + paginated_responses(responses, _rating_response_item)
        + '</div></template>'
    )

    return (
        f'<div x-data="{{ open: false, showAll: false }}" '
        '@expand-all.window="open = true" @collapse-all.window="open = false" '
        f'x-show="!searchQuery || \'{idx}\'.includes(searchQuery.toLowerCase())" '
        'class="bg-white rounded-lg border border-ssw-gray-200 overflow-hidden">'
        '<div class="question-card-header p-4 flex items-center justify-between" @click="open = !open">'
        '<div class="flex-1">'
        f'<p class="font-semibold text-ssw-charcoal text-sm">{_card_title(q)}</p>'
        '<div class="flex items-center gap-3 mt-2 flex-wrap">'
        f'<div class="score-bar flex-1 max-w-xs"><div class="score-bar-fill {cls}" style="width: {pct:.0f}%"></div></div>'
        f'<span class="text-sm font-bold text-ssw-charcoal">{esc(mean)}/{esc(scale)}</span>'
        f'{flag_html}</div></div>'
        '<span class="chevron-icon ml-3 text-ssw-gray-400" :class="open && \'open\'">▼</span>'
        '</div>' + body + '</div>'
    )


def render_choice_card(q):
    text = q.get("text", "")
    kind = q.get("kind", "single-select")
    dist = q.get("distribution") or {}
    responses = q.get("individualResponses") or []
    rc = q.get("responseCount", len(responses))
    items = sorted(dist.items(), key=lambda kv: kv[1], reverse=True)
    top = items[0][0] if items else "—"
    mx = items[0][1] if items else 0
    idx = sidx(text, kind, q.get("insight"), *[k for k, _ in items])

    # same base as the beat chart: N/A answers are counted but left out of the %
    na_opts = set(q.get("naOptions") or [])
    has_base = q.get("percentages") is not None
    base = q.get("base") or 0 if has_base else rc
    bars = []
    for opt, cnt in items:
        w = int(cnt / mx * 100) if mx else 0
        if has_base and opt in na_opts:
            share = "left out"
        elif has_base:
            share = f"{int(round(100 * cnt / base)) if base else 0}%"
        else:
            share = f"{int(cnt / rc * 100) if rc else 0}%"
        bars.append(
            '<div class="mb-2">'
            '<div class="flex items-center justify-between text-xs text-ssw-charcoal mb-0.5">'
            f'<span>{esc(mark_no(opt))}</span><span class="font-semibold">{cnt} ({share})</span></div>'
            f'<div class="score-bar"><div class="score-bar-fill score-medium" style="width: {w}%"></div></div>'
            '</div>'
        )
    na = sum(dist.get(o, 0) for o in na_opts)
    if has_base:
        foot = f"Share of {base} {q.get('baseLabel') or 'who answered'}" + (f" ({na} N/A left out)" if na else "")
    else:
        foot = f"Share of all {rc} who answered"
    bars.append(f'<p class="text-xs text-ssw-gray-500 mt-2">{esc(foot)}</p>')

    body = (
        '<template x-if="open"><div class="question-card-body p-4">'
        + (f'<p class="text-sm text-ssw-gray-600 mb-3">{esc(q.get("insight"))}</p>' if q.get("insight") else "")
        + '<h4 class="text-sm font-semibold text-ssw-charcoal mb-2">Option tally</h4>'
        + "".join(bars)
        + '<h4 class="text-sm font-semibold text-ssw-charcoal mt-4 mb-2">Individual Responses</h4>'
        + paginated_responses(responses, _text_response_item)
        + '</div></template>'
    )

    return (
        f'<div x-data="{{ open: false, showAll: false }}" '
        '@expand-all.window="open = true" @collapse-all.window="open = false" '
        f'x-show="!searchQuery || \'{idx}\'.includes(searchQuery.toLowerCase())" '
        'class="bg-white rounded-lg border border-ssw-gray-200 overflow-hidden">'
        '<div class="question-card-header p-4 flex items-center justify-between" @click="open = !open">'
        '<div class="flex-1">'
        f'<p class="font-semibold text-ssw-charcoal text-sm">{_card_title(q)}</p>'
        '<div class="flex items-center gap-3 mt-2 flex-wrap">'
        f'<span class="flag-badge">{esc(kind)}</span>'
        f'<span class="text-xs text-ssw-gray-500">Top: {esc(mark_no(top))} • {len(items)} options</span>'
        '</div></div>'
        '<span class="chevron-icon ml-3 text-ssw-gray-400" :class="open && \'open\'">▼</span>'
        '</div>' + body + '</div>'
    )


def render_freetext_card(q):
    """Free-text card: lead with the AI-curated insightful/opinionated picks;
    keep every raw response behind a 'Show all' toggle."""
    text = q.get("text", "")
    responses = q.get("responses") or q.get("individualResponses") or []
    curated = q.get("curated") or []
    rc = q.get("responseCount", len(responses))
    idx = sidx(text, "free text", *[r.get("respondent", "") for r in responses[:10]])

    if curated:
        curated_html = (
            '<p class="text-xs font-semibold uppercase tracking-wide text-ssw-gray-500 mb-2">'
            'Most insightful responses</p>'
            '<div class="response-list">' + "".join(_text_response_item(r) for r in curated) + '</div>'
        )
        show_all = (
            f'<button class="show-more-btn" @click="showAll = !showAll" '
            f'x-text="showAll ? \'Hide all responses\' : \'Show all {len(responses)} responses\'"></button>'
            '<div x-show="showAll" x-cloak class="response-list mt-2">'
            + "".join(_text_response_item(r) for r in responses) + '</div>'
        )
        inner = curated_html + show_all
    else:
        # nothing substantive to curate — just show them all
        inner = paginated_responses(responses, _text_response_item)

    body = '<template x-if="open"><div class="question-card-body p-4">' + inner + '</div></template>'

    badge = (f'<span class="text-xs text-ssw-gray-500">{len(curated)} picks · {esc(rc)} responses</span>'
             if curated else f'<span class="text-xs text-ssw-gray-500">{esc(rc)} responses</span>')
    return (
        f'<div x-data="{{ open: false, showAll: false }}" '
        '@expand-all.window="open = true" @collapse-all.window="open = false" '
        f'x-show="!searchQuery || \'{idx}\'.includes(searchQuery.toLowerCase())" '
        'class="bg-white rounded-lg border border-ssw-gray-200 overflow-hidden">'
        '<div class="question-card-header p-4 flex items-center justify-between" @click="open = !open">'
        '<div class="flex-1">'
        f'<p class="font-semibold text-ssw-charcoal text-sm">{_card_title(q)}</p>'
        '<div class="flex items-center gap-3 mt-2">'
        '<span class="flag-badge">Free Text</span>'
        f'{badge}'
        '</div></div>'
        '<span class="chevron-icon ml-3 text-ssw-gray-400" :class="open && \'open\'">▼</span>'
        '</div>' + body + '</div>'
    )


# ---------------------------------------------------------------------------
# themes + stance helpers
# ---------------------------------------------------------------------------

def _sentiment_class(s):
    s = (s or "").lower()
    if "pos" in s:
        return "theme-positive"
    if "neg" in s:
        return "theme-negative"
    if "mix" in s:
        return "theme-mixed"
    return "theme-neutral"


def render_sentiment_overview(so):
    if not so or not (so.get("spectrumLabel") or so.get("dominantStance") or so.get("keyInsight")):
        return ""
    label = so.get("spectrumLabel") or so.get("dominantStance") or "—"
    insight = so.get("keyInsight") or ""
    dom = so.get("dominantStance") or ""
    sec = so.get("secondaryStance") or ""
    chips = []
    if dom:
        chips.append(f'<span>Dominant: <strong>{esc(dom)}</strong></span>')
    if sec:
        chips.append(f'<span>Secondary: <strong>{esc(sec)}</strong></span>')
    if so.get("spectrumScore") is not None:
        chips.append(f'<span>Stance score: <strong>{esc(so.get("spectrumScore"))}</strong></span>')
    return (
        f'<p class="text-2xl font-bold">{esc(label)}</p>'
        + (f'<p class="text-ssw-gray-300 mt-2">{esc(insight)}</p>' if insight else "")
        + ('<div class="flex flex-wrap gap-6 mt-3 text-sm text-ssw-gray-300">' + "".join(chips) + '</div>'
           if chips else "")
    )


# ---------------------------------------------------------------------------
# People tab
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Raw answers — every question, every person, nothing curated. The All
# questions tab and the People tab both read this one matrix, built straight
# from the code-extracted arrays in consolidated.json (never agent text).
# ---------------------------------------------------------------------------

def _answered(v):
    if v is None:
        return False
    if isinstance(v, (list, tuple)):
        return any(_answered(x) for x in v)
    return str(v).strip() != ""


def _choice_parts(v):
    """A multi-select answer arrives as "A; B; C" (or a list)."""
    if isinstance(v, (list, tuple)):
        return [str(x).strip() for x in v if str(x).strip()]
    return [p.strip() for p in str(v).split(";") if p.strip()]


def _fmt_rating(v):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return str(v)
    return f"{f:g}"


def person_key(name):
    """Attribute- and JS-string-safe key for a person card ('alice-smith')."""
    return re.sub(r"[^a-z0-9]+", "-", str(name).lower()).strip("-") or "anon"


def question_key(number):
    return re.sub(r"[^A-Za-z0-9]+", "", str(number)) or "Q"


def answer_matrix(c):
    """Every topic question in form order, each with every respondent's raw
    answer: {"questions": [{number, type, text, summary, answers{name: value},
    stats (its questionBreakdown entry, None for free text)}],
    "names": [...]} — names from People plus anyone who answered."""
    ctx = c.get("context") or {}
    catalogue = ctx.get("questions") or _catalogue_from_legacy(c)
    by_num, kinds, stats = {}, {}, {}
    structured, written = c.get("questionBreakdown") or [], c.get("freeTextQuestions") or []
    nums = _legacy_numbers(structured + written) if not ctx.get("questions") else \
        [q.get("number") for q in structured + written]
    for num, q in zip(nums, structured):
        by_num[num] = [(r.get("respondent"), r.get("value")) for r in q.get("individualResponses") or []]
        kinds[num] = q.get("kind")
        stats[num] = q
    for num, q in zip(nums[len(structured):], written):
        by_num[num] = [(r.get("respondent"), r.get("text")) for r in q.get("responses") or []]
        kinds[num] = "free-text"

    questions = []
    for q in catalogue:
        num = q.get("number")
        answers = {}
        for name, v in by_num.get(num, []):
            if name and _answered(v):
                answers[name] = v
        questions.append({"number": num, "type": q.get("type") or kinds.get(num) or "single-select",
                          "text": q.get("text") or "", "summary": q.get("summary") or "",
                          "truncated": bool(q.get("truncated")), "answers": answers,
                          "stats": stats.get(num)})

    names = [p.get("name") for p in (c.get("people") or {}).get("respondents") or [] if p.get("name")]
    seen = set(names)
    for q in questions:
        for n in q["answers"]:
            if n not in seen:
                seen.add(n)
                names.append(n)
    return {"questions": questions, "names": sorted(names, key=lambda n: str(n).casefold())}


def _plain(text):
    """Text compared without invisible characters (Forms puts word joiners in
    "AGENTS.md") or spacing differences."""
    return re.sub(r"\s+", " ", re.sub(r"[​-‍⁠﻿]", "", str(text or ""))).strip()


def _question_label(q):
    """The plain-words summary when the skill wrote one, else the form header."""
    return q.get("summary") or q.get("text") or ""


def _raw_answer_html(q, v):
    """One raw answer, rendered by question type. Free text keeps its line breaks."""
    t = q.get("type")
    if t == "rating":
        try:
            pct = max(0.0, min(100.0, float(v) / 5 * 100))
        except (TypeError, ValueError):
            pct = 0
        return ('<div class="flex items-center gap-2">'
                f'<div class="score-bar" style="width:100px"><div class="score-bar-fill {score_class(pct)}" style="width:{pct:.0f}%"></div></div>'
                f'<span class="text-sm font-semibold text-ssw-charcoal">{esc(_fmt_rating(v))}/5</span></div>')
    if t == "multi-select":
        return ('<div class="flex flex-wrap gap-1.5">'
                + "".join(f'<span class="opt-chip">{esc(mark_no(p))}</span>' for p in _choice_parts(v)) + '</div>')
    if t == "free-text":
        return f'<p class="raw-text">{esc(mark_no(v, whole=True))}</p>'
    return f'<p class="text-sm text-ssw-charcoal">{esc(mark_no(v))}</p>'


def _raw_index(*parts):
    """Like sidx, but the whole answer: a long free-text answer stays searchable
    to its last word. matches() in the template folds the query the same way."""
    text = re.sub(r"[^a-z0-9 ]+", " ", " ".join(str(p) for p in parts if p).lower())
    return re.sub(r"\s+", " ", text).strip()


def _answer_search_text(q, v):
    if q.get("type") == "multi-select":
        v = " ".join(_choice_parts(v))
    return str(v)


# Slices in form order; "Other (write-in)" is always the grey. Checked for colour
# blindness, and every slice is also named with its count in the legend.
_PIE_COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac"]
_PIE_OTHER = "#A1A1AA"


def _pie_chart(rows, foot):
    """rows: [(label, pct, count)] -> a donut and its legend, as inline SVG (the
    answers sit in a <template>, so there is no canvas to draw on until opened)."""
    total = sum(n for _, _, n in rows)
    colors = iter(_PIE_COLORS)
    arcs, legend, start = [], [], 0.0
    for label, pct, n in rows:
        color = _PIE_OTHER if label == _OTHER_LABEL else next(colors)
        share = 100 * n / total
        # a gap between slices, but never so wide that a one-person slice vanishes;
        # dash + gap is the whole ring (100), so a slice can run past its start
        dash = max(share - 0.8, 0.6)
        arcs.append(
            f'<circle cx="21" cy="21" r="15.9155" fill="none" stroke="{color}" stroke-width="8" '
            f'stroke-dasharray="{dash:.2f} {100 - dash:.2f}" stroke-dashoffset="{25 - start:.2f}">'
            f'<title>{esc(label)}: {n} ({pct}%)</title></circle>'
        )
        start += share
        legend.append(
            '<li class="flex items-start gap-2 text-sm text-ssw-charcoal">'
            f'<span class="w-3 h-3 rounded-full flex-shrink-0 mt-1" style="background:{color}" aria-hidden="true"></span>'
            f'<span class="min-w-0">{esc(label)}</span>'
            f'<span class="font-semibold whitespace-nowrap">{n} · {pct}%</span></li>'
        )
    return (
        '<div class="flex flex-wrap items-center gap-6">'
        f'<svg viewBox="0 0 42 42" width="148" height="148" class="answer-pie flex-shrink-0" aria-hidden="true">{"".join(arcs)}</svg>'
        f'<ul class="flex-1 space-y-2" style="min-width:14rem">{"".join(legend)}</ul></div>'
        f'<p class="text-xs text-ssw-gray-500 mt-2">{esc(foot)}</p>'
    )


def _answers_chart(q):
    """The chart over one question's answers. A single choice with 2-5 answers is
    parts of one whole: a pie. Ratings, multi-select (shares pass 100%) and longer
    lists are easier to compare as bars. Free text has none."""
    stats = q.get("stats")
    if not stats:
        return ""
    if q["type"] == "single-select":
        shares, foot = _choice_shares(stats)
        rows = [r for r in shares if r[2]]
        named = [r for r in rows if r[0] != _OTHER_LABEL]
        if 2 <= len(rows) and len(named) <= len(_PIE_COLORS):
            return _pie_chart(rows, foot)
    return render_beat_chart(stats)


def _jump_name(name, photos):
    """A face + name that opens this person's card on the People tab."""
    return (
        f'<button type="button" class="raw-person" @click="showPerson(\'{person_key(name)}\')" '
        f'title="See everything {esc(name)} answered">'
        f'{avatar_html(name, (photos or {}).get(name), 28, link=False)}'
        f'<span class="respondent-name font-semibold text-sm text-ssw-charcoal">{esc(name)}</span></button>'
    )


def _answers_html(q, names, photos):
    """Everything under one question: the form's own wording, a chart, every
    person's answer A–Z and who left it blank. All questions and "What we asked"
    (Chapter 1) both show exactly this. matches() is always true outside All
    questions, because the search box is cleared on leaving it."""
    blank = [n for n in names if n not in q["answers"]]
    rows = []
    for name in sorted(q["answers"], key=lambda n: str(n).casefold()):
        v = q["answers"][name]
        rows.append(
            f'<div class="raw-row"{respondent_attr(name)} data-s="{esc(_raw_index(name, _answer_search_text(q, v)))}" '
            'x-show="matches($el.dataset.s)">'
            f'{_jump_name(name, photos)}<div class="min-w-0 flex-1">{_raw_answer_html(q, v)}</div></div>'
        )
    chart = _answers_chart(q)
    # the form's own wording, when the label shown is the skill's summary of it
    full = q["text"] if q.get("summary") and _plain(q["text"]) != _plain(q["summary"]) else ""
    return (
        (f'<p class="text-xs text-ssw-gray-500 mb-3"><span class="font-semibold">Form text:</span> {esc(full)}'
         + ('…' if q.get("truncated") else "") + '</p>' if full else "")
        + (f'<div class="max-w-2xl mb-6">{chart}</div>' if chart else "")
        + (f'<div class="raw-list">{"".join(rows)}</div>' if rows
           else '<p class="text-sm text-ssw-gray-500">Nobody answered this question.</p>')
        + (f'<p class="text-xs text-ssw-gray-500 mt-4" x-data="{{ names: $el.dataset.names.split(\'|\') }}" '
           f'data-names="{esc("|".join(str(n) for n in blank))}" x-show="!searchQuery && listed(names).length">'
           f'<span class="font-semibold">No answer (<span x-text="listed(names).length">{len(blank)}</span>):</span> '
           f'<span x-text="listed(names).join(\', \')">{esc(", ".join(blank))}</span></p>' if blank and rows else "")
    )


def render_questions_tab(c):
    """All questions: one card per topic question, in form order, listing every
    person's answer verbatim and who left it blank. No curation."""
    m = answer_matrix(c)
    if not m["questions"]:
        return ""
    photos = c.get("photos") or {}
    total = len(m["names"])
    cards = []
    for q in m["questions"]:
        answered = len(q["answers"])
        label = _question_label(q)
        body = ('<template x-if="open || searchQuery"><div class="question-card-body p-4">'
                + _answers_html(q, m["names"], photos) + '</div></template>')
        qk = question_key(q["number"])
        cards.append(
            f'<div x-data="{{ open: false }}" data-question-card="{qk}" '
            '@expand-all.window="open = true" @collapse-all.window="open = false" '
            f'@open-question.window="if ($event.detail === \'{qk}\') {{ open = true; $nextTick(() => walrusScrollTo($el)) }}" '
            'class="bg-white rounded-lg border border-ssw-gray-200 overflow-hidden raw-card">'
            '<div class="question-card-header p-4 flex items-start justify-between gap-3" @click="open = !open">'
            f'<div class="flex items-start gap-3 flex-1 min-w-0">{qtag(q["number"])}'
            '<div class="min-w-0">'
            f'<p class="font-semibold text-ssw-charcoal">{esc(label)}</p>'
            f'<p class="text-xs text-ssw-gray-500 mt-1">{esc(_TYPE_LABELS.get(q["type"], "Choice"))} · '
            f'{answered} of {total} answered</p></div></div>'
            '<span class="chevron-icon ml-3 text-ssw-gray-400" :class="(open || searchQuery) && \'open\'">▼</span>'
            '</div>' + body + '</div>'
        )
    return (
        '<div data-chapter="questions" x-show="activeTab === \'questions\'" x-cloak>'
        '<section class="bg-white rounded-xl shadow-sm ssw-card p-6">'
        '<h2 class="text-lg text-ssw-charcoal mb-2 flex items-center">'
        '<span class="w-3 h-3 bg-ssw-red rounded-full mr-2"></span>All questions</h2>'
        '<p class="text-sm text-ssw-gray-500 mb-6">Every question in form order, with every answer exactly as '
        'it was submitted. Nothing is curated or left out here. Click a name to see everything that person said.</p>'
        f'<div class="flex flex-col gap-3">{"".join(cards)}</div>'
        '</section></div>'
    )


def _person_answers_html(p, matrix):
    """Every question for one person, in form order, blanks included."""
    name = p.get("name")
    items = []
    for q in matrix["questions"]:
        v = q["answers"].get(name)
        ans = (_raw_answer_html(q, v) if v is not None
               else '<p class="text-sm text-ssw-gray-400 italic">No answer</p>')
        qk = question_key(q["number"])
        items.append(
            '<div class="response-item flex items-start gap-3">'
            f'<button type="button" class="qtag qtag--link" @click="showQuestion(\'{qk}\')" '
            f'title="See everyone\'s answer to {esc(q["number"])}">{esc(q["number"])}</button>'
            '<div class="min-w-0 flex-1">'
            f'<p class="people-question-label">{esc(_question_label(q))}</p>{ans}</div></div>'
        )
    return '<div class="raw-list">' + "".join(items) + '</div>'


def render_people_cards(people, matrix=None):
    respondents = (people or {}).get("respondents") or []
    matrix = matrix if matrix and matrix.get("questions") else None
    if matrix:
        # everyone named on All questions gets a card, so every name link lands
        known = {p.get("name") for p in respondents}
        respondents = respondents + [{"name": n} for n in matrix["names"] if n not in known]

    def _avg(p):
        try:
            return float(p.get("averageScore"))
        except (TypeError, ValueError):
            return None

    def _name_key(i):
        return (str(respondents[i].get("name", "")).casefold(), i)

    # Each card carries its position in both orders, and the People toolbar
    # switches the CSS `order` (--rank) between them. People with no average go
    # last, and alumni after everyone.
    by_name = sorted(range(len(respondents)), key=_name_key)
    by_rating = sorted(range(len(respondents)),
                       key=lambda i: (_avg(respondents[i]) is None,
                                      -(_avg(respondents[i]) or 0), _name_key(i)))
    alpha_rank = {i: r for r, i in enumerate(by_name)}
    rating_rank = {i: r for r, i in enumerate(by_rating)}

    cards = []
    for i, p in enumerate(respondents):
        name = p.get("name", "")
        avg = p.get("averageScore")
        rc = p.get("responseCount", 0)
        flags = p.get("flags") or []
        pct = (float(avg) / 5 * 100) if avg else 0
        cls = score_class(pct)
        flag_html = "".join(f'<span class="flag-badge">{esc(f)}</span>' for f in flags)
        idx = sidx(name)

        nums = p.get("numericResponses") or []
        texts = p.get("textResponses") or []

        num_items = []
        for r in nums:
            v = r.get("value")
            vpct = (float(v) / 5 * 100) if v is not None else 0
            num_items.append(
                '<div class="response-item">'
                f'<p class="people-question-label">{esc(r.get("question"))}</p>'
                '<div class="flex items-center gap-2">'
                f'<div class="score-bar" style="width:100px"><div class="score-bar-fill {score_class(vpct)}" style="width:{vpct:.0f}%"></div></div>'
                f'<span class="text-xs font-bold text-ssw-charcoal">{esc(v)}/5</span></div></div>'
            )
        text_items = []
        for r in texts:
            text_items.append(
                '<div class="response-item">'
                f'<p class="people-question-label">{esc(r.get("question"))}</p>'
                f'<p class="text-ssw-gray-600 text-sm">{esc(mark_no(r.get("text"), whole=True))}</p></div>'
            )

        if matrix:
            # every question in form order, blanks included — the raw view
            rc = sum(1 for q in matrix["questions"] if name in q["answers"])
            count_label = f'Answered {rc} of {len(matrix["questions"])} questions'
            inner = _person_answers_html(p, matrix)
        else:
            # an older consolidated.json with no question catalogue
            count_label = f'{rc} responses'
            inner = (
                ('<h4 class="text-sm font-semibold text-ssw-charcoal mb-2">Numeric Responses</h4>'
                 '<div class="response-list mb-4">' + "".join(num_items) + '</div>' if num_items else "")
                + ('<h4 class="text-sm font-semibold text-ssw-charcoal mb-2">Text Responses</h4>'
                   '<div class="response-list">' + "".join(text_items) + '</div>' if text_items else "")
            )
        body = '<template x-if="open"><div class="question-card-body p-4">' + inner + '</div></template>'

        avg_label = f'{avg}/5' if avg is not None else '—'
        pk = person_key(name)
        cards.append(
            f'<div x-data="{{ open: false }}" data-person-card="{pk}"{respondent_attr(name)} '
            '@expand-all.window="open = true" @collapse-all.window="open = false" '
            f'@open-person.window="if ($event.detail === \'{pk}\') {{ open = true; $nextTick(() => walrusScrollTo($el)) }}" '
            f'x-show="!searchQuery || \'{idx}\'.includes(searchQuery.toLowerCase())" '
            f':style="{{ \'--rank\': peopleSort === \'rating\' ? {rating_rank[i]} : {alpha_rank[i]} }}" '
            'class="person-card bg-white rounded-lg border border-ssw-gray-200 overflow-hidden">'
            '<div class="question-card-header p-4 flex items-center justify-between" @click="open = !open">'
            '<div class="flex items-center gap-3 flex-1">'
            f'{avatar_html(name, p.get("photoUrl"), 36)}'
            '<div class="flex-1">'
            f'<p class="respondent-name font-semibold text-ssw-charcoal">{person_name(name)}</p>'
            '<div class="flex items-center gap-3 mt-1 flex-wrap">'
            f'<span class="text-xs text-ssw-gray-500">Avg: {esc(avg_label)}</span>'
            f'<span class="text-xs text-ssw-gray-500">{esc(count_label)}</span>'
            f'{flag_html}</div></div>'
            f'<div class="score-bar max-w-[120px] flex-shrink-0"><div class="score-bar-fill {cls}" style="width: {pct:.0f}%"></div></div>'
            '</div>'
            '<span class="chevron-icon ml-3 text-ssw-gray-400" :class="open && \'open\'">▼</span>'
            '</div>' + body + '</div>'
        )
    return "".join(cards)


# ---------------------------------------------------------------------------
# What's next — signals, gaps, actions
# ---------------------------------------------------------------------------

_SEV = {"critical": "severity-critical", "high": "severity-high",
        "moderate": "severity-moderate", "low": "severity-low"}


def render_red_flags(flags):
    if not flags:
        return '<p class="text-ssw-charcoal">No signals worth flagging this week.</p>'
    out = []
    for f in flags:
        sev = (f.get("severity") or "moderate").lower()
        out.append(
            '<div class="bg-white rounded-lg p-4 mb-3 border border-ssw-gray-200">'
            '<div class="flex items-center justify-between gap-2 mb-1 flex-wrap">'
            f'<h3 class="font-semibold text-ssw-charcoal">{esc(f.get("flag"))}</h3>'
            f'<span class="{_SEV.get(sev, "severity-moderate")} text-xs px-2 py-0.5 rounded-full">{esc(sev)}</span>'
            '</div>'
            + (f'<p class="text-sm text-ssw-charcoal">{esc(f.get("evidence"))}</p>' if f.get("evidence") else "")
            + (f'<p class="text-sm text-ssw-gray-600 mt-1">→ {esc(f.get("prediction"))}</p>' if f.get("prediction") else "")
            + (f'<p class="text-xs text-ssw-gray-500 mt-1">When: {esc(f.get("timeToAct"))}</p>' if f.get("timeToAct") else "")
            + '</div>'
        )
    return "".join(out)


def render_adoption_gaps(gaps):
    if not gaps:
        return '<p class="text-ssw-gray-500">No significant adoption gaps — uptake is broad.</p>'
    out = ['<div class="space-y-3">']
    for g in gaps:
        out.append(
            '<div class="bg-amber-50 border-l-4 border-amber-400 rounded-r-lg p-4">'
            f'<h3 class="font-semibold text-ssw-charcoal">{esc(g.get("gap"))}</h3>'
            + (f'<p class="text-sm text-ssw-charcoal mt-1">{esc(g.get("evidence"))}</p>' if g.get("evidence") else "")
            + (f'<p class="text-sm text-ssw-gray-600 mt-1">Opportunity: {esc(g.get("opportunity"))}</p>' if g.get("opportunity") else "")
            + '</div>'
        )
    out.append('</div>')
    return "".join(out)


def render_recommendations(recs):
    tiers = [
        ("immediate", "Immediate (this week)"),
        ("shortTerm", "Short-term (this quarter)"),
        ("strategic", "Strategic (longer)"),
    ]
    blocks = []
    for key, label in tiers:
        items = (recs or {}).get(key) or []
        if not items:
            continue
        cards = []
        for r in items:
            meta = []
            if r.get("owner"):
                meta.append(f'<span><strong>Owner:</strong> {esc(r.get("owner"))}</span>')
            if r.get("rationale"):
                meta.append(f'<span class="md:col-span-2"><strong>Why:</strong> {esc(r.get("rationale"))}</span>')
            cards.append(
                '<div class="bg-white border border-ssw-gray-200 rounded-lg p-4">'
                f'<p class="font-medium text-ssw-charcoal">{esc(r.get("action"))}</p>'
                + ('<div class="grid grid-cols-1 md:grid-cols-3 gap-2 mt-2 text-xs text-ssw-gray-500">'
                   + "".join(meta) + '</div>' if meta else "")
                + (f'<p class="text-xs text-ssw-gray-500 mt-1"><strong>Success:</strong> {esc(r.get("successMetric"))}</p>'
                   if r.get("successMetric") else "")
                + '</div>'
            )
        blocks.append(
            '<div>'
            f'<h3 class="font-semibold text-ssw-charcoal mb-2">{label}</h3>'
            '<div class="space-y-2">' + "".join(cards) + '</div></div>'
        )
    if not blocks:
        return '<p class="text-ssw-gray-400">No recommendations generated.</p>'
    return '<div class="space-y-6">' + "".join(blocks) + '</div>'


# ---------------------------------------------------------------------------
# Blockers tab — the standing "was anyone blocking you?" question
# ---------------------------------------------------------------------------
# Owned exclusively by this tab: who is blocked, who by, and what the block is.
# The whole tab (and its nav item) disappears when the survey has no such
# question, which is every survey that is not a CTF form.

_BLOCKER_TONE = {
    "high": ("bg-ssw-red-50", "border-ssw-red", "severity-critical"),
    "moderate": ("bg-amber-50", "border-amber-400", "severity-high"),
    "low": ("bg-white", "border-ssw-gray-300", "severity-moderate"),
    # no duration stated (the "someone else" option carries none) — its own grey,
    # so it never reads as an equivalent of the shortest duration
    None: ("bg-ssw-gray-50", "border-ssw-gray-300", "severity-moderate"),
}

def _blocker_stat(label, value, context, tone="text-ssw-charcoal"):
    return (
        '<div class="bg-white rounded-xl shadow-sm ssw-card p-4">'
        f'<p class="text-xs text-ssw-gray-500 font-semibold uppercase tracking-wide">{esc(label)}</p>'
        f'<p class="text-2xl font-bold {tone} mt-1">{esc(value)}</p>'
        f'<p class="text-xs text-ssw-gray-400 mt-1">{esc(context)}</p>'
        '</div>'
    )


def _blocker_person_card(p):
    bg, border, badge = _BLOCKER_TONE.get(p.get("severity"), _BLOCKER_TONE[None])
    label = p.get("severityLabel")
    badge_html = (f'<span class="{badge} text-xs px-2 py-0.5 rounded-full">{esc(label)}</span>'
                  if label else "")
    detail = p.get("detail")
    body = (f'<blockquote class="quote-block">&ldquo;{esc(detail)}&rdquo;</blockquote>'
            if detail else
            '<p class="text-sm text-ssw-gray-500">No detail given — worth asking them.</p>')
    return (
        f'<div class="{bg} border-l-4 {border} rounded-r-lg p-4">'
        '<div class="flex items-center gap-3 mb-2 flex-wrap">'
        + avatar_html(p.get("respondent"), p.get("photoUrl"), px=32)
        + person_name(p.get("respondent"), "font-semibold text-ssw-charcoal")
        + badge_html
        + '<span class="text-xs text-ssw-gray-500 ml-auto">Blocked by '
        f'<strong class="text-ssw-charcoal">{esc(p.get("blockedBy"))}</strong></span>'
        '</div>' + body + '</div>'
    )


def render_blockers_tab(b):
    if not b:
        return ""
    people = b.get("people") or []
    blocked = b.get("blockedCount") or 0
    total = b.get("responseCount") or 0
    high = (b.get("severityCounts") or {}).get("high") or 0
    owner = b.get("blockedBy") or "the person who asked"

    tiles = "".join([
        _blocker_stat("Blocked this week", blocked, f"of {total} who answered",
                      "text-ssw-red" if blocked
                      else "text-ssw-charcoal" if b.get("needsReview")
                      else "text-green-600"),
        _blocker_stat(f"Blocked by {owner}", b.get("byOwner") or 0,
                      "the standing question's own option"),
        _blocker_stat("Blocked by someone else", b.get("bySomeoneElse") or 0,
                      "a colleague, not " + owner),
        _blocker_stat("More than a day", high, "the most severe option on the form",
                      "text-ssw-red" if high else "text-ssw-charcoal"),
    ])

    if people:
        cards = '<div class="space-y-3">' + "".join(_blocker_person_card(p) for p in people) + '</div>'
    elif b.get("needsReview"):
        # Never claim an all-clear over the top of answers nobody has classified —
        # one of them may well say "Yes - for more than a day".
        cards = ('<div class="bg-amber-50 border-l-4 border-amber-400 rounded-r-lg p-4">'
                 '<p class="text-ssw-charcoal">Nobody could be counted automatically, but the '
                 'answers below were typed in by hand and still need a read.</p></div>')
    else:
        cards = ('<div class="bg-green-50 border-l-4 border-green-600 rounded-r-lg p-4">'
                 '<p class="text-ssw-charcoal">Nobody reported being blocked this week.</p></div>')

    review = ""
    if b.get("needsReview"):
        items = "".join(
            '<div class="bg-white rounded-lg p-3 mb-2 border border-ssw-gray-200">'
            f'<p class="font-semibold text-ssw-charcoal text-sm">{person_name(r.get("respondent"))}</p>'
            f'<p class="text-sm text-ssw-charcoal">{esc(r.get("answer"))}</p>'
            + (f'<p class="text-sm text-ssw-gray-600 mt-1">{esc(r.get("detail"))}</p>'
               if r.get("detail") else "")
            + '</div>'
            for r in b["needsReview"]
        )
        review = (
            '<section class="mb-6 bg-amber-50 border-l-4 border-amber-400 rounded-r-ds p-6">'
            '<h2 class="text-lg text-ssw-charcoal mb-2 font-bold">Typed their own answer — read these</h2>'
            '<p class="text-sm text-ssw-charcoal mb-4">Not counted above. These went in the '
            '&ldquo;Other&rdquo; box, and the prose often contradicts the word it opens with, '
            'so a person decides what they mean.</p>'
            + items + '</section>'
        )

    question = b.get("question") or ""
    detail_q = b.get("detailQuestion") or ""
    footnote = (
        '<p class="text-xs text-ssw-gray-400 mt-6">Asked as: &ldquo;'
        + esc(question) + '&rdquo;'
        + (' &middot; follow-up: &ldquo;' + esc(detail_q) + '&rdquo;' if detail_q else "")
        + '</p>'
    )

    return (
        '<div data-chapter="blockers" x-show="activeTab === \'blockers\'" x-cloak>'
        f'<div class="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">{tiles}</div>'
        '<section class="bg-white rounded-xl shadow-sm ssw-card p-6 mb-6">'
        '<h2 class="text-lg text-ssw-charcoal mb-2 flex items-center">'
        '<span class="w-3 h-3 bg-ssw-red rounded-full mr-2"></span>'
        'Who is blocked, and what by</h2>'
        '<p class="text-sm text-ssw-gray-500 mb-6">Self-reported. The form defines blocked as '
        'having tried about twice over two days, leaving a message each time.</p>'
        + cards + footnote + '</section>' + review + '</div>'
    )


# ---------------------------------------------------------------------------
# Charts
# ---------------------------------------------------------------------------

def render_chart_scripts(consolidated):
    so = consolidated.get("sentimentOverview") or {}
    breakdown = so.get("emotionalBreakdown") or {}
    stance_order = ["enthusiasm", "pragmatism", "curiosity", "skepticism", "frustration", "indifference"]
    radar_labels = [s.capitalize() for s in stance_order]
    radar_values = [breakdown.get(s, 0) or 0 for s in stance_order]

    return f"""
        const _radarEl = document.getElementById('emotionalRadarChart');
        const _radarData = {json.dumps(radar_values)};
        if (_radarEl && window.Chart && _radarData.some(v => v > 0)) {{
            new Chart(_radarEl, {{
                type: 'radar',
                data: {{
                    labels: {json.dumps(radar_labels)},
                    datasets: [{{
                        label: 'Stance %',
                        data: _radarData,
                        backgroundColor: 'rgba(204, 65, 65, 0.2)',
                        borderColor: '#CC4141',
                        pointBackgroundColor: '#CC4141'
                    }}]
                }},
                options: {{
                    plugins: {{ legend: {{ display: false }} }},
                    scales: {{ r: {{ beginAtZero: true, suggestedMax: {max(radar_values) + 10 if radar_values else 50} }} }}
                }}
            }});
        }} else if (_radarEl) {{
            const _sec = _radarEl.closest('section');
            if (_sec) _sec.style.display = 'none';
        }}
    """


# ---------------------------------------------------------------------------
# chapters — the sidebar is the episode, in story order
# ---------------------------------------------------------------------------

CHAPTERS = [("topic", "The topic"), ("team", "Where the team is at"), ("words", "In their own words"),
            ("takes", "Hot takes"), ("next", "What's next")]
CHAPTER_NAMES = dict(CHAPTERS)

_ICONS = {
    "topic": '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
    "team": '<line x1="4" y1="20" x2="4" y2="12"/><line x1="10" y1="20" x2="10" y2="4"/><line x1="16" y1="20" x2="16" y2="9"/><line x1="22" y1="20" x2="2" y2="20"/>',
    "words": '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    "takes": '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
    "next": '<path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.3 1 2.1h6c0-.8.4-1.6 1-2.1A7 7 0 0 0 12 2z"/>',
    "people": '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    "info": '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    "blockers": '<circle cx="12" cy="12" r="10"/><line x1="4.9" y1="4.9" x2="19.1" y2="19.1"/>',
    "questions": '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>',
}


def chapters_present(c):
    """Chapter ids that have something real to say this week, in story order."""
    story = c.get("story") or {}
    present = []
    for cid, _ in CHAPTERS:
        if cid == "takes" and not (story.get("debates") or c.get("standoutResponses")):
            continue
        if cid == "words" and not (c.get("themes") or c.get("freeTextQuestions")):
            continue
        present.append(cid)
    return present


def _nav_button(cid, label, number=None):
    num = f'<span class="ds-navnum">{number}</span>' if number else ""
    # The plain class and the icon's own size hold before Alpine runs. Alpine is the last
    # script to start, and an <svg> with neither fills the whole sidebar until then.
    return (
        f'<button @click="go(\'{cid}\')" class="ds-navitem" '
        f':class="{{ \'ds-navitem--active\': activeTab === \'{cid}\' }}">'
        f'<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2">{_ICONS[cid]}</svg>'
        f'{num}<span>{esc(label)}</span></button>'
    )


def extras_present(c):
    """The sections below the divider, outside the story: the raw, uncurated
    views (All questions, People), then Blockers only when the survey carries
    the standing blocked question."""
    extras = []
    if answer_matrix(c)["questions"]:
        extras.append(("questions", "All questions"))
    extras.append(("people", "People"))
    if c.get("blockers"):
        extras.append(("blockers", "Blockers"))
    return extras


# About the report itself, so it sits apart: the last button in the sidebar.
INFO = ("info", "Info")


def render_chapter_nav(present, extras):
    items = [_nav_button(cid, CHAPTER_NAMES[cid], i) for i, cid in enumerate(present, 1)]
    items.append('<div class="ds-navdivider"></div>')
    items += [_nav_button(cid, label) for cid, label in extras]
    return "".join(items)


def render_chapter_tabs(present, extras):
    """Mobile tab row (the sidebar is hidden below lg)."""
    return "".join(
        f'<button @click="go(\'{cid}\')" '
        # The plain look is in the HTML, so the row is drawn right before Alpine starts.
        # Alpine adds only the active state; "!" makes it win over bg-white in any CSS order.
        f':class="{{ \'!bg-ssw-red !text-white !border-ssw-red\': activeTab === \'{cid}\' }}" '
        f'class="px-3 py-1.5 rounded-ds-sm text-sm font-semibold whitespace-nowrap '
        f'bg-white text-ssw-charcoal border border-ssw-gray-200">{esc(label)}</button>'
        for cid, label in [(c, CHAPTER_NAMES[c]) for c in present] + extras + [INFO]
    )


def render_next_button(current_id, present):
    i = present.index(current_id)
    if i + 1 < len(present):
        nxt = present[i + 1]
        label, target = f"Next: {CHAPTER_NAMES[nxt]} →", nxt
    else:
        label, target = "← Back to the start", present[0]
    return (
        '<div class="flex justify-end mt-8 no-print">'
        f'<button class="ds-nextbtn" @click="go(\'{target}\')">{esc(label)}</button></div>'
    )


def _chapter_section(cid, present, body):
    return (
        f'<div data-chapter="{cid}" x-show="activeTab === \'{cid}\'" x-cloak>'
        f'{body}{render_next_button(cid, present)}</div>'
    )


def qtag(number):
    return f'<span class="qtag">{esc(number)}</span>' if number else ""


# ---------------------------------------------------------------------------
# Chapter 1 — The topic (primes the reader before any result)
# ---------------------------------------------------------------------------

_TYPE_LABELS = {"rating": "Rating 1–5", "single-select": "Single choice",
                "multi-select": "Multi choice", "free-text": "Free text"}


def _date_line(meta):
    date = meta.get("dateRange") or ""
    try:
        day = datetime.datetime.strptime(date, "%d/%m/%Y").strftime("%A") + " "
    except ValueError:
        day = ""
    n = meta.get("responseCount") or 0
    return "Chewing the Fat" + (f" · {day}{date}" if date else "") + f" · {n} people answered"


def _legacy_numbers(items):
    """Q numbers for a run with no catalogue. The oldest runs stored none, so
    they count up in stored order; answer_matrix() and the catalogue share this,
    or the answers would not find their question."""
    if all(q.get("number") for q in items):
        return [q["number"] for q in items]
    return [f"Q{n}" for n in range(1, len(items) + 1)]


def _catalogue_from_legacy(c):
    """An older consolidated.json has no context — list its questions."""
    items = []
    for q in c.get("questionBreakdown") or []:
        items.append({"number": q.get("number"), "type": q.get("kind") or "single-select",
                      "text": q.get("text", ""), "summary": "", "truncated": False,
                      "options": [] if q.get("kind") == "rating"
                                 else [o for o in q.get("optionOrder") or (q.get("distribution") or {}).keys()
                                       if o not in (q.get("writeIns") or [])],
                      "hasOther": bool(q.get("writeIns")), "missingOptions": []})
    for q in c.get("freeTextQuestions") or []:
        items.append({"number": q.get("number"), "type": "free-text", "text": q.get("text", ""),
                      "summary": "", "truncated": False, "options": [], "missingOptions": []})
    for i, number in zip(items, _legacy_numbers(items)):
        i["number"] = number
    return sorted(items, key=lambda i: int(re.sub(r"\D", "", i["number"]) or 0))


def _short_label(text, limit=60):
    t = re.sub(r"^[^\w(]+|^\d+\.\s*", "", str(text)).strip()
    t = re.split(r"(?<=\?)\s|\s\(|\s-\s|\.\s", t)[0]
    return t if len(t) <= limit else t[:limit].rsplit(" ", 1)[0] + "…"


def _context_box(label, title, body, url=None, link_text=None):
    return (
        '<div class="ssw-card p-5">'
        f'<p class="text-xs font-semibold uppercase tracking-wide text-ssw-gray-500 mb-2">{esc(label)}</p>'
        f'<p class="font-semibold text-ssw-charcoal">{esc(title)}</p>'
        + (f'<p class="text-sm text-ssw-gray-600 mt-1">{esc(body)}</p>' if body else "")
        + (f'<a href="{esc(url)}" target="_blank" rel="noopener" class="text-sm text-ssw-red font-medium mt-2 inline-block">'
           f'{esc(link_text or url)} ↗</a>' if url else "")
        + '</div>'
    )


def _question_row(q, asked=None, names=(), photos=None):
    """One "What we asked" question. `asked` is its answer_matrix() entry: when
    anyone answered, a button opens every answer in place."""
    text = q.get("summary") or q.get("text") or ""
    marker = ""
    if q.get("truncated"):
        marker = ('<span class="text-xs text-ssw-gray-400 ml-2">summarised</span>' if q.get("summary")
                  else '<span class="text-xs text-ssw-gray-400 ml-2">cut off in the export</span>')
        if not q.get("summary"):
            text = text + "…"
    opts = [f'<span class="opt-chip">{esc(mark_no(o))}</span>' for o in q.get("options") or []]
    if q.get("hasOther"):
        opts.append('<span class="opt-chip opt-chip--deduced">Other (write-in)</span>')
    opts += [f'<span class="opt-chip opt-chip--deduced">{esc(mark_no(o))} (deduced)</span>'
             for o in q.get("missingOptions") or []]
    count, answers = "", ""
    if asked is not None:
        n = len(asked["answers"])
        count = f" · {n} of {len(names)} answered"
        if n:
            see = f"See {n} answer{'' if n == 1 else 's'}"
            answers = (
                '<button type="button" class="show-more-btn no-print" @click="open = !open" :aria-expanded="open" '
                f'x-text="open ? \'Hide answers\' : \'{see}\'">{see}</button>'
                '<template x-if="open"><div class="mt-3">' + _answers_html(asked, names, photos) + '</div></template>'
            )
    return (
        f'<li data-asked="{question_key(q.get("number"))}" x-data="{{ open: false }}" '
        'class="flex items-start gap-3 py-3 border-b border-ssw-gray-100 last:border-0">'
        f'{qtag(q.get("number"))}'
        '<div class="flex-1 min-w-0">'
        f'<p class="text-ssw-charcoal font-medium">{esc(text)}{marker}</p>'
        f'<p class="text-xs text-ssw-gray-500 mt-0.5">{esc(_TYPE_LABELS.get(q.get("type"), "Choice"))}{count}</p>'
        + (f'<div class="flex flex-wrap gap-1.5 mt-2">{"".join(opts)}</div>' if opts else "")
        + answers
        + '</div></li>'
    )


def render_topic_chapter(c, out_path):
    meta = c.get("metadata") or {}
    ctx = c.get("context") or {}
    questions = ctx.get("questions") or _catalogue_from_legacy(c)
    matrix = answer_matrix(c)
    asked = {q["number"]: q for q in matrix["questions"]}

    boxes = []
    rule = ctx.get("rule") or {}
    if rule.get("title") or rule.get("summary"):
        boxes.append(_context_box("The rule they read", rule.get("title") or "The rule", rule.get("summary"),
                                  rule.get("url"), "Read the rule"))
    video = ctx.get("video") or {}
    if video.get("title"):
        bits = [b for b in (video.get("length"), "optional" if video.get("optional") else None) if b]
        boxes.append(_context_box("The video", video["title"], " · ".join(bits), video.get("url"), "Watch"))
    task = ctx.get("task") or {}
    if task.get("title") or task.get("summary"):
        boxes.append(_context_box("The task", task.get("title") or "This week's task", task.get("summary")))

    # older runs stored excludedQuestions as plain header strings
    excluded = ctx.get("excluded") or [{"text": e if isinstance(e, str) else e.get("text", "")}
                                       for e in c.get("excludedQuestions") or []]
    left_out = "; ".join(_short_label(e.get("text", "")) for e in excluded if e.get("text"))

    return (
        render_recap_video(out_path)
        + '<section class="mb-8">'
        f'<p class="text-sm font-semibold text-ssw-red mb-2">{esc(_date_line(meta))}</p>'
        f'<h2 class="text-3xl text-ssw-charcoal">{esc(meta.get("topic") or meta.get("surveyName") or "This week")}</h2>'
        + (f'<p class="text-lg text-ssw-gray-600 mt-3 max-w-3xl">{esc(ctx.get("idea"))}</p>' if ctx.get("idea") else "")
        + '</section>'
        + (f'<div class="grid grid-cols-1 md:grid-cols-3 gap-4 mb-8">{"".join(boxes)}</div>' if boxes else "")
        + '<section class="ssw-card p-6">'
        '<div class="flex flex-wrap items-center justify-between gap-2 mb-2">'
        '<h2 class="text-lg text-ssw-charcoal flex items-center">'
        '<span class="w-3 h-3 bg-ssw-red rounded-full mr-2"></span>What we asked</h2>'
        f'{alumni_box()}</div>'
        f'<ul>{"".join(_question_row(q, asked.get(q.get("number")), matrix["names"], c.get("photos")) for q in questions)}</ul>'
        + (f'<p class="text-xs text-ssw-gray-500 mt-4"><strong>Left out:</strong> {esc(left_out)}</p>' if left_out else "")
        + '</section>'
    )


# ---------------------------------------------------------------------------
# Chapters 2–5 — beats, themes, hot takes, what's next
# ---------------------------------------------------------------------------

def _quote_html(q, photos, size="text-base"):
    name = q.get("name") or q.get("respondent") or ""
    return (
        '<div class="flex items-start gap-3">'
        f'{avatar_html(name, photos.get(name), 36)}'
        '<div class="flex-1 min-w-0">'
        f'<blockquote class="quote-block {size}">&ldquo;{esc(q.get("text"))}&rdquo;</blockquote>'
        f'<p class="quote-attribution flex items-center gap-2">— {person_name(name)} {qtag(q.get("qnum"))}</p>'
        '</div></div>'
    )


def _bar_rows(rows):
    """rows: [(label, pct, detail)] -> horizontal bars, readable in a video frame."""
    out = []
    for label, pct, detail in rows:
        out.append(
            '<div class="beat-bar">'
            '<div class="flex items-baseline justify-between gap-3 text-sm text-ssw-charcoal mb-1">'
            f'<span>{esc(label)}</span><span class="font-semibold whitespace-nowrap">{esc(detail)}</span></div>'
            f'<div class="score-bar"><div class="score-bar-fill bg-ssw-red" style="width:{pct}%"></div></div>'
            '</div>'
        )
    return '<div class="space-y-2.5">' + "".join(out) + '</div>'


_OTHER_LABEL = "Other (write-in)"


def _choice_base(q):
    """How many people a choice question's shares are out of."""
    # older consolidated.json: everyone who answered
    return (q.get("responseCount") if q.get("percentages") is None else q.get("base")) or 0


def _choice_shares(q):
    """([(label, percent, count)], footnote) for a choice question on its N/A-free
    base, write-ins pooled last. The one source for its bars and its pie."""
    dist, pct, base = q.get("distribution") or {}, q.get("percentages"), _choice_base(q)
    if pct is None:
        pct = {o: int(round(100 * c / base)) for o, c in dist.items()} if base else {}
        label, order = "who answered", list(dist.keys())
    else:
        label = q.get("baseLabel") or "who answered"
        write_ins = set(q.get("writeIns") or [])
        order = [o for o in (q.get("optionOrder") or pct.keys()) if o in pct and o not in write_ins]
    if not base or not pct:
        return [], ""
    rows = [(mark_no(o), pct[o], dist.get(o, 0)) for o in order]
    if q.get("otherCount"):
        rows.append((_OTHER_LABEL, q.get("otherPercent") or 0, q["otherCount"]))
    na = sum(dist.get(o, 0) for o in q.get("naOptions") or [])
    return rows, f"Share of {base} {label}" + (f" ({na} N/A left out)" if na else "")


def render_beat_chart(q):
    """The one chart a beat carries: option shares on the N/A-free base, or a
    rating's spread. Empty for free text and all-N/A questions."""
    if not q:
        return ""
    dist = q.get("distribution") or {}
    if q.get("kind") == "rating":
        n = q.get("responseCount") or sum(dist.values()) or 0
        scale = int(q.get("scaleMax") or 5)
        if not n:
            return ""
        rows = [(f"{k} / {scale}", int(round(100 * (dist.get(str(k), 0) or 0) / n)),
                 f"{dist.get(str(k), 0) or 0} of {n}") for k in range(scale, 0, -1)]
        return (f'<p class="text-sm text-ssw-gray-500 mb-3">Average {esc(q.get("mean"))}/{scale} '
                f'from {n} ratings</p>' + _bar_rows(rows))
    shares, foot = _choice_shares(q)
    if not shares:
        return ""
    base = _choice_base(q)
    return (_bar_rows([(label, pct, f"{pct}% · {n} of {base}") for label, pct, n in shares])
            + f'<p class="text-xs text-ssw-gray-500 mt-2">{esc(foot)}</p>')


def _question_card(q):
    if "responses" in q and "kind" not in q:
        return render_freetext_card(q)
    return render_rating_card(q) if q.get("kind") == "rating" else render_choice_card(q)


def _see_all(cards, label="See all answers"):
    if not cards:
        return ""
    return (
        '<div x-data="{ open: false }" @expand-all.window="open = true" @collapse-all.window="open = false" class="mt-5">'
        f'<button class="show-more-btn" @click="open = !open" x-text="open ? \'Hide answers\' : \'{esc(label)}\'"></button>'
        f'<div x-show="open" x-cloak class="space-y-3 mt-3">{"".join(cards)}</div></div>'
    )


def render_beat(beat, qmap, photos, quiet=False, slotted=None):
    qs = [qmap[i] for i in beat.get("qids") or [] if i in qmap]
    tags = "".join(qtag(q.get("number")) for q in qs)
    quotes = (beat.get("quotes") or [])[:2]
    size = "text-xl" if not quiet else "text-lg"
    return (
        f'<article class="ssw-card beat p-6 mb-6{" beat--quiet" if quiet else ""}">'
        f'<div class="flex items-center gap-2 mb-2">{tags}</div>'
        f'<h3 class="{size} font-bold text-ssw-charcoal mb-4">{esc(beat.get("headline"))}</h3>'
        + (f'<div class="max-w-2xl">{render_beat_chart(qs[0])}</div>' if qs else "")
        + history_slots(qs, slotted)
        + (f'<div class="space-y-4 mt-5">{"".join(_quote_html(q, photos) for q in quotes)}</div>' if quotes else "")
        + _see_all([_question_card(q) for q in qs])
        + '</article>'
    )


def render_all_na(questions):
    """Questions everyone answered N/A: no headline to tell, but the answers
    stay one click away."""
    if not questions:
        return ""
    rows = "".join(
        f'<li class="flex items-center gap-2">{qtag(q.get("number"))}'
        f'<span>{esc(_short_label(q.get("text", ""), 90))}</span></li>' for q in questions)
    return (
        '<article class="ssw-card beat beat--quiet p-6 mb-6">'
        '<h3 class="text-lg font-bold text-ssw-charcoal mb-3">Everyone answered N/A</h3>'
        f'<ul class="text-sm text-ssw-gray-600 space-y-1">{rows}</ul>'
        + _see_all([_question_card(q) for q in questions])
        + '</article>'
    )


_CONTENT_RATING_RE = re.compile(r"^\W*(\(optional\)\s*)?(read the rule|watch this video)|\bvideo\b", re.I)


def _is_content_rating(q):
    return q.get("kind") == "rating" and bool(_CONTENT_RATING_RE.search(q.get("text", "")))


def render_content_ratings(qs, slotted=None):
    """The rule + video ratings: last in Chapter 2, small and quiet."""
    if not qs:
        return ""
    rows = []
    for q in qs:
        mean, scale = q.get("mean"), q.get("scaleMax") or 5
        pct = (float(mean) / scale * 100) if mean else 0
        rows.append(
            '<div class="flex items-center gap-3 py-2">'
            f'{qtag(q.get("number"))}'
            f'<span class="flex-1 text-sm text-ssw-charcoal">{esc(_short_label(q.get("text", ""), 70))}</span>'
            f'<div class="score-bar w-40"><div class="score-bar-fill {score_class(pct)}" style="width:{pct:.0f}%"></div></div>'
            f'<span class="text-sm font-semibold text-ssw-charcoal w-12 text-right">{esc(mean)}/{esc(scale)}</span></div>'
        )
    return (
        '<article class="ssw-card beat--quiet p-6 mb-6">'
        '<h3 class="text-base font-semibold text-ssw-gray-600 mb-2">How the rule and video landed</h3>'
        + "".join(rows) + history_slots(qs, slotted) + _see_all([_question_card(q) for q in qs]) + '</article>'
    )


def render_stance(so):
    banner = render_sentiment_overview(so)
    if not banner:
        return ""
    return (
        '<section class="bg-gradient-to-r from-ssw-charcoal to-ssw-gray-700 rounded-xl shadow-lg p-6 text-white mb-6">'
        f'<h2 class="text-lg font-bold mb-2">Where the team stands</h2>{banner}</section>'
        '<section class="bg-white rounded-xl shadow-sm ssw-card p-6 mb-6">'
        '<h2 class="text-lg text-ssw-charcoal mb-4">Stance profile</h2>'
        '<div class="radar-chart-container"><canvas id="emotionalRadarChart"></canvas></div></section>'
    )


def _chapter_heading(cid, intro=""):
    return (
        '<header class="mb-6">'
        f'<h2 class="text-3xl text-ssw-charcoal">{esc(CHAPTER_NAMES[cid])}</h2>'
        + (f'<p class="text-ssw-gray-500 mt-1">{esc(intro)}</p>' if intro else "")
        + '</header>'
    )


def render_team_chapter(c):
    photos = c.get("photos") or {}
    questions = c.get("questionBreakdown") or []
    qmap = {q.get("id"): q for q in questions + (c.get("freeTextQuestions") or [])}
    content = [q for q in questions if _is_content_rating(q)]
    content_ids = {q.get("id") for q in content}
    beats = [b for b in (c.get("story") or {}).get("beats") or []
             if any(i not in content_ids for i in b.get("qids") or [])]
    covered = {i for b in beats for i in b.get("qids") or []}
    # every structured question stays reachable: one beat each for those no
    # story beat covers (an older consolidated.json has no story at all)
    uncovered = [q for q in questions if q.get("id") not in covered and q.get("id") not in content_ids]
    all_na = [q for q in uncovered if q.get("percentages") is not None and not q.get("base")]
    beats += [{"headline": q.get("insight") or q.get("commentary") or q.get("text"), "qids": [q.get("id")],
               "quotes": []}
              for q in uncovered if q not in all_na]
    slotted = set()
    return (
        _chapter_heading("team", "The structured answers, biggest finding first.")
        + render_focus_summary(c.get("focusSummary"))
        + "".join(render_beat(b, qmap, photos, slotted=slotted) for b in beats)
        + render_all_na(all_na)
        + render_content_ratings(content, slotted)
        + render_stance(c.get("sentimentOverview"))
    )


def _quote_key(q):
    name = q.get("name") or q.get("respondent") or ""
    text = q.get("text") or q.get("response") or ""
    return name.strip().lower(), re.sub(r"\W+", " ", text).strip().lower()


def dedupe_story_quotes(c):
    """Each quote shows in one chapter only. Debates keep theirs (a side needs
    its quotes); beats, then themes, then standouts skip any already shown.
    Returns a copy; a theme keeps its people count and faces."""
    c = copy.deepcopy(c)
    seen = set()

    def fresh(quotes):
        out = [q for q in quotes or [] if isinstance(q, dict) and _quote_key(q) not in seen]
        seen.update(_quote_key(q) for q in out)
        return out

    story = c.get("story") or {}
    for d in story.get("debates") or []:
        for side in d.get("sides") or []:
            fresh(side.get("quotes"))
    for b in story.get("beats") or []:
        b["quotes"] = fresh(b.get("quotes"))
    for t in c.get("themes") or []:
        quotes = t.get("allQuotes") or []
        t["quotedBy"] = list(dict.fromkeys(n for n in (q.get("name") or q.get("respondent") for q in quotes) if n))
        t["allQuotes"] = fresh(quotes)
    if c.get("standoutResponses"):
        c["standoutResponses"] = fresh(c["standoutResponses"])
    return c


def render_theme_block(t, photos):
    quotes = t.get("allQuotes") or []
    head, rest = quotes[:3], quotes[3:]
    names = t.get("quotedBy") or list(dict.fromkeys(
        q.get("name") or q.get("respondent") for q in quotes if q.get("name") or q.get("respondent")))
    qnums = sorted({q.get("qnum") for q in quotes if q.get("qnum")}, key=lambda n: int(n[1:]))
    faces = "".join(avatar_html(n, photos.get(n), 28) for n in names)
    more = (
        '<div x-data="{ open: false }" @expand-all.window="open = true" @collapse-all.window="open = false">'
        f'<button class="show-more-btn mt-4" @click="open = !open" x-text="open ? \'Show fewer\' : \'+{len(rest)} more\'"></button>'
        f'<div x-show="open" x-cloak class="space-y-4 mt-4">{"".join(_quote_html(q, photos) for q in rest)}</div></div>'
    ) if rest else ""
    return (
        f'<article class="ssw-card theme-card {_sentiment_class(t.get("sentiment"))} p-6 mb-6">'
        '<div class="flex items-center gap-2 flex-wrap mb-1">'
        f'{"".join(qtag(n) for n in qnums)}'
        f'<span class="text-xs text-ssw-gray-500">{len(names)} people</span></div>'
        f'<h3 class="text-xl font-bold text-ssw-charcoal mb-4">{esc(t.get("name"))}</h3>'
        f'<div class="space-y-4">{"".join(_quote_html(q, photos) for q in head)}</div>'
        + (f'<div class="faces-row mt-5">{faces}</div>' if len(names) > 1 else "")
        + more + '</article>'
    )


def render_words_chapter(c):
    photos = c.get("photos") or {}
    free = c.get("freeTextQuestions") or []
    return (
        _chapter_heading("words", "What people wrote, grouped by theme.")
        + "".join(render_theme_block(t, photos) for t in c.get("themes") or [])
        + (('<section class="ssw-card p-6 mb-6">'
            '<h2 class="text-lg text-ssw-charcoal mb-1">See all answers</h2>'
            '<p class="text-sm text-ssw-gray-500 mb-4">Every free-text answer, with the most insightful first.</p>'
            f'<div class="space-y-3">{"".join(render_freetext_card(q) for q in free)}</div></section>') if free else "")
    )


def render_debate(d, qmap, photos):
    sides = d.get("sides") or []
    tags = "".join(qtag(qmap[i].get("number")) for i in d.get("qids") or [] if i in qmap)
    cols = "md:grid-cols-3" if len(sides) >= 3 else "md:grid-cols-2"
    side_html = "".join(
        '<div class="debate-side">'
        f'<p class="text-sm font-bold uppercase tracking-wide text-ssw-red mb-3">{esc(s.get("label"))}</p>'
        f'<div class="space-y-4">{"".join(_quote_html(q, photos) for q in s.get("quotes") or [])}</div></div>'
        for s in sides
    )
    return (
        '<article class="ssw-card p-6 mb-6">'
        f'<div class="flex items-center gap-2 mb-2">{tags}</div>'
        f'<h3 class="text-xl font-bold text-ssw-charcoal mb-5">{esc(d.get("question"))}</h3>'
        f'<div class="grid grid-cols-1 {cols} gap-6">{side_html}</div></article>'
    )


def render_takes_chapter(c):
    photos = c.get("photos") or {}
    qmap = {q.get("id"): q for q in (c.get("questionBreakdown") or []) + (c.get("freeTextQuestions") or [])}
    return (
        _chapter_heading("takes", "Where the team disagreed, and the answers that stood out.")
        + "".join(render_debate(d, qmap, photos) for d in (c.get("story") or {}).get("debates") or [])
        + render_standouts(c.get("standoutResponses"), photos)
    )


def render_verdict(c):
    verdict = (c.get("executiveSummary") or {}).get("overallVerdict")
    grade = c.get("overallGrade")
    if not (verdict or grade):
        return ""
    return (
        '<section class="bg-gradient-to-r from-ssw-charcoal to-ssw-gray-700 rounded-ds shadow-lg p-6 text-white mb-6">'
        '<div class="flex items-center justify-between gap-6">'
        f'<div><h2 class="text-lg font-bold">The verdict</h2><p class="text-ssw-gray-300 mt-1 text-lg">{esc(verdict)}</p></div>'
        f'<div class="text-5xl font-bold">{esc(grade)}</div></div></section>'
    )


def render_next_chapter(c):
    # consolidation lists each adoption gap as a signal too; show it once
    gaps = {str(g.get("gap") or "").strip().lower() for g in c.get("adoptionGaps") or []}
    signals = [f for f in c.get("redFlags") or [] if str(f.get("flag") or "").strip().lower() not in gaps]
    return (
        _chapter_heading("next", "What SSW should notice, and do, about this topic.")
        + render_hard_truths(c.get("hardTruths"))
        + '<section class="mb-6 bg-ssw-red-50 border-2 border-ssw-red border-dashed rounded-xl p-6">'
        '<h2 class="text-lg text-ssw-red font-bold mb-4">Signals to notice</h2>'
        f'{render_red_flags(signals)}</section>'
        '<section class="mb-6 bg-white rounded-xl shadow-sm ssw-card p-6">'
        '<h2 class="text-lg text-ssw-charcoal mb-4">Adoption gaps</h2>'
        f'{render_adoption_gaps(c.get("adoptionGaps"))}</section>'
        '<section class="mb-6 bg-white rounded-xl shadow-sm ssw-card p-6">'
        '<h2 class="text-lg text-ssw-charcoal mb-4">Actions</h2>'
        f'{render_recommendations(c.get("recommendations"))}</section>'
        + render_verdict(c)
    )


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Info — where the report came from (outside the story, bottom of the sidebar)
# ---------------------------------------------------------------------------

HOW_IT_WORKS_URL = "https://github.com/SSWConsulting/SSW.Walrus/blob/main/docs/how-it-works.md"


def load_week(consolidated_path):
    """The stored week's week.json (original file name, when it was analysed), put
    next to consolidated.json by rerender-dashboards.js. {} on a first render."""
    try:
        with open(os.path.join(os.path.dirname(os.path.abspath(consolidated_path)), "week.json"), encoding="utf-8") as f:
            week = json.load(f)
    except (OSError, ValueError):
        return {}
    return week if isinstance(week, dict) else {}


def _sydney_time(iso):
    """A UTC timestamp as Sydney time. The browser converts it (the job image has
    no time zone data); until Alpine runs, or if the date is bad, it reads in UTC."""
    try:
        at = datetime.datetime.strptime(str(iso), "%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return ""
    return (
        f'<time datetime="{esc(iso)}" x-text="new Date($el.dateTime).toLocaleString(\'en-AU\', '
        "{ timeZone: 'Australia/Sydney', dateStyle: 'full', timeStyle: 'short' }) + ' (Sydney time)'\">"
        f'{at:%d/%m/%Y %H:%M} UTC</time>'
    )


def _plural(n, one, many=None):
    return f"{n} {one if n == 1 else many or one + 's'}"


def render_info_tab(c, week=None, now=None):
    """Where the data came from, when it was analysed, and which parts are the
    team's answers and which are AI writing. It only states what this report
    recorded: a row with nothing behind it is left out."""
    week = week or {}
    meta, notes = c.get("metadata") or {}, c.get("consolidationNotes") or {}
    now = now or datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    file_name = week.get("fileName") or meta.get("sourceFile")
    questions = answer_matrix(c)["questions"]
    written = sum(1 for q in questions if q["type"] == "free-text")
    repeats = notes.get("repeatSubmissions") or 0

    rows = [
        ("Data source", "The Chewing the Fat survey, exported from Microsoft Forms"
         + (f'<br><span class="text-ssw-gray-500">File: {esc(file_name)}</span>' if file_name else "")),
        ("Survey date", esc(meta.get("dateRange") or week.get("surveyDate") or "")),
        ("Responses", esc(_plural(meta["responseCount"], "person", "people")) + (
            f'<br><span class="text-ssw-gray-500">{_plural(repeats, "repeat submission")} left out: '
            "each person's latest answers count</span>" if repeats else "") if meta.get("responseCount") else ""),
        ("Questions", f"{len(questions)} ({len(questions) - written} choice or rating, {written} written)"
         if questions else ""),
        ("Analysed", _sydney_time(week.get("processedAt") or meta.get("processedAt") or "")),
        ("Page last updated", _sydney_time(now)
         + '<br><span class="text-ssw-gray-500">Past reports are redrawn when Walrus itself changes. '
           'The answers and the analysis stay the same.</span>'),
        ("Report ID", f'<span class="font-mono">{esc(week["weekId"])}</span>' if week.get("weekId") else ""),
    ]
    facts = "".join(
        '<div class="py-3 border-b border-ssw-gray-100 last:border-0 sm:flex sm:gap-6">'
        f'<dt class="text-sm font-semibold text-ssw-charcoal sm:w-44 flex-shrink-0">{label}</dt>'
        f'<dd class="text-sm text-ssw-charcoal min-w-0" style="overflow-wrap:anywhere">{value}</dd></div>'
        for label, value in rows if value)

    by_code = str(notes.get("bulkDataSource") or "").startswith("raw survey file")
    check = notes.get("quoteVerification") or {}
    if check.get("checked"):
        fixes = [f"{check[k]} {word}" for k, word in (("repaired", "corrected"), ("dropped", "removed")) if check.get(k)]
        quotes = (f'{_plural(check["checked"], "quote")} checked against the export'
                  + (f' ({", ".join(fixes)})' if fixes else "") + ".")
    else:
        quotes = "This report has no record of its quotes being checked against the export."
    how = [
        ("The team's answers", "All questions and People show every answer as it was submitted."
         + (" Code reads them from the export and works out every count, percentage and chart." if by_code else "")),
        ("Written by AI", "Headlines, themes, hot takes, hard truths, signals, recommendations and the grade. "
                          "Treat them as a reading of the answers, not as fact."),
        ("Quotes", quotes),
        ("Added for display", "The ❌ in front of a No. Percentages leave out N/A answers where a question has them, "
                              "and the note under each chart says how many people it covers."),
        ("Privacy", "Email addresses are left out of the analysis and the report. Profile photos come from SSW.People."),
    ]
    points = "".join(
        f'<li class="text-sm text-ssw-charcoal"><strong>{label}:</strong> {esc(text)}</li>' for label, text in how)

    def section(title, body):
        return ('<section class="ssw-card p-6 mb-6"><h2 class="text-lg text-ssw-charcoal mb-2 flex items-center">'
                f'<span class="w-3 h-3 bg-ssw-red rounded-full mr-2"></span>{title}</h2>{body}</section>')

    return (
        '<div data-chapter="info" x-show="activeTab === \'info\'" x-cloak>'
        + section("About this report", f"<dl>{facts}</dl>")
        + section("How to read it", f'<ul class="space-y-3 mt-4">{points}</ul>'
                  f'<a href="{HOW_IT_WORKS_URL}" target="_blank" rel="noopener" '
                  'class="text-sm text-ssw-red font-medium mt-4 inline-block">How Walrus works ↗</a>')
        + '</div>'
    )


def main():
    if len(sys.argv) != 4:
        sys.stderr.write("usage: build-dashboard.py <consolidated.json> <template.html> <out.html>\n")
        sys.exit(2)
    consolidated_path, template_path, out_path = sys.argv[1], sys.argv[2], sys.argv[3]

    with open(consolidated_path, "r", encoding="utf-8") as f:
        c = json.load(f)
    with open(template_path, "r", encoding="utf-8") as f:
        tpl = f.read()

    c = dedupe_story_quotes(c)
    meta = c.get("metadata") or {}
    present = chapters_present(c)
    bodies = {
        "topic": lambda: render_topic_chapter(c, out_path),
        "team": lambda: render_team_chapter(c),
        "words": lambda: render_words_chapter(c),
        "takes": lambda: render_takes_chapter(c),
        "next": lambda: render_next_chapter(c),
    }

    extras = extras_present(c)
    replacements = {
        "{{CHAPTER_IDS}}": json.dumps(present + [cid for cid, _ in extras + [INFO]]),
        "{{CHAPTER_NAV}}": render_chapter_nav(present, extras),
        "{{ALUMNI_BOX}}": alumni_box(),
        "{{INFO_NAV}}": _nav_button(*INFO),
        "{{INFO_TAB}}": render_info_tab(c, load_week(consolidated_path)),
        "{{CHAPTER_TABS}}": render_chapter_tabs(present, extras),
        "{{CHAPTER_SECTIONS}}": "".join(_chapter_section(cid, present, bodies[cid]()) for cid in present),
        "{{SSW_LOGO}}": logo_data_uri(),
        "{{WALRUS_LOGO}}": logo_data_uri("walrus-logo.svg"),
        "{{WALRUS_LOGO_SVG}}": inline_svg("walrus-logo.svg"),
        "{{SURVEY_NAME}}": esc(meta.get("surveyName") or meta.get("topic") or "Chewing the Fat"),
        "{{DATE}}": esc(meta.get("dateRange") or ""),
        "{{RESPONSE_COUNT}}": esc(meta.get("responseCount") or 0),
        "{{COMPLETION_RATE}}": esc(meta.get("completionRate") or 100),
        "{{QUESTIONS_TAB}}": render_questions_tab(c),
        "{{PEOPLE_CARDS}}": render_people_cards(c.get("people"), answer_matrix(c)),
        "{{BLOCKERS_TAB}}": render_blockers_tab(c.get("blockers")),
        "{{CHART_SCRIPTS}}": render_chart_scripts(c),
        "{{HISTORY_SCRIPT}}": history_script(),
        "{{GENERATED_AT}}": esc(f"Generated from {meta.get('responseCount', 0)} responses"),
        "{{TAILWIND}}": tailwind_block(),
    }

    # One pass over the TEMPLATE's placeholders: text inside the inserted
    # content (an agent headline containing "{{THEME_CARDS}}") is never
    # expanded or scrubbed. Unknown template placeholders become "".
    tpl = re.sub(r"\{\{[A-Z_]+\}\}", lambda m: replacements.get(m.group(0), ""), tpl)

    with open(out_path, "w", encoding="utf-8") as f:
        f.write(tpl)

    qn = len(c.get("questionBreakdown") or [])
    ft = len(c.get("freeTextQuestions") or [])
    pe = len((c.get("people") or {}).get("respondents") or [])
    bl = c.get("blockers")
    blocked = f", {bl.get('blockedCount', '?')} blocked" if isinstance(bl, dict) else ""
    print(f"[build-dashboard] wrote {out_path} ({qn} questions, {ft} free-text, {pe} people{blocked})")


if __name__ == "__main__":
    main()
