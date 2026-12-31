import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';

/**
 * "Continue with Google".
 *
 * The button is drawn by Google's own client so the player sees the sign-in
 * screen they already trust, and the token it hands back is verified on the
 * server. When the deployment has no GOOGLE_CLIENT_ID the whole thing renders
 * nothing at all — a button that cannot work is worse than no button.
 */

interface GoogleIdentity {
  accounts: {
    id: {
      initialize: (options: { client_id: string; callback: (response: { credential?: string }) => void; ux_mode?: 'popup' | 'redirect'; auto_select?: boolean }) => void;
      renderButton: (parent: HTMLElement, options: Record<string, unknown>) => void;
      disableAutoSelect: () => void;
    };
  };
}

declare global {
  interface Window { google?: GoogleIdentity }
}

const SCRIPT_ID = 'google-identity-client';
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

export function GoogleSignInButton({
  onCredential, disabled, label = 'continue_with',
}: {
  onCredential: (credential: string) => void;
  disabled?: boolean;
  label?: 'continue_with' | 'signin_with' | 'signup_with';
}) {
  const holder = useRef<HTMLDivElement | null>(null);
  const [clientId, setClientId] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const callback = useRef(onCredential);
  callback.current = onCredential;

  useEffect(() => {
    let cancelled = false;
    void api<{ clientId: string | null; enabled: boolean }>('/auth/google/config')
      .then((config) => { if (!cancelled && config.enabled && config.clientId) setClientId(config.clientId); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!clientId || !holder.current) return;
    let cancelled = false;
    void loadGoogleClient()
      .then(() => {
        if (cancelled || !holder.current || !window.google) return;
        window.google.accounts.id.initialize({
          client_id: clientId,
          ux_mode: 'popup',
          callback: (response) => {
            if (response.credential) callback.current(response.credential);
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
  }, [clientId, label]);

  if (!clientId) return null;
  return (
    <div className="stack" style={{ gap: '.4rem' }} data-testid="google-signin">
      <div ref={holder} style={{ display: 'flex', justifyContent: 'center', opacity: disabled ? 0.6 : 1 }} />
      {failed && <span className="field-hint">Google sign-in could not load. Use your email and password instead.</span>}
      <div className="row" style={{ alignItems: 'center', gap: '.5rem' }}>
        <span className="divider" style={{ flex: 1, margin: 0 }} />
        <span className="tiny muted">or</span>
        <span className="divider" style={{ flex: 1, margin: 0 }} />
      </div>
    </div>
  );
}
