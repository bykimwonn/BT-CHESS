/**
 * Money Berserk.
 *
 * Two players may agree that Berserk is *available* in a game. Each of them may
 * then, separately, *activate* it before their own first move. Consent is not
 * activation, and neither player can be charged for a choice they did not make.
 *
 * The money is small and fixed on purpose: it is a side bet between the two
 * players, not a multiplier on the stake. All amounts are integer cents.
 */

export type Side = 'white' | 'black';
export type BerserkResult = 'white' | 'black' | 'draw' | 'void';

/** Additional cents reserved per consenting player: the most they can lose. */
export const BERSERK_RESERVE_CENTS = 30;

export interface BerserkTransfer {
  from: Side;
  to: Side;
  cents: number;
  /** Shown to players and stored with the ledger transaction. */
  reason: string;
}

/**
 * The complete payout table from the specification. Every combination is here,
 * including the ones that move nothing, so a caller can never fall through to an
 * accidental transfer.
 */
export function berserkTransfers(
  result: BerserkResult,
  activated: { white: boolean; black: boolean },
): BerserkTransfer[] {
  const none = !activated.white && !activated.black;
  if (none) return [];
  if (result === 'void') return [];

  if (activated.white && activated.black) {
    if (result === 'draw') return [];
    const loser: Side = result === 'white' ? 'black' : 'white';
    const winner: Side = result === 'white' ? 'white' : 'black';
    return [{ from: loser, to: winner, cents: 30, reason: 'Both berserk: loser pays the winner 30¢' }];
  }

  const berserker: Side = activated.white ? 'white' : 'black';
  const opponent: Side = activated.white ? 'black' : 'white';
  if (result === 'draw') {
    return [{ from: opponent, to: berserker, cents: 5, reason: 'Berserker drew: opponent pays 5¢' }];
  }
  if (result === berserker) {
    return [{ from: opponent, to: berserker, cents: 30, reason: 'Berserker won: opponent pays 30¢' }];
  }
  return [{ from: berserker, to: opponent, cents: 10, reason: 'Berserker lost: berserker pays 10¢' }];
}

export interface BerserkJournalInput {
  result: BerserkResult;
  activated: { white: boolean; black: boolean };
  accounts: {
    white: { availableId: string; reservedId: string };
    black: { availableId: string; reservedId: string };
  };
  /** Cents actually reserved per side at the start of the game. */
  reserved: { white: number; black: number };
}

/**
 * Journal lines for the Berserk side bet.
 *
 * Each side's reserve is released in full; whatever was not owed to the opponent
 * returns to that player's available balance. The lines therefore always sum to
 * zero and the reserved account is left exactly where it started.
 */
export function berserkJournal(
  input: BerserkJournalInput,
): Array<{ accountId: string; amountCents: number }> {
  const transfers = berserkTransfers(input.result, input.activated);
  const outgoing = { white: 0, black: 0 };
  const incoming = { white: 0, black: 0 };
  for (const transfer of transfers) {
    outgoing[transfer.from] += transfer.cents;
    incoming[transfer.to] += transfer.cents;
  }
  const entries: Array<{ accountId: string; amountCents: number }> = [];
  for (const side of ['white', 'black'] as const) {
    const reserved = Math.max(0, input.reserved[side]);
    if (reserved > 0) {
      // The whole reserve leaves the reserved sub-account...
      entries.push({ accountId: input.accounts[side].reservedId, amountCents: -reserved });
      // ...and the part that was not paid out becomes spendable again.
      const back = reserved - outgoing[side];
      if (back > 0) entries.push({ accountId: input.accounts[side].availableId, amountCents: back });
    }
    if (incoming[side] > 0) {
      entries.push({ accountId: input.accounts[side].availableId, amountCents: incoming[side] });
    }
  }
  return entries.filter((entry) => entry.amountCents !== 0);
}

/** The table a player must see before consenting. */
export function berserkTable(): Array<{ case: string; payer: string; payee: string; cents: number }> {
  return [
    { case: 'Nobody activates', payer: '—', payee: '—', cents: 0 },
    { case: 'Only you activate — you win', payer: 'Opponent', payee: 'You', cents: 30 },
    { case: 'Only you activate — draw', payer: 'Opponent', payee: 'You', cents: 5 },
    { case: 'Only you activate — you lose', payer: 'You', payee: 'Opponent', cents: 10 },
    { case: 'Both activate — a winner', payer: 'Loser', payee: 'Winner', cents: 30 },
    { case: 'Both activate — draw', payer: '—', payee: '—', cents: 0 },
  ];
}
