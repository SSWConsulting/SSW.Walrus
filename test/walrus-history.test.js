// Tests for templates/assets/walrus-history.js — the dashboard's live
// "Last time we asked" slots and person-page name links. Loaded against a tiny
// hand-written DOM stub (no jsdom, no new dependencies).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const walrusHistory = require(path.join(__dirname, '..', 'templates', 'assets', 'walrus-history.js'));

// ---------------------------------------------------------------------------
// A DOM just big enough for the script: elements, text, attributes, hidden,
// classList, insertBefore/appendChild, and querySelectorAll for simple
// selectors (tag, .class, [attr], [attr="v"]).
// ---------------------------------------------------------------------------

class Node {
  constructor(nodeType) { this.nodeType = nodeType; this.parentNode = null; this.childNodes = []; }
  appendChild(child) { return this.insertBefore(child, null); }
  insertBefore(child, ref) {
    if (child.parentNode) child.parentNode.removeChild(child);
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (ref && i < 0) throw new Error('ref is not a child');
    if (ref) this.childNodes.splice(i, 0, child); else this.childNodes.push(child);
    child.parentNode = this;
    return child;
  }
  removeChild(child) {
    this.childNodes = this.childNodes.filter((c) => c !== child);
    child.parentNode = null;
    return child;
  }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
}

class Text extends Node {
  constructor(data) { super(3); this.data = String(data); }
  get textContent() { return this.data; }
}

class Element extends Node {
  constructor(tag) { super(1); this.tagName = tag.toUpperCase(); this.attrs = {}; this.listeners = {}; }
  getAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n) ? this.attrs[n] : null; }
  setAttribute(n, v) { this.attrs[n] = String(v); }
  hasAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n); }
  removeAttribute(n) { delete this.attrs[n]; }
  get hidden() { return this.hasAttribute('hidden'); }
  set hidden(v) { if (v) this.setAttribute('hidden', ''); else this.removeAttribute('hidden'); }
  get className() { return this.getAttribute('class') || ''; }
  set className(v) { this.setAttribute('class', v); }
  get href() { return this.getAttribute('href'); }
  set href(v) { this.setAttribute('href', v); }
  get title() { return this.getAttribute('title'); }
  set title(v) { this.setAttribute('title', v); }
  get classList() {
    const el = this;
    return {
      contains: (c) => el.className.split(/\s+/).includes(c),
      add: (c) => { if (!el.classList.contains(c)) el.className = (el.className + ' ' + c).trim(); },
    };
  }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  matches(sel) {
    let m;
    if ((m = /^\.([\w-]+)$/.exec(sel))) return this.classList.contains(m[1]);
    if ((m = /^\[([\w-]+)\]$/.exec(sel))) return this.hasAttribute(m[1]);
    if ((m = /^\[([\w-]+)="([^"]*)"\]$/.exec(sel))) return this.getAttribute(m[1]) === m[2];
    if ((m = /^([a-z]+)$/i.exec(sel))) return this.tagName === m[1].toUpperCase();
    throw new Error('stub cannot match selector ' + sel);
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => n.children.forEach((c) => { if (c.matches(sel)) out.push(c); walk(c); });
    walk(this);
    return out;
  }
}

function h(tag, attrs, ...kids) {
  const el = new Element(tag);
  Object.entries(attrs || {}).forEach(([k, v]) => el.setAttribute(k, v));
  kids.forEach((k) => el.appendChild(typeof k === 'string' ? new Text(k) : k));
  return el;
}

// A dashboard page: two beats with slots, a face + name, and a stranger's name.
function makePage() {
  const body = h('body', {},
    h('article', { class: 'ssw-card beat' },
      h('div', { class: 'walrus-history', 'data-qid': 'q2', 'data-qnum': 'Q2', hidden: '' }),
      h('div', { class: 'flex' },
        h('div', { class: 'avatar', 'data-person': 'Jane Citizen' }, 'JC'),
        h('p', { class: 'quote-attribution' }, '— ', h('span', { 'data-person': 'Jane Citizen' }, 'Jane Citizen')))),
    h('article', { class: 'ssw-card beat' },
      h('div', { class: 'walrus-history', 'data-qid': 'q3', hidden: '' })),
    h('p', {}, h('span', { 'data-person': 'Not Linked' }, 'Not Linked')));
  const document = {
    body,
    createElement: (t) => new Element(t),
    createTextNode: (t) => new Text(t),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
  };
  return { document, body };
}

const slotOf = (doc, qid) => doc.querySelectorAll('.walrus-history').find((s) => s.getAttribute('data-qid') === qid);
const links = (el) => el.querySelectorAll('a');

const HISTORY = {
  weekId: '2026-11-27-ctf-ai-cli-tools',
  surveyDate: '2026-11-27',
  questions: {
    q2: [
      { weekId: '2026-02-06-ctf-ai-tools', dashboardSlug: 'ai-tools-feb', surveyDate: '2026-02-06',
        topic: 'AI tools', qid: 'q3', number: 3, when: 'before', groupId: 'g-0123456789ab',
        summary: { type: 'choice', base: 38, top: [{ option: 'Copilot CLI', percent: 45 },
                                                   { option: 'Claude Code', percent: 30 }] } },
      { weekId: '2026-05-02-ctf-ai-cli', dashboardSlug: 'ai-cli-may', surveyDate: '2026-05-02',
        topic: 'AI CLIs', qid: 'q4', number: 4, when: 'before', groupId: 'g-0123456789ab',
        summary: { type: 'choice', base: 41, top: [{ option: 'Claude Code', percent: 63 }] } },
      { weekId: '2027-01-15-ctf-ai-cli-again', dashboardSlug: 'ai-cli-jan', surveyDate: '2027-01-15',
        topic: 'AI CLIs again', qid: 'q2', number: 2, when: 'after', groupId: 'g-0123456789ab',
        summary: { type: 'rating', mean: 4.2, responseCount: 40 } },
    ],
  },
  people: { 'Jane Citizen': '/people/jane-citizen' },
};

function okFetch(body, calls) {
  return (url, opts) => {
    calls.push({ url, opts });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  };
}

const PORTAL = { protocol: 'https:', pathname: '/ai-cli-tools/' };

test('test_history_script_noop_on_fetch_failure', async () => {
  for (const fetch of [
    () => Promise.reject(new TypeError('Failed to fetch')),
    () => Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ error: 'unknown' }) }),
    () => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({ error: 'no-history' }) }),
    () => Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('bad json')) }),
    () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(null) }),
  ]) {
    const { document, body } = makePage();
    await walrusHistory.start({ document, location: PORTAL, fetch });
    for (const s of document.querySelectorAll('.walrus-history')) {
      assert.equal(s.hidden, true);
      assert.equal(s.childNodes.length, 0);
    }
    assert.equal(links(body).length, 0, 'names unchanged');
    assert.equal(document.querySelectorAll('[data-person]')[0].parentNode.tagName, 'DIV');
  }
});

test('a missing fetch, a local file, or the site root is a no-op without a request', async () => {
  for (const location of [{ protocol: 'file:', pathname: '/Users/x/dashboard/index.html' },
                          { protocol: 'https:', pathname: '/' }]) {
    const { document, body } = makePage();
    const calls = [];
    await walrusHistory.start({ document, location, fetch: okFetch(HISTORY, calls) });
    assert.equal(calls.length, 0, location.pathname);
    assert.equal(links(body).length, 0);
  }
  const { document } = makePage();
  await walrusHistory.start({ document, location: PORTAL, fetch: undefined });
  assert.equal(slotOf(document, 'q2').hidden, true);
});

test('dashboard slug taken from the first path segment', async () => {
  for (const [pathname, want] of [['/ai-cli-tools/', '/api/history/ai-cli-tools'],
                                  ['/ai-cli-tools/index.html', '/api/history/ai-cli-tools'],
                                  ['/ai-cli-tools', '/api/history/ai-cli-tools'],
                                  ['/a%20b/', '/api/history/a%20b']]) {
    const { document } = makePage();
    const calls = [];
    await walrusHistory.start({ document, location: { protocol: 'https:', pathname }, fetch: okFetch(HISTORY, calls) });
    assert.equal(calls.length, 1, pathname);
    assert.equal(calls[0].url, want);
    assert.equal(calls[0].opts.credentials, 'same-origin');
    // an expired session must not follow the portal's redirect into a sign-in
    assert.equal(calls[0].opts.redirect, 'manual');
  }
});

test('fills slot with "Last time we asked" for before and "Asked again" for after, newest first, with a link to /compare?group=…', async () => {
  const { document } = makePage();
  await walrusHistory.start({ document, location: PORTAL, fetch: okFetch(HISTORY, []) });
  const slot = slotOf(document, 'q2');
  assert.equal(slot.hidden, false);
  const text = slot.textContent;

  // "Asked again" (the later week) comes first, then the earlier weeks, each newest first
  const again = text.indexOf('Asked again');
  const last = text.indexOf('Last time we asked');
  assert.ok(again >= 0 && last > again, text);
  const jan = text.indexOf('15/01/2027');
  const may = text.indexOf('02/05/2026');
  const feb = text.indexOf('06/02/2026');
  assert.ok(jan > again && jan < last, 'after-week under "Asked again"');
  assert.ok(may > last && feb > may, 'before-weeks newest first');

  // compact summaries: top options with %, base; or a rating mean
  assert.match(text, /Claude Code 63%/);
  assert.match(text, /Copilot CLI 45%, Claude Code 30%/);
  assert.match(text, /of 41/);
  assert.match(text, /Average 4\.2\/5 from 40/);
  assert.match(text, /Q4/);

  const hrefs = links(slot).map((a) => a.href);
  assert.ok(hrefs.includes('/compare?group=g-0123456789ab'), hrefs.join(' '));
  assert.ok(hrefs.includes('/ai-cli-may/'), hrefs.join(' '));
  assert.ok(hrefs.includes('/ai-cli-jan/'));
  assert.equal(hrefs.filter((x) => x.startsWith('/compare')).length, 1, 'one compare link per slot');

  // each group label carries this dashboard's question tag, so two slots in one card are told apart
  const tags = slot.querySelectorAll('.qtag');
  assert.equal(tags.length, 2);
  assert.ok(tags.every((t) => t.textContent === 'Q2'));

  // a question with no history keeps its slot hidden and empty
  assert.equal(slotOf(document, 'q3').hidden, true);
  assert.equal(slotOf(document, 'q3').childNodes.length, 0);
});

test('alumni rows are marked and moved last in their list, once; cards and staff stay put', async () => {
  const row = (name) => h('div', { class: 'raw-row', 'data-respondent': name }, name);
  const list = h('div', { class: 'raw-list' }, row('Ann Left'), row('Bob Here'), row('Cy Left [SSW]'), row('Di Here'));
  const cards = h('div', { class: 'flex' }, row('Ann Left'), row('Bob Here'));
  const { document, body } = makePage();
  body.appendChild(list);
  body.appendChild(cards);
  const told = [];
  let observed;
  const Observer = function (cb) { observed = cb; this.observe = () => {}; };
  await walrusHistory.start({ document, location: PORTAL, MutationObserver: Observer, onAlumni: (n) => told.push(n),
                              fetch: okFetch({ ...HISTORY, alumni: ['Ann Left', 'Cy Left'] }, []) });
  const names = (el) => el.children.map((c) => c.getAttribute('data-respondent'));
  assert.deepEqual(names(list), ['Bob Here', 'Di Here', 'Ann Left', 'Cy Left [SSW]']);
  assert.deepEqual(names(cards), ['Ann Left', 'Bob Here'], 'cards are ordered by CSS');
  assert.equal(body.querySelectorAll('[data-alumnus]').length, 3);
  assert.deepEqual(told, [['Ann Left', 'Cy Left']]);
  assert.equal(walrusHistory.markAlumni(body, ['Ann Left', 'Cy Left']), 0, 'a moved row is not moved again');

  // a list that opens later is sorted as it arrives
  const later = h('div', { class: 'response-list' }, row('Ann Left'), row('Bob Here'));
  body.appendChild(later);
  observed([{ addedNodes: [later] }]);
  assert.deepEqual(names(later), ['Bob Here', 'Ann Left']);
});

test('no alumni in the answer (an older portal, or none that week) leaves the page alone', async () => {
  for (const alumni of [undefined, [], 'nope']) {
    const { document, body } = makePage();
    body.appendChild(h('div', { class: 'raw-list' }, h('div', { 'data-respondent': 'Jane Citizen' })));
    let told = 0;
    await walrusHistory.start({ document, location: PORTAL, fetch: okFetch({ ...HISTORY, alumni }, []), onAlumni: () => { told += 1; } });
    assert.equal(told, 0);
    assert.equal(body.querySelectorAll('[data-alumnus]').length, 0);
  }
});

test('a No option carries a cross, as everywhere else on the dashboard', () => {
  const text = (option) => walrusHistory.summaryText({ type: 'choice', base: 0, top: [{ option, percent: 40 }] });
  assert.equal(text('No'), '❌ No 40%');
  assert.equal(text('No – I prefer feedback at the end'), '❌ No – I prefer feedback at the end 40%');
  for (const other of ['Yes', 'None', 'No idea', 'Not yet']) assert.equal(text(other), other + ' 40%');
});

test('several later weeks are listed newest first under "Asked again"', async () => {
  const { document } = makePage();
  const later = (date, slug) => ({ ...HISTORY.questions.q2[2], surveyDate: date, dashboardSlug: slug });
  const body = { questions: { q2: [later('2027-01-15', 'jan'), later('2027-06-04', 'jun'), later('2027-03-05', 'mar')] } };
  await walrusHistory.start({ document, location: PORTAL, fetch: okFetch(body, []) });
  const hrefs = links(slotOf(document, 'q2')).map((a) => a.href);
  assert.deepEqual(hrefs.slice(0, 3), ['/jun/', '/mar/', '/jan/']);
});

test('only "Last time we asked" when every week is before; no compare link without a group id', async () => {
  const { document } = makePage();
  const body = { ...HISTORY, questions: { q2: HISTORY.questions.q2.slice(0, 2).map(({ groupId, ...e }) => e) } };
  await walrusHistory.start({ document, location: PORTAL, fetch: okFetch(body, []) });
  const slot = slotOf(document, 'q2');
  assert.equal(slot.hidden, false);
  assert.doesNotMatch(slot.textContent, /Asked again/);
  assert.match(slot.textContent, /Last time we asked/);
  assert.equal(links(slot).filter((a) => a.href.startsWith('/compare')).length, 0);
});

test('data is written as text, never parsed as markup; hrefs are built, not trusted', async () => {
  const { document } = makePage();
  const evil = { ...HISTORY.questions.q2[1], topic: '<img src=x onerror=alert(1)>',
                 dashboardSlug: 'x"/><script>', groupId: 'g&x=1',
                 summary: { type: 'choice', base: 3, top: [{ option: '<b>bold</b>', percent: 100 }] } };
  const body = { questions: { q2: [evil] },
                 people: { 'Jane Citizen': 'javascript:alert(1)', 'Not Linked': 'https://evil.example/' } };
  await walrusHistory.start({ document, location: PORTAL, fetch: okFetch(body, []) });
  const slot = slotOf(document, 'q2');
  const all = slot.querySelectorAll('img').length + slot.querySelectorAll('script').length + slot.querySelectorAll('b').length;
  assert.equal(all, 0);
  assert.match(slot.textContent, /<img src=x onerror=alert\(1\)>/);
  const hrefs = links(slot).map((a) => a.href);
  assert.ok(hrefs.includes('/x%22%2F%3E%3Cscript%3E/'), hrefs.join(' '));
  assert.ok(hrefs.includes('/compare?group=g%26x%3D1'), hrefs.join(' '));
  assert.equal(links(document.body).filter((a) => a.classList.contains('walrus-person-link')).length, 0,
    'only /people/ hrefs become name links');
});

test('wraps marked names in links from the people map', async () => {
  const { document, body } = makePage();
  await walrusHistory.start({ document, location: PORTAL, fetch: okFetch(HISTORY, []) });
  const marked = document.querySelectorAll('[data-person]');
  const jane = marked.filter((el) => el.getAttribute('data-person') === 'Jane Citizen');
  assert.equal(jane.length, 2);
  for (const el of jane) {
    const a = el.parentNode;
    assert.equal(a.tagName, 'A');
    assert.equal(a.href, '/people/jane-citizen');
    assert.ok(a.classList.contains('walrus-person-link'));
    assert.equal(a.textContent, el.textContent, 'the visible name is unchanged');
  }
  // the face gets the round focus ring variant
  assert.ok(jane[0].parentNode.classList.contains('walrus-person-link--face'));
  assert.ok(!jane[1].parentNode.classList.contains('walrus-person-link--face'));
  // a link click does not also toggle a collapsible card it sits in
  let stopped = false;
  jane[0].parentNode.listeners.click[0]({ stopPropagation: () => { stopped = true; } });
  assert.ok(stopped);
  // a name not in the map stays plain text
  const other = marked.find((el) => el.getAttribute('data-person') === 'Not Linked');
  assert.equal(other.parentNode.tagName, 'P');
  // running again never double-wraps
  walrusHistory.linkNames(document.body, HISTORY.people);
  assert.equal(links(body).filter((a) => a.classList.contains('walrus-person-link')).length, 2);
});

test('auDate turns YYYY-MM-DD into DD/MM/YYYY', () => {
  assert.equal(walrusHistory.auDate('2026-05-02'), '02/05/2026');
  assert.equal(walrusHistory.auDate('nonsense'), 'nonsense');
});

test('a name the export tagged ("Jane Citizen [SSW]") links to the person stored without the tag', () => {
  const body = h('body', {}, h('p', {}, h('span', { 'data-person': 'Jane Citizen [SSW]' }, 'Jane Citizen [SSW]')));
  const document = { body, createElement: (t) => new Element(t), createTextNode: (t) => new Text(t),
    querySelectorAll: (sel) => body.querySelectorAll(sel) };
  assert.equal(walrusHistory.linkNames(body, HISTORY.people, document), 1);
  assert.equal(body.querySelectorAll('a')[0].href, '/people/jane-citizen');
});
