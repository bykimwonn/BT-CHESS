/**
 * Offline generator for the bot exhibition pool.
 *
 *   npm run exhibitions:generate                  # top up to 100 games per control
 *   npm run exhibitions:generate -- --count 40    # append 40 more per control
 *   npm run exhibitions:generate -- --seed 7      # reproducible batch
 *
 * This runs on a developer machine, never on the app server. It plays real legal
 * games with a small self-contained searcher (the app's browser Stockfish is not
 * available in a build step, and the server must never start an engine), records
 * every move with the time it "took", and refuses to emit a game whose move
 * sequence already exists.
 *
 * Strength is not the point here — the exhibition is a show. What matters is
 * that each game is legal, varied, decisive often enough to be interesting, and
 * individually unique so the live cycle can never repeat.
 */
import { Chess } from 'chess.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BOTS, botByLevel } from '../shared/bots.js';
import {
  EXHIBITION_CLOCKS, type ExhibitionTimeControl, type PoolGame, type PoolMove,
} from '../shared/exhibitions.js';

type TimeControl = ExhibitionTimeControl;

const TIME_CONTROLS: Record<TimeControl, { baseMs: number; incrementMs: number }> = {
  bullet: EXHIBITION_CLOCKS.bullet,
  blitz: EXHIBITION_CLOCKS.blitz,
  rapid: EXHIBITION_CLOCKS.rapid,
};

/** Legal openings, so the pool is not twelve games starting with the same move. */
const OPENINGS: Array<{ name: string; moves: string[] }> = [
  { name: 'Italian Game', moves: ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4'] },
  { name: 'Ruy Lopez', moves: ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5'] },
  { name: 'Sicilian Defence', moves: ['e2e4', 'c7c5', 'g1f3', 'd7d6'] },
  { name: 'French Defence', moves: ['e2e4', 'e7e6', 'd2d4', 'd7d5'] },
  { name: 'Caro-Kann', moves: ['e2e4', 'c7c6', 'd2d4', 'd7d5'] },
  { name: "Queen's Gambit", moves: ['d2d4', 'd7d5', 'c2c4'] },
  { name: "King's Indian", moves: ['d2d4', 'g8f6', 'c2c4', 'g7g6'] },
  { name: 'English Opening', moves: ['c2c4', 'e7e5', 'b1c3'] },
  { name: 'Reti Opening', moves: ['g1f3', 'd7d5', 'c2c4'] },
  { name: 'London System', moves: ['d2d4', 'd7d5', 'g1f3', 'g8f6', 'c1f4'] },
  { name: 'Vienna Game', moves: ['e2e4', 'e7e5', 'b1c3'] },
  { name: 'Scotch Game', moves: ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'd2d4'] },
  { name: 'Dutch Defence', moves: ['d2d4', 'f7f5'] },
  { name: 'Alekhine Defence', moves: ['e2e4', 'g8f6'] },
  { name: 'Pirc Defence', moves: ['e2e4', 'd7d6', 'd2d4', 'g8f6'] },
  { name: 'Catalan', moves: ['d2d4', 'g8f6', 'c2c4', 'e7e6', 'g2g3'] },
];

const PIECE_VALUE: Record<string, number> = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
/** Centre squares are worth a little more; edges are worth a little less. */
const CENTRE: Record<string, number> = {
  d4: 18, e4: 18, d5: 18, e5: 18, c4: 10, f4: 10, c5: 10, f5: 10,
  a1: -6, h1: -6, a8: -6, h8: -6,
};

function rngFrom(seed: number): () => number {
  // xorshift32: small, deterministic, good enough for shuffling a pool.
  let state = seed || 0x9e3779b9;
  return () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5; state >>>= 0;
    return state / 0x100000000;
  };
}

function evaluate(chess: Chess): number {
  const board = chess.board();
  let score = 0;
  for (const row of board) {
    for (const piece of row) {
      if (!piece) continue;
      const value = PIECE_VALUE[piece.type] ?? 0;
      const positional = CENTRE[`${piece.square}`] ?? 0;
      score += piece.color === 'w' ? value + positional : -(value + positional);
    }
  }
  // A pinch of mobility keeps the games from freezing into shuffling.
  const turn = chess.turn();
  const mobility = chess.moves().length;
  score += (turn === 'w' ? 1 : -1) * mobility * 2;
  return score;
}

interface Scored { uci: string; score: number; fen: string }

/** One-ply search with the side-to-move's score, cheap enough for a build step. */
function scoreMoves(chess: Chess): Scored[] {
  const scored: Scored[] = [];
  for (const move of chess.moves({ verbose: true })) {
    chess.move(move);
    const value = evaluate(chess);
    // A mate is a mate: without this the search happily trades into dull draws.
    const bonus = chess.isCheckmate() ? 100_000 : 0;
    const fen = chess.fen();
    chess.undo();
    // `evaluate` is white-positive; the chooser wants the mover's view.
    scored.push({
      uci: `${move.from}${move.to}${move.promotion ?? ''}`,
      score: (move.color === 'w' ? value : -value) + bonus,
      fen,
    });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

/** Weak bots pick almost anywhere in the shortlist; strong ones take the best. */
function chooseMove(chess: Chess, level: number, random: () => number, seen: Set<string>): Scored {
  const all = scoreMoves(chess);
  // Shuffling the same position back and forth is what makes a games pool dull,
  // so moves that recreate an earlier position are avoided most of the time.
  const fresh = all.filter((entry) => !seen.has(entry.fen));
  const scored = fresh.length > 1 && random() < 0.85 ? fresh : all;
  const sharpness = Math.min(1, Math.max(0.05, (level - 1) / 19));
  const poolSize = Math.max(1, Math.round(scored.length * (0.12 + 0.5 * (1 - sharpness))));
  const pool = scored.slice(0, Math.max(1, Math.min(scored.length, poolSize)));
  const weights = pool.map((entry) => {
    const scale = 30 + 260 * (1 - sharpness);
    return Math.exp((entry.score - pool[0].score) / scale);
  });
  const total = weights.reduce((sum, value) => sum + value, 0);
  let roll = random() * total;
  for (let index = 0; index < pool.length; index += 1) {
    roll -= weights[index];
    if (roll <= 0) return pool[index];
  }
  return pool[pool.length - 1] ?? scored[0];
}

interface PlayedGame {
  moves: PoolMove[];
  result: 'white' | 'black' | 'draw';
  termination: string;
  opening: string;
  durationMs: number;
}

function playGame(timeControl: TimeControl, whiteLevel: number, blackLevel: number, random: () => number): PlayedGame | null {
  const { baseMs, incrementMs } = TIME_CONTROLS[timeControl];
  const clocks = { w: baseMs, b: baseMs };
  const chess = new Chess();
  const moves: PoolMove[] = [];
  const seen = new Set<string>([chess.fen()]);
  const opening = OPENINGS[Math.floor(random() * OPENINGS.length)];
  let openingName = opening.name;

  // Play the named opening first; if it cannot be played, the game is simply a
  // normal game with no opening label.
  for (const uci of opening.moves) {
    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    let played = null;
    try { played = chess.move({ from, to }); } catch { played = null; }
    if (!played) { openingName = 'Irregular'; break; }
    moves.push({ uci, ms: 120 });
    clocks[chess.turn() === 'w' ? 'b' : 'w'] += incrementMs;
  }

  const basePerMove = timeControl === 'bullet' ? 900 : timeControl === 'blitz' ? 1_600 : 2_600;
  let guard = 0;
  while (!chess.isGameOver() && guard < 180) {
    guard += 1;
    const side = chess.turn();
    const level = side === 'w' ? whiteLevel : blackLevel;
    const remaining = clocks[side];
    // The flag fell before the move: the mover loses on time, which is a normal
    // way for a bullet game to end.
    if (remaining <= 0) {
      return { moves, result: side === 'w' ? 'black' : 'white', termination: 'timeout', opening: openingName, durationMs: sumMs(moves) };
    }
    const chosen = chooseMove(chess, level, random, seen);
    const ceiling = Math.max(150, Math.min(remaining - 50, basePerMove + level * 40));
    const ms = Math.round(150 + random() * Math.max(1, ceiling - 150));
    clocks[side] = remaining - ms + incrementMs;

    const from = chosen.uci.slice(0, 2);
    const to = chosen.uci.slice(2, 4);
    const promotion = chosen.uci.length > 4 ? chosen.uci[4] : undefined;
    let played = null;
    try { played = chess.move({ from, to, promotion }); } catch { played = null; }
    if (!played) break;
    seen.add(chess.fen());
    moves.push({ uci: chosen.uci, ms });
  }

  if (!chess.isGameOver()) {
    // Out of moves before mate: adjudicate the long game the way a flag fall
    // would, so the pool is not 80% draws.
    const material = evaluate(chess);
    if (Math.abs(material) < 60) {
      return { moves, result: 'draw', termination: 'agreed-draw', opening: openingName, durationMs: sumMs(moves) };
    }
    return {
      moves,
      result: material > 0 ? 'white' : 'black',
      termination: 'timeout',
      opening: openingName,
      durationMs: sumMs(moves),
    };
  }

  const result: 'white' | 'black' | 'draw' = chess.isCheckmate()
    ? (chess.turn() === 'w' ? 'black' : 'white')
    : 'draw';
  const termination = chess.isCheckmate()
    ? 'checkmate'
    : chess.isStalemate()
      ? 'stalemate'
      : chess.isInsufficientMaterial()
        ? 'insufficient-material'
        : chess.isThreefoldRepetition() ? 'threefold-repetition' : 'fifty-move';
  return { moves, result, termination, opening: openingName, durationMs: sumMs(moves) };
}

function sumMs(moves: PoolMove[]): number {
  return moves.reduce((total, move) => total + move.ms, 0);
}

type RawGame = Omit<PoolGame, 'sequenceHash'>;

function main() {
  const args = process.argv.slice(2);
  const target = argValue(args, '--count');
  const seedArg = argValue(args, '--seed');
  const perControl = Math.max(1, Number(target ?? 100));
  const random = rngFrom(Number(seedArg ?? Date.now() % 100000));

  const root = path.resolve(import.meta.dirname, '..');
  // `server/seed/` is committed on purpose: the compiled module is what the
  // server (and the single Vercel function) imports at runtime, so it has to be
  // in the repository rather than generated during a build.
  const jsonPath = path.join(root, 'server/seed/exhibitions.json');
  const tsPath = path.join(root, 'server/seed/exhibitions.generated.ts');
  const existing: RawGame[] = fs.existsSync(jsonPath)
    ? (JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as { games: RawGame[] }).games
    : [];
  const seen = new Set(existing.map(hashOf));

  const games: RawGame[] = [...existing];
  const controls: TimeControl[] = ['bullet', 'blitz', 'rapid'];

  for (const timeControl of controls) {
    const already = existing.filter((game) => game.timeControl === timeControl).length;
    let made = 0;
    let attempts = 0;
    while (made < perControl && attempts < perControl * 40) {
      attempts += 1;
      const whiteLevel = 6 + Math.floor(random() * 14);
      const blackLevel = 6 + Math.floor(random() * 14);
      if (whiteLevel === blackLevel) continue;
      const played = playGame(timeControl, whiteLevel, blackLevel, random);
      if (!played || played.moves.length < 12) continue;
      const sequenceHash = hashOf({ moves: played.moves });
      if (seen.has(sequenceHash)) continue;
      const white = botByLevel(whiteLevel);
      const black = botByLevel(blackLevel);
      if (!white || !black) continue;
      const game: RawGame = {
        timeControl,
        whiteBot: white.id,
        blackBot: black.id,
        whiteLevel,
        blackLevel,
        result: played.result,
        termination: played.termination,
        opening: played.opening,
        moves: played.moves,
        ply: played.moves.length,
        durationMs: played.durationMs,
      };
      seen.add(sequenceHash);
      games.push(game);
      made += 1;
    }
    console.log(`${timeControl}: ${already} existing, ${made} new (${already + made} total)`);
  }

  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  // Re-hash every game so the JSON and the compiled module agree exactly.
  const withHashes = games.map((game) => ({ ...game, sequenceHash: hashOf({ moves: game.moves }) }));
  const unique = dedupe(withHashes);
  fs.writeFileSync(jsonPath, `${JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), games: unique }, null, 0)}\n`);

  const lines = unique.map((game) => `  ${JSON.stringify(game)},`);
  const module = `/* GENERATED FILE — do not edit by hand.
 * Source: server/seed/exhibitions.json
 * Regenerate: npm run exhibitions:generate
 *
 * The exhibition pool is compiled into the server so the games are present in
 * every deployment bundle, including the single Vercel function.
 */
import type { PoolGame } from '../../shared/exhibitions.js';

export const EXHIBITION_POOL: readonly PoolGame[] = [
${lines.join('\n')}
];
`;
  fs.writeFileSync(tsPath, module);

  const summary = controls.map((control) => `${control}=${unique.filter((game) => game.timeControl === control).length}`);
  console.log(`pool written: ${unique.length} games (${summary.join(', ')})`);
  const decisive = unique.filter((game) => game.result !== 'draw').length;
  console.log(`decisive: ${decisive}/${unique.length} (${Math.round((decisive / Math.max(1, unique.length)) * 100)}%)`);
  console.log(`bots used: ${new Set(unique.flatMap((game) => [game.whiteBot, game.blackBot])).size}/${BOTS.length}`);
}

function hashOf(game: { moves: Array<{ uci: string }> }): string {
  return crypto.createHash('sha256').update(game.moves.map((move) => move.uci).join(' ')).digest('hex');
}

function dedupe(games: RawGame[]): Array<RawGame & { sequenceHash: string }> {
  const byHash = new Map<string, RawGame & { sequenceHash: string }>();
  for (const game of games) {
    const sequenceHash = hashOf(game);
    if (!byHash.has(sequenceHash)) byHash.set(sequenceHash, { ...game, sequenceHash });
  }
  return [...byHash.values()];
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

if (process.argv[1] && process.argv[1].endsWith('generate-exhibitions.ts')) main();
