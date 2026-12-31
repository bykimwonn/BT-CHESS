import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../app/AuthProvider';
import { useToast } from '../app/ToastProvider';
import { PageHeader } from '../components/PageHeader';
import { landingPath } from '../lib/safeNext';

/**
 * The one thing a Google sign-up still needs: a name.
 *
 * It is a single field with a plain answer underneath — free or taken — so the
 * player never types a name, submits, and then learns it was already used.
 */

type Availability = { available: boolean; reason: string | null };

export function ChooseUsernamePage() {
  const { user, chooseUsername } = useAuth();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const [username, setUsername] = useState('');
  const [check, setCheck] = useState<Availability | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);

  const next = params.get('next');
  const trimmed = username.trim();
  // The same rule the server enforces, so the message appears while typing
  // rather than after a round trip.
  const shape = useMemo(() => {
    if (!trimmed) return null;
    if (trimmed.length < 3) return 'Use at least 3 characters.';
    if (trimmed.length > 24) return 'Use at most 24 characters.';
    if (!/^[a-zA-Z][a-zA-Z0-9_]+$/.test(trimmed)) {
      return 'Start with a letter, then letters, numbers or underscores.';
    }
    return null;
  }, [trimmed]);

  useEffect(() => {
    if (!trimmed || shape) { setCheck(null); return; }
    let cancelled = false;
    setChecking(true);
    const timer = window.setTimeout(() => {
      void api<Availability>(`/auth/username-available?username=${encodeURIComponent(trimmed)}`)
        .then((result) => { if (!cancelled) setCheck(result); })
        .catch(() => { if (!cancelled) setCheck(null); })
        .finally(() => { if (!cancelled) setChecking(false); });
    }, 300);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [trimmed, shape]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (shape) { toast.error('Check your player name', shape); return; }
    setBusy(true);
    try {
      const updated = await chooseUsername(trimmed);
      toast.success('You are ready to play', `Other players will see ${updated.username}.`);
      navigate(landingPath(next, updated), { replace: true });
    } catch (error) {
      toast.error('That name did not work', errorMessage(error));
    } finally { setBusy(false); }
  };

  return (
    <div className="container container-narrow">
      <PageHeader eyebrow="Almost there" title="Pick your player name"
        description="This is the name on your board, your results and the leaderboard. You can keep it for as long as you like." />
      <div className="card">
        <form className="stack" noValidate onSubmit={(e) => void submit(e)}>
          <label className="field">
            <span className="field-label">Player name</span>
            <input
              className="input"
              value={username}
              maxLength={24}
              autoFocus
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder={user?.username && !user.username.startsWith('player_') ? user.username : 'QueensGambit'}
              aria-describedby="player-name-hint"
              onChange={(e) => setUsername(e.target.value)}
            />
            <span className="field-hint" id="player-name-hint">
              3–24 letters, numbers or underscores, starting with a letter.
            </span>
          </label>

          <div aria-live="polite" className="small" data-testid="username-availability">
            {shape && <span className="field-error">{shape}</span>}
            {!shape && trimmed && checking && <span className="muted">Checking…</span>}
            {!shape && trimmed && !checking && check && (
              check.available
                ? <span style={{ color: 'var(--success)' }}>“{trimmed}” is free.</span>
                : <span className="field-error">{check.reason ?? 'That name is already taken.'}</span>
            )}
          </div>

          <button className="btn btn-primary" type="submit" disabled={busy || !trimmed || !!shape || check?.available === false}>
            {busy ? <span className="loading" /> : null}
            Save my name
          </button>
        </form>
      </div>
    </div>
  );
}
