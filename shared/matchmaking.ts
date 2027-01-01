/**
 * Shared shapes for one-tap quick match, player search and direct challenges.
 *
 * These are the only things the browser and the server must agree on to the
 * millisecond or to the letter. Everything here is either a timing rule that
 * both sides act on (the fallback offer, the stale-ticket window) or a shape the
 * browser renders. The rules that matter for fairness — who may accept, what a
 * staked challenge may be, when a rating changes — live on the server and are
 * not configurable from here.
 */

/** A queued ticket whose tab has not said anything for this long is not a candidate. */
export const QUICK_MATCH_STALE_MS = 30_000;
/** How often the browser refreshes the ticket while it waits. */
export const QUICK_MATCH_POLL_MS = 2_000;
/** After this long in the queue, the bot offer appears. The player is never moved automatically. */
export const QUICK_MATCH_BOT_AFTER_MS = 12_000;
/**
 * How many unfinished games one player may have open at once. A single forgotten
 * game used to blocked both Quick Match and Direct Challenges with no way to find
 * it; eight concurrent boards is generous while keeping a lobby sane.
 */
export const MAX_ACTIVE_GAMES = 8;
/** Direct challenges are short-lived on purpose: they exist to start a game now. */
export const DIRECT_CHALLENGE_TTL_MS = 5 * 60_000;
/** Open challenges keep their older, longer life. */
export const OPEN_CHALLENGE_TTL_MS = 20 * 60_000;
/** How many unresolved direct challenges one player may have outstanding. */
export const DIRECT_CHALLENGE_PENDING_LIMIT = 3;
/** The same pair may not be re-challenged inside this window. */
export const DIRECT_CHALLENGE_REPEAT_MS = 5 * 60_000;
/** Rated direct games one pair may count in a day before their rematches are casual. */
export const DIRECT_RATED_PAIR_DAILY_CAP = 3;

/** The four one-tap controls. The key is what the button shows. */
export const QUICK_CONTROLS = [
  { key: '1+0', baseMs: 60_000, incrementMs: 0, category: 'bullet' },
  { key: '3+2', baseMs: 180_000, incrementMs: 2_000, category: 'blitz' },
  { key: '5+0', baseMs: 300_000, incrementMs: 0, category: 'blitz' },
  { key: '10+0', baseMs: 600_000, incrementMs: 0, category: 'rapid' },
] as const;

export type QuickControlKey = (typeof QUICK_CONTROLS)[number]['key'];

/**
 * What the queue is doing. `matched` is terminal and carries the game; the
 * browser must open it rather than start anything of its own.
 */
export type QuickMatchState =
  | { status: 'idle' }
  | { status: 'queued'; ticketId: string; queuedAt: number }
  | { status: 'matched'; gameId: string }
  | { status: 'cancelled' }
  | { status: 'expired' };

/** What `DELETE /api/matchmaking` answers: cancelling and being matched are one decision. */
export type CancelMatchResult =
  | { status: 'cancelled' }
  | { status: 'matched'; gameId: string };

/** How a bot game came to exist. Only `ladder` games can win a crown. */
export type BotGameSource = 'ladder' | 'quick_fallback' | 'practice';

/**
 * Presence as other players are allowed to see it.
 *
 * `online` and `recent` are deliberately coarse: an exact last-seen time is a
 * tracking signal, and it is not needed to decide whether to send a challenge.
 */
export type PresenceState = 'online' | 'recent' | 'hidden';

/** The *only* fields player search may return. */
export interface PlayerSearchResult {
  username: string;
  displayName: string;
  rating: number;
  presence: PresenceState;
}

export interface PlayerSearchResponse {
  query: string;
  items: PlayerSearchResult[];
}

/** A bot suggested as the fallback for a given control. */
export interface BotFallbackOffer {
  botId: string;
  name: string;
  avatar: string;
  level: number;
  /** Why this level, in plain words. Never an implied Elo. */
  note: string;
}

/** Settings a player owns about being found and challenged. */
export interface SearchPrivacySettings {
  hideOnlineStatus: boolean;
  allowDirectChallenges: boolean;
}
