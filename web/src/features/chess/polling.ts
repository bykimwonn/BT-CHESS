/**
 * Polling policy for the live board.
 *
 * These numbers are the single biggest lever on billed usage. One player sitting
 * on an open board used to fetch chat every 2.5 s (24 requests a minute), post
 * presence every 5 s, and keep doing both after the game had ended and while the
 * tab was hidden. Chess is a slow game being billed like a fast one: a move takes
 * seconds of human thought and chat is read, not streamed.
 *
 * So the expensive cadences apply only while the game is actually running and
 * the tab is actually visible. Everything here is a pure function of
 * `{ status, hidden }`, which means the policy can be unit-tested without a
 * browser, a timer or a network.
 */

/** Fast enough that the opponent's move feels immediate. */
export const BOARD_ACTIVE_MS = 1_200;
/**
 * A queued premove is the one moment where a second of latency is visible: the
 * player has already chosen their reply and is only waiting for the opponent's
 * move to land. This burst applies only while a premove sits in the queue, so it
 * costs nothing during ordinary play.
 */
export const BOARD_PREMOVE_MS = 350;
/** Waiting rooms, finished boards and error states: nothing is moving. */
export const BOARD_IDLE_MS = 5_000;
/** A hidden tab still notices the game advancing, cheaply. */
export const BOARD_HIDDEN_MS = 15_000;

/**
 * Chat is not a live feed. 10 s reads identically to a human reading a sentence,
 * and cuts the largest single source of requests by 75%.
 */
export const CHAT_ACTIVE_MS = 10_000;

export const PRESENCE_ACTIVE_MS = 5_000;
/**
 * Hidden but still in a game. Deliberately not zero: the server adjudicates a
 * one-sided disconnect after ~90 s, so a silently paused heartbeat would cost a
 * backgrounded player the game — a far worse outcome than the 12 requests/minute
 * this saves. One beat a minute keeps the opponent's "online" honest and the
 * abandonment rule satisfied, at 4x less traffic than the visible cadence.
 */
export const PRESENCE_HIDDEN_MS = 60_000;

export interface PollState {
  /** `null` while the first snapshot is still in flight. */
  status: string | null;
  hidden: boolean;
  /** A premove is waiting for the opponent's move: poll in a short burst. */
  premove?: boolean;
}

/** A game has stopped moving once a decision is known; `null` means "not yet". */
const decided = (status: string | null): boolean => status !== null && status !== 'active';

export function boardDelay({ status, hidden, premove = false }: PollState): number {
  if (hidden) return BOARD_HIDDEN_MS;
  if (status !== 'active') return BOARD_IDLE_MS;
  return premove ? BOARD_PREMOVE_MS : BOARD_ACTIVE_MS;
}

/** `null` means stop polling entirely until something changes. */
export function chatDelay({ status, hidden }: PollState): number | null {
  if (hidden) return null;
  if (decided(status)) return null;
  return CHAT_ACTIVE_MS;
}

/**
 * Presence deliberately survives a hidden tab: the opponent's board reads it, so
 * dropping it would show a false "offline" for a player who is merely looking at
 * another app. It stops only when the game is over.
 */
export function presenceDelay({ status, hidden }: PollState): number | null {
  if (decided(status)) return null;
  return hidden ? PRESENCE_HIDDEN_MS : PRESENCE_ACTIVE_MS;
}
