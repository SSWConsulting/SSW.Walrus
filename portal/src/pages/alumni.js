import { escapeHtml } from '../views.js';

// "Hide alumni" on the cross-survey pages. People who have left SSW are hidden unless ?alumni=show.
// The CTF dashboards show them by default, sorted last, with a box of their own (walrus-history.js).
// people.current is 0 for past staff. NULL (unknown, or a db built before the column) counts as current.

// The last alumni value wins: the box's form sends a hidden "show" first, then "hide" when ticked.
export const showAlumni = (url) => url?.searchParams.getAll('alumni').at(-1) === 'show';

// The person_keys of past staff. `exceptKey` (the signed-in person) is never one: they work at SSW now,
// even when the roster is out of date. A db with no `current` column has no alumni.
export function alumniKeys(db, exceptKey = '') {
  const hasCurrent = db.prepare('PRAGMA table_info(people)').all().some((c) => c.name === 'current');
  if (!hasCurrent) return new Set();
  return new Set(db.prepare('SELECT person_key FROM people WHERE current = 0').all()
    .map((p) => p.person_key).filter((key) => key !== exceptKey));
}

// The box, for inside a GET form. An unticked box sends nothing, so the hidden "show" comes first and
// a ticked box's "hide" overrides it. walrus.js submits the form when the box changes.
// label says what the count counts: people by default, or for example "Hide alumni comments".
export function alumniBox(show, count = 0, label = 'Hide alumni') {
  return `<input type="hidden" name="alumni" value="show"><label class="search-check"><input type="checkbox" name="alumni" value="hide" data-autosubmit${show ? '' : ' checked'}> ${escapeHtml(label)}${count ? ` (${count})` : ''}</label>`;
}

// The box in a form of its own, for a page with no search form. It keeps every other value of the
// page's address (lens, filters, page), so ticking it changes nothing else.
export function alumniForm(url, show, { count = 0, hash = '', label } = {}) {
  const kept = [...(url?.searchParams || [])].filter(([k]) => k !== 'alumni')
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`).join('');
  return `<form class="alumni-filter" method="get" action="${escapeHtml(`${url?.pathname || '/'}${hash}`)}">${kept}${alumniBox(show, count, label)}`
    + '<noscript><button type="submit">Apply</button></noscript></form>';
}
