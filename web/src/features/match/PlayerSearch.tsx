import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import {
  QUICK_CONTROLS,
  type PlayerSearchResponse, type PlayerSearchResult, type PresenceState,
} from '@shared/matchmaking';
import type { ChallengeView, TimeControl } from '@shared/contracts';
import { api, errorMessage } from '../../lib/api';
import { useAuth } from '../../app/AuthProvider';
import { useToast } from '../../app/ToastProvider';
import { Icon } from '../../components/Icon';

/**
 * Find a player by name and invite them to a game.
 *
 * Signed-out visitors get nothing at all — not an empty list, not a hint — because
 * the endpoint is signed-in only and the search box is not shown to them. Typing
 * is debounced, and every response carries the query it answered: a slow reply
 * for `an` that arrives after a fast reply for `anna` is dropped instead of
 * replacing the newer results. That is the whole bug this guard exists for.
 */

const DEBOUNCE_MS = 250;
const MIN_QUERY = 2;

export const PRESENCE_LABEL: Record<PresenceState, string> = {
  online: 'Online',
  recent: 'Recently active',
  hidden: 'Hidden',
};

/** Controls offered for a direct challenge. Stakes are deliberately absent. */
const CHALLENGE_CONTROLS: Array<{ key: string; label: string; timeControl: TimeControl }> =
  QUICK_CONTROLS.map((entry) => ({
    key: entry.key,
    label: entry.key,
    timeControl: { category: entry.category, baseMs: entry.baseMs, incrementMs: entry.incrementMs },
  }));

export function PlayerSearch({ variant = 'inline', autoFocus = false }: { variant?: 'inline' | 'header'; autoFocus?: boolean }) {
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [text, setText] = useState('');
  const [items, setItems] = useState<PlayerSearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [challenging, setChallenging] = useState<string | null>(null);
  const [open, setOpen] = useState(variant === 'inline');
  // The query that produced `items`; used to decide whether a reply is current.
  const seq = useRef(0);

  useEffect(() => {
    const query = text.trim();
    if (query.length < MIN_QUERY) {
      seq.current += 1;
      setItems([]); setLoading(false); setError(null);
      return undefined;
    }
    const ticket = ++seq.current;
    setLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const result = await api<PlayerSearchResponse>(`/users/search?q=${encodeURIComponent(query)}&limit=10`);
        if (ticket !== seq.current) return; // a newer query has been typed
        // The answer must be for this text, not merely the latest one to arrive.
        if (result.query.trim().toLowerCase() !== query.toLowerCase()) return;
        setItems(result.items);
        setError(null);
      } catch (failure) {
        if (ticket !== seq.current) return;
        setItems([]);
        setError(errorMessage(failure));
      } finally {
        if (ticket === seq.current) setLoading(false);
      }
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [text]);

  if (!user) return null;

  const body = (
    <div className={`player-search ${variant}`}>
      <label className="player-search-field">
        <Icon name="user" size={15} />
        <input
          className="input"
          type="search"
          placeholder="Find a player…"
          aria-label="Find a player by username"
          value={text}
          autoFocus={autoFocus}
          onChange={(event) => setText(event.target.value)}
        />
        {loading && <span className="loading" aria-hidden="true" />}
      </label>
      {text.trim().length > 0 && text.trim().length < MIN_QUERY && (
        <p className="tiny muted" style={{ margin: '.35rem 0 0' }}>Type one more character.</p>
      )}
      {error && <p className="tiny" role="alert" style={{ margin: '.35rem 0 0' }}>{error}</p>}
      {items.length > 0 && (
        <ul className="search-results" aria-label="Player results">
          {items.map((entry) => (
            <li key={entry.username} className="search-result">
              <Link className="search-result-name" to={`/profile/${encodeURIComponent(entry.username)}`}>
                <strong>{entry.displayName || entry.username}</strong>
                <span className="tiny muted">@{entry.username} · {entry.rating}</span>
              </Link>
              <span className={`presence presence-${entry.presence}`}>{PRESENCE_LABEL[entry.presence]}</span>
              <button
                type="button"
                className="btn btn-sm"
                aria-label={`Challenge ${entry.username}`}
                onClick={() => setChallenging(challenging === entry.username ? null : entry.username)}
              >
                Challenge
              </button>
              {challenging === entry.username && (
                <ChallengeForm
                  username={entry.username}
                  onSent={() => {
                    setChallenging(null);
                    toast.success('Invitation sent', `${entry.username} has five minutes to answer.`);
                    void queryClient.invalidateQueries({ queryKey: ['challenges'] });
                  }}
                  onError={(message) => toast.error('Could not send the invitation', message)}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {!loading && !error && text.trim().length >= MIN_QUERY && items.length === 0 && (
        <p className="tiny muted" style={{ margin: '.35rem 0 0' }}>No players match that name.</p>
      )}
    </div>
  );

  if (variant !== 'header') return body;
  return (
    <div className="header-search">
      <button className="btn btn-icon btn-ghost" aria-label="Find a player" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <Icon name="user" size={19} />
      </button>
      {open && <div className="header-search-popover" role="region" aria-label="Player search">{body}</div>}
    </div>
  );
}

/**
 * The invitation itself: a time control, rated or casual, and nothing else.
 *
 * There is no stake field, and the server refuses a direct challenge that carries
 * one — an invite between two people should never take money without the exact
 * terms hash both sides reviewed.
 */
function ChallengeForm({ username, onSent, onError }: {
  username: string;
  onSent: () => void;
  onError: (message: string) => void;
}) {
  const [timeKey, setTimeKey] = useState<string>(CHALLENGE_CONTROLS[2]?.key ?? '5+0');
  const [rated, setRated] = useState(true);
  const [sending, setSending] = useState(false);
  const control = CHALLENGE_CONTROLS.find((entry) => entry.key === timeKey) ?? CHALLENGE_CONTROLS[0];

  const send = async () => {
    setSending(true);
    try {
      const result = await api<{ challenge: ChallengeView }>('/challenges', {
        method: 'POST',
        body: {
          kind: 'direct',
          opponentUsername: username,
          timeControl: control.timeControl,
          stakeCents: 0,
          rated,
          ratingRange: 300,
          creatorColor: 'random',
        },
      });
      if (result.challenge) onSent();
    } catch (failure) {
      onError(errorMessage(failure));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="challenge-form" role="group" aria-label={`Invite ${username}`}>
      <div className="segmented segmented-sm">
        {CHALLENGE_CONTROLS.map((entry) => (
          <button key={entry.key} type="button" aria-pressed={entry.key === timeKey} onClick={() => setTimeKey(entry.key)}>
            {entry.label}
          </button>
        ))}
      </div>
      <label className="checkbox tiny">
        <input type="checkbox" checked={rated} onChange={(event) => setRated(event.target.checked)} />
        Rated
      </label>
      <button type="button" className="btn btn-sm btn-primary" disabled={sending} onClick={() => void send()}>
        {sending ? <span className="loading" /> : 'Send invite'}
      </button>
    </div>
  );
}
