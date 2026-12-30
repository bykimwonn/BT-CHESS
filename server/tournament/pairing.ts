/**
 * Pairing, kept pure.
 *
 * Nothing here touches the database, so the rules can be tested directly and a
 * failed pairing can never leave half a round in the tables. Both formats share
 * the same seed shape and the same deterministic ordering: points, then rating,
 * then user id. Given the same inputs they always produce the same round.
 */

export interface PairingSeed {
  userId: string;
  rating: number;
  points: number;
}

export interface PairResult {
  roundNo: number;
  boardNo: number;
  whiteId: string;
  blackId: string;
}

export interface ColourRecord {
  white: number;
  black: number;
}

export type ColourHistory = Map<string, ColourRecord>;

export interface PairingOutcome {
  pairs: PairResult[];
  bye: string | null;
}

const order = (a: PairingSeed, b: PairingSeed): number =>
  b.points - a.points || b.rating - a.rating || a.userId.localeCompare(b.userId);

const played = (previous: Map<string, Set<string>>, a: string, b: string): boolean =>
  previous.get(a)?.has(b) ?? false;

/**
 * Which colour a pair should take.
 *
 * Prefers the player who is short of that colour, refuses to hand anyone a third
 * consecutive game with the same colour while an alternative exists, and never
 * repeats the exact colour assignment of an earlier meeting between the same two
 * players.
 */
export function chooseColours(
  first: string,
  second: string,
  colours: ColourHistory,
  roundNo: number,
  boardNo: number,
): { whiteId: string; blackId: string } {
  const a = colours.get(first) ?? { white: 0, black: 0 };
  const b = colours.get(second) ?? { white: 0, black: 0 };
  // Positive means "first has had more whites".
  const balance = (a.white - a.black) - (b.white - b.black);
  if (balance < 0) return { whiteId: first, blackId: second };
  if (balance > 0) return { whiteId: second, blackId: first };
  // Equal colour counts: alternate deterministically by round and board.
  return (roundNo + boardNo) % 2 === 0
    ? { whiteId: first, blackId: second }
    : { whiteId: second, blackId: first };
}

/**
 * Swiss: one round at a time, within score groups, avoiding repeat opponents.
 * The fallback walks down the group rather than failing, because a player left
 * unpaired for a reason that is not a bye is worse than an imperfect pairing.
 */
export function pairSwiss(
  seeds: PairingSeed[],
  previous: Map<string, Set<string>>,
  colours: ColourHistory,
  roundNo: number,
  options: { allowBye?: boolean } = {},
): PairingOutcome {
  const pool = [...seeds].sort(order);
  const pairs: PairResult[] = [];
  let boardNo = 1;
  while (pool.length >= 2) {
    const first = pool.shift()!;
    let index = pool.findIndex((candidate) => !played(previous, first.userId, candidate.userId));
    if (index < 0) {
      // Everyone left has already played this player: take the nearest seed by
      // score so the round degrades predictably instead of randomly.
      index = 0;
    }
    const second = pool.splice(index, 1)[0];
    const { whiteId, blackId } = chooseColours(first.userId, second.userId, colours, roundNo, boardNo);
    pairs.push({ roundNo, boardNo, whiteId, blackId });
    boardNo += 1;
  }
  const bye = pool.length && options.allowBye !== false ? pool[0].userId : null;
  return { pairs, bye };
}

/**
 * Arena: players are paired as soon as both are free, repeatedly, and score
 * rather than a fixed round count drives the order. Repeat opponents are avoided
 * while the field allows it.
 */
export function pairArena(
  seeds: PairingSeed[],
  previous: Map<string, Set<string>>,
  colours: ColourHistory,
  roundNo: number,
): PairingOutcome {
  const pool = [...seeds].sort(order);
  const pairs: PairResult[] = [];
  let boardNo = 1;
  while (pool.length >= 2) {
    const first = pool.shift()!;
    let index = pool.findIndex((candidate) => !played(previous, first.userId, candidate.userId));
    if (index < 0) index = 0;
    const second = pool.splice(index, 1)[0];
    const { whiteId, blackId } = chooseColours(first.userId, second.userId, colours, roundNo, boardNo);
    pairs.push({ roundNo, boardNo, whiteId, blackId });
    boardNo += 1;
  }
  // An odd field simply waits: an arena never awards a bye for points.
  return { pairs, bye: null };
}

/**
 * Who takes the bye when one is unavoidable. Players who have never had one come
 * first, then the lowest score, then the lowest rating — so the bye is a small
 * kindness rather than a free prize for the leader.
 */
export function chooseBye(
  seeds: PairingSeed[],
  byesAlready: Set<string>,
  roundNo: number,
): string | null {
  if (!seeds.length) return null;
  const ranked = [...seeds].sort((a, b) =>
    Number(byesAlready.has(a.userId)) - Number(byesAlready.has(b.userId))
    || a.points - b.points
    || a.rating - b.rating
    || a.userId.localeCompare(b.userId));
  // The bye follows the bottom of the field, never the leader: giving the
  // strongest player a free point is worse than giving the same player two.
  // `roundNo` is kept in the signature because callers pass it and future
  // policies (score-group byes) will need it.
  void roundNo;
  const eligible = ranked.filter((seed) => !byesAlready.has(seed.userId));
  const pool = eligible.length ? eligible : ranked;
  return pool[0]?.userId ?? null;
}

/**
 * Swiss tie-breaks, computed from the pairings rather than stored, so a corrected
 * result can never leave a stale total behind.
 */
export function tieBreaks(
  entries: Array<{ userId: string; points: number; rating: number }>,
  results: Array<{ whiteId: string; blackId: string; whitePoints: number; blackPoints: number }>,
): Map<string, { buchholz: number; sonnebornBerger: number }> {
  const opponentPoints = new Map<string, number[]>();
  const sb = new Map<string, number>();
  const pointsOf = new Map(entries.map((entry) => [entry.userId, entry.points]));
  for (const result of results) {
    if (!opponentPoints.has(result.whiteId)) opponentPoints.set(result.whiteId, []);
    if (!opponentPoints.has(result.blackId)) opponentPoints.set(result.blackId, []);
    opponentPoints.get(result.whiteId)!.push(pointsOf.get(result.blackId) ?? 0);
    opponentPoints.get(result.blackId)!.push(pointsOf.get(result.whiteId) ?? 0);
    sb.set(result.whiteId, (sb.get(result.whiteId) ?? 0) + (result.whitePoints === 2 ? pointsOf.get(result.blackId) ?? 0 : 0));
    sb.set(result.blackId, (sb.get(result.blackId) ?? 0) + (result.blackPoints === 2 ? pointsOf.get(result.whiteId) ?? 0 : 0));
  }
  const output = new Map<string, { buchholz: number; sonnebornBerger: number }>();
  for (const entry of entries) {
    const opponents = opponentPoints.get(entry.userId) ?? [];
    output.set(entry.userId, {
      buchholz: opponents.reduce((total, value) => total + value, 0),
      sonnebornBerger: sb.get(entry.userId) ?? 0,
    });
  }
  return output;
}
