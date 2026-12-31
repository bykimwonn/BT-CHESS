import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * A Google sign-up is nameless for exactly as long as it takes to pick a name.
 *
 * The page already asks for one; these tests make sure the API agrees, so an
 * account with a temporary name cannot start a game or move money by talking to
 * the server directly.
 */

const { createHarness } = await import('../helpers.js');

const BLITZ = { category: 'blitz' as const, baseMs: 180_000, incrementMs: 2_000 };

test('a player who has not chosen a name cannot start play or move money yet', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const client = harness.client();
  await client.register('GatePlayer', 'gate-player@example.com');

  // Stand in for the imported state of a fresh Google account.
  await harness.db.query(`UPDATE users SET needs_username = true WHERE lower(username) = lower($1)`, ['GatePlayer']);

  const blocked = await client.post('/api/tournaments', {
    name: 'Too Soon Arena', timeControl: BLITZ, maxPlayers: 4, format: 'arena', totalRounds: 2,
  });
  assert.equal(blocked.status, 403, JSON.stringify(blocked.body));
  assert.equal(blocked.body.error?.code, 'USERNAME_REQUIRED');
  assert.match(String(blocked.body.error?.message), /player name/i);

  const money = await client.post('/api/wallet/deposits/manual', {
    amountCents: 500, provider: 'ecocash', approvalCode: 'ABC123', legalName: 'Gate Player',
    mobileMoneyNumber: '+263771234567',
  });
  assert.equal(money.status, 403, 'money waits for the same step');
  assert.equal(money.body.error?.code, 'USERNAME_REQUIRED');

  // Naming themselves is allowed, and it is the unblock.
  const chosen = await client.post('/api/auth/choose-username', { username: 'NamedPlayer' });
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  assert.equal(chosen.body.user.needsUsername, false);

  const allowed = await client.post('/api/tournaments', {
    name: 'Ready Arena', timeControl: BLITZ, maxPlayers: 4, format: 'arena', totalRounds: 2,
  });
  assert.equal(allowed.status, 201, JSON.stringify(allowed.body));
});
