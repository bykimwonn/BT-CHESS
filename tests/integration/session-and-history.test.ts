import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers.js';

/**
 * Two regressions from the production audit:
 *   1. a signed-out GET /api/auth/session answered 401, which every logged-out
 *      page load reported as a red console error;
 *   2. /api/games/history was captured by /api/games/:id and rejected as an
 *      invalid UUID instead of returning the player's game history.
 */

test('a signed-out session request is a normal 200 response, not a 401', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const anonymous = harness.client();
  const signedOut = await anonymous.get('/api/auth/session');
  assert.equal(signedOut.status, 200, 'a visitor without a session must not see an error');
  assert.equal(signedOut.body.user, null);
  assert.equal(signedOut.body.mfaEnabled, false);

  await anonymous.register('SessionUser', 'session@example.com');
  const signedIn = await anonymous.get('/api/auth/session');
  assert.equal(signedIn.status, 200);
  assert.equal(signedIn.body.user.username, 'SessionUser');
  assert.ok(signedIn.body.csrfToken, 'the CSRF token is still exposed to signed-in clients');

  await anonymous.post('/api/auth/logout', {});
  const afterLogout = await anonymous.get('/api/auth/session');
  assert.equal(afterLogout.status, 200, 'logging out returns the visitor to the signed-out state');
  assert.equal(afterLogout.body.user, null);
});

test('/api/games/history reaches the history handler instead of the :id route', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const player = harness.client();
  await player.register('HistoryUser', 'history@example.com');

  const history = await player.get('/api/games/history');
  assert.equal(history.status, 200, 'history is a static route, so it must not be parsed as a UUID');
  assert.ok(Array.isArray(history.body.items));
  assert.equal(history.body.items.length, 0);

  const anonymous = harness.client();
  const guarded = await anonymous.get('/api/games/history');
  assert.equal(guarded.status, 401, 'game history is private to the signed-in player');

  const unknownGame = await player.get('/api/games/not-a-uuid');
  assert.equal(unknownGame.status, 404, 'a malformed id is an unknown game, not a body validation error');
  assert.equal(unknownGame.body.error.code, 'not_found');
});
