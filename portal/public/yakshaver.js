// YakShaver Anywhere: the "Report a bug" widget, on the portal pages and the survey dashboards.
// walrus.js (portal) and the dashboard's /auth/me callback add this file only for a signed-in user,
// and only when /auth/me returns the widget config. They copy that config onto this script tag as
// data-walrus-yak-src and data-walrus-yak-key, so a dashboard file never holds a key and surge never
// loads the widget. Only the embed tag gets data-yak-key: embed.js looks for its own tag by that attribute.
//
// The recorder runs in its own YakShaver window (data-yak-recording-surface="window"). Every portal
// link is a full page load, and a full page load ends an inline recording. A window recording goes
// on while the reporter moves between pages. YakShaver takes host context only from the inline
// recorder, so Walrus sends none: the recording and the reporter's words carry the place.
(function () {
  var self = document.currentScript;
  var src = self && self.getAttribute('data-walrus-yak-src');
  var key = self && self.getAttribute('data-walrus-yak-key');
  if (!src || !key || document.querySelector('script[data-yak-key]')) return;

  var embed = document.createElement('script');
  embed.src = src;
  embed.async = true;
  embed.setAttribute('data-yak-key', key);
  embed.setAttribute('data-yak-recording-surface', 'window');
  document.head.appendChild(embed);
})();
