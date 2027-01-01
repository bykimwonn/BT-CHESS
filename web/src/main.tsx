import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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

const PRELOAD_RECOVERY_FLAG = 'unichess:preload-recovery-attempted';
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  try {
    if (window.sessionStorage.getItem(PRELOAD_RECOVERY_FLAG) === '1') return;
    // Set this before any async cleanup so a failed reload cannot recurse.
    window.sessionStorage.setItem(PRELOAD_RECOVERY_FLAG, '1');
  } catch {
    // If session storage is blocked, don't auto-reload in a loop; the inline
    // splash fallback still offers a manual cache-clearing recovery button.
    return;
  }
  void (async () => {
    try {
      if ('serviceWorker' in navigator) {
        const registrations = await navigator.serviceWorker.getRegistrations();
        await Promise.all(registrations.map((registration) => registration.unregister()));
      }
      if ('caches' in window) {
        const keys = await window.caches.keys();
        await Promise.all(keys.map((key) => window.caches.delete(key)));
      }
    } catch { /* Reload even when browser storage cleanup is unavailable. */ }
    window.location.reload();
  })();
});

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Retrying a 4xx only duplicates the request (every failing quote or
      // config lookup used to appear twice in the network tab). Retry a single
      // time, and only for failures that a retry can actually fix.
      retry: (failureCount, error) =>
        failureCount < 1 && !(error instanceof ApiError && error.status < 500),
      refetchOnWindowFocus: false,
      staleTime: 15_000,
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
