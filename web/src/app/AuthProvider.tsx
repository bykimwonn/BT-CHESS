import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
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

  const refresh = useCallback(async () => {
    try {
      const session = await fetchSession();
      setUser(session.user);
      setMfaEnabled(session.mfaEnabled);
      setCsrfToken(session.csrfToken);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        setUser(null); setMfaEnabled(false); setCsrfToken('');
      } else throw error;
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { void refresh().catch(() => setLoading(false)); }, [refresh]);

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
