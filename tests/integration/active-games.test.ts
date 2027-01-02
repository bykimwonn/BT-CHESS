import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers.js';

/**
 * MAX_ACTIVE_GAMES certification (the multi-game rule).
 *
 * The live bug this guards: one forgotten `active` game silently blocked
 * Quick Match and every challenge acceptance, with no screen anywhere
 * pointing at the offending board. The rule is now "up to 8 boards, and the
 * 9th refusal names every open game" — these tests pin both halves, plus
 * that finished games immediately leave the active list (and the count).
 */

const FIVE_PLUS_ZERO = { category: 'custom', baseMs: 300_000, incrementMs: 0 } as const;

async function startDirectGame(
  harness: Awaited<ReturnType<typeof createHarness>>,
  creator: ReturnType<typeof harness.client>,
  creatorName: string,
  opponent: ReturnType<typeof harness.client>,
  opponentName: string,
) {
  const created = await creator.post('/api/challenges', {
    kind: 'direct',
    opponentUsername: opponentName,
    timeControl: FIVE_PLUS_ZERO,
    stakeCents: 0,
    ratingRange: 300,
    creatorColor: 'white',
    rated: true,
  });
  assert.equal(created.status, 201, `${creatorName} -> ${opponentName}: ${JSON.stringify(created.body)}`);
  const accepted = await opponent.post(`/api/challenges/${created.body.challenge.id}/accept`, {});
  assert.equal(accepted.status, 201, `${opponentName} accepts: ${JSON.stringify(accepted.body)}`);
  const gameId = (accepted.body.game?.id ?? accepted.body.gameId ?? accepted.body.id) as string | undefined;
  assert.ok(gameId, `accept response carries a game id: ${JSON.stringify(accepted.body).slice(0, 300)}`);
  return gameId;
}

test('eight concurrent active games are allowed, listed, and the ninth is refused with directions', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const main = harness.client();
  await main.register('CapMain', 'capmain@example.com');
  const opponents = [];
  for (let i = 1; i <= 10; i += 1) {
    const client = harness.client();
    await client.register(`CapOpp${i}`, `capopp${i}@example.com`);
    opponents.push({ client, name: `CapOpp${i}` });
  }

  const gameIds: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    gameIds.push(await startDirectGame(harness, main, 'CapMain', opponents[i].client, opponents[i].name));
  }
  assert.equal(new Set(gameIds).size, 8, 'eight distinct boards were created without being blocked');

  // a) Every open game is visible in one list — nobody can be blocked by a
  //    board they cannot see and open.
  const active = await main.get('/api/games/active');
  assert.equal(active.status, 200, JSON.stringify(active.body));
  assert.equal(active.body.items.length, 8, 'all eight active games are listed');
  assert.deepEqual(
    active.body.items.map((game: { opponent: { username: string } }) => game.opponent.username).sort(),
    opponents.slice(0, 8).map((o) => o.name).sort(),
  );
  for (const item of active.body.items) {
    assert.equal(item.label, '5+0');
    assert.ok(gameIds.includes(item.gameId), 'listed gameId is a real open board');
    assert.equal(typeof item.yourTurn, 'boolean');
    assert.ok(item.yourClockMs > 0, 'your clock is shown');
  }

  // c) The 9th board is refused human-readably, with the open games named.
  const ninth = await startDirectGameExpectRefusal(main, 'CapMain', opponents[8]);
  assert.equal(ninth.status, 409, JSON.stringify(ninth.body));
  assert.match(String(ninth.body.error.message), /active games/i, 'the refusal points at the active games list');
  assert.equal(ninth.body.error.detail.limited, 'max_active_games');
  assert.equal(ninth.body.error.detail.activeGames.length, 8, 'the refusal carries every open game for Resume links');
  assert.deepEqual([...ninth.body.error.detail.activeGames].sort(), [...gameIds].sort());

  // Quick Match at the cap refuses the same way.
  const queued = await main.post('/api/matchmaking', { timeControl: FIVE_PLUS_ZERO, stakeCents: 0, ratingRange: 300 });
  assert.equal(queued.status, 409, JSON.stringify(queued.body));
  assert.equal(queued.body.error.detail.activeGames.length, 8);

  // d) Aborting and resigning drop games off the list (and the count) at once…
  const aborted = await main.post(`/api/games/${gameIds[7]}/abort`, {});
  assert.ok(aborted.status < 300, `abort: ${aborted.status} ${JSON.stringify(aborted.body)}`);
  const resigned = await main.post(`/api/games/${gameIds[6]}/resign`, {});
  assert.ok(resigned.status < 300, `resign: ${resigned.status} ${JSON.stringify(resigned.body)}`);

  const after = await main.get('/api/games/active');
  assert.equal(after.body.items.length, 6, 'finished games leave the active list immediately');
  assert.ok(!after.body.items.some((g: { gameId: string }) => g.gameId === gameIds[7]));
  assert.ok(!after.body.items.some((g: { gameId: string }) => g.gameId === gameIds[6]));

  // …and for the opponent too: CapOpp7's board is finished, not "still in a game".
  const oppView = await opponents[6].client.get('/api/games/active');
  assert.equal(oppView.body.items.length, 0, 'the resign ended the game for both players');

  // Freed slots are usable again right away. (A tenth opponent: re-inviting
  // CapOpp9 inside the anti-spam window would refuse for an unrelated reason.)
  const ninthGame = await startDirectGame(harness, main, 'CapMain', opponents[9].client, opponents[9].name);
  assert.ok(gameIds.includes(ninthGame) === false, 'a new distinct board starts after slots free up');
  const finalActive = await main.get('/api/games/active');
  assert.equal(finalActive.body.items.length, 7);
});

async function startDirectGameExpectRefusal(
  creator: ReturnType<ReturnType<typeof createHarness>['client']>,
  _creatorName: string,
  opponent: { client: ReturnType<ReturnType<typeof createHarness>['client']>; name: string },
) {
  const created = await creator.post('/api/challenges', {
    kind: 'direct',
    opponentUsername: opponent.name,
    timeControl: FIVE_PLUS_ZERO,
    stakeCents: 0,
    ratingRange: 300,
    creatorColor: 'white',
    rated: true,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return opponent.client.post(`/api/challenges/${created.body.challenge.id}/accept`, {});
}
