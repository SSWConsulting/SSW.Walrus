// YakShaver Anywhere: the "Report a bug" widget, on the portal pages and the survey dashboards.
// walrus.js (portal) and the dashboard's /auth/me callback add this file only for a signed-in user,
// and only when /auth/me returns the widget config. They copy that config onto this script tag as
// data-walrus-yak-src and data-walrus-yak-key, so a dashboard file never holds a key and surge never
// loads the widget. Only the embed tag gets data-yak-key: embed.js looks for its own tag by that attribute.
//
// The recorder runs in its own YakShaver window (data-yak-recording-surface="window"). Every portal
// link is a full page load, and a full page load ends an inline recording. A window recording goes
// on while the reporter moves between pages, and each new page rejoins it through `resume`.
//
// The context goes into the work item, and the Walrus backlog is public: send where the reporter was,
// never who they are or what anyone answered.
(function () {
  var self = document.currentScript;
  var src = self && self.getAttribute('data-walrus-yak-src');
  var key = self && self.getAttribute('data-walrus-yak-key');
  if (!src || !key || document.querySelector('script[data-yak-key]')) return;

  function meta(name) {
    var tag = document.querySelector('meta[name="' + name + '"]');
    return tag ? tag.getAttribute('content') : null;
  }

  // Values must be flat strings, numbers, booleans or null (YakShaver's context limits).
  function context() {
    var survey = meta('walrus-survey');
    var values = {
      app: 'SSW.Walrus',
      page: survey ? 'dashboard' : 'portal',
      path: location.pathname + location.search,
      viewport: window.innerWidth + 'x' + window.innerHeight,
    };
    if (survey) {
      values.survey = survey;
      values.surveyDate = meta('walrus-date');
      values.chapter = location.hash.slice(1) || null;
    }
    return values;
  }

  var embed = document.createElement('script');
  embed.src = src;
  embed.async = true;
  embed.setAttribute('data-yak-key', key);
  embed.setAttribute('data-yak-recording-surface', 'window');
  embed.onload = function () {
    var api = window.YakShaverAnywhere;
    if (!api || typeof api.setContextCallbacks !== 'function') return;
    api.setContextCallbacks({
      start: context,
      // This page loaded while a recording ran: add where the reporter is now.
      resume: function () {
        api.attachContext(context(), { label: 'Opened ' + location.pathname + location.hash });
      },
      end: context,
      onError: function (error) { console.warn('YakShaver context was not sent.', error); },
    });
    // The dashboard chapters are hash links: no page load, so no resume.
    window.addEventListener('hashchange', function () {
      api.attachContext(context(), { label: 'Opened ' + (location.hash || 'the first chapter') });
    });
  };
  document.head.appendChild(embed);
})();
