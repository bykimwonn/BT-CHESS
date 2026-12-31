import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Operator alerts are a nudge, never a dependency.
 *
 * Two properties matter and both are tested here without an HTTP request:
 * a broken mail server cannot bubble up into a player's action, and an alert
 * cannot carry the things that must never be emailed.
 */

const { createHarness } = await import('../helpers.js');
const {
  configureAdminAlerts, resetAdminAlerts, notifyAdminEmail, renderAdminAlert,
  isSensitiveAlertField, playerName,
} = await import('../../server/services/admin-alerts.js');

function silentLog(): { warn: (...args: any[]) => void; entries: Array<Record<string, unknown>> } {
  const entries: Array<Record<string, unknown>> = [];
  return { entries, warn: (entry: Record<string, unknown>) => { entries.push(entry); } };
}

test('a mail server that throws never reaches the caller', async () => {
  const log = silentLog();
  configureAdminAlerts({
    mailer: {
      send: async () => { throw new Error('SMTP connection refused'); },
    } as any,
    log: log as any,
  });

  try {
    // The awaited form: it resolves, it does not reject.
    const result = await notifyAdminEmail({
      subject: 'Manual deposit waiting for approval',
      fields: [{ label: 'Player', value: 'Tendai' }],
    });
    assert.equal(result.delivered, false);
    assert.match(String(result.reason), /SMTP connection refused/);
    assert.equal(log.entries.length, 1, 'the failure is a warning line, not an exception');
    assert.match(String(log.entries[0].err ?? log.entries[0]['err'] ?? ''), /SMTP/);

    // The fire-and-forget form used in request paths must not produce an
    // unhandled rejection either.
    void notifyAdminEmail({ subject: 'Support message', fields: [{ label: 'Player', value: 'Tendai' }] });
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    resetAdminAlerts();
  }
});

test('a mail server that reports a refusal is logged and answered, never thrown', async () => {
  const log = silentLog();
  configureAdminAlerts({
    mailer: { send: async () => ({ delivered: false, reason: 'SMTP is not configured' }) } as any,
    log: log as any,
  });
  try {
    const result = await notifyAdminEmail({ subject: 'Test', fields: [{ label: 'Player', value: 'Tendai' }] });
    assert.deepEqual(result, { delivered: false, reason: 'SMTP is not configured' });
    assert.equal(log.entries.length, 1);
  } finally { resetAdminAlerts(); }
});

test('identity documents, numbers, passwords and tokens never appear in an alert', () => {
  // Labels that must be dropped however harmless the value looks.
  for (const label of ['National ID number', 'ID number', 'Document photo', 'Selfie', 'Password', 'Session token', 'Email', 'Phone', 'Mobile number', 'Account number', 'IBAN', 'Card']) {
    assert.equal(isSensitiveAlertField({ label, value: 'anything' }), true, `${label} must be redacted`);
  }
  // Labels that are fine.
  for (const label of ['Player', 'Action', 'Amount', 'Provider', 'Reference', 'Ticket', 'Category']) {
    assert.equal(isSensitiveAlertField({ label, value: 'Tendai' }), false, `${label} must survive`);
  }
  // Values that are obviously a document or a credential, whatever the label.
  assert.equal(isSensitiveAlertField({ label: 'Reference', value: 'data:image/jpeg;base64,AAAA' }), true);
  assert.equal(isSensitiveAlertField({ label: 'Reference', value: 'https://storage.example/id-front.jpg' }), true);
  assert.equal(isSensitiveAlertField({ label: 'Reference', value: 'eyJhbGciOiJIUzI1NiJ9.payload.sig' }), true);
  assert.equal(isSensitiveAlertField({ label: 'Reference', value: '6312345678901' }), true);
  assert.equal(isSensitiveAlertField({ label: 'Reference', value: 'MMO-9F2C41AB77' }), false);
  assert.equal(isSensitiveAlertField({ label: 'Amount', value: '$20.00' }), false);
});

test('the rendered alert keeps the useful lines, drops the private ones, and links to the admin page', () => {
  const rendered = renderAdminAlert({
    subject: 'A National ID check is waiting',
    fields: [
      { label: 'Player', value: 'Tendai' },
      { label: 'Action', value: 'National ID submitted for review' },
      { label: 'National ID number', value: '63-1234567-X-89' },
      { label: 'Document photo', value: 'https://storage.example/id.png' },
      { label: 'Amount', value: '$20.00' },
    ],
    path: '/admin',
  });
  assert.match(rendered.subject, /^\[UniChess\] A National ID check is waiting/);
  assert.match(rendered.text, /Player: Tendai/);
  assert.match(rendered.text, /Amount: \$20\.00/);
  assert.doesNotMatch(rendered.text, /63-1234567/);
  assert.doesNotMatch(rendered.text, /id\.png/);
  assert.match(rendered.text, /Open: http:\/\/localhost:5173\/admin/, 'the link uses the public origin');
  assert.match(rendered.text, /never contains identity documents/i);
});

test('a real request path still answers the player when the mail transport is broken', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  configureAdminAlerts({
    mailer: { send: async () => { throw new Error('SMTP is down'); } } as any,
    log: silentLog() as any,
  });
  try {
    const client = harness.client();
    await client.register('AlertPlayer', 'alert-player@example.com');
    // A support message fires an alert on the way out.
    const created = await client.post('/api/support/tickets', {
      email: 'alert-player@example.com', category: 'other',
      message: 'The board did not load on my phone this morning.',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.ok(created.body.reference?.startsWith('RS-'), 'the ticket exists even though no email left the server');
    assert.equal(await playerName(harness.db, null), 'guest');
  } finally {
    resetAdminAlerts();
  }
});
