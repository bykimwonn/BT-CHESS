import { io, type Socket } from 'socket.io-client';
import { cookie, socketOrigin } from './api';

/**
 * One shared socket for tournament announcements.
 *
 * The tournament list is public, so a new event is announced in the lobby room
 * rather than to a named player. When the deployment has no socket endpoint the
 * listener simply never fires and the list's own polling keeps it fresh — the
 * socket is an accelerator, never the only way to hear about a change.
 */

let socket: Socket | null = null;
let connecting: Socket | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    try { listener(); } catch { /* a bad listener must not break the others */ }
  }
}

function ensureSocket(): Socket | null {
  if (socket) return socket;
  if (connecting) return connecting;
  const origin = socketOrigin();
  if (!origin) return null;
  // The realtime endpoint requires a session, so a signed-out visitor is not
  // given a socket that can only fail. Their list stays fresh through polling.
  if (typeof document !== 'undefined' && !cookie('rs_csrf')) return null;
  connecting = io(origin, {
    path: '/socket.io',
    transports: ['websocket', 'polling'],
    withCredentials: true,
    reconnection: true,
    reconnectionAttempts: 3,
    autoConnect: true,
  });
  connecting.on('connect', () => {
    connecting?.emit('challenge:subscribe', {}, () => undefined);
  });
  connecting.on('tournaments:changed', () => emit());
  // A socket that cannot connect must not be remembered as "the" socket. A
  // serverless host offers no realtime endpoint at all, and a dead object left
  // here would stop every later mount from trying. The list polls on its own, so
  // letting go quietly is safe.
  const drop = () => {
    socket = null;
    connecting = null;
  };
  connecting.on('reconnect_failed', drop);
  connecting.on('disconnect', (reason) => {
    if (reason === 'io server disconnect') drop();
  });
  socket = connecting;
  return socket;
}

/**
 * Call `listener` whenever an event is created, started, ended or cancelled.
 * Returns an unsubscribe function; the socket closes when the last listener goes.
 */
export function onTournamentsChanged(listener: () => void): () => void {
  listeners.add(listener);
  ensureSocket();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && socket) {
      socket.disconnect();
      socket = null;
      connecting = null;
    }
  };
}
