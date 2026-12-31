import type { Queryable } from '../db/client.js';

/**
 * One question, asked in one place: may money leave this player's wallet right
 * now?
 *
 * There are two payout paths — the manual mobile-money queue an operator presses
 * by hand, and a provider-confirmed withdrawal that completes on its own. Both
 * have to give the same answer, or a restricted player simply takes the door
 * nobody is watching. The rule lives here so neither path can drift.
 *
 * It is deliberately a database query rather than a service call: the check has
 * to run inside the same transaction that posts the payout, so a review that
 * opens a second earlier is still seen.
 */

export interface FairPlayHold {
  /** Why the payout waits, in words an operator can act on. */
  reason: string;
  /** Open reviews on staked games this player won. */
  openWinReviews: number;
  /** 'restricted', 'review' or 'restrict' when the whole account is flagged. */
  accountHold: string | null;
}

/**
 * The reviews that matter are the ones on a game the player **won** for a stake:
 * that is a payout with a question mark over it. A loss needs no hold.
 */
const OPEN_WIN_REVIEWS = `
  SELECT COUNT(*)::int FROM match_reviews mr JOIN games g ON g.id = mr.game_id
   WHERE mr.status IN ('open', 'reviewing') AND g.status = 'finished'
     AND g.terms IS NOT NULL AND COALESCE((g.terms->>'stakeCents')::int, 0) > 0
     AND ((g.white_id = $1 AND g.result = 'white') OR (g.black_id = $1 AND g.result = 'black'))
`;

/**
 * The account-level flag, in the same words everywhere: a player on a losing run
 * is still under review, and the next win does not clear it.
 */
const ACCOUNT_HOLD = `
  COALESCE((
    SELECT CASE WHEN p.status = 'restricted' THEN p.status
                WHEN p.tier IN ('restrict', 'review') THEN p.tier
                ELSE NULL END
      FROM player_fair_play_state p WHERE p.user_id = $1
  ), NULL)
`;

/** The hold on this player's payouts, or null when there is nothing to stop. */
export async function fairPlayHoldFor(db: Queryable, userId: string): Promise<FairPlayHold | null> {
  const result = await db.query<{ win_reviews: number; account_hold: string | null }>(
    `SELECT (${OPEN_WIN_REVIEWS}) AS win_reviews, (${ACCOUNT_HOLD}) AS account_hold`,
    [userId],
  );
  const row = result.rows[0];
  const openWinReviews = Number(row?.win_reviews ?? 0);
  const accountHold = row?.account_hold ? String(row.account_hold) : null;
  if (!openWinReviews && !accountHold) return null;
  const reason = openWinReviews
    ? `an open fair-play review on a staked win (${openWinReviews})`
    : `a fair-play review in progress (${accountHold})`;
  return { reason, openWinReviews, accountHold };
}
