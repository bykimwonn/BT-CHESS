/* Runs before first paint so a light-theme player never sees a dark flash (and
   vice versa). External rather than inline so the CSP can stay free of
   'unsafe-inline' for scripts. */
(function () {
  try {
    var raw = window.localStorage.getItem('rookstone.preferences.v1');
    var theme = raw ? JSON.parse(raw).theme : null;
    if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
    // Keep the browser chrome in step with the theme; the meta tag ships with
    // the dark indigo so a dark-theme player never sees a white toolbar.
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta && theme === 'light') meta.setAttribute('content', '#f4f6fd');
    else if (meta && theme === 'dark') meta.setAttribute('content', '#0f1024');
  } catch (error) { /* storage blocked: keep the default theme */ }
})();
