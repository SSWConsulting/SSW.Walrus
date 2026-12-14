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

const NAV = [['/', 'Surveys', 'surveys'], ['/me', 'Me', 'me'], ['/people', 'People', 'people'], ['/compare', 'Compare', 'compare'], ['/rules', 'Rules', 'rules'], ['/insights', 'Insights', 'insights']];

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
<title>${escapeHtml(title)} · SSW.Walrus</title>
<link rel="icon" type="image/svg+xml" href="/walrus-logo.svg">
<link rel="stylesheet" href="/portal.css">
${styles.map((name) => `<link rel="stylesheet" href="/assets/${escapeHtml(name)}.css">`).join('\n')}
</head>
<body>
<header class="topbar"><a href="/" class="brand"><img class="brand-ssw" src="/ssw-logo.png" alt="SSW"><span class="brand-divider" aria-hidden="true"></span><span class="walrus-mark" aria-hidden="true">${WALRUS_SVG}</span><span class="brand-text"><span class="brand-name">SSW.Walrus</span><span class="brand-sub">Survey Intelligence</span></span></a>${nav}${account}</header>
<main${wide ? ' class="wide"' : ''}>${body}</main>
<script src="/walrus.js" defer></script>
</body>
</html>`;
}

export function surveysPage(surveys, user) {
  const items = surveys.length
    ? surveys.map((s) => `<li><a href="/${encodeURIComponent(s.slug)}/"><span class="title">${escapeHtml(s.title)}</span><span class="date">${escapeHtml(auDate(s.updated))}</span></a></li>`).join('')
    : '<li class="empty">No dashboards yet.</li>';
  return shell('Chewing the Fat dashboards', `<h1>Chewing the Fat dashboards</h1><p class="lead">Each week's survey digest, newest first.</p><ul class="surveys">${items}</ul>`, user);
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
  return shell('No history yet', '<section class="message"><h1>No history yet</h1><p>Walrus has not built its cross-survey history yet. The weekly dashboards still work.</p><a class="button" href="/">All dashboards</a></section>', user, { styles: ['portal-pages'] });
}
