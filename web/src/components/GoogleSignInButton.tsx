import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';

/**
 * "Continue with Google".
 *
 * The button is drawn by Google's own client so the player sees the sign-in
 * screen they already trust, and the token it hands back is verified on the
 * server. When the deployment has no GOOGLE_CLIENT_ID the whole thing renders
 * nothing at all — a button that cannot work is worse than no button.
 *
 * Two delivery modes, because one of them does not survive a phone:
 *
 * - **popup** (`postMessage` back to this window) is the desktop flow.
 * - **redirect** (a real form POST to `/api/auth/google/redirect`, which sets the
 *   session and sends the browser back into the app) is what an embedded or
 *   mobile browser gets. In WhatsApp, Instagram, a WebView or Android Chrome the
 *   popup often closes without ever delivering its message, and the player is
 *   left on a spinner forever. A top-level navigation cannot be dropped that way.
 *
 * Both modes are also given a deadline: if nothing arrives, the button says so in
 * words and points at the password form instead of waiting silently.
 */

interface GoogleIdentity {
  accounts: {
    id: {
      initialize: (options: {
        client_id: string;
        callback: (response: { credential?: string }) => void;
        ux_mode?: 'popup' | 'redirect';
        login_uri?: string;
        auto_select?: boolean;
        cancel_on_tap_outside?: boolean;
      }) => void;
      renderButton: (parent: HTMLElement, options: Record<string, unknown>) => void;
      disableAutoSelect: () => void;
    };
  };
}

declare global {
  interface Window { google?: GoogleIdentity }
}

interface GoogleConfig {
  clientId: string | null;
  enabled: boolean;
  /** Absolute URL Google's redirect mode posts to. */
  redirectUri?: string;
  redirectPath?: string;
}

const SCRIPT_ID = 'google-identity-client';
/** How long a popup may stay silent before the button admits it is stuck. */
export const GOOGLE_POPUP_TIMEOUT_MS = 45_000;

let scriptPromise: Promise<void> | null = null;

function loadGoogleClient(): Promise<void> {
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise<void>((resolve, reject) => {
    const existing = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null;
    if (existing) {
      if (window.google?.accounts?.id) resolve();
      else existing.addEventListener('load', () => resolve());
      existing.addEventListener('error', () => reject(new Error('Google sign-in could not load')));
      return;
    }
    const script = document.createElement('script');
    script.id = SCRIPT_ID;
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Google sign-in could not load'));
    document.head.appendChild(script);
  });
  return scriptPromise;
}

/**
 * Is this a browser where a popup cannot hand its answer back?
 *
 * Mobile browsers are treated as redirect-first even when they are not embedded:
 * the cost of a full navigation is one page load, and the cost of a dropped
 * popup is a player who cannot sign in at all.
 */
export function prefersRedirectFlow(userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent): boolean {
  const ua = userAgent;
  if (!ua) return false;
  // In-app browsers and WebViews.
  if (/(FBAN|FBAV|FB_IAB|Instagram|Line\/|WhatsApp|MicroMessenger|Snapchat|Twitter|GSA\/|; wv\)|WebView)/i.test(ua)) return true;
  // Android Chrome, iOS Safari and everything else that is a phone or tablet.
  return /Android|iPhone|iPad|iPod|Mobile Safari|Opera Mini|IEMobile/i.test(ua);
}

export function GoogleSignInButton({
  onCredential, disabled, label = 'continue_with',
}: {
  onCredential: (credential: string) => void;
  disabled?: boolean;
  label?: 'continue_with' | 'signin_with' | 'signup_with';
}) {
  const holder = useRef<HTMLDivElement | null>(null);
  const [config, setConfig] = useState<GoogleConfig | null>(null);
  const [failed, setFailed] = useState(false);
  const [stalled, setStalled] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const callback = useRef(onCredential);
  callback.current = onCredential;
  const timer = useRef(0);
  const mode = prefersRedirectFlow() ? 'redirect' : 'popup';

  useEffect(() => {
    let cancelled = false;
    void api<GoogleConfig>('/auth/google/config')
      .then((next) => { if (!cancelled && next.enabled && next.clientId) setConfig(next); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  // A stalled popup is cleared as soon as the tab comes back to the front: if
  // the player is looking at this page again and no credential arrived, the flow
  // is over and pretending otherwise just wastes their time.
  useEffect(() => {
    if (mode !== 'popup' || !waiting) return undefined;
    const onFocus = () => {
      window.setTimeout(() => {
        if (timer.current === 0) setStalled(true);
      }, 1_200);
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [mode, waiting]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  useEffect(() => {
    if (!config?.clientId || !holder.current) return undefined;
    let cancelled = false;
    const clientId = config.clientId;
    void loadGoogleClient()
      .then(() => {
        if (cancelled || !holder.current || !window.google) return;
        window.google.accounts.id.initialize({
          client_id: clientId,
          ux_mode: mode,
          ...(mode === 'redirect' && config.redirectUri ? { login_uri: config.redirectUri } : {}),
          cancel_on_tap_outside: true,
          callback: (response) => {
            if (!response.credential) { setWaiting(false); return; }
            window.clearTimeout(timer.current);
            timer.current = 0;
            setWaiting(false);
            callback.current(response.credential);
          },
        });
        window.google.accounts.id.renderButton(holder.current, {
          type: 'standard',
          theme: 'outline',
          size: 'large',
          text: label,
          shape: 'pill',
          logo_alignment: 'left',
          width: 320,
        });
      })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [config?.clientId, config?.redirectUri, label, mode]);

  /** Every tap on Google's own button starts the deadline. */
  const armDeadline = () => {
    if (mode !== 'popup') return;
    setStalled(false);
    setWaiting(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = 0;
      setWaiting(false);
      setStalled(true);
    }, GOOGLE_POPUP_TIMEOUT_MS);
  };

  if (!config?.clientId) return null;
  return (
    <div className="stack" style={{ gap: '.4rem' }} data-testid="google-signin" data-mode={mode}>
      {/* The deadline is armed from the wrapper so it does not depend on how
          Google draws its own iframe inside. */}
      <div ref={holder} onClick={armDeadline} onKeyDown={armDeadline}
        style={{ display: 'flex', justifyContent: 'center', opacity: disabled ? 0.6 : 1 }} />
      {waiting && !stalled && (
        <span className="field-hint" data-testid="google-waiting">
          Waiting for Google to hand the sign-in back… If nothing happens in a few seconds, use the options below.
        </span>
      )}
      {stalled && (
        <span className="field-hint" data-testid="google-stalled">
          Google sign-in did not come back. Try again — or sign in with your email and password below.
        </span>
      )}
      {failed && (
        <span className="field-hint" data-testid="google-failed">
          Google sign-in could not load. Use your email and password instead.
        </span>
      )}
      <div className="row" style={{ alignItems: 'center', gap: '.5rem' }}>
        <span className="divider" style={{ flex: 1, margin: 0 }} />
        <span className="tiny muted">or</span>
        <span className="divider" style={{ flex: 1, margin: 0 }} />
      </div>
    </div>
  );
}
