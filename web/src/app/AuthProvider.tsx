import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { PublicUser } from '@shared/contracts';
import { api, ApiError } from '../lib/api';

interface SessionResponse { user: PublicUser | null; csrfToken: string; mfaEnabled: boolean }
interface RegistrationResult {
  user: PublicUser;
  emailDelivery: { delivered: boolean; reason?: string; messageId?: string };
}
interface RegisterInput {
  username: string; email: string; password: string; displayName?: string;
  country?: string; countryShared?: boolean; timezone?: string; timezoneShared?: boolean;
  accountCurrency?: string;
}
interface GoogleResult { user: PublicUser; csrfToken: string; needsUsername: boolean }

interface AuthValue {
  user: PublicUser | null;
  mfaEnabled: boolean;
  loading: boolean;
  csrfToken: string;
  refresh: () => Promise<void>;
  login: (email: string, password: string, mfaCode?: string) => Promise<PublicUser>;
  /** Sign in with a Google ID token; true when a player name is still needed. */
  googleSignIn: (credential: string) => Promise<{ user: PublicUser; needsUsername: boolean }>;
  /** Finish a Google sign-up by choosing the name other players will see. */
  chooseUsername: (username: string) => Promise<PublicUser>;
  register: (input: RegisterInput) => Promise<RegistrationResult>;
  logout: () => Promise<void>;
  setMfaEnabled: (value: boolean) => void;
}

const AuthContext = createContext<AuthValue | null>(null);

/**
 * How long the boot session lookup waits before it gives up on one attempt, and
 * how many attempts it makes. The API is a free Render instance that sleeps:
 * the first request after a quiet spell can take half a minute to come back, and
 * a single failed attempt used to look exactly like being signed out.
 */
const SESSION_ATTEMPT_TIMEOUT_MS = 12_000;
const SESSION_ATTEMPTS = 4;
const RETRY_DELAYS_MS = [1_200, 2_500, 5_000];
/**
 * Once the boot lookup has failed for real — a phone on a bad network — the app
 * does not fall back to the signed-out shell. That shell is a *claim* about the
 * player's session, and an unanswered request is not evidence for it: showing
 * "Sign in" and then swapping the whole page for the dashboard two seconds later
 * is exactly the layout shift this build set out to remove. These are the quiet
 * re-attempts while the first answer is still missing.
 */
const QUIET_RETRY_DELAYS_MS = [1_500, 3_000, 6_000, 12_000, 20_000];

const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

/** The session, retrying only the failures a sleeping server produces. */
async function fetchSession(): Promise<SessionResponse> {
  let lastError: unknown;
  for (let attempt = 0; attempt < SESSION_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await wait(RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)]);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), SESSION_ATTEMPT_TIMEOUT_MS);
    try {
      return await api<SessionResponse>('/auth/session', { signal: controller.signal });
    } catch (error) {
      lastError = error;
      // A 401/403 is a real answer about this session: retrying cannot change it.
      if (error instanceof ApiError && error.status < 500) throw error;
    } finally { window.clearTimeout(timer); }
  }
  throw lastError ?? new Error('The server did not answer');
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [user, setUser] = useState<PublicUser | null>(null);
  const [mfaEnabled, setMfaEnabled] = useState(false);
  const [csrfToken, setCsrfToken] = useState('');
  const [loading, setLoading] = useState(true);

  /** True once a session answer has landed, so later blips never blank the UI. */
  const settled = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const session = await fetchSession();
      setUser(session.user);
      setMfaEnabled(session.mfaEnabled);
      setCsrfToken(session.csrfToken);
      settled.current = true;
    } catch (error) {
      // A 401 is the server saying "no session": that is an answer, and it is
      // answered immediately. Anything else (network, timeout, 5xx) is an
      // absence of an answer and must never be shown as being signed out.
      if (error instanceof ApiError && error.status === 401) {
        setUser(null); setMfaEnabled(false); setCsrfToken('');
        settled.current = true;
      } else throw error;
    } finally { setLoading(false); }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer = 0;
    let attempt = 0;
    const run = async () => {
      try {
        await refresh();
        // Session landed: nothing more to do until the tab wakes up again.
      } catch {
        if (cancelled) return;
        // Still unknown. Keep the app in its loading state and ask again quietly
        // rather than presenting a signed-out page that is probably wrong.
        const delay = QUIET_RETRY_DELAYS_MS[Math.min(attempt, QUIET_RETRY_DELAYS_MS.length - 1)];
        attempt += 1;
        timer = window.setTimeout(() => void run(), delay);
      }
    };
    void run();
    // Coming back to a phone that was asleep is the single most likely moment for
    // the session to be unknown, so re-ask then, and when the network returns.
    const wake = () => {
      if (document.visibilityState !== 'visible' || settled.current) return;
      window.clearTimeout(timer);
      void run();
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
    };
  }, [refresh]);

  const login = useCallback(async (email: string, password: string, mfaCode?: string) => {
    const session = await api<{ user: PublicUser; csrfToken: string }>('/auth/login', { method: 'POST', body: { email, password, mfaCode } });
    setUser(session.user); setCsrfToken(session.csrfToken);
    await refresh();
    return session.user;
  }, [refresh]);

  const googleSignIn = useCallback(async (credential: string) => {
    const result = await api<GoogleResult>('/auth/google', { method: 'POST', body: { credential } });
    setUser(result.user);
    setCsrfToken(result.csrfToken);
    // The user object is authoritative for whether a name is still needed, so a
    // reload lands on the same screen without trusting a URL parameter.
    return { user: result.user, needsUsername: Boolean(result.needsUsername ?? result.user.needsUsername) };
  }, []);

  const chooseUsername = useCallback(async (username: string) => {
    const result = await api<{ user: PublicUser; csrfToken: string }>('/auth/choose-username', {
      method: 'POST', body: { username },
    });
    setUser(result.user);
    if (result.csrfToken) setCsrfToken(result.csrfToken);
    return result.user;
  }, []);

  const register = useCallback(async (input: RegisterInput): Promise<RegistrationResult> => {
    const result = await api<RegistrationResult & { csrfToken: string }>('/auth/register', { method: 'POST', body: input });
    setUser(result.user); setCsrfToken(result.csrfToken);
    await refresh();
    return { user: result.user, emailDelivery: result.emailDelivery };
  }, [refresh]);

  const logout = useCallback(async () => {
    // Clear the local session first so the header and guarded routes update in
    // the same tick as the click, instead of waiting for the network round trip
    // (a slow logout used to leave the signed-in UI on screen for seconds).
    setUser(null); setMfaEnabled(false); setCsrfToken('');
    try {
      await api('/auth/logout', { method: 'POST', body: {} });
    } finally {
      // Cached wallet, game and profile data belongs to the account that just
      // signed out and must not survive into the next session.
      queryClient.clear();
    }
  }, [queryClient]);

  const value = useMemo<AuthValue>(() => ({
    user, mfaEnabled, loading, csrfToken, refresh, login, googleSignIn, chooseUsername,
    register, logout, setMfaEnabled,
  }), [user, mfaEnabled, loading, csrfToken, refresh, login, googleSignIn, chooseUsername, register, logout]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useOptionalAuth(): AuthValue | null {
  return useContext(AuthContext);
}

export function useAuth(): AuthValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside AuthProvider');
  return context;
}
