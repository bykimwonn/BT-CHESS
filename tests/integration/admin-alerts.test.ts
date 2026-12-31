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
  isSensitiveAlertField, playerName, drainAdminAlerts,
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

test('an alert the request could not finish is retried from the queue', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  let broken = true;
  const delivered: string[] = [];
  configureAdminAlerts({
    db: harness.db,
    log: silentLog() as any,
    mailer: {
      send: async (_to: string, subject: string) => {
        if (broken) return { delivered: false, reason: 'SMTP is down' };
        delivered.push(subject);
        return { delivered: true };
      },
    } as any,
  });
  try {
    // The request path tries once, fails, and leaves the message behind.
    const first = await notifyAdminEmail({
      subject: 'Manual withdrawal waiting for payout',
      fields: [{ label: 'Player', value: 'Tendai' }, { label: 'Amount', value: '$20.00' }],
    });
    assert.equal(first.delivered, false);

    const queued = await harness.db.query('SELECT status, attempts, subject FROM admin_alert_queue');
    assert.equal(queued.rows.length, 1, 'the row is the promise: it exists before the mail is sent');
    assert.equal(queued.rows[0].status, 'queued');
    assert.equal(Number(queued.rows[0].attempts), 1);
    assert.match(String(queued.rows[0].subject), /Manual withdrawal waiting for payout/);

    // The transport recovers; the maintenance pass is what gets the alert out.
    broken = false;
    const drained = await drainAdminAlerts();
    assert.equal(drained?.sent, 1);
    assert.equal(delivered.length, 1);
    assert.equal(drained?.remaining, 0);

    const after = await harness.db.query('SELECT status, sent_at FROM admin_alert_queue');
    assert.equal(after.rows[0].status, 'sent');
    assert.ok(after.rows[0].sent_at);

    // Draining again sends nothing twice.
    const again = await drainAdminAlerts();
    assert.equal(again?.sent, 0);
    assert.equal(delivered.length, 1);
  } finally {
    resetAdminAlerts();
  }
});

test('the same alert repeated in a burst is sent once', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  let sends = 0;
  configureAdminAlerts({
    db: harness.db,
    log: silentLog() as any,
    mailer: { send: async () => { sends += 1; return { delivered: true }; } } as any,
  });
  try {
    const alert = {
      subject: 'A player needs a fair play review',
      fields: [{ label: 'Player', value: 'Tendai' }, { label: 'Reason', value: 'engine agreement' }],
    };
    assert.equal((await notifyAdminEmail(alert)).delivered, true);
    const second = await notifyAdminEmail(alert);
    assert.equal(second.delivered, false);
    assert.match(String(second.reason), /same alert/i);
    assert.equal(sends, 1, 'a mail storm is not a way to get an operator to read the second one');

    // A different alert is never folded into the same window.
    const other = await notifyAdminEmail({ ...alert, subject: 'A support message arrived' });
    assert.equal(other.delivered, true);
    assert.equal(sends, 2);
  } finally {
    resetAdminAlerts();
  }
});
