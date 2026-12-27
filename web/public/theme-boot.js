/* Runs before first paint so a light-theme player never sees a dark flash (and
   vice versa). External rather than inline so the CSP can stay free of
   'unsafe-inline' for scripts. */
(function () {
  try {
    var raw = window.localStorage.getItem('rookstone.preferences.v1');
    var theme = raw ? JSON.parse(raw).theme : null;
    if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  } catch (error) { /* storage blocked: keep the default theme */ }
})();
