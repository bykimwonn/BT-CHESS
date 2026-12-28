import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, makeUsers } from '../helpers.js';
import { FIDE } from '../../shared/rating.js';

/**
 * Casual (unrated) games are a first-class result type, not a client-side flag:
 * - the challenge carries `rated` and the game copies it;
 * - a casual game is still played, recorded, settled and exported;
 * - only the rating transfer is skipped, and the FIDE-rated default is unchanged.
 */

const BLITZ = { category: 'blitz', baseMs: 180_000, incrementMs: 2_000 };

test('a casual game is recorded and exported but moves no rating', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId } = await makeUsers(harness, 'Casual');

  const created = await harness.ctx.games.createGame({
    whiteId, blackId, mode: 'free', timeControl: BLITZ, rated: false,
  });
  assert.equal(created.snapshot.rated, false, 'the snapshot reports the casual flag');

  await harness.ctx.games.submitMove(whiteId, {
    gameId: created.gameId, version: created.snapshot.version, from: 'e2', to: 'e4', nonce: 'casual-1',
  });
  await harness.ctx.games.resign(blackId, created.gameId);

  const history = await harness.db.query('SELECT * FROM rating_history WHERE game_id = $1', [created.gameId]);
  assert.equal(history.rows.length, 0, 'no rating entry is written for a casual game');

  const profiles = await harness.db.query('SELECT user_id, rating, games_played, wins, losses FROM profiles WHERE user_id IN ($1,$2)', [whiteId, blackId]);
  for (const row of profiles.rows) {
    assert.equal(Number(row.rating), FIDE.seed, 'ratings are untouched');
    assert.equal(Number(row.games_played), 0, 'casual games do not count as rated games played');
    assert.equal(Number(row.wins), 0);
    assert.equal(Number(row.losses), 0);
  }

  const snapshot = await harness.ctx.games.getSnapshot(created.gameId, whiteId);
  assert.equal(snapshot.status, 'finished');
  assert.equal(snapshot.result, 'white', 'the result itself is still authoritative');
  assert.match(snapshot.pgn, /Event "UniChess casual game"/);

  const row = await harness.db.query('SELECT rated FROM games WHERE id = $1', [created.gameId]);
  assert.equal(row.rows[0].rated, false);
});

test('a game created without the flag stays rated', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { whiteId, blackId } = await makeUsers(harness, 'RatedDefault');
  const created = await harness.ctx.games.createGame({ whiteId, blackId, mode: 'free', timeControl: BLITZ });
  assert.equal(created.snapshot.rated, true);
  await harness.ctx.games.resign(blackId, created.gameId);
  const history = await harness.db.query('SELECT delta FROM rating_history WHERE game_id = $1 AND user_id = $2', [created.gameId, whiteId]);
  assert.equal(Number(history.rows[0].delta), 20, 'a default game is still rated with FIDE arithmetic');
});

test('a casual open challenge carries the flag through accept and into the game', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { white, black, whiteId, blackId } = await makeUsers(harness, 'CasualChallenge');

  const created = await white.post('/api/challenges', {
    kind: 'open', timeControl: BLITZ, stakeCents: 0, ratingRange: 500, rated: false,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.challenge.rated, false, 'the lobby must be able to show "Casual"');
  assert.equal(created.body.challenge.stakeCents, 0);

  const lobby = await black.get('/api/challenges?kind=open');
  const listed = lobby.body.items.find((item: { id: string }) => item.id === created.body.challenge.id);
  assert.equal(listed.rated, false, 'the list view reports the same flag');

  const accepted = await black.post(`/api/challenges/${created.body.challenge.id}/accept`, {});
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  const snapshot = await black.get(`/api/games/${accepted.body.gameId}`);
  assert.equal(snapshot.body.rated, false, 'the accepted game inherits the challenge rating mode');

  await harness.ctx.games.resign(blackId, accepted.body.gameId);
  const history = await harness.db.query('SELECT * FROM rating_history WHERE game_id = $1', [accepted.body.gameId]);
  assert.equal(history.rows.length, 0);
  const ratings = await harness.db.query('SELECT rating FROM profiles WHERE user_id IN ($1,$2)', [whiteId, blackId]);
  for (const row of ratings.rows) assert.equal(Number(row.rating), FIDE.seed);
});

test('a rated challenge is still the default and still rated after accept', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { white, black } = await makeUsers(harness, 'RatedChallenge');
  const created = await white.post('/api/challenges', {
    kind: 'open', timeControl: BLITZ, stakeCents: 0, ratingRange: 500,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.challenge.rated, true);
  const accepted = await black.post(`/api/challenges/${created.body.challenge.id}/accept`, {});
  const snapshot = await black.get(`/api/games/${accepted.body.gameId}`);
  assert.equal(snapshot.body.rated, true);
});

test('the sessions list marks exactly the calling session as current', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const first = harness.client();
  await first.register('MultiSession', 'multi-session@example.com');
  const second = harness.client();
  await second.login('multi-session@example.com');

  const firstList = await first.get('/api/auth/sessions');
  const secondList = await second.get('/api/auth/sessions');
  const currentOf = (list: any) => list.body.items.filter((item: any) => item.current === true);
  const firstCurrent = currentOf(firstList);
  const secondCurrent = currentOf(secondList);
  assert.equal(firstCurrent.length, 1, 'exactly one session is flagged for each caller');
  assert.equal(secondCurrent.length, 1);
  assert.notEqual(firstCurrent[0].id, secondCurrent[0].id, 'the flag follows the caller, not the account');
  assert.equal(firstList.body.items.length, 2, 'both sessions belong to the same account');
  assert.ok('user_agent' in firstCurrent[0], 'the raw user agent is still available for parsing');
});
