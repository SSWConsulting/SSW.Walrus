// walrus-history.js — inlined into every dashboard by build-dashboard.py.
//
// When the dashboard is served by the Walrus portal, it asks the portal for
// /api/history/{slug} (same origin) and then:
//   - fills each beat's hidden .walrus-history slot with the other weeks the
//     same question was asked: "Asked again" (later weeks), then "Last time we
//     asked" (earlier weeks), newest first, with a compact summary and links to
//     /compare and that week's dashboard;
//   - wraps each [data-person] name and face in a link to the person's page;
//   - marks each [data-respondent] row and card of someone who has left SSW, moves
//     the rows to the end of their list, and tells the page, which then offers
//     "Hide alumni". Live, so a report needs no re-render when someone leaves.
// Anywhere else (surge, a local file, no history yet) the request fails or
// never happens, and the page is left exactly as rendered: slots stay hidden,
// names stay plain text. All data is written as text, never as markup.
(function (root) {
  'use strict';

  var MAX_PER_GROUP = 3;
  var PERSON_HREF = /^\/people\/[A-Za-z0-9._~%-]+\/?$/;

  function auDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
    return m ? m[3] + '/' + m[2] + '/' + m[1] : String(iso || '');
  }

  // The dashboard slug is the first path segment: /ai-cli-tools/ -> ai-cli-tools.
  function slugFromPath(pathname) {
    var first = String(pathname || '').split('/').filter(Boolean)[0];
    if (!first || /\.html?$/i.test(first)) return null;
    try { return decodeURIComponent(first); } catch (e) { return null; }
  }

  // Same rule as mark_no() in build-dashboard.py: a choice that is a No gets a cross.
  function markNo(option) {
    return String(option).replace(
      /^(\s*\d+\.\s*)?(?=no(?:\s*$|[.,;:!(]|\s*[–—]|\s+[-(]|\s+(?:i|we|but|and|not)\b))/i,
      function (m, num) { return (num || '') + '❌ '; });
  }

  function summaryText(s) {
    if (!s || typeof s !== 'object') return '';
    if (s.type === 'rating') {
      var mean = Number(s.mean);
      if (!isFinite(mean)) return '';
      var n = Number(s.responseCount);
      return 'Average ' + (Math.round(mean * 10) / 10) + '/5' + (n ? ' from ' + n : '');
    }
    if (s.type === 'choice') {
      var top = (Array.isArray(s.top) ? s.top : []).filter(function (t) { return t && t.option != null; });
      if (!top.length) return '';
      var parts = top.map(function (t) { return markNo(t.option) + ' ' + Math.round(Number(t.percent) || 0) + '%'; });
      return parts.join(', ') + (s.base ? ' of ' + s.base : '');
    }
    return '';
  }

  function el(doc, tag, className, text) {
    var e = doc.createElement(tag);
    if (className) e.className = className;
    if (text != null) e.appendChild(doc.createTextNode(String(text)));
    return e;
  }

  function newestFirst(a, b) {
    var x = String(a.surveyDate || ''), y = String(b.surveyDate || '');
    return x < y ? 1 : x > y ? -1 : 0;
  }

  function renderItem(doc, e) {
    var item = el(doc, 'div', 'walrus-history-item');
    item.appendChild(el(doc, 'span', 'walrus-history-date', auDate(e.surveyDate)));
    item.appendChild(doc.createTextNode(' · '));
    var topic = e.topic || 'That week';
    if (e.dashboardSlug) {
      var a = el(doc, 'a', '', topic);
      a.href = '/' + encodeURIComponent(String(e.dashboardSlug)) + '/';
      item.appendChild(a);
    } else {
      item.appendChild(doc.createTextNode(String(topic)));
    }
    if (e.number != null && e.number !== '') {
      item.appendChild(doc.createTextNode(' (Q' + String(e.number).replace(/^Q/i, '') + ')'));
    }
    var summary = summaryText(e.summary);
    if (summary) {
      item.appendChild(doc.createTextNode(' — '));
      item.appendChild(el(doc, 'span', 'walrus-history-summary', summary));
    }
    return item;
  }

  // qnum: this dashboard's tag for the question (Q4), so two slots in one
  // card (the rule and video ratings) are told apart.
  function renderGroup(doc, label, entries, qnum) {
    var g = el(doc, 'div', 'walrus-history-group');
    var head = el(doc, 'p', 'walrus-history-label');
    if (qnum) {
      head.appendChild(el(doc, 'span', 'qtag', qnum));
      head.appendChild(doc.createTextNode(' '));
    }
    head.appendChild(doc.createTextNode(label));
    g.appendChild(head);
    entries.slice(0, MAX_PER_GROUP).forEach(function (e) { g.appendChild(renderItem(doc, e)); });
    return g;
  }

  function fillSlot(doc, slot, entries) {
    var valid = (Array.isArray(entries) ? entries : []).filter(function (e) {
      return e && typeof e === 'object' && (e.when === 'before' || e.when === 'after');
    });
    if (!valid.length) return false;
    var after = valid.filter(function (e) { return e.when === 'after'; }).sort(newestFirst);
    var before = valid.filter(function (e) { return e.when === 'before'; }).sort(newestFirst);
    var qnum = slot.getAttribute('data-qnum') || '';
    if (after.length) slot.appendChild(renderGroup(doc, 'Asked again', after, qnum));
    if (before.length) slot.appendChild(renderGroup(doc, 'Last time we asked', before, qnum));
    var withGroup = valid.filter(function (e) { return e.groupId; })[0];
    if (withGroup) {
      var p = el(doc, 'p', 'walrus-history-item');
      var a = el(doc, 'a', '', 'Compare every week side by side →');
      a.href = '/compare?group=' + encodeURIComponent(String(withGroup.groupId));
      p.appendChild(a);
      slot.appendChild(p);
    }
    slot.hidden = false;
    return true;
  }

  function markedIn(node, attr) {
    if (!node || node.nodeType !== 1) return [];
    var out = node.getAttribute(attr) != null ? [node] : [];
    return out.concat(Array.prototype.slice.call(node.querySelectorAll('[' + attr + ']')));
  }

  // A name without the tag some exports add: "Jane Citizen [SSW]" -> "Jane Citizen".
  function plainName(name) {
    return String(name || '').replace(/\s*\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
  }

  // Rows move to the end of their list, in the order they had. The People cards
  // are not moved: their CSS order has two sorts, and each puts alumni last.
  function markAlumni(rootNode, names) {
    var made = 0;
    if (!names.length) return made;
    markedIn(rootNode, 'data-respondent').forEach(function (node) {
      if (node.getAttribute('data-alumnus') != null) return;
      if (names.indexOf(plainName(node.getAttribute('data-respondent'))) === -1) return;
      node.setAttribute('data-alumnus', '');
      var list = node.parentNode;
      if (list && list.classList && (list.classList.contains('raw-list') || list.classList.contains('response-list'))) {
        list.appendChild(node);
      }
      made += 1;
    });
    return made;
  }

  // The portal stores a name without the tag some exports add ("Jane Citizen [SSW]"),
  // so try the name as written, then without the tag.
  function personHref(people, name) {
    var own = Object.prototype.hasOwnProperty;
    if (own.call(people, name)) return people[name];
    var plain = plainName(name);
    return plain && own.call(people, plain) ? people[plain] : null;
  }

  function linkNames(rootNode, people, doc) {
    if (!people || typeof people !== 'object') return 0;
    doc = doc || (rootNode && rootNode.ownerDocument) || root.document;
    if (!doc) return 0;
    var made = 0;
    markedIn(rootNode, 'data-person').forEach(function (node) {
      var parent = node.parentNode;
      if (!parent || node.getAttribute('data-person-linked') != null) return;
      if (parent.tagName === 'A') return;
      var name = node.getAttribute('data-person');
      var href = personHref(people, name);
      if (typeof href !== 'string' || !PERSON_HREF.test(href)) return;
      var a = doc.createElement('a');
      a.className = 'walrus-person-link' + (node.classList && node.classList.contains('avatar') ? ' walrus-person-link--face' : '');
      a.href = href;
      a.title = 'See ' + name + ' across every survey';
      a.addEventListener('click', function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); });
      node.setAttribute('data-person-linked', '');
      parent.insertBefore(a, node);
      a.appendChild(node);
      made += 1;
    });
    return made;
  }

  // Names inside Alpine <template x-if> blocks (an opened question or person) only
  // reach the page when opened, so link and mark those as they arrive.
  function watchForNames(doc, visit, MutationObserverCtor) {
    if (!MutationObserverCtor || !doc.body) return;
    try {
      new MutationObserverCtor(function (records) {
        records.forEach(function (r) {
          Array.prototype.forEach.call(r.addedNodes || [], function (n) {
            if (n.nodeType === 1) visit(n);
          });
        });
      }).observe(doc.body, { childList: true, subtree: true });
    } catch (e) { /* no observer: names added later stay plain text */ }
  }

  function start(opts) {
    var doc = opts && opts.document;
    var loc = (opts && opts.location) || {};
    var fetchFn = opts && opts.fetch;
    if (!doc || typeof fetchFn !== 'function') return Promise.resolve(false);
    if (loc.protocol !== 'https:' && loc.protocol !== 'http:') return Promise.resolve(false);
    var slug = slugFromPath(loc.pathname);
    if (!slug) return Promise.resolve(false);

    var request;
    try {
      request = fetchFn('/api/history/' + encodeURIComponent(slug), {
        // 'manual': an expired session's redirect to sign-in becomes a non-200
        // no-op instead of starting a sign-in from a background request
        credentials: 'same-origin', redirect: 'manual', headers: { Accept: 'application/json' },
      });
    } catch (e) { return Promise.resolve(false); }

    return Promise.resolve(request)
      .then(function (r) { return r && r.ok && r.status === 200 ? r.json() : null; })
      .then(function (data) {
        if (!data || typeof data !== 'object') return false;
        var questions = data.questions && typeof data.questions === 'object' ? data.questions : {};
        Array.prototype.forEach.call(doc.querySelectorAll('.walrus-history'), function (slot) {
          var qid = slot.getAttribute('data-qid');
          if (qid && Object.prototype.hasOwnProperty.call(questions, qid)) fillSlot(doc, slot, questions[qid]);
        });
        var people = data.people && typeof data.people === 'object' ? data.people : null;
        var alumni = (Array.isArray(data.alumni) ? data.alumni : []).map(plainName).filter(Boolean);
        if (people || alumni.length) {
          var visit = function (node) {
            if (people) linkNames(node, people, doc);
            markAlumni(node, alumni);
          };
          visit(doc.body);
          watchForNames(doc, visit, opts.MutationObserver);
        }
        if (alumni.length && opts.onAlumni) opts.onAlumni(alumni);
        return true;
      })
      .catch(function () { return false; });
  }

  var api = { start: start, linkNames: linkNames, markAlumni: markAlumni, plainName: plainName, fillSlot: fillSlot,
              auDate: auDate, slugFromPath: slugFromPath, summaryText: summaryText };

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.walrusHistory = api;
    if (root.document) {
      start({ document: root.document, location: root.location,
              fetch: root.fetch && root.fetch.bind(root), MutationObserver: root.MutationObserver,
              // kept as well as sent: Alpine may start after the answer arrives
              onAlumni: function (names) {
                root.walrusAlumni = names;
                root.dispatchEvent(new root.CustomEvent('walrus-alumni', { detail: names }));
              } });
    }
  }
})(this);
