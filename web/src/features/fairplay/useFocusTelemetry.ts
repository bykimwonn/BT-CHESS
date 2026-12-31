import { useCallback, useEffect, useRef } from 'react';
import type { FairPlayTelemetryEvent } from '@shared/contracts';
import { api } from '../../lib/api';
import { useToast } from '../../app/ToastProvider';

/**
 * Focus telemetry for live games.
 *
 * The browser only reports *what happened on this device*: the tab was hidden, the
 * window lost focus, the viewport shrank like a split screen, or something was
 * copied. All judgement lives on the server, and every signal is advisory — a
 * single switch away for a call is explicitly not an accusation.
 *
 * Events are batched and flushed every few seconds so a game never turns into a
 * stream of requests, and a failed flush is dropped rather than retried forever.
 */
const FLUSH_MS = 8_000;
/** A flicker shorter than this is not worth reporting at all. */
const MIN_AWAY_MS = 400;
/** A viewport that loses this share of its size mid-game suggests split screen. */
const RESIZE_SHARE = 0.22;
const MAX_QUEUE = 200;

export interface FocusTelemetry {
  /** Something was copied from the board or the notation. */
  noteCopy: () => void;
  /** The context menu was opened over the board. */
  noteContextMenu: () => void;
}

export function useFocusTelemetry(options: {
  gameId: string;
  /** A live game this player is actually playing. */
  active: boolean;
  /** Staked games get the repeated-switch nudge; free games stay silent. */
  staked: boolean;
  /** True while it is this player's move: the moment a second phone would be picked up. */
  ownTurn: boolean;
  /**
   * How many half-moves the game has. Stamped onto the start of an away span so
   * the server can attribute it to the turn it happened on, even though the
   * batch is only delivered a few seconds later.
   */
  ply: number;
}): FocusTelemetry {
  const { gameId, active, staked, ownTurn, ply } = options;
  // Read inside event handlers, which outlive any single render.
  const ownTurnRef = useRef(ownTurn);
  ownTurnRef.current = ownTurn;
  const plyRef = useRef(ply);
  plyRef.current = Math.max(0, Math.trunc(ply) || 0);
  const toast = useToast();
  const queue = useRef<FairPlayTelemetryEvent[]>([]);
  /** The away span currently open, if any, and which signal opened it. */
  const awaySpan = useRef<{
    startedAt: number; type: 'visibility_hidden' | 'window_blur'; ownTurn: boolean; atPly: number;
  } | null>(null);
  const awayCount = useRef(0);
  const nudged = useRef(false);
  const viewport = useRef({ width: 0, height: 0 });

  const record = useCallback((event: FairPlayTelemetryEvent) => {
    if (queue.current.length >= MAX_QUEUE) return;
    queue.current.push(event);
  }, []);

  const flush = useCallback(async () => {
    if (!queue.current.length) return;
    const events = queue.current.splice(0, 40);
    try {
      await api(`/games/${gameId}/fair-play/telemetry`, { method: 'POST', body: { events } });
    } catch {
      // Telemetry is best effort: a dropped batch must never disturb the game.
    }
  }, [gameId]);

  const noteAway = useCallback((ownTurn: boolean) => {
    // The nudge is for a pattern that repeats on the player's own move, not for
    // life happening while the opponent is thinking.
    if (!ownTurn) return;
    awayCount.current += 1;
    // One calm line, once, and only where money is on the table.
    if (staked && awayCount.current >= 3 && !nudged.current) {
      nudged.current = true;
      toast.info('Keep this tab active', 'Please keep this tab active during staked games.');
    }
  }, [staked, toast]);

  useEffect(() => {
    if (!active || typeof document === 'undefined') return;
    viewport.current = { width: window.innerWidth, height: window.innerHeight };

    /**
     * A tab switch fires both `blur` and `visibilitychange`, so the two are
     * collapsed into one away span: it opens on the first signal that the player
     * has left and closes when the document is visible *and* focused again.
     *
     * A span is reported as a start (so the server can say which turn it began
     * on) and an end carrying the duration. A flicker shorter than
     * `MIN_AWAY_MS` is not reported at all — it is not evidence of anything.
     */
    const settle = () => {
      const hidden = document.visibilityState === 'hidden';
      const blurred = !document.hasFocus();
      if (hidden || blurred) {
        if (!awaySpan.current) {
          awaySpan.current = {
            startedAt: Date.now(),
            type: hidden ? 'visibility_hidden' : 'window_blur',
            ownTurn: ownTurnRef.current,
            // The turn the player left on, not the turn they came back to.
            atPly: plyRef.current,
          };
        }
        return;
      }
      const span = awaySpan.current;
      awaySpan.current = null;
      if (!span) return;
      const duration = Date.now() - span.startedAt;
      if (duration < MIN_AWAY_MS) return;
      record({ type: span.type, atPly: span.atPly });
      record({ type: span.type === 'visibility_hidden' ? 'visibility_visible' : 'window_focus', durationMs: duration });
      noteAway(span.ownTurn);
    };
    const onResize = () => {
      const next = { width: window.innerWidth, height: window.innerHeight };
      const previous = viewport.current;
      viewport.current = next;
      if (!previous.width || !previous.height) return;
      const widthDrop = (previous.width - next.width) / previous.width;
      const heightDrop = (previous.height - next.height) / previous.height;
      const significant = Math.max(widthDrop, heightDrop) >= RESIZE_SHARE;
      // A phone keyboard shrinks the page while a text field has focus; that is
      // typing, not a floating app over the board.
      const target = document.activeElement as HTMLElement | null;
      const hasFocusedInput = !!target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
      record({
        type: 'viewport_resize',
        detail: { significant, hasFocusedInput, width: next.width, height: next.height },
      });
    };

    document.addEventListener('visibilitychange', settle);
    window.addEventListener('blur', settle);
    window.addEventListener('focus', settle);
    window.addEventListener('resize', onResize);
    const timer = window.setInterval(() => void flush(), FLUSH_MS);
    return () => {
      document.removeEventListener('visibilitychange', settle);
      window.removeEventListener('blur', settle);
      window.removeEventListener('focus', settle);
      window.removeEventListener('resize', onResize);
      window.clearInterval(timer);
      void flush();
    };
  }, [active, flush, noteAway, record]);

  const noteCopy = useCallback(() => { if (active) record({ type: 'copy_attempt' }); }, [active, record]);
  const noteContextMenu = useCallback(() => { if (active) record({ type: 'contextmenu' }); }, [active, record]);

  return { noteCopy, noteContextMenu };
}
