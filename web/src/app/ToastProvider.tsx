import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode,
} from 'react';
import { Icon, type IconName } from '../components/Icon';

/**
 * Notifications.
 *
 * A toast is a glance, not a document: a badge, one line of title, one line of
 * detail, and a way to close it. It is frosted glass so the board underneath
 * stays readable, the progress bar shows exactly how long is left, and hovering
 * or pressing it stops the clock so nobody loses a message mid-read.
 */

export type ToastKind = 'info' | 'success' | 'warning' | 'error';

interface ToastItem {
  id: number;
  kind: ToastKind;
  title: string;
  message?: string;
  /** Milliseconds the toast stays up, used by the progress bar. */
  duration: number;
  leaving: boolean;
}

interface ToastValue {
  push: (kind: ToastKind, title: string, message?: string) => void;
  success: (title: string, message?: string) => void;
  error: (title: string, message?: string) => void;
  info: (title: string, message?: string) => void;
  warning: (title: string, message?: string) => void;
  clear: () => void;
}

const ToastContext = createContext<ToastValue | null>(null);
let nextId = 1;

/** Long enough to read a sentence, short enough not to sit in the way. */
const DURATIONS: Record<ToastKind, number> = {
  success: 4200,
  info: 5000,
  warning: 6500,
  // An error is the one thing a player may need to copy down or act on.
  error: 8000,
};

/** Never resume with a sliver: a toast that vanishes instantly looks like a bug. */
const MIN_RESUME_MS = 900;
const EXIT_MS = 180;

export const TOAST_ICONS: Record<ToastKind, IconName> = {
  success: 'check',
  info: 'info',
  warning: 'alert',
  error: 'alert',
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const timers = useRef(new Map<number, number>());
  /** How long the current run lasts, and when it began. */
  const spans = useRef(new Map<number, { duration: number; startedAt: number }>());
  /** Time left while a toast is paused or hovered. */
  const leftMs = useRef(new Map<number, number>());

  const remove = useCallback((id: number) => {
    const handle = timers.current.get(id);
    if (handle !== undefined) window.clearTimeout(handle);
    timers.current.delete(id);
    spans.current.delete(id);
    leftMs.current.delete(id);
    // Leave first, then take it out of the list, so the exit animation runs.
    setItems((list) => list.map((item) => (item.id === id ? { ...item, leaving: true } : item)));
    window.setTimeout(() => setItems((list) => list.filter((item) => item.id !== id)), EXIT_MS);
  }, []);

  const run = useCallback((id: number, duration: number) => {
    const existing = timers.current.get(id);
    if (existing !== undefined) window.clearTimeout(existing);
    spans.current.set(id, { duration, startedAt: Date.now() });
    timers.current.set(id, window.setTimeout(() => remove(id), duration));
  }, [remove]);

  /** Hovering or pressing holds the toast still: reading is not a race. */
  const pause = useCallback((id: number) => {
    const handle = timers.current.get(id);
    const span = spans.current.get(id);
    if (handle === undefined || !span) return;
    window.clearTimeout(handle);
    timers.current.delete(id);
    leftMs.current.set(id, Math.max(MIN_RESUME_MS, span.duration - (Date.now() - span.startedAt)));
  }, []);

  const resume = useCallback((id: number) => {
    const left = leftMs.current.get(id);
    if (left === undefined || timers.current.has(id)) return;
    leftMs.current.delete(id);
    run(id, left);
  }, [run]);

  // A failed sign-in must not leave its error on screen after a later attempt
  // succeeds, so callers can dismiss everything that is still visible.
  const clear = useCallback(() => {
    for (const handle of timers.current.values()) window.clearTimeout(handle);
    timers.current.clear();
    spans.current.clear();
    leftMs.current.clear();
    setItems([]);
  }, []);

  const push = useCallback((kind: ToastKind, title: string, message?: string) => {
    const id = nextId++;
    const duration = DURATIONS[kind];
    // Four is the most that fits above a phone's bottom bar; the oldest goes.
    setItems((list) => [...list.slice(-3), { id, kind, title, message, duration, leaving: false }]);
    run(id, duration);
  }, [run]);

  useEffect(() => () => {
    for (const handle of timers.current.values()) window.clearTimeout(handle);
    timers.current.clear();
  }, []);

  const value = useMemo<ToastValue>(() => ({
    push,
    success: (title, message) => push('success', title, message),
    error: (title, message) => push('error', title, message),
    info: (title, message) => push('info', title, message),
    warning: (title, message) => push('warning', title, message),
    clear,
  }), [push, clear]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      {/*
        One region, polite by default: a confirmation should not interrupt what a
        screen reader is already saying. An error is the exception — it is the one
        message that has to be heard — so the region turns assertive while one is
        on screen. The item carries no role of its own, because a second "alert"
        node on the page makes every other alert announcement ambiguous.
      */}
      <div
        className="toast-region"
        role="status"
        aria-live={items.some((item) => item.kind === 'error') ? 'assertive' : 'polite'}
      >
        {items.map((item) => (
          <div
            key={item.id}
            className={`toast toast-${item.kind}${item.leaving ? ' toast-leaving' : ''}`}
            data-testid="toast"
            data-kind={item.kind}
            onMouseEnter={() => pause(item.id)}
            onMouseLeave={() => resume(item.id)}
            onTouchStart={() => pause(item.id)}
            onTouchEnd={() => resume(item.id)}
            onFocus={() => pause(item.id)}
            onBlur={() => resume(item.id)}
          >
            <span className="toast-badge" aria-hidden="true">
              <Icon name={TOAST_ICONS[item.kind]} size={15} />
            </span>
            <div className="toast-body">
              <strong className="toast-title">{item.title}</strong>
              {item.message && <span className="toast-message">{item.message}</span>}
            </div>
            <button
              type="button"
              className="toast-close"
              aria-label="Dismiss notification"
              onClick={() => remove(item.id)}
            >×</button>
            <span
              className="toast-progress"
              style={{ animationDuration: `${item.duration}ms` }}
              aria-hidden="true"
            />
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastValue {
  const context = useContext(ToastContext);
  if (!context) throw new Error('useToast must be used inside ToastProvider');
  return context;
}
