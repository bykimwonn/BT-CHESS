import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  connectionState, recordFailure, recordLatency, resetConnection,
} from '../../web/src/lib/connection.js';

/**
 * The signal indicator, as a pure module.
 *
 * The bug this pins: the lobby showed "Offline" while the page was visibly
 * loading data, because `navigator.onLine === false` was trusted on its own. A
 * reply that arrived is evidence; a browser's guess about a network interface is
 * a rumour, and the rumour only wins when nothing is coming back.
 *
 * The other rule is that there is no polling: these functions are called by the
 * requests the app already makes, and nothing here asks the server anything.
 */

/** A browser that insists it is offline. */
function offlineBrowser() {
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: false }, configurable: true, writable: true,
  });
}

function onlineBrowser() {
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: true }, configurable: true, writable: true,
  });
}

test('bars follow the measured latency, not a guess', () => {
  onlineBrowser();
  resetConnection();
  const fresh = connectionState();
  assert.equal(fresh.latencyMs, null, 'nothing measured yet');
  assert.equal(fresh.quality, 'good', 'an empty log is not a failure');
  assert.equal(fresh.bars, 3, 'and not a claim of four bars either');

  recordLatency(120);
  assert.equal(connectionState().quality, 'good');
  assert.equal(connectionState().bars, 4);

  resetConnection();
  recordLatency(400);
  assert.equal(connectionState().quality, 'slow');
  assert.equal(connectionState().bars, 2);

  resetConnection();
  recordLatency(1_400);
  assert.equal(connectionState().quality, 'weak');
  assert.equal(connectionState().bars, 1);
});

test('a success immediately clears a failure, so a blip does not stick', () => {
  onlineBrowser();
  resetConnection();
  recordLatency(100);
  recordFailure();
  assert.notEqual(connectionState().quality, 'good', 'a failed request colours the indicator');
  recordLatency(90);
  assert.equal(connectionState().quality, 'good', 'the next real reply clears it');
});

test('a browser that claims to be offline cannot hide a server that answers', () => {
  offlineBrowser();
  resetConnection();
  // This is the reported defect: an embedded browser says `onLine === false`
  // while requests are succeeding, and the lobby said "Offline" anyway.
  recordLatency(85);
  const state = connectionState();
  assert.notEqual(state.quality, 'offline', 'a reply that arrived outranks the rumour');
  assert.equal(state.bars, 4, '85ms is four bars, whatever the browser believes');
  assert.equal(state.offline, false, 'and nothing on the page claims to be offline');
});

test('offline is only claimed when the browser says so and nothing came back', () => {
  offlineBrowser();
  resetConnection();
  assert.equal(connectionState().quality, 'offline', 'never talked to the server at all');
  assert.equal(connectionState().bars, 0);

  // A success older than the proof window is not evidence of anything: two
  // minutes later, with the browser still saying offline, the state is offline.
  const realNow = Date.now;
  try {
    recordLatency(70);
    assert.notEqual(connectionState().quality, 'offline', 'a fresh reply proves the link');
    Date.now = () => realNow() + 120_000;
    recordFailure(); // the next request reports, which recomputes the state
    assert.equal(connectionState().quality, 'offline', 'the proof expires and the rumour wins');
  } finally {
    Date.now = realNow;
  }
});

test('the indicator never polls: it only moves when a request reports', () => {
  onlineBrowser();
  resetConnection();
  recordLatency(120);
  const first = connectionState();
  const second = connectionState();
  assert.equal(second.version, first.version, 'reading state is not a change');
  assert.equal(second.quality, 'good');
});
