import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOARD_ACTIVE_MS,
  BOARD_HIDDEN_MS,
  BOARD_IDLE_MS,
  BOARD_PREMOVE_MS,
  CHAT_ACTIVE_MS,
  PRESENCE_ACTIVE_MS,
  PRESENCE_HIDDEN_MS,
  boardDelay,
  chatDelay,
  presenceDelay,
} from '../../web/src/features/chess/polling.js';

/**
 * The polling policy is a billing decision, not a cosmetic one: chat every 2.5 s
 * was the app's largest single source of Vercel invocations and database reads.
 * These assertions pin the cadences so a future "make it feel snappier" edit has
 * to argue with a test rather than quietly doubling the bill.
 */

test('the board polls fast only while the game is running and visible', () => {
  assert.equal(boardDelay({ status: 'active', hidden: false }), BOARD_ACTIVE_MS);
  assert.equal(boardDelay({ status: 'active', hidden: true }), BOARD_HIDDEN_MS);
  assert.equal(boardDelay({ status: 'finished', hidden: false }), BOARD_IDLE_MS);
  // Before the first snapshot the status is unknown; stay on the idle cadence.
  assert.equal(boardDelay({ status: null, hidden: false }), BOARD_IDLE_MS);
  assert.ok(BOARD_ACTIVE_MS < BOARD_IDLE_MS && BOARD_IDLE_MS < BOARD_HIDDEN_MS);
});

test('chat is read at a human cadence, not streamed', () => {
  assert.equal(chatDelay({ status: 'active', hidden: false }), CHAT_ACTIVE_MS);
  assert.ok(CHAT_ACTIVE_MS >= 10_000, 'chat must not poll faster than every 10s');
});

test('a hidden or finished board stops chat polling entirely', () => {
  assert.equal(chatDelay({ status: 'active', hidden: true }), null);
  assert.equal(chatDelay({ status: 'finished', hidden: false }), null);
  assert.equal(chatDelay({ status: 'aborted', hidden: false }), null);
});

test('presence keeps the opponent honest while hidden, then stops when decided', () => {
  assert.equal(presenceDelay({ status: 'active', hidden: false }), PRESENCE_ACTIVE_MS);
  // A player who switched apps is not disconnected; the opponent still sees them.
  assert.equal(presenceDelay({ status: 'active', hidden: true }), PRESENCE_HIDDEN_MS);
  // A hidden tab still beats, because silence is adjudicated as abandonment.
  assert.ok(PRESENCE_HIDDEN_MS >= 30_000, 'hidden presence is a keep-alive, not a second poll loop');
  assert.equal(presenceDelay({ status: null, hidden: false }), PRESENCE_ACTIVE_MS);
  assert.equal(presenceDelay({ status: 'finished', hidden: false }), null);
  assert.equal(presenceDelay({ status: 'aborted', hidden: true }), null);
});

test('a queued premove buys a short burst of fast polling, and nothing more', () => {
  assert.equal(boardDelay({ status: 'active', hidden: false, premove: true }), BOARD_PREMOVE_MS);
  assert.ok(BOARD_PREMOVE_MS < BOARD_ACTIVE_MS, 'the burst must actually be faster');
  // The burst is bounded: it never applies to a finished game or a hidden tab.
  assert.equal(boardDelay({ status: 'finished', hidden: false, premove: true }), BOARD_IDLE_MS);
  assert.equal(boardDelay({ status: 'active', hidden: true, premove: true }), BOARD_HIDDEN_MS);
});
