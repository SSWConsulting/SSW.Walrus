import { readFileSync } from 'node:fs';

// The same walrus mark as the dashboards (templates/assets/walrus-logo.svg). Inline, so the CSS can animate it.
const WALRUS_SVG = readFileSync(new URL('../public/walrus-logo.svg', import.meta.url), 'utf8').trim();

export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// Australian date format, Brisbane time: the dashboards and the team both use it.
const auDate = (date) => new Intl.DateTimeFormat('en-AU', {
  day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Australia/Brisbane',
}).format(date);

function shell(title, body, user) {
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
</head>
<body>
<header class="topbar"><a href="/" class="brand"><img class="brand-ssw" src="/ssw-logo.png" alt="SSW"><span class="brand-divider" aria-hidden="true"></span><span class="walrus-mark" aria-hidden="true">${WALRUS_SVG}</span><span class="brand-text"><span class="brand-name">SSW.Walrus</span><span class="brand-sub">Survey Intelligence</span></span></a>${account}</header>
<main>${body}</main>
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
