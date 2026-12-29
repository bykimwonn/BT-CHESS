import { Chess } from 'chess.js';
import { START_FEN } from '../games/rules.js';
import type { Database, Queryable, Row } from '../db/client.js';
import type { AppLogger } from '../services/logger.js';
import { adminAction, audit } from '../services/audit.js';
import type { GameService } from '../games/service.js';
import type { EngineService } from './service.js';
import {
  compositeRiskScore, engineSimilarityScore, focusScore, moveTimingScore, needsHumanReview,
  pacingSummary, postOpeningVerdict, thinkTimes, POST_OPENING_PLIES,
} from '../fairplay/signals.js';
import {
  focusOf, openReviewIfNeeded, signalsForGame, writeSignal, type ReviewPlayerSummary,
} from '../fairplay/store.js';

export interface MoveQuality {
  ply: number;
  san: string;
  uci: string;
  bestMove: string | null;
  /** The engine's second choice, used to judge how narrow the position was. */
  secondMove: string | null;
  bestScoreCp: number | null;
  secondScoreCp: number | null;
  /** Legal moves in the position, before the move was played. */
  legalMoves: number;
  playedScoreCp: number | null;
  lossCp: number | null;
  quality: 'best' | 'excellent' | 'good' | 'inaccuracy' | 'mistake' | 'blunder' | 'not-analysed';
  depth: number;
  engine: string | null;
}

export interface GameAnalysis {
  gameId: string;
  engine: string | null;
  moves: MoveQuality[];
  summary: {
    white: { averageLossCp: number | null; blunders: number; inaccuracies: number };
    black: { averageLossCp: number | null; blunders: number; inaccuracies: number };
  };
  note: string;
}

function mateToCp(mate: number | null, cp: number | null): number | null {
  if (cp !== null) return cp;
  if (mate === null) return null;
  return mate > 0 ? 100_000 - mate * 100 : -100_000 - mate * 100;
}

function classify(lossCp: number): MoveQuality['quality'] {
  if (lossCp <= 10) return 'best';
  if (lossCp <= 35) return 'excellent';
  if (lossCp <= 80) return 'good';
  if (lossCp <= 150) return 'inaccuracy';
  if (lossCp <= 300) return 'mistake';
  return 'blunder';
}

function sideSummary(moves: MoveQuality[], color: 'w' | 'b') {
  const own = moves.filter((m, index) => (index % 2 === 0 ? 'w' : 'b') === color && m.lossCp !== null);
  const averageLossCp = own.length ? Math.round(own.reduce((sum, m) => sum + (m.lossCp ?? 0), 0) / own.length) : null;
  return {
    averageLossCp,
    blunders: own.filter((m) => m.quality === 'blunder').length,
    inaccuracies: own.filter((m) => m.quality === 'inaccuracy').length,
  };
}

export class AnalysisService {
  constructor(
    private readonly db: Database,
    private readonly games: GameService,
    private readonly engine: EngineService,
    private readonly log: AppLogger,
  ) {}

  async analyseGame(gameId: string, options: { depth?: number; timeMs?: number; maxMoves?: number } = {}): Promise<GameAnalysis> {
    const snapshot = await this.games.getSnapshot(gameId);
    if (snapshot.initialFen !== START_FEN) {
      // Custom starting positions are not currently created by the game service;
      // analysis would need the full move list from the persisted initial FEN.
      throw new Error('Analysis of non-standard starting positions is not available');
    }
    const history = snapshot.moves.slice(0, Math.min(options.maxMoves ?? 40, 60));
    const depth = Math.min(options.depth ?? 10, 18);
    const timeMs = Math.min(options.timeMs ?? 350, 2_000);
    const qualities: MoveQuality[] = [];
    let engineName: string | null = null;
    // One replay of the game supplies the branching factor of every position,
    // which is half of what makes a move hard to find.
    const board = new Chess();
    const legalMoveCounts: number[] = [];
    for (const move of history) {
      legalMoveCounts.push(board.moves().length);
      board.move({ from: move.uci.slice(0, 2) as never, to: move.uci.slice(2, 4) as never, promotion: move.uci[4] });
    }
    for (let i = 0; i < history.length; i++) {
      const played = history[i];
      const beforeMoves = history.slice(0, i).map((m) => m.uci);
      try {
        const before = await this.engine.analyse({
          fen: START_FEN, moves: beforeMoves, depth, timeMs, multipv: 2,
        });
        engineName = before.engine;
        const bestScore = mateToCp(before.mate, before.scoreCp);
        let playedScore = mateToCp(
          before.lines.find((l) => l.pv[0] === played.uci)?.mate ?? null,
          before.lines.find((l) => l.pv[0] === played.uci)?.scoreCp ?? null,
        );
        if (playedScore === null) {
          const after = await this.engine.analyse({
            fen: START_FEN, moves: [...beforeMoves, played.uci], depth, timeMs,
          });
          const afterScore = mateToCp(after.mate, after.scoreCp);
          playedScore = afterScore === null ? null : -afterScore;
        }
        const lossCp = bestScore !== null && playedScore !== null ? Math.max(0, bestScore - playedScore) : null;
        const second = before.lines[1] ?? null;
        qualities.push({
          ply: played.ply, san: played.san, uci: played.uci,
          bestMove: before.bestMove,
          secondMove: second?.pv[0] ?? null,
          bestScoreCp: bestScore,
          secondScoreCp: mateToCp(second?.mate ?? null, second?.scoreCp ?? null),
          legalMoves: legalMoveCounts[i] ?? 0,
          playedScoreCp: playedScore, lossCp,
          quality: lossCp === null ? 'not-analysed' : classify(lossCp),
          depth: before.depth, engine: before.engine,
        });
      } catch (error) {
        this.log.warn({ gameId, ply: played.ply, err: (error as Error).message }, 'move analysis failed');
        qualities.push({
          ply: played.ply, san: played.san, uci: played.uci,
          bestMove: null, secondMove: null, bestScoreCp: null, secondScoreCp: null,
          legalMoves: legalMoveCounts[i] ?? 0, playedScoreCp: null, lossCp: null,
          quality: 'not-analysed', depth: 0, engine: null,
        });
      }
    }
    return {
      gameId, engine: engineName, moves: qualities,
      summary: { white: sideSummary(qualities, 'w'), black: sideSummary(qualities, 'b') },
      note: 'Evaluations come from the GPL-licensed Stockfish WASM engine. Engine similarity is a signal, not proof of cheating, and never triggers an automatic sanction.',
    };
  }

  /**
   * Fair-play signal generation for one game.
   *
   * Signals only route a staked game to a human administrator; nothing here bans,
   * confiscates or transfers anything. Run automatically when a staked game ends,
   * or by hand from the admin queue.
   */
  async runFairPlayReview(
    gameId: string,
    actorId: string | null,
    options: { automatic?: boolean; analysis?: GameAnalysis } = {},
  ): Promise<{
    reviewId: string | null;
    gameId: string;
    signals: unknown[];
    requiresHumanReview: boolean;
    players: ReviewPlayerSummary[];
  }> {
    const snapshot = await this.games.getSnapshot(gameId);
    const analysis = options.analysis ?? await this.analyseGame(gameId, { depth: 14, timeMs: 600, maxMoves: 60 });
    const timing = await this.db.query<Row>(
      'SELECT ply, color, clock_ms, created_at FROM moves WHERE game_id = $1 ORDER BY ply',
      [gameId],
    );
    const stored = await signalsForGame(this.db, gameId);
    const sides = [
      ['white', snapshot.white.userId, snapshot.white.username] as const,
      ['black', snapshot.black.userId, snapshot.black.username] as const,
    ];
    const players: ReviewPlayerSummary[] = [];
    const signals: Array<ReviewPlayerSummary & { username: string }> = [];
    await this.db.transaction(async (tx: Queryable) => {
      for (const [color, userId, username] of sides) {
        const verdict = postOpeningVerdict(analysis.moves, color === 'white' ? 'w' : 'b');
        const engineScore = engineSimilarityScore(verdict);
        const samples = thinkTimes(
          timing.rows
            .filter((move) => (String(move.color) === 'w' ? 'white' : 'black') === color)
            .map((move) => ({
              ply: Number(move.ply), color: String(move.color) as 'w' | 'b',
              clockMs: Number(move.clock_ms), createdAt: String(move.created_at),
            })),
          { baseMs: snapshot.timeControl.baseMs, incrementMs: snapshot.timeControl.incrementMs, skipPlies: 2 },
        );
        const pacing = pacingSummary(samples);
        const timingScore = moveTimingScore(pacing, verdict.averageLossCp);
        const focus = focusOf(stored.get(userId));
        // A game with no telemetry must not be scored as if it had some, so an
        // absent row contributes zero rather than a recomputed baseline.
        const focusTelemetry = stored.get(userId)?.focus_telemetry?.score ?? (focus.awayEvents ? focusScore(focus) : 0);
        const parts = { engineSimilarity: engineScore, moveTiming: timingScore, focusTelemetry };
        const riskScore = compositeRiskScore(parts);
        const flagged = needsHumanReview(parts);
        await writeSignal(tx, gameId, userId, 'engine_similarity', engineScore, {
          analysedMoves: verdict.analysedMoves, engineMatches: verdict.engineMatches,
          matchRate: verdict.analysedMoves ? Number((verdict.engineMatches / verdict.analysedMoves).toFixed(3)) : 0,
          averageLossCp: verdict.averageLossCp, skippedOpeningPlies: POST_OPENING_PLIES,
          depth: 14, engine: analysis.engine,
        });
        await writeSignal(tx, gameId, userId, 'move_timing', timingScore, {
          moves: pacing.moves, averageMs: pacing.averageMs, stdDevMs: pacing.stdDevMs,
          coefficientOfVariation: pacing.coefficientOfVariation,
          narrowWindowShare: pacing.narrowWindowShare, narrowWindowMoves: pacing.narrowWindowMoves,
          averageLossCp: verdict.averageLossCp, suspicious: timingScore > 0,
        });
        await writeSignal(tx, gameId, userId, 'risk_score', riskScore, { ...parts, automatic: Boolean(options.automatic) });
        players.push({ userId, username, color, engineSimilarity: engineScore, moveTiming: timingScore, focusTelemetry, riskScore, flagged });
        signals.push({ ...players[players.length - 1], username });
      }
    });
    const { reviewId, flagged } = await openReviewIfNeeded(this.db, gameId, players, {
      actorId, automatic: options.automatic,
    });
    await this.db.transaction(async (tx) => {
      if (actorId) {
        await adminAction(tx, {
          actorId, action: 'fair_play.review', targetType: 'game', targetId: gameId,
          reason: 'Fair-play signal generation for human review',
          outcome: flagged.length ? 'flagged for review' : 'no elevated signal',
          metadata: { reviewId, players },
        });
      } else {
        await audit(tx, 'fair_play.automatic_review', 'game', gameId, {
          reviewId, flagged: flagged.map((player) => player.username), players,
        }, { type: 'system', id: null });
      }
    });
    return { reviewId, gameId, signals, requiresHumanReview: flagged.length > 0, players };
  }
}
