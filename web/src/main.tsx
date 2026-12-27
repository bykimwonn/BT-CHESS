import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ToastProvider } from './app/ToastProvider';
import { ThemeProvider } from './app/ThemeProvider';
import { AuthProvider } from './app/AuthProvider';
import { App } from './app/App';
import { ApiError } from './lib/api';
import { prefetchIdle } from './lib/prefetch';
import { warmEngineWhenIdle } from './lib/engineWarmup';
import './styles/app.css';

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
        <AuthProvider>
          <BrowserRouter>
            <App />
          </BrowserRouter>
        </AuthProvider>
      </ThemeProvider>
    </ToastProvider>
  </QueryClientProvider>,
);

// After the shell paints, warm the lobby and puzzle data for the likely next tap.
prefetchIdle(queryClient);
// Only on an explicitly 4g, unmetered connection (see engineWarmup).
warmEngineWhenIdle();

// Hand the boot splash over to the first React frame: two frames of rAF means
// the shell is laid out, so the fade reveals the app rather than an empty body.
const splash = document.getElementById('boot-splash');
if (splash) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    splash.classList.add('is-hidden');
    window.setTimeout(() => splash.remove(), 320);
  }));
}
