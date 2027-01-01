import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { keepPreviousData, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ToastProvider } from './app/ToastProvider';
import { ThemeProvider } from './app/ThemeProvider';
import { WallpaperProvider } from './app/WallpaperProvider';
import { AuthProvider } from './app/AuthProvider';
import { App } from './app/App';
import { ApiError } from './lib/api';
import { prefetchIdle } from './lib/prefetch';
import { warmEngineWhenIdle } from './lib/engineWarmup';
import { handOffBootSplash } from './lib/bootSplash';
import './styles/app.css';
import './styles/game.css';
import './styles/lobby.css';

const PRELOAD_RECOVERY_FLAG = 'unichess:preload-recovery-attempted';
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  // A chunk that fails to load after a deployment is the one case where a reload
  // genuinely helps — but yanking the page out from under a game in progress is
  // worse than the failure. So: never auto-reload. Show a quiet prompt the player
  // can act on when they are ready; the button clears stale caches, then reloads
  // exactly once. If the tab is backgrounded (the Android tab-switch case), wait
  // until the player is actually looking at the page before prompting at all.
  const showPrompt = () => {
    if (document.getElementById('unichess-update-prompt')) return;
    const bar = document.createElement('div');
    bar.id = 'unichess-update-prompt';
    bar.setAttribute('role', 'status');
    bar.style.cssText = 'position:fixed;left:50%;bottom:calc(12px + env(safe-area-inset-bottom));transform:translateX(-50%);z-index:9998;display:flex;gap:.6rem;align-items:center;background:#1b1e3a;color:#eef1ff;border:1px solid rgba(255,255,255,.18);border-radius:999px;padding:.55rem .6rem .55rem 1rem;box-shadow:0 12px 32px rgba(0,0,0,.45);font:500 14px/1.3 system-ui,sans-serif;max-width:min(92vw,34rem)';
    const text = document.createElement('span');
    text.textContent = 'A newer version could not finish loading. Your game is untouched.';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Refresh';
    button.style.cssText = 'border:0;border-radius:999px;padding:.45rem .9rem;background:#2563eb;color:#fff;font:700 14px/1.2 system-ui,sans-serif;cursor:pointer';
    button.addEventListener('click', () => {
      button.disabled = true;
      button.textContent = 'Refreshing…';
      void (async () => {
        try {
          if (window.sessionStorage.getItem(PRELOAD_RECOVERY_FLAG) !== '1') {
            // Set the guard before cleaning up so a failed reload cannot recurse.
            window.sessionStorage.setItem(PRELOAD_RECOVERY_FLAG, '1');
            if ('serviceWorker' in navigator) {
              const registrations = await navigator.serviceWorker.getRegistrations();
              await Promise.all(registrations.map((registration) => registration.unregister()));
            }
            if ('caches' in window) {
              const keys = await window.caches.keys();
              await Promise.all(keys.map((key) => window.caches.delete(key)));
            }
          }
        } catch { /* Reload even when browser storage cleanup is unavailable. */ }
        window.location.reload();
      })();
    });
    bar.append(text, button);
    document.body.appendChild(bar);
  };
  if (document.hidden) {
    document.addEventListener('visibilitychange', function onVisible() {
      if (!document.hidden) {
        document.removeEventListener('visibilitychange', onVisible);
        showPrompt();
      }
    });
  } else {
    showPrompt();
  }
});

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Retrying a 4xx only duplicates the request (every failing quote or
      // config lookup used to appear twice in the network tab). Retry a single
      // time, and only for failures that a retry can actually fix.
      retry: (failureCount, error) =>
        failureCount < 1 && !(error instanceof ApiError && error.status < 500),
      // A tab switch must never blank a screen back to a spinner: cached data
      // stays on screen while any background revalidation runs, and focus does
      // not trigger a refetch at all (polling queries still refresh themselves).
      refetchOnWindowFocus: false,
      staleTime: 15_000,
      gcTime: 10 * 60_000,
      placeholderData: keepPreviousData,
    },
    mutations: { retry: 0 },
  },
});

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => { void navigator.serviceWorker.register('/sw.js').catch((error) => console.warn('App offline support could not initialize', error)); }, { once: true });
}

const root = document.getElementById('root');
if (!root) throw new Error('Root element is missing');

// StrictMode is intentionally not used: double-mounting Web Workers and
// authenticated polling requests would duplicate work during development.
createRoot(root).render(
  <QueryClientProvider client={queryClient}>
    <ToastProvider>
      <ThemeProvider>
        <WallpaperProvider>
        <AuthProvider>
          <BrowserRouter>
            <App />
          </BrowserRouter>
        </AuthProvider>
        </WallpaperProvider>
      </ThemeProvider>
    </ToastProvider>
  </QueryClientProvider>,
);

// Hand the boot splash over to the first React frame before anything else runs:
// the prefetching below is best effort, and a throw there must never be able to
// pin the splash (see lib/bootSplash.ts).
handOffBootSplash();

// After the shell paints, warm the lobby and puzzle data for the likely next tap.
prefetchIdle(queryClient);
// Only on an explicitly 4g, unmetered connection (see engineWarmup).
warmEngineWhenIdle();
