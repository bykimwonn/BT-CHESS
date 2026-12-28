import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGameReport,
  isSacrifice,
  materialBalance,
  classifyMove,
  formatCounts,
  invertScore,
  moveAccuracy,
  performanceFromExpectedScore,
  whiteWinPercent,
  winPercent,
  type AnalysedPly,
} from '../../shared/analysis.js';

/**
 * The analysis vocabulary must be earned by the numbers, not by vibes: every
 * label below is a function of two real engine scores.
 */

test('win probability follows the published logistic curve and saturates on mate', () => {
  assert.equal(winPercent({ cp: 0, mate: null }), 50);
  assert.ok(winPercent({ cp: 100, mate: null }) > 50);
  assert.ok(winPercent({ cp: 100, mate: null }) < 60, 'a pawn up is not a won game');
  assert.equal(winPercent({ cp: null, mate: 3 }), 100);
  assert.equal(winPercent({ cp: null, mate: -2 }), 0);
  assert.equal(winPercent({ cp: null, mate: null }), 50, 'no score is not a 0.00 evaluation');

  // Symmetry: a score and its inverse add to 100.
  const score = { cp: 237, mate: null };
  assert.ok(Math.abs(winPercent(score) + winPercent(invertScore(score)) - 100) < 1e-9);

  assert.equal(whiteWinPercent({ cp: 0, mate: null }, true), 50);
  assert.ok(whiteWinPercent({ cp: -300, mate: null }, false) > 50, 'black is better when white is -3');
});

test('accuracy matches the Lichess formula and never goes negative', () => {
  assert.ok(Math.abs(moveAccuracy(50, 50) - 99.9999) < 0.01, 'no loss is ~100%');
  assert.ok(moveAccuracy(50, 30) < 100);
  assert.ok(moveAccuracy(50, 30) > moveAccuracy(50, 5), 'a bigger drop is less accurate');
  assert.ok(moveAccuracy(10, 90) >= 0, 'a gain is floored at zero loss');
  assert.ok(moveAccuracy(50, 0) >= 0);
});

test('the engine first choice is Best; a sacrifice that holds is Brilliant', () => {
  const best = classifyMove({
    before: { cp: 30, mate: null }, after: { cp: -40, mate: null }, playedBest: true,
  });
  assert.equal(best.verdict, 'best');
  assert.equal(best.centipawnLoss, 70);

  const brilliant = classifyMove({
    before: { cp: 80, mate: null }, after: { cp: 60, mate: null }, playedBest: true, sacrifice: true,
  });
  assert.equal(brilliant.verdict, 'brilliant');

  const losingSacrifice = classifyMove({
    before: { cp: 80, mate: null }, after: { cp: -400, mate: null }, playedBest: true, sacrifice: true,
  });
  assert.equal(losingSacrifice.verdict, 'best', 'brilliant requires the sacrifice to hold; a losing one is only the engine choice');

  const notSacrifice = classifyMove({
    before: { cp: 80, mate: null }, after: { cp: 60, mate: null }, playedBest: true,
  });
  assert.equal(notSacrifice.verdict, 'best');

  const forced = classifyMove({
    before: { cp: -400, mate: null }, after: { cp: -600, mate: null }, playedBest: true, forced: true,
  });
  assert.equal(forced.verdict, 'best');
  assert.equal(forced.accuracy, 100, 'a forced move is not a mistake');
});

test('thresholds separate inaccuracy, mistake and blunder by win probability', () => {
  const verdictFor = (cpBefore: number, cpAfter: number) =>
    classifyMove({ before: { cp: cpBefore, mate: null }, after: { cp: cpAfter, mate: null }, playedBest: false });

  assert.equal(verdictFor(0, -20).verdict, 'excellent');
  assert.equal(verdictFor(0, -80).verdict, 'good');
  assert.equal(verdictFor(0, -250).verdict, 'mistake');
  assert.equal(verdictFor(0, -400).verdict, 'blunder');
  assert.equal(verdictFor(0, -900).verdict, 'blunder');
  assert.equal(verdictFor(300, 150).verdict, 'inaccuracy', 'the same 150 cp drop in a won game costs far less win probability');
});

test('a game report aggregates both sides without inventing evaluations', () => {
  const plies: AnalysedPly[] = [
    { ply: 1, san: 'e4', moverIsWhite: true, before: { cp: 20, mate: null }, after: { cp: 30, mate: null }, playedBest: true },
    { ply: 2, san: 'e5', moverIsWhite: false, before: { cp: 30, mate: null }, after: { cp: 25, mate: null }, playedBest: true },
    { ply: 3, san: 'Qh5', moverIsWhite: true, before: { cp: 25, mate: null }, after: { cp: -450, mate: null }, playedBest: false },
    { ply: 4, san: 'Nc6', moverIsWhite: false, before: { cp: 450, mate: null }, after: { cp: 460, mate: null }, playedBest: true },
  ];
  const report = buildGameReport(plies);
  assert.equal(report.ratedPlies, 4);
  assert.equal(report.counts.best, 3);
  assert.equal(report.counts.blunder, 1);
  assert.equal(report.white.moves, 2);
  assert.equal(report.black.moves, 2);
  assert.ok(report.white.accuracy < report.black.accuracy, 'the blunder costs White accuracy');
  assert.ok(report.black.winRate > report.white.winRate);
  assert.ok(report.white.acpl > report.black.acpl);
  assert.equal(report.moves[2]!.verdict, 'blunder');
  assert.match(formatCounts(report.counts), /best 3/);
  assert.match(formatCounts(report.counts), /blunder 1/);
});

test('performance rating is the FIDE conversion of an expected score, and never silly', () => {
  assert.equal(performanceFromExpectedScore(0.5), 1500);
  assert.equal(performanceFromExpectedScore(0.76), Math.round(1500 + 800 * Math.log10(0.76 / 0.24)));
  assert.ok(performanceFromExpectedScore(0.9)! > performanceFromExpectedScore(0.6)!);
  assert.equal(performanceFromExpectedScore(0), null, 'no expectation means no estimate');
  assert.equal(performanceFromExpectedScore(1), null);
  assert.equal(performanceFromExpectedScore(Number.NaN), null);
});

test('material balance and sacrifice detection are read from the board', () => {
  const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  assert.equal(materialBalance(start), 0);
  // White has given up a knight for nothing.
  const downAKnight = 'r1bqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  assert.equal(materialBalance(downAKnight), 3);
  assert.equal(isSacrifice(0, 3, false), true, 'Black lost 3 pawns of material');
  assert.equal(isSacrifice(0, 1, false), false, 'a pawn is not a sacrifice');
  assert.equal(isSacrifice(0, 3, true), false, 'White did not give anything up');
});
