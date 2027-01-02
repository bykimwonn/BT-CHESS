/**
 * The twenty bots, in one place.
 *
 * Every bot is the same browser Stockfish worker the analysis board already
 * ships — nothing here starts a server engine, and no second copy of Stockfish
 * is bundled. What makes level 1 different from level 20 is the *budget* the bot
 * is allowed to spend and *how it picks* among the moves the engine offers.
 *
 * Two deliberate decisions:
 *
 * 1. Strength is a fixed node budget, not a think time. A phone that is twice as
 *    fast must not produce a twice-as-strong bot, or the ladder means different
 *    things to different players.
 * 2. A weak bot never plays a random legal move. Stockfish is asked for its top
 *    few moves, and the weak bots choose among those with a flat weighting and a
 *    deliberate slip towards the worse end of that list. Every candidate is a
 *    move a real player would consider, which is what "believable mistake"
 *    means; random moves are the thing that makes beginner bots feel fake.
 * 3. A slip is capped by `slipCeilingCp`. From club level upward the bot errs
 *    like a player (a tempo, a weak square), never by giving away a piece, and a
 *    bot that sees mate always plays it.
 *
 * Levels are shown to players, never ratings. Nothing measured here is an Elo
 * estimate yet, and a number invented now would be a lie for years.
 */

export interface BotCandidate {
  /** UCI move, e.g. `e2e4` or `e7e8q`. */
  uci: string;
  /** Centipawns from the mover's point of view; null when the line is a mate. */
  scoreCp: number | null;
  /** Mate distance from the mover's point of view, when the line is forced. */
  mate: number | null;
}

export interface BotEngineRequest {
  depth: number;
  nodes: number;
  multipv: number;
  skillLevel: number;
  /** A ceiling so a slow device cannot stall the board; the node budget is the real limit. */
  timeMs: number;
}

export interface BotProfile {
  /** Stable id used in URLs, database rows and the ladder. */
  id: string;
  /** 1 (friendliest) to 20 (hardest). */
  level: number;
  name: string;
  /** Inline emoji: avatars must never cost a download. */
  avatar: string;
  /** One sentence, friendly English, no engine jargon. */
  description: string;
  /** Flavour shown on the card; it also explains what the bot is good at. */
  style: string;
  request: BotEngineRequest;
  /**
   * 0 = picks almost anywhere in the candidate list, 1 = always the engine's
   * first choice. This is what makes a weak bot beatable without making it
   * nonsensical.
   */
  sharpness: number;
  /** How often the bot deliberately takes a worse move from its own shortlist. */
  slipChance: number;
}

const bot = (
  level: number,
  name: string,
  avatar: string,
  description: string,
  style: string,
  request: Omit<BotEngineRequest, 'timeMs' | 'multipv'> & { multipv: number },
  sharpness: number,
  slipChance: number,
): BotProfile => ({
  id: `bot-${String(level).padStart(2, '0')}`,
  level,
  name,
  avatar,
  description,
  style,
  request: { ...request, timeMs: 4_000 },
  sharpness,
  slipChance,
});

/**
 * The ladder. The budgets rise smoothly; the personalities are only flavour, so
 * a bot never plays differently from its level for story reasons.
 */
export const BOTS: readonly BotProfile[] = [
  // The bottom rungs search one ply deeper than they used to. At depth 1 the
  // engine's candidate list is nearly unordered, so a beginner bot threw away
  // pieces in ways no beginner does — it looked random, not weak. One more ply
  // gives the shortlist a shape, and the slip ceiling (below) keeps the mistakes
  // the size of a learner's mistake rather than a free queen.
  bot(1, 'Pip', '🐣', 'Just learning the pieces. Pip moves slowly and gives you chances to win material.', 'Beginner', { depth: 2, nodes: 400, multipv: 6, skillLevel: 0 }, 0.05, 0.55),
  bot(2, 'Nala', '🐨', 'Knows how the pieces move and likes to grab anything left hanging.', 'Beginner', { depth: 3, nodes: 700, multipv: 6, skillLevel: 0 }, 0.08, 0.45),
  bot(3, 'Tumelo', '🦊', 'Plays quickly and often misses your threats. Good for a first win.', 'Beginner', { depth: 3, nodes: 1_200, multipv: 5, skillLevel: 1 }, 0.12, 0.26),
  bot(4, 'Sipho', '🐼', 'Trades pieces happily and walks into simple forks now and then.', 'Beginner', { depth: 4, nodes: 2_000, multipv: 5, skillLevel: 2 }, 0.16, 0.19),
  bot(5, 'Amara', '🦁', 'Takes free material and defends the middle of the board.', 'Learner', { depth: 4, nodes: 3_000, multipv: 5, skillLevel: 3 }, 0.2, 0.15),
  bot(6, 'Kito', '🐯', 'Punishes obvious mistakes. Watch your back rank.', 'Learner', { depth: 5, nodes: 6_000, multipv: 5, skillLevel: 4 }, 0.25, 0.11),
  bot(7, 'Zola', '🦓', 'Develops sensibly and looks for short tactics.', 'Club', { depth: 5, nodes: 9_000, multipv: 4, skillLevel: 5 }, 0.3, 0.08),
  bot(8, 'Rudo', '🐺', 'A steady club player who will not hand you a piece.', 'Club', { depth: 5, nodes: 13_000, multipv: 4, skillLevel: 6 }, 0.35, 0.06),
  bot(9, 'Chen', '🐲', 'Likes open positions and quick attacks on the king.', 'Club', { depth: 6, nodes: 17_000, multipv: 3, skillLevel: 8 }, 0.4, 0.045),
  bot(10, 'Farai', '🦅', 'Balances attack and defence and rarely blunders twice.', 'Club', { depth: 6, nodes: 23_000, multipv: 3, skillLevel: 10 }, 0.45, 0.035),
  bot(11, 'Ines', '🐬', 'Calm and positional. She will squeeze a small edge for a long time.', 'Strong', { depth: 7, nodes: 30_000, multipv: 3, skillLevel: 11 }, 0.5, 0.028),
  bot(12, 'Kofi', '🦉', 'Solid, patient, and good at endgames. Hard to trick.', 'Strong', { depth: 7, nodes: 38_000, multipv: 3, skillLevel: 12 }, 0.55, 0.02),
  bot(13, 'Mira', '🐝', 'Finds short tactics quickly and keeps the initiative.', 'Strong', { depth: 8, nodes: 48_000, multipv: 2, skillLevel: 13 }, 0.6, 0.015),
  bot(14, 'Tariq', '🐎', 'Aggressive with pieces and always looking for a sacrifice.', 'Expert', { depth: 8, nodes: 60_000, multipv: 2, skillLevel: 14 }, 0.66, 0.011),
  bot(15, 'Lindiwe', '🦌', 'Very accurate. Small mistakes are punished immediately.', 'Expert', { depth: 9, nodes: 74_000, multipv: 2, skillLevel: 15 }, 0.72, 0.008),
  bot(16, 'Oskar', '🐗', 'A wall in defence and ruthless when he is better.', 'Expert', { depth: 10, nodes: 92_000, multipv: 2, skillLevel: 16 }, 0.78, 0.005),
  bot(17, 'Sable', '🐆', 'Deep, quick, and almost never gives anything away.', 'Master', { depth: 11, nodes: 115_000, multipv: 2, skillLevel: 17 }, 0.84, 0.003),
  bot(18, 'Vikram', '🐅', 'Long calculations and precise endgame technique.', 'Master', { depth: 11, nodes: 145_000, multipv: 1, skillLevel: 18 }, 0.9, 0.0015),
  bot(19, 'Noor', '🦂', 'Full strength within a short budget. Expect long defences.', 'Master', { depth: 12, nodes: 180_000, multipv: 1, skillLevel: 19 }, 0.95, 0.0007),
  bot(20, 'Grandmaster Vex', '👑', 'The hardest bot here. Deep search, no gifts, and no second chances.', 'Master', { depth: 13, nodes: 240_000, multipv: 1, skillLevel: 20 }, 1, 0),
];

export type BotState = 'locked' | 'unlocked' | 'crowned';

/** What the ladder screen renders. `request` stays server/browser-side. */
export interface BotView extends Omit<BotProfile, 'request'> {
  state: BotState;
  /** Plain-language search budget, e.g. "4 moves ahead". */
  think: string;
}

export interface LadderView {
  bots: BotView[];
  defeated: number;
  total: number;
  /** Highest level the player may start right now. */
  unlockedThrough: number;
  nextLevel: number | null;
  nextBotId: string | null;
}

export const BOT_LADDER_SIZE = BOTS.length;
export const FIRST_BOT_LEVEL = 1;
export const LAST_BOT_LEVEL = BOTS[BOT_LADDER_SIZE - 1].level;

export function botById(id: string): BotProfile | null {
  return BOTS.find((entry) => entry.id === id) ?? null;
}

export function botByLevel(level: number): BotProfile | null {
  return BOTS.find((entry) => entry.level === level) ?? null;
}

/** The next bot after this one, or null at the top of the ladder. */
export function nextBot(level: number): BotProfile | null {
  return botByLevel(level + 1);
}

/** The engine budget for a bot, in the shape `useStockfish().analyse` expects. */
export function botEngineRequest(profile: BotProfile): BotEngineRequest {
  return { ...profile.request };
}

/** Friendly label that never pretends to be a measured rating. */
export function botLevelLabel(profile: BotProfile): string {
  return `Level ${profile.level} of ${LAST_BOT_LEVEL}`;
}

/**
 * Which bot stands in when nobody was available for a quick match.
 *
 * This is a table, not a formula, because it is a product decision rather than a
 * measurement: the bots are a fixed node budget with no calibrated strength, so
 * any claim that level N "is" rating R would be invented. The table says "for a
 * player around this rating, this is the bot worth offering" and nothing more.
 *
 * Bands are inclusive lower bounds and are read top to bottom, so the first band
 * whose `minRating` the player has reached wins. It is exported so the ladder,
 * the lobby and the tests all read the same numbers.
 */
export const BOT_FALLBACK_BANDS: ReadonlyArray<{ minRating: number; level: number }> = [
  { minRating: 0, level: 3 },
  { minRating: 900, level: 4 },
  { minRating: 975, level: 5 },
  { minRating: 1050, level: 6 },
  { minRating: 1125, level: 8 },
  { minRating: 1200, level: 9 },
  { minRating: 1275, level: 10 },
  { minRating: 1350, level: 11 },
  { minRating: 1425, level: 12 },
  { minRating: 1500, level: 13 },
  { minRating: 1575, level: 14 },
  { minRating: 1650, level: 15 },
  { minRating: 1725, level: 16 },
  { minRating: 1800, level: 17 },
  { minRating: 1900, level: 18 },
  { minRating: 2000, level: 19 },
  { minRating: 2100, level: 20 },
];

/** The level a fallback game offers for a player's rating. */
export function botLevelForRating(rating: number): number {
  const safe = Number.isFinite(rating) ? rating : 1200;
  let level = BOT_FALLBACK_BANDS[0].level;
  for (const band of BOT_FALLBACK_BANDS) {
    if (safe >= band.minRating) level = band.level;
  }
  return Math.min(LAST_BOT_LEVEL, Math.max(FIRST_BOT_LEVEL, level));
}

/** The bot offered when the queue is empty, with copy that never claims an Elo. */
export function botFallbackFor(rating: number): { bot: BotProfile; note: string } {
  const bot = botByLevel(botLevelForRating(rating)) ?? BOTS[0];
  return {
    bot,
    note: `${bot.avatar} ${bot.name}, ${botLevelLabel(bot).toLowerCase()} — picked for the level you play at, not a measured rating.`,
  };
}

/**
 * Score a candidate for the weighted choice. `sharpness` shrinks the score
 * differences a bot can perceive: a weak bot barely notices that one move is
 * better, so it wanders; a strong one treats a small edge as decisive.
 */
export function candidateWeight(candidate: BotCandidate, sharpness: number): number {
  if (candidate.mate !== null) {
    // A mate ends the game. No centipawn score may outrank it, however sharp the
    // bot is, so the mate branch returns fixed extremes instead of competing on
    // the centipawn scale (where `exp(900/76)` would beat `exp(1200/112)`).
    return candidate.mate > 0 ? MATE_WEIGHT : 1 / MATE_WEIGHT;
  }
  const cp = candidate.scoreCp ?? 0;
  const scale = 40 + 360 * (1 - clamp01(sharpness));
  return Math.exp(cp / scale);
}

/** Large enough to dominate any centipawn weighting, small enough to stay finite. */
const MATE_WEIGHT = 1_000_000;

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * Choose a move from the engine's own shortlist.
 *
 * `random` is injected so tests (and the offline pool generator) are
 * reproducible. Returns null only when there is nothing to choose from.
 */
export function selectBotMove(
  profile: BotProfile,
  candidates: readonly BotCandidate[],
  random: () => number = Math.random,
): string | null {
  const list = candidates.filter((entry) => typeof entry.uci === 'string' && entry.uci.length >= 4);
  if (!list.length) return null;
  if (list.length === 1) return list[0].uci;

  const ranked = [...list].sort((a, b) => scoreOf(b) - scoreOf(a));
  const best = ranked[0];

  // A deliberate mistake stays inside the shortlist: the bot misjudges between
  // real moves, it does not hallucinate one. Two sanity rules keep that mistake
  // believable rather than self-destructive:
  //
  // - a forced mate is never slipped away from (missing mate-in-one reads as a
  //   bug, not as humanity);
  // - a slip may not drop more than `slipCeilingCp`, so a strong bot's "mistake"
  //   is a slightly inferior move, never a hung queen. The ceiling tightens as
  //   the level rises, and the pool simply collapses to the best move when
  //   nothing inside the ceiling remains.
  const mateAvailable = best.mate !== null && best.mate > 0;
  const slip = profile.slipChance > 0 && !mateAvailable && random() < profile.slipChance;
  const ceiling = scoreOf(best) - slipCeilingCp(profile);
  const eligible = slip ? ranked.filter((entry) => scoreOf(entry) >= ceiling) : ranked;
  const pool = slip && eligible.length > 1
    ? eligible.slice(Math.floor(eligible.length / 2))
    : eligible;

  const weights = pool.map((entry) => candidateWeight(entry, profile.sharpness));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (!Number.isFinite(total) || total <= 0) return pool[0].uci;
  let roll = random() * total;
  for (let index = 0; index < pool.length; index += 1) {
    roll -= weights[index];
    if (roll <= 0) return pool[index].uci;
  }
  return pool[pool.length - 1].uci;
}

/**
 * The largest score drop, in centipawns, a bot may take on purpose.
 *
 * A beginner may lose a rook and still be "learning"; by club level a mistake is
 * a pawn or a tempo, and the top of the ladder is meant to be punishing. This is
 * the cap that stops a mid-level bot from hanging a piece for no reason, which is
 * the single most common complaint about engine-derived bots.
 */
export function slipCeilingCp(profile: BotProfile): number {
  const t = clamp01((profile.level - 1) / (LAST_BOT_LEVEL - 1));
  // 1.6 was too generous in the middle of the ladder: level 10 landed near 360cp,
  // so a club bot could hand over a whole knight "by accident". With 3 it errs by
  // about a pawn and a half — a real mistake, the kind a club player makes — and
  // no rung from level 7 up can lose a clean piece on a slip (level 7 ≈ 290cp,
  // level 10 ≈ 153cp, level 15 ≈ 71cp). The beginner rungs keep a large ceiling,
  // because a learner losing material is the point of them.
  return Math.round(40 + 780 * Math.pow(1 - t, 3));
}

function scoreOf(candidate: BotCandidate): number {
  if (candidate.mate !== null) return candidate.mate > 0 ? 10_000 - candidate.mate : -10_000 - candidate.mate;
  return candidate.scoreCp ?? 0;
}

/**
 * How likely a bot follows the opening book rather than the engine. Stronger
 * bots study more; a weak one may ignore the book entirely, which is also what
 * makes the ladder feel human at the bottom.
 */
export function bookAffinity(profile: BotProfile): number {
  return clamp01((profile.level - 4) / 16);
}

/** Minimum games a book move needs before any bot may trust it. */
export const BOOK_MIN_GAMES = 20;

/** The book is only consulted for the first 16 plies, same as the archive. */
export const BOOK_MAX_PLY = 16;
