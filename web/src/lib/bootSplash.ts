export const SPLASH_FADE_MS = 320;
export const SPLASH_FAILSAFE_MS = 4000;

type Timers = {
  document?: Document;
  /** Resolves after the app's first painted frame. */
  afterFirstPaint?: (run: () => void) => void;
  setTimeout?: (run: () => void, ms: number) => unknown;
  target?: Pick<Window, 'addEventListener'>;
};

/**
 * Fades out the pre-React splash (`#boot-splash` in web/index.html) and removes
 * it from the DOM once the React shell has painted. The splash is a handoff,
 * never a gate: if the first frame never arrives — a slow bundle, an offline
 * `/api/auth/session`, an uncaught error — the failsafe timer removes it anyway
 * and the app's own `<AppLoading />` takes over.
 *
 * Returns a function that clears it early (used by tests and the error hooks).
 */
export function handOffBootSplash(options: Timers = {}) {
  const doc = options.document ?? document;
  const afterFirstPaint = options.afterFirstPaint
    ?? ((run: () => void) => { requestAnimationFrame(() => requestAnimationFrame(run)); });
  const later = options.setTimeout ?? ((run: () => void, ms: number) => window.setTimeout(run, ms));
  const target = options.target ?? window;

  const splash = doc.getElementById('boot-splash');
  if (!splash) return () => {};

  let cleared = false;
  const clear = () => {
    if (cleared) return;
    cleared = true;
    splash.classList.add('is-hidden');
    later(() => splash.remove(), SPLASH_FADE_MS);
  };

  afterFirstPaint(clear);
  later(clear, SPLASH_FAILSAFE_MS);
  target.addEventListener('error', clear, { once: true });
  target.addEventListener('unhandledrejection', clear, { once: true });
  return clear;
}
