import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

/**
 * Google sign-in, end to end over HTTP.
 *
 * The tokens here are real RS256 tokens signed by a throwaway key, and the
 * server verifies them exactly as it would verify Google's: the only difference
 * is that the key set is served by this test instead of by Google. That is the
 * point — a test that stubbed out verification would prove nothing about it.
 */

const CLIENT_ID = 'test-client-123.apps.googleusercontent.com';
process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
process.env.GOOGLE_CLIENT_SECRET = '';

const { createHarness, ORIGIN } = await import('../helpers.js');
const { verifyGoogleIdToken, resetGoogleKeyCache } = await import('../../server/auth/google.js');

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = `test-key-${crypto.randomBytes(4).toString('hex')}`;
const JWK = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: KID, alg: 'RS256', use: 'sig' };

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function signToken(payload: Record<string, unknown>, options: { kid?: string } = {}): string {
  const header = { alg: 'RS256', kid: options.kid ?? KID, typ: 'JWT' };
  const body = encode(header) + '.' + encode(payload);
  const signature = crypto.sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url');
  return `${body}.${signature}`;
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    sub: `google-${crypto.randomUUID()}`,
    email: `player-${crypto.randomBytes(4).toString('hex')}@example.com`,
    email_verified: true,
    name: 'Tendai Moyo',
    exp: Math.floor(Date.now() / 1000) + 600,
    iat: Math.floor(Date.now() / 1000),
    ...overrides,
  };
}

/**
 * Serve this test's key set wherever the verifier asks Google for keys. Every
 * other request goes to the real fetch, because the test client needs it.
 */
async function withJwks<T>(run: () => Promise<T>, keys: unknown[] = [JWK]): Promise<T> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/oauth2/v3/certs')) {
      return new Response(JSON.stringify({ keys }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
  try { return await run(); } finally { globalThis.fetch = realFetch; }
}

test('a first-time Google sign-in asks for a player name, then accepts one', async (t) => {
  resetGoogleKeyCache();
  const harness = await createHarness();
  t.after(() => harness.close());
  const client = harness.client();
  const payload = claims();

  await withJwks(async () => {
    const result = await client.post('/api/auth/google', { credential: signToken(payload) });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.needsUsername, true, 'a brand-new account must choose its own name');
    assert.equal(result.body.user.needsUsername, true);
    // The session is a normal one: cookies, csrf, the lot.
    assert.ok(client.cookie.includes('rs_session'), 'session cookie is set');

    const session = await client.get('/api/auth/session');
    assert.equal(session.status, 200);
    assert.equal(session.body.user.id, result.body.user.id);
    assert.equal(session.body.user.needsUsername, true, 'the flag survives a reload');
    assert.equal(session.body.user.emailVerified, true, 'Google already verified the address');

    const chosen = await client.post('/api/auth/choose-username', { username: 'GoldenPawn' });
    assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
    assert.equal(chosen.body.user.username, 'GoldenPawn');
    assert.equal(chosen.body.user.needsUsername, false);
    assert.equal(chosen.body.user.displayName, 'GoldenPawn', 'the display name follows the chosen name');
  });

  const found = await harness.db.query('SELECT id FROM users WHERE lower(username)=lower($1)', ['GoldenPawn']);
  const stored = await harness.db.query(
    'SELECT username, needs_username, google_sub, email_verified, password_hash FROM users WHERE id = $1',
    [found.rows[0].id],
  );
  assert.equal(stored.rows[0].needs_username, false);
  assert.equal(stored.rows[0].google_sub, payload.sub);
  assert.equal(stored.rows[0].email_verified, true);
  assert.ok(String(stored.rows[0].password_hash).length > 20, 'the password column stays not-null without a usable password');
});

test('choosing a name another player already has is refused with a 409', async (t) => {
  resetGoogleKeyCache();
  const harness = await createHarness();
  t.after(() => harness.close());

  const existing = harness.client();
  await existing.register('ChosenName', 'taken-name@example.com');

  const newcomer = harness.client();
  await withJwks(async () => {
    const signedIn = await newcomer.post('/api/auth/google', { credential: signToken(claims()) });
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
    assert.equal(signedIn.body.needsUsername, true);

    // Different case, same name: the namespace is case-insensitive.
    const duplicate = await newcomer.post('/api/auth/choose-username', { username: 'chosenname' });
    assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));
    assert.equal(duplicate.body.error.detail?.field, 'username');

    // And the live check the picker uses agrees before the player submits.
    const availability = await newcomer.get('/api/auth/username-available?username=chosenname');
    assert.equal(availability.status, 200);
    assert.equal(availability.body.available, false);

    const free = await newcomer.get('/api/auth/username-available?username=StillFreeName');
    assert.equal(free.body.available, true);
  });
});

test('an existing email account is linked to Google rather than duplicated', async (t) => {
  resetGoogleKeyCache();
  const harness = await createHarness();
  t.after(() => harness.close());

  const account = harness.client();
  const registered = await account.register('LinkedPlayer', 'linked-player@example.com');

  await withJwks(async () => {
    const result = await account.post('/api/auth/google', {
      credential: signToken(claims({ sub: 'google-linked-sub', email: 'linked-player@example.com' })),
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.user.id, registered.user.id, 'the same account, not a second one');
    assert.equal(result.body.needsUsername, false, 'the account already has a name');
  });

  const users = await harness.db.query('SELECT COUNT(*)::int AS n FROM users WHERE lower(email)=lower($1)', ['linked-player@example.com']);
  assert.equal(Number(users.rows[0].n), 1);
});

test('a token minted for another site, an unverified address and a broken signature are all refused', async (t) => {
  resetGoogleKeyCache();
  const harness = await createHarness();
  t.after(() => harness.close());
  const client = harness.client();

  await withJwks(async () => {
    const wrongAudience = await client.post('/api/auth/google', {
      credential: signToken(claims({ aud: 'someone-elses-client.apps.googleusercontent.com' })),
    });
    assert.equal(wrongAudience.status, 401, 'a token for another site must never sign anyone in here');

    const unverified = await client.post('/api/auth/google', {
      credential: signToken(claims({ email_verified: false })),
    });
    assert.equal(unverified.status, 401);

    const expired = await client.post('/api/auth/google', {
      credential: signToken(claims({ exp: Math.floor(Date.now() / 1000) - 3600 })),
    });
    assert.equal(expired.status, 401);

    const [header, body] = signToken(claims()).split('.');
    const tampered = `${header}.${body}.${Buffer.from('not-a-signature').toString('base64url')}`;
    const broken = await client.post('/api/auth/google', { credential: tampered });
    assert.equal(broken.status, 401);
  });

  // The verifier itself, without HTTP: an unknown key id is a hard stop, never a
  // reason to fall back to trusting the payload.
  await withJwks(async () => {
    await assert.rejects(
      () => verifyGoogleIdToken(signToken(claims(), { kid: 'unknown-key' }), { clientId: CLIENT_ID }),
      /could not confirm/i,
    );
  }, []);
});

test('Google into an unproven email clears the old password and signs every device out', async (t) => {
  resetGoogleKeyCache();
  const harness = await createHarness();
  t.after(() => harness.close());

  // Somebody registered the address without proving they own it.
  const stranger = harness.client();
  const registered = await stranger.register('FirstHolder', 'owner-inbox@example.com', 'Password123!');
  assert.equal(registered.user.emailVerified, false, 'a plain registration proves nothing about the mailbox');

  // A second device is signed in to the same account with that password.
  const otherDevice = harness.client();
  const signedIn = await otherDevice.post('/api/auth/login', { email: 'owner-inbox@example.com', password: 'Password123!' });
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));

  // The person who actually owns the mailbox arrives through Google.
  const owner = harness.client();
  await withJwks(async () => {
    const result = await owner.post('/api/auth/google', {
      credential: signToken(claims({ sub: 'google-owner-sub', email: 'owner-inbox@example.com' })),
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.user.id, registered.user.id, 'one account, now proven');
    assert.equal(result.body.user.emailVerified, true);
  });

  // The password the first holder set no longer opens the account…
  const stale = await harness.client().post('/api/auth/login', {
    email: 'owner-inbox@example.com', password: 'Password123!',
  });
  assert.equal(stale.status, 401, 'the unproven password must stop working');

  // …and the device already signed in is signed out.
  const revoked = await otherDevice.get('/api/auth/session');
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.user, null, 'an old session must not survive the hand-over');

  // The new owner stays signed in, and the change is on the security record.
  const session = await owner.get('/api/auth/session');
  assert.equal(session.body.user.id, registered.user.id);
  const events = await harness.db.query(
    `SELECT kind FROM security_events WHERE user_id = $1 ORDER BY created_at`,
    [registered.user.id],
  );
  assert.ok(events.rows.some((row: any) => row.kind === 'google_linked_password_reset'));
});

/**
 * Redirect mode is the phone path. It has to be a plain form POST that ends in a
 * 303 the browser can follow, and it must never answer with an error string:
 * the page decides what to say from the reason code alone.
 */
test('the redirect fallback answers with a 303 back into the app, never an error string', async (t) => {
  resetGoogleKeyCache();
  const harness = await createHarness();
  t.after(() => harness.close());
  const client = harness.client();

  const config = await client.get('/api/auth/google/config');
  assert.equal(config.status, 200);
  assert.equal(config.body.enabled, true, 'the client id from this test is published');
  assert.equal(config.body.redirectPath, '/api/auth/google/redirect');
  assert.equal(config.body.redirectUri, `${ORIGIN}/api/auth/google/redirect`,
    'the absolute URI is the one that must be registered in Google Cloud Console');

  const post = async (fields: Record<string, string>, cookie?: string) => {
    const response = await fetch(`${client.base}/api/auth/google/redirect`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Origin: ORIGIN,
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: new URLSearchParams(fields).toString(),
      redirect: 'manual',
    });
    return {
      status: response.status,
      location: response.headers.get('location') ?? '',
      setCookie: (response.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [],
    };
  };

  // No credential at all: back to the form, never a stack trace.
  const empty = await post({});
  assert.equal(empty.status, 303);
  assert.equal(empty.location, '/auth?google=failed');

  // Double-submit mismatch is refused before the token is looked at.
  const mismatch = await post({ credential: 'not.a.token', g_csrf_token: 'form-token' }, 'g_csrf_token=different');
  assert.equal(mismatch.status, 303);
  assert.equal(mismatch.location, '/auth?google=failed');

  // A token that fails verification lands on the same page with no detail.
  await withJwks(async () => {
    const bad = await post({ credential: signToken(claims({ aud: 'someone-else.apps.googleusercontent.com' })) });
    assert.equal(bad.location, '/auth?google=failed');
  });

  // And a real one signs the player in, on the same response.
  await withJwks(async () => {
    const ok = await post({ credential: signToken(claims()) });
    assert.equal(ok.status, 303, 'the browser is told to navigate, not to render JSON');
    assert.equal(ok.location, '/choose-username?google=1', 'a new account still chooses its own name');
    assert.ok(ok.setCookie.some((line) => line.startsWith('rs_session=')), 'the redirect sets the session cookie');
  });
});
