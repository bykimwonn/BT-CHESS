import test from 'node:test';
import assert from 'node:assert/strict';
import { adminAlertText, notifyAdminEmail } from '../../server/services/admin-alert.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as never;

test('admin alert text excludes sensitive-field lines and uses a safe review link', () => {
  const text = adminAlertText('Review needed', ['Player: mira', 'National ID: 123456', 'Amount: $2.00'], '/admin/reviews');
  assert.match(text, /Player: mira/);
  assert.match(text, /Amount: \$2\.00/);
  assert.doesNotMatch(text, /123456|National ID/);
  assert.match(text, /https:\/\/btchess\.vercel\.app\/admin\/reviews/);
  assert.doesNotMatch(adminAlertText('Test', ['safe'], 'https://attacker.example'), /attacker/);
});

test('admin alert delivery is fire-and-forget and swallows mailer errors', async () => {
  let called = false;
  const mailer = { send: async () => { called = true; throw new Error('offline'); } };
  notifyAdminEmail(mailer as never, log, 'Review needed', ['Player: mira']);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(called, true);
});
