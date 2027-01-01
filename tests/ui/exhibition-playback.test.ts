import assert from 'node:assert/strict';
import { Chess } from 'chess.js';
import { describe, it } from 'vitest';
import { EXHIBITION_CLOCKS, EXHIBITION_RESULT_MS, type TimelineMove } from '../../shared/exhibitions';
import {
  ANIMATION_MAX_MS, ANIMATION_MIN_MS, advancePlayhead, animationForMove, buildTrack, duePosition,
  fenFor, isShowingResult, lastMoveFor, nextMoveAt, playheadAt,
} from '../../web/src/features/bots/playback';


/**
 * Timeline playback, tested as a pure function of (recording, instant).
 *
 * Nothing here mocks a timer or a fetch: the module never owns either. If these
 * hold, then a board that is 5 s behind, a board opened halfway through, and a
 * board that was backgrounded for a minute all land on the same position for the
 * same instant — which is the whole requirement of a shared exhibition.
 */

const UCI_GAME = [
  'e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5', 'a7a6', 'b5a4', 'g8f6', 'e1g1', 'f8e7',
  'f1e1', 'b7b5', 'a4b3', 'd7d6', 'c2c3', 'e8g8', 'h2h3', 'c6a5', 'b3c2', 'c7c5',
];
const START = 1_700_000_000_000;

/** A timeline built the way the generator builds one: increasing gaps, clocks after each ply. */
function timelineFor(ucis: string[], gapMs: number, baseMs = 180_000, incrementMs = 2_000): TimelineMove[] {
  const chess = new Chess();
  return ucis.map((uci, index) => {
    const move = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4) });
    const elapsed = gapMs * (index + 1);
    // White's clock drains on White's moves, Black's on Black's.
    const whiteSpent = Math.ceil((index + 1) / 2) * gapMs;
    const blackSpent = Math.floor((index + 1) / 2) * gapMs;
    const whiteAdd = Math.ceil((index + 1) / 2) * incrementMs;
    const blackAdd = Math.floor((index + 1) / 2) * incrementMs;
    return {
      uci,
      san: move.san,
      ply: index + 1,
      atMs: START + elapsed,
      whiteClockMs: baseMs + whiteAdd - whiteSpent,
      blackClockMs: baseMs + blackAdd - blackSpent,
    };
  });
}

function track(overrides: Partial<Parameters<typeof buildTrack>[0]> = {}) {
  const timeline = timelineFor(UCI_GAME, 800);
  const built = buildTrack({
    gameId: '11111111-1111-4111-8111-111111111111',
    initialFen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    timeline,
    startedAt: START,
    endsAt: timeline[timeline.length - 1]!.atMs + 30_000,
    baseMs: 180_000,
    incrementMs: 2_000,
    ...overrides,
  });
  assert.ok(built, 'the recording replays');
  return built;
}

it('every move in a recording is played, one ply at a time, in order', () => {
  const built = track();
  assert.equal(built.timeline.length, UCI_GAME.length);
  assert.equal(built.fens.length, UCI_GAME.length + 1, 'start position plus one per move');

  let head = playheadAt(built, built.startedAt);
  assert.equal(head.ply, 0, 'nothing has been played at the start');

  for (let index = 0; index < built.timeline.length; index += 1) {
    // Just before the move is due the board has not moved…
    const before = advancePlayhead(head, built, built.timeline[index]!.atMs - 1);
    assert.equal(before, head, 'a move never lands early');
    // …and at its own timestamp it advances by exactly one ply, animated.
    const after = advancePlayhead(head, built, built.timeline[index]!.atMs);
    assert.equal(after.ply, index + 1, `ply ${index + 1} is played on time`);
    assert.ok(after.animationMs >= ANIMATION_MIN_MS && after.animationMs <= ANIMATION_MAX_MS);
    head = after;
  }

  assert.equal(fenFor(built, head.ply), built.fens[built.fens.length - 1], 'the board ends on the final position');
  assert.equal(nextMoveAt(built, head.ply), null, 'a finished recording has no next move');
});

it('the same instant always produces the same board and clocks, whoever asks', () => {
  const built = track();
  const instant = built.timeline[7]!.atMs + 200;

  // Three "spectators" that start at different moments in the game.
  const early = advancePlayhead(playheadAt(built, built.startedAt), built, instant);
  const late = playheadAt(built, instant);
  const refreshed = advancePlayhead(playheadAt(built, instant - 6_000), built, instant);

  assert.equal(early.ply, 8);
  assert.equal(late.ply, early.ply, 'joining halfway gives the same position, without replaying history');
  assert.equal(refreshed.ply, early.ply, 'a refresh converges on the same position');
  assert.equal(late.animationMs, 0, 'an initial load draws instantly and animates nothing');

  const clocks = duePosition(built, instant);
  assert.equal(clocks.ply, early.ply);
  assert.equal(clocks.turn, 'white', 'eight plies played means White is on the move');
  assert.equal(clocks.whiteMs, built.timeline[7]!.whiteClockMs - 200, 'the side to move keeps draining');
  assert.equal(clocks.blackMs, built.timeline[7]!.blackClockMs, 'the side that just moved is stopped');
  assert.ok(clocks.whiteMs < EXHIBITION_CLOCKS.blitz.baseMs + 20_000);
});

it('a stalled connection keeps buffered playback running, then snaps back without a slideshow', () => {
  const built = track();
  let head = advancePlayhead(playheadAt(built, built.startedAt), built, built.timeline[2]!.atMs);
  assert.equal(head.ply, 3);

  // The fetch failed for 6 s. No payload arrived, but the timeline we already
  // hold keeps playing at the right instants — no ply reset, no freeze.
  const afterOutage = advancePlayhead(head, built, built.timeline[2]!.atMs + 6_000);
  assert.ok(afterOutage.ply > head.ply, 'buffered moves still play through an outage');
  assert.equal(afterOutage.ply, 10, 'seven moves were due during the outage');

  // That burst is a recovery, not seven animations.
  assert.equal(afterOutage.animationMs, 0, 'missed moves are drawn, never animated one by one');

  // Exactly one missed move does animate, because that is what a stall looks
  // like: the move that was due while the tab was busy is still a move.
  const oneMissed = advancePlayhead({ gameId: built.gameId, ply: 3, animationMs: 0 }, built, built.timeline[3]!.atMs + 10);
  assert.equal(oneMissed.ply, 4);
  assert.ok(oneMissed.animationMs > 0);
});

it('repeated calls never duplicate or rewind a move', () => {
  const built = track();
  const due = built.timeline[3]!.atMs;
  const once = advancePlayhead(playheadAt(built, built.startedAt), built, due);
  const twice = advancePlayhead(once, built, due);
  const sameInstant = advancePlayhead(once, built, due + 1);
  assert.equal(twice, once, 'no-op calls return the identical object so React skips the render');
  assert.equal(sameInstant, once, 'the playhead never moves ahead of the timeline');
  assert.equal(advancePlayhead(once, built, built.startedAt).ply, once.ply, 'a clock that steps back does not rewind the board');
});

it('animation shortens as moves get closer, and never outlasts the gap', () => {
  const fast = track({ timeline: timelineFor(UCI_GAME, 350) });
  const slow = track({ timeline: timelineFor(UCI_GAME, 3_000), endsAt: START + 120_000 });
  assert.equal(animationForMove(slow, 5), ANIMATION_MAX_MS, 'a slow game caps at the maximum');
  assert.ok(animationForMove(fast, 5) <= 350 * 0.55 + 1, 'a fast game animates within its own gap');
  assert.ok(animationForMove(fast, 5) >= ANIMATION_MIN_MS, 'but never shorter than a readable minimum');
  assert.equal(animationForMove(fast, 1), ANIMATION_MIN_MS, 'the first move has no gap to follow');
});

it('the result holds the final position with stopped clocks, and is then released', () => {
  const built = track();
  const finalPly = built.timeline.length;
  const end = built.endsAt;

  assert.equal(isShowingResult(built, end - 1), false);
  assert.equal(isShowingResult(built, end), true, 'the result card appears the moment the game ends');

  const atEnd = duePosition(built, end);
  assert.equal(atEnd.ply, finalPly);
  const muchLater = duePosition(built, end + 60_000);
  assert.equal(muchLater.ply, finalPly, 'the board holds, it never invents a move');
  assert.equal(muchLater.whiteMs, atEnd.whiteMs, 'a finished game stops draining its clock');
  assert.equal(muchLater.blackMs, atEnd.blackMs);
  assert.ok(built.resultMs >= 4_000, 'there is time to read the result before the next game');
  assert.equal(built.resultMs, EXHIBITION_RESULT_MS);
});

it('a corrupt recording is cut off instead of inventing a position', () => {
  const timeline = timelineFor(UCI_GAME.slice(0, 6), 800);
  const corrupt: TimelineMove[] = [
    ...timeline,
    { ...timeline[5]!, uci: 'a1a8', san: 'Ra8', ply: 7, atMs: timeline[5]!.atMs + 800 },
    { ...timeline[5]!, uci: 'h7h8q', san: 'Qh8', ply: 8, atMs: timeline[5]!.atMs + 1_600 },
  ];
  const built = track({ timeline: corrupt });
  assert.equal(built.timeline.length, 6, 'the replay stops at the first illegal move');
  assert.equal(built.fens.length, 7);
  // Clamping means a stale index can never blank the board mid-game.
  assert.equal(fenFor(built, 99), built.fens[6]);
  assert.equal(fenFor(built, -3), built.fens[0]);

  // An unusable start position is refused outright rather than guessed.
  assert.equal(buildTrack({
    gameId: 'g', initialFen: 'not-a-fen', timeline, startedAt: START, endsAt: START + 1_000,
    baseMs: 180_000, incrementMs: 0,
  }), null);
});

it('the last-move highlight follows the ply that was played', () => {
  const built = track();
  assert.equal(lastMoveFor(built, 0), null);
  assert.deepEqual(lastMoveFor(built, 1), { from: 'e2', to: 'e4' });
  assert.deepEqual(lastMoveFor(built, 5), { from: 'f1', to: 'b5' });
});

