import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// The same walrus mark as the dashboards (templates/assets/walrus-logo.svg). Inline, so the CSS can animate it.
const WALRUS_SVG = readFileSync(new URL('../public/walrus-logo.svg', import.meta.url), 'utf8').trim();

export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// Australian date format, Brisbane time: the dashboards and the team both use it.
export const auDate = (date) => new Intl.DateTimeFormat('en-AU', {
  day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Australia/Brisbane',
}).format(date);

// A file under portal/public with ?v=<content hash>. The server sends these files with max-age=3600,
// so a new deploy must give a changed file a new URL, or browsers keep the old copy for an hour.
const versions = new Map();
export function versioned(path) {
  if (!versions.has(path)) {
    let v = '';
    try { v = `?v=${createHash('sha256').update(readFileSync(new URL(`../public${path}`, import.meta.url))).digest('hex').slice(0, 10)}`; } catch { /* a missing file is served as before */ }
    versions.set(path, `${path}${v}`);
  }
  return versions.get(path);
}

const NAV = [['/', 'CTFs', 'surveys'], ['/people', 'People', 'people'], ['/compare', 'Compare', 'compare'], ['/rules', 'Rules', 'rules'], ['/insights', 'Insights', 'insights']];

// Every portal page. `styles` names extra stylesheets under /assets/ (e.g. 'people' -> /assets/people.css);
// `active` marks the current section in the nav; `wide` widens <main> for tables and grids.
export function shell(title, body, user, { styles = [], active = '', wide = false } = {}) {
  const nav = user
    ? `<nav class="sections">${NAV.map(([href, label, key]) => `<a href="${href}"${key === active ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</nav>`
    : '';
  const account = user
    ? `<form class="account" method="post" action="/auth/logout"><span>${escapeHtml(user.email)}</span><button type="submit">Sign out</button></form>`
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Walrus - ${escapeHtml(title)}</title>
<link rel="icon" type="image/svg+xml" href="/walrus-logo.svg">
<link rel="stylesheet" href="${versioned('/portal.css')}">
${styles.map((name) => `<link rel="stylesheet" href="${escapeHtml(versioned(`/assets/${name}.css`))}">`).join('\n')}
</head>
<body>
<header class="topbar"><a href="/" class="brand"><img class="brand-ssw" src="/ssw-logo.png" alt="SSW"><span class="brand-divider" aria-hidden="true"></span><span class="walrus-mark" aria-hidden="true">${WALRUS_SVG}</span><span class="brand-text"><span class="brand-name">SSW.Walrus</span><span class="brand-sub">CTF Intelligence</span></span></a>${nav}${account}</header>
<main${wide ? ' class="wide"' : ''}>${body}</main>
<script src="${versioned('/walrus.js')}" defer></script>
</body>
</html>`;
}

// The plain list from the reports container, for a portal with no walrus.db yet.
export function surveysPage(surveys, user, url = null) {
  const paged = paginate(surveys, url, 25);
  const items = surveys.length
    ? paged.items.map((s) => `<li><a href="/${encodeURIComponent(s.slug)}/"><span class="title">${escapeHtml(s.title)}</span><span class="date">${escapeHtml(auDate(s.updated))}</span></a></li>`).join('')
    : '<li class="empty">No dashboards yet.</li>';
  return shell('Chewing the Fats', `<h1>Chewing the Fat dashboards</h1><p class="lead">Each week's Chewing the Fat digest, newest first.</p><ul class="surveys">${items}</ul>${pager(paged, url, 'Chewing the Fats')}`, user);
}

export function messagePage(title, message, action = '') {
  return shell(title, `<section class="message"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${action}</section>`);
}

export const signInButton = '<a class="button" href="/auth/login">Sign in with SSW</a>';

const initialsOf = (name) => String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');

// A round profile photo, or initials when there is none. No inline styles (the page CSP forbids them):
// size comes from the class, one of 24 / 32 / 48 / 96.
export function avatar(name, photoUrl, px = 32) {
  const size = [24, 32, 48, 96].includes(px) ? px : 32;
  return photoUrl
    ? `<img class="avatar avatar-${size}" src="${escapeHtml(photoUrl)}" alt="" width="${size}" height="${size}" loading="lazy">`
    : `<span class="avatar avatar-${size} avatar-initials" aria-hidden="true">${escapeHtml(initialsOf(name))}</span>`;
}

// What a cross-survey page shows before the first walrus.db exists.
export function noHistoryPage(user) {
  return shell('No history yet', '<section class="message"><h1>No history yet</h1><p>Walrus has not built its history across Chewing the Fats yet. The weekly dashboards still work.</p><a class="button" href="/">All dashboards</a></section>', user, { styles: ['portal-pages'] });
}

// One page of a list that grows. `?page=` picks it: missing or not a number is page 1, past the end is
// the last page. `from` and `to` count from 1, for "21–40 of 389".
export function paginate(items, url, size) {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const asked = Number(url?.searchParams.get('page'));
  const page = Number.isInteger(asked) && asked > 1 ? Math.min(asked, pages) : 1;
  const start = (page - 1) * size;
  const shown = items.slice(start, start + size);
  return { items: shown, page, pages, total: items.length, from: shown.length ? start + 1 : 0, to: start + shown.length };
}

// The same address on page n. Every other query value (search, year, alumni) stays.
export function pageHref(url, n, hash = '') {
  const params = new URLSearchParams(url?.search || '');
  if (n > 1) params.set('page', String(n));
  else params.delete('page');
  return `${url?.pathname || '/'}${params.size ? `?${params}` : ''}${hash}`;
}

// Previous, the page numbers (the first, the last and two each side of this one), Next, and
// "21–40 of 389 {noun}". Nothing when everything fits on one page.
export function pager({ page, pages, total, from, to }, url, noun = 'shown', hash = '') {
  if (pages <= 1) return '';
  const link = (n, label, rel = '') => `<a href="${escapeHtml(pageHref(url, n, hash))}"${rel ? ` rel="${rel}"` : ''}${n === page && !rel ? ' aria-current="page"' : ''}>${label}</a>`;
  const numbers = [];
  for (let n = 1; n <= pages; n += 1) {
    if (n === 1 || n === pages || Math.abs(n - page) <= 2) numbers.push(`<li>${link(n, n)}</li>`);
    else if (numbers.at(-1) !== '<li class="gap">…</li>') numbers.push('<li class="gap">…</li>');
  }
  const prev = page > 1 ? link(page - 1, 'Previous', 'prev') : '<span class="off">Previous</span>';
  const next = page < pages ? link(page + 1, 'Next', 'next') : '<span class="off">Next</span>';
  return `<nav class="pager" aria-label="Pages">${prev}<ol>${numbers.join('')}</ol>${next}`
    + `<span class="muted small pager-count">${from}–${to} of ${total} ${escapeHtml(noun)}</span></nav>`;
}
