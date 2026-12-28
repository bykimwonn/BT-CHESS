import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers.js';

/**
 * The lobby's "next puzzle" call and the support form's reply address are two
 * small endpoints that are easy to break without noticing: the first used to be
 * a client-only reference that could 404, the second must never leak an email
 * outside its own session.
 */
test('puzzle queue and support contact endpoints behave like the UI expects', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const anonymous = harness.client();

  // TASK 2.5: /api/puzzles/next must exist for a signed-out visitor too — the
  // puzzle board renders before sign-in.
  const publicNext = await anonymous.get('/api/puzzles/next');
  assert.equal(publicNext.status, 200, JSON.stringify(publicNext.body));
  assert.ok(publicNext.body.item, 'seeded puzzles are returned without a session');
  assert.equal(typeof publicNext.body.item.id, 'string');
  assert.equal(typeof publicNext.body.targetRating, 'number');

  // The reply address is session-scoped: signed out it is a 401, not an empty body.
  const anonymousContact = await anonymous.get('/api/auth/contact-email');
  assert.equal(anonymousContact.status, 401);
  assert.equal(anonymousContact.body.email, undefined);

  const player = harness.client();
  await player.register('PuzzlePilot', 'puzzlepilot@example.com');

  const contact = await player.get('/api/auth/contact-email');
  assert.equal(contact.status, 200, JSON.stringify(contact.body));
  assert.equal(contact.body.email, 'puzzlepilot@example.com');

  // Rating-nearest pick: a low rating prefers the easiest unsolved puzzle.
  const nearest = await player.get('/api/puzzles/next?rating=900');
  assert.equal(nearest.status, 200, JSON.stringify(nearest.body));
  const firstId = nearest.body.item.id as string;

  const attempt = await player.post(`/api/puzzles/${firstId}/attempt`, { moves: ['a1a8'] });
  assert.equal(attempt.status, 200, JSON.stringify(attempt.body));

  // Once attempted, the same player must not be handed the same position again.
  const second = await player.get('/api/puzzles/next?rating=900');
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.notEqual(second.body.item.id, firstId, 'attempted puzzles are skipped');

  // Support accepts the labels the redesigned form shows (stored as categories).
  const ticket = await player.post('/api/support/tickets', {
    category: 'game',
    email: 'puzzlepilot@example.com',
    message: 'The board froze after my opponent accepted a pairing. Game link included.',
    page: '/play',
    diagnostics: { viewport: '1280×720', latencyMs: 42, route: '/play' },
  });
  assert.equal(ticket.status, 201, JSON.stringify(ticket.body));
  assert.equal(typeof ticket.body.reference, 'string');

  const invalid = await player.post('/api/support/tickets', {
    category: 'not-a-category',
    email: 'puzzlepilot@example.com',
    message: 'This category does not exist in the server enum.',
    page: '/support',
  });
  assert.equal(invalid.status, 400);
});
