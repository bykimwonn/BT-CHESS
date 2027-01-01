import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { connectionState, subscribeConnection, type ConnectionQuality } from '../lib/connection';

/**
 * The four-bar connection indicator.
 *
 * It lives in the header of every page and in the slim top bar of a live game,
 * and it is the *only* place connection trouble is reported: no red banner over
 * the board, no toast for a request that failed while a phone changed towers. Tap
 * it and it says, in words, what the bars mean.
 */

const QUALITY_TEXT: Record<ConnectionQuality, string> = {
  good: 'Good',
  slow: 'Slow',
  weak: 'Weak',
  offline: 'Offline',
};

export function SignalBars({ compact = false }: { compact?: boolean }) {
  const state = useSyncExternalStore(subscribeConnection, connectionState, connectionState);
  const [open, setOpen] = useState(false);
  const holder = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const close = (event: MouseEvent) => {
      if (!holder.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const summary = `${state.label} · ${state.detail}`;
  return (
    <div className={`signal ${compact ? 'signal-compact' : ''}`} ref={holder} data-testid="signal">
      <button type="button" className="signal-button" data-quality={state.quality}
        aria-label={`Connection: ${QUALITY_TEXT[state.quality]}, ${state.bars} of 4 bars`}
        aria-expanded={open} title={summary} onClick={() => setOpen((value) => !value)}>
        <span className="signal-bars" aria-hidden="true">
          {[1, 2, 3, 4].map((bar) => (
            <span key={bar} className={`signal-bar ${bar <= state.bars ? 'on' : ''}`} style={{ height: `${3 + bar * 2.5}px` }} />
          ))}
        </span>
        {!compact && <span className="signal-label" aria-hidden="true">{QUALITY_TEXT[state.quality]}</span>}
      </button>
      {open && (
        <div className="signal-popover" role="region" aria-label="Connection status">
          <strong>{state.label}</strong>
          <p className="tiny muted" style={{ margin: '.15rem 0 0' }}>{state.detail}</p>
          <p className="tiny muted" style={{ margin: '.3rem 0 0' }}>
            {state.quality === 'offline'
              ? 'The app keeps your last position on screen.'
              : 'Measured from the requests this page already makes — nothing extra is polled.'}
          </p>
        </div>
      )}
    </div>
  );
}
