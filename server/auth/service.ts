import type { Request, Response } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import type { Database, Row } from '../db/client.js';
import { AppError, badRequest, conflict, forbidden, isUniqueViolation, notFound, unauthorized, unavailable } from '../services/errors.js';
import { audit, notify } from '../services/audit.js';
import { uuid, randomToken, sha256, hmacHex, safeEqualHex } from '../services/ids.js';
import { sessionSecret } from '../services/secrets.js';
import type { LedgerService } from '../finance/ledger.js';
import type { Mailer } from '../services/mailer.js';
import type { AppLogger } from '../services/logger.js';
import { mfaRecoveryEmail, newSignInEmail, passwordResetEmail, verificationEmail } from '../services/email-templates.js';
import { hashPassword, verifyPassword } from './password.js';
import { generateTotpSecret, verifyTotp, encryptTotpSecret, decryptTotpSecret, otpauthUrl } from './totp.js';
import { createSession, findSession, ipHashFromRequest, parseCookies, revokeSession, type AuthUser } from './session.js';
import { loginSchema, registerSchema, passwordSchema, emailSchema, internationalProfileSchema, chooseUsernameSchema } from '../../shared/validation.js';
import { verifyGoogleIdToken, type GoogleClaims, type GoogleVerifyOptions } from './google.js';
import type { PublicUser } from '../../shared/contracts.js';
import type { EligibilityService } from '../eligibility/service.js';

const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;

export class AuthService {
  constructor(
    private readonly db: Database,
    private readonly ledger: LedgerService,
    private readonly mailer: Mailer,
    private readonly log: AppLogger,
    private readonly eligibility: EligibilityService,
  ) {}

  async publicUser(userId: string): Promise<PublicUser> {
    const result = await this.db.query<Row>(`
      SELECT u.id, u.username, u.role, u.status, u.email_verified, u.age_verified,
             u.country, u.country_shared, u.timezone, u.timezone_shared, u.must_change_password,
             u.account_currency, u.created_at, p.display_name, p.rating, u.needs_username
      FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.id = $1`, [userId]);
    const row = result.rows[0];
    if (!row) throw notFound('Account not found');
    return {
      id: String(row.id), username: String(row.username), displayName: String(row.display_name),
      role: row.role as 'player' | 'admin', status: String(row.status),
      emailVerified: Boolean(row.email_verified), ageVerified: Boolean(row.age_verified), mustChangePassword: Boolean(row.must_change_password),
      country: String(row.country),
      countryShared: Boolean(row.country_shared),
      timezone: Boolean(row.timezone_shared) ? String(row.timezone) : null,
      timezoneShared: Boolean(row.timezone_shared),
      accountCurrency: String(row.account_currency ?? 'USD').trim() || 'USD',
      createdAt: new Date(String(row.created_at)).toISOString(), rating: Number(row.rating),
      needsUsername: Boolean(row.needs_username),
    };
  }

  /**
   * Display names are a single case-insensitive namespace: two players can never
   * be "Kwame" and "kwame" on the same board. The unique index in the schema is
   * the race-proof backstop; this check is what turns a clash into a plain 409.
   */
  async assertDisplayNameFree(displayName: string, exceptUserId: string | null): Promise<void> {
    const clash = await this.db.query(
      'SELECT 1 FROM profiles WHERE lower(display_name) = lower($1) AND ($2::uuid IS NULL OR user_id <> $2) LIMIT 1',
      [displayName, exceptUserId],
    );
    if (clash.rows.length) throw conflict('That display name is already taken. Please choose another.', { field: 'displayName' });
  }

  async register(input: z.infer<typeof registerSchema>, req: Request, res: Response) {
    const data = registerSchema.parse(input);
    const existing = await this.db.query(
      'SELECT id FROM users WHERE lower(email) = lower($1) OR lower(username) = lower($2)',
      [data.email, data.username],
    );
    if (existing.rows.length) throw conflict('That email or username is already registered');
    const displayName = (data.displayName ?? data.username).trim();
    await this.assertDisplayNameFree(displayName, null);

    const userId = uuid();
    const passwordHash = await hashPassword(data.password);
    const token = randomToken(32);
    try {
      await this.db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO users
            (id, email, username, password_hash, country, country_shared,
             timezone, timezone_shared, account_currency)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [userId, data.email, data.username, passwordHash, data.country.toUpperCase(),
            data.countryShared && data.country !== 'ZZ', data.timezone,
            data.timezoneShared, data.accountCurrency],
        );
        await tx.query(
          `INSERT INTO profiles (user_id, display_name) VALUES ($1,$2)`,
          [userId, displayName],
        );
        await this.ledger.ensureUserAccounts(tx, userId, data.accountCurrency);
        await tx.query(
          `INSERT INTO one_time_tokens (id, user_id, kind, token_hash, expires_at)
           VALUES ($1,$2,'email_verify',$3,$4)`,
          [uuid(), userId, sha256(sessionSecret() + token), new Date(Date.now() + 48 * 3_600_000).toISOString()],
        );
        await audit(tx, 'auth.register', 'user', userId, { username: data.username }, { type: 'user', id: userId });
        await notify(tx, userId, {
          type: 'welcome', title: 'Welcome to UniChess',
          body: 'Your account is ready. Verify your email to enable password recovery.', link: '/settings',
        });
      });
    } catch (error) {
      // Two registrations in the same instant can both pass the check above; the
      // unique index is what actually decides, so its failure becomes the same 409.
      if (isUniqueViolation(error, 'profiles_display_name_key')) {
        throw conflict('That display name is already taken. Please choose another.', { field: 'displayName' });
      }
      throw error;
    }
    const delivery = await this.mailer.sendContent(
      data.email,
      verificationEmail(`${env.publicOrigin}/verify-email?token=${encodeURIComponent(token)}`),
    );
    const session = await createSession(this.db, userId, req, res);
    await this.db.query(
      `INSERT INTO security_events (user_id, kind, ip_hash, user_agent, detail)
       VALUES ($1,'registration',$2,$3,$4::jsonb)`,
      [userId, ipHashFromRequest(req), String(req.headers['user-agent'] ?? '').slice(0, 300), JSON.stringify({ emailDelivered: delivery.delivered })],
    );
    return {
      user: await this.publicUser(userId), csrfToken: session.csrfToken,
      emailDelivery: delivery,
      // Local development only: lets the recovery workflow be tested without SMTP.
      devVerificationToken: env.isProduction ? undefined : token,
    };
  }

  async login(input: unknown, req: Request, res: Response) {
    const data = loginSchema.parse(input);
    const result = await this.db.query<Row>(
      `SELECT id, password_hash, status, failed_logins, locked_until, mfa_enabled, mfa_secret, role, email_verified FROM users WHERE lower(email) = lower($1)`,
      [data.email],
    );
    const row = result.rows[0];
    if (!row) {
      await this.securityEvent(null, 'login_failed', req, { reason: 'unknown_email' });
      throw unauthorized('Invalid email or password');
    }
    if (row.status !== 'active') throw forbidden('This account is suspended or self-excluded');
    if (String(row.role) === 'admin' && !row.email_verified) throw forbidden('Verify your administrator email before signing in');
    if (row.locked_until && new Date(String(row.locked_until)).getTime() > Date.now()) {
      throw unauthorized('Too many attempts. Try again later.');
    }
    const valid = await verifyPassword(String(row.password_hash), data.password);
    if (!valid) {
      const failed = Number(row.failed_logins) + 1;
      const lockUntil = failed >= MAX_FAILED_LOGINS
        ? new Date(Date.now() + LOCK_MINUTES * 60_000).toISOString() : null;
      await this.db.query(
        `UPDATE users SET failed_logins = $1, locked_until = $2 WHERE id = $3`,
        [failed, lockUntil, row.id],
      );
      await this.securityEvent(String(row.id), 'login_failed', req, { attempts: failed });
      throw unauthorized('Invalid email or password');
    }
    // Administrator TOTP was replaced with transaction-bound WebAuthn device
    // approval. Standard player accounts may still use their optional TOTP.
    if (Boolean(row.mfa_enabled) && String(row.role) !== 'admin') {
      if (!data.mfaCode) throw new AppError(401, 'mfa_required', 'Enter the six-digit code from your authenticator app');
      try {
        if (!verifyTotp(decryptTotpSecret(String(row.mfa_secret)), data.mfaCode)) throw new AppError(401, 'mfa_invalid', 'Invalid MFA code');
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(401, 'mfa_invalid', 'Invalid MFA code');
      }
    }
    // The reset and the session insert are independent; once the session
    // exists, the audit row, the prior-sign-in check and the profile read are
    // independent too. Running them one round trip at a time is what made a
    // cold serverless login crawl (and, when the last one timed out, 500 after
    // the session had already been minted).
    const [session] = await Promise.all([
      createSession(this.db, String(row.id), req, res),
      this.db.query(
        `UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = $1`,
        [row.id],
      ),
    ]);
    const ipHash = ipHashFromRequest(req);
    const [, prior, user] = await Promise.all([
      this.securityEvent(String(row.id), 'login_success', req, { sessionId: session.sessionId }),
      this.db.query<Row>(
        `SELECT id FROM security_events
         WHERE user_id = $1 AND kind = 'login_success' AND ip_hash = $2
           AND created_at < now() - interval '30 seconds' LIMIT 1`,
        [row.id, ipHash],
      ),
      this.publicUser(String(row.id)),
    ]);
    if (!prior.rows.length && this.mailer.configured) {
      await this.mailer.sendContent(data.email, newSignInEmail(new Date().toISOString()));
    }
    return { user, csrfToken: session.csrfToken };
  }

  /** A username nobody has to keep: only used until the player picks a name. */
  private async temporaryUsername(): Promise<string> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = `player_${randomToken(6).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10)}`;
      const taken = await this.db.query('SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1', [candidate]);
      if (!taken.rows.length) return candidate;
    }
    return `player_${uuid().replaceAll('-', '').slice(0, 12)}`;
  }

  /**
   * Sign in with a Google ID token.
   *
   * Three arrivals, three answers:
   *   - the Google account is already linked: a normal session;
   *   - the email already has a password account: link it, then a normal session;
   *   - nobody here: create an account with a temporary name and ask the player
   *     to choose one before they reach the dashboard.
   *
   * The token is verified locally against Google's published keys, so the
   * browser is never trusted to say who it is.
   */
  async googleSignIn(credential: string, req: Request, res: Response, verifyOptions?: Partial<GoogleVerifyOptions>) {
    const claims: GoogleClaims = await verifyGoogleIdToken(credential, {
      clientId: env.googleClientId, ...verifyOptions,
    });

    const linked = await this.db.query<Row>(
      'SELECT id, status FROM users WHERE google_sub = $1 LIMIT 1', [claims.sub],
    );
    let userId: string;
    let created = false;
    if (linked.rows.length) {
      const row = linked.rows[0];
      if (String(row.status) !== 'active') throw forbidden('This account is suspended or self-excluded');
      userId = String(row.id);
      await this.db.query('UPDATE users SET last_login_at = now(), email_verified = true WHERE id = $1', [userId]);
    } else {
      const byEmail = await this.db.query<Row>(
        'SELECT id, status, google_sub, email_verified FROM users WHERE lower(email) = lower($1) LIMIT 1',
        [claims.email],
      );
      if (byEmail.rows.length) {
        const row = byEmail.rows[0];
        if (String(row.status) !== 'active') throw forbidden('This account is suspended or self-excluded');
        if (row.google_sub && String(row.google_sub) !== claims.sub) {
          throw conflict('That email is already signed in with a different Google account.');
        }
        userId = String(row.id);
        // An account whose address was never proven may belong to whoever typed
        // it, not to whoever owns the mailbox. Google has now proved the mailbox,
        // so the person in front of us is the rightful owner — and any password
        // the old holder set must stop working, or they keep a key to an account
        // that is about to hold somebody else's wins and deposits.
        const unproven = row.email_verified !== true;
        const replacement = unproven ? await hashPassword(randomToken(48)) : null;
        await this.db.transaction(async (tx) => {
          await tx.query(
            'UPDATE users SET google_sub = $2, email_verified = true, last_login_at = now() WHERE id = $1',
            [userId, claims.sub],
          );
          if (replacement) {
            await tx.query('UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1', [userId, replacement]);
            // Every session minted before the proof is treated as the old
            // holder's, including the ones they would use to watch this account.
            await tx.query('UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
          }
        });
        await this.securityEvent(userId, unproven ? 'google_linked_password_reset' : 'google_linked', req, {
          emailVerified: claims.emailVerified, revokedPreviousSessions: Boolean(replacement),
        });
        if (unproven) await this.announceGoogleTakeover(claims.email);
      } else {
        const username = await this.temporaryUsername();
        // A Google-only account still needs a password column value. It is a
        // random string nobody knows, so password sign-in cannot succeed and
        // the player sets a real one through "forgot password" if they want it.
        const placeholder = await hashPassword(randomToken(48));
        const displayName = (claims.name ?? username).trim().slice(0, 48) || username;
        userId = uuid();
        created = true;
        try {
          await this.db.transaction(async (tx) => {
            await tx.query(
              `INSERT INTO users
                (id, email, username, password_hash, google_sub, needs_username, email_verified)
               VALUES ($1,$2,$3,$4,$5,true,true)`,
              [userId, claims.email, username, placeholder, claims.sub],
            );
            // A Google display name may already belong to somebody. Falling back
            // to the temporary username keeps sign-up one click instead of an
            // error the player cannot act on.
            const clash = await tx.query(
              'SELECT 1 FROM profiles WHERE lower(display_name) = lower($1) LIMIT 1', [displayName],
            );
            await tx.query(
              'INSERT INTO profiles (user_id, display_name) VALUES ($1,$2)',
              [userId, clash.rows.length ? username : displayName],
            );
            await this.ledger.ensureUserAccounts(tx, userId, 'USD');
            await audit(tx, 'auth.google_register', 'user', userId, {}, { type: 'user', id: userId });
            await notify(tx, userId, {
              type: 'welcome', title: 'Welcome to UniChess',
              body: 'Choose your player name to finish setting up your account.', link: '/settings',
            });
          });
        } catch (error) {
          if (isUniqueViolation(error, 'users_google_sub_key')) {
            throw conflict('That Google account is already registered. Please try signing in again.');
          }
          if (isUniqueViolation(error, 'users_email_key')) {
            throw conflict('That email is already registered. Please try signing in again.');
          }
          throw error;
        }
      }
    }

    const session = await createSession(this.db, userId, req, res);
    await this.securityEvent(userId, created ? 'google_registration' : 'google_login', req, {});
    const user = await this.publicUser(userId);
    return {
      user,
      csrfToken: session.csrfToken,
      // Read back from the row rather than inferred from `created`: the flag is
      // the single source of truth, so a reload and this response agree.
      needsUsername: await this.needsUsername(userId),
    };
  }

  /**
   * Finish a Google sign-up by naming the player. The name is unique
   * case-insensitively and becomes the display name unless the player already
   * has one of their own; the unique index is the backstop for a race.
   */
  async chooseUsername(userId: string, input: unknown): Promise<PublicUser> {
    const data = chooseUsernameSchema.parse(input);
    const current = await this.db.query<Row>(
      'SELECT id, username, needs_username FROM users WHERE id = $1', [userId],
    );
    const row = current.rows[0];
    if (!row) throw notFound('Account not found');
    const taken = await this.db.query(
      'SELECT 1 FROM users WHERE lower(username) = lower($1) AND id <> $2 LIMIT 1', [data.username, userId],
    );
    if (taken.rows.length) throw conflict('That player name is already taken. Try another.', { field: 'username' });
    const displayName = (data.displayName ?? data.username).trim();
    await this.assertDisplayNameFree(displayName, userId);
    try {
      await this.db.transaction(async (tx) => {
        await tx.query(
          'UPDATE users SET username = $2, needs_username = false, updated_at = now() WHERE id = $1',
          [userId, data.username],
        );
        await tx.query(
          'UPDATE profiles SET display_name = $2, updated_at = now() WHERE user_id = $1', [userId, displayName],
        );
        await audit(tx, 'auth.username_chosen', 'user', userId, { username: data.username }, { type: 'user', id: userId });
      });
    } catch (error) {
      if (isUniqueViolation(error, 'users_username_key')) {
        throw conflict('That player name is already taken. Try another.', { field: 'username' });
      }
      if (isUniqueViolation(error, 'profiles_display_name_key')) {
        throw conflict('That display name is already taken. Please choose another.', { field: 'displayName' });
      }
      throw error;
    }
    return this.publicUser(userId);
  }

  /** Whether the player still has to choose a name before using the site. */
  async needsUsername(userId: string): Promise<boolean> {
    const result = await this.db.query<Row>('SELECT needs_username FROM users WHERE id = $1', [userId]);
    return Boolean(result.rows[0]?.needs_username);
  }

  /**
   * Tell the owner of an address that the account is now entered with Google.
   *
   * This is the one moment an account can change hands, so it is also the one
   * moment worth an email: if the message is unexpected, the person reading it
   * knows to use "forgot password" and take the account back.
   */
  private async announceGoogleTakeover(email: string): Promise<void> {
    try {
      await this.mailer.send(
        email,
        'Your UniChess account now uses Google to sign in',
        [
          'Hello,',
          '',
          'Somebody just signed in to the UniChess account registered with this address using "Continue with Google".',
          '',
          'Because that account had never confirmed this address by email, its old password was cleared and every device that was signed in was signed out. Google is now the way in.',
          '',
          'If this was you, nothing else is needed. If it was not, reply to this message or use the support form and we will help you get the account back.',
          '',
          `Open UniChess: ${env.publicOrigin.replace(/\/+$/, '')}/auth`,
        ].join('\n'),
      );
    } catch {
      // A mailbox problem must never fail a sign-in that has already succeeded.
    }
  }

  private async securityEvent(userId: string | null, kind: string, req: Request, detail: Record<string, unknown>): Promise<void> {
    await this.db.query(
      `INSERT INTO security_events (user_id, kind, ip_hash, user_agent, detail)
       VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [userId, kind, ipHashFromRequest(req), String(req.headers['user-agent'] ?? '').slice(0, 300), JSON.stringify(detail)],
    );
  }

  async logout(req: Request, res: Response): Promise<void> {
    const user = await findSession(this.db, req.headers);
    await revokeSession(this.db, req.headers, res);
    if (user) await this.securityEvent(user.id, 'logout', req, {});
  }

  async revokeAllSessions(userId: string, exceptSessionId?: string): Promise<number> {
    const result = await this.db.query(
      `UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL AND id <> $2`,
      [userId, exceptSessionId ?? '00000000-0000-0000-0000-000000000000'],
    );
    return result.rowCount;
  }

  async session(req: Request): Promise<{ user: PublicUser; csrfToken: string }> {
    const user = await findSession(this.db, req.headers);
    if (!user) throw unauthorized();
    const csrfToken = parseCookies(req.headers.cookie)['rs_csrf'] ?? '';
    return { user: await this.publicUser(user.id), csrfToken };
  }

  /**
   * The reply-to address for a signed-in player. Support needs an email to
   * answer a ticket, but the public user object deliberately never carries one,
   * so this is a separate, session-scoped read.
   */
  async contactEmail(userId: string): Promise<string | null> {
    const result = await this.db.query<Row>('SELECT email FROM users WHERE id = $1', [userId]);
    return result.rows.length ? String(result.rows[0].email) : null;
  }

  async createOneTimeToken(userId: string, kind: 'email_verify' | 'password_reset'): Promise<{ token: string; email: string }> {
    const result = await this.db.query<Row>('SELECT email FROM users WHERE id = $1', [userId]);
    if (!result.rows.length) throw notFound('Account not found');
    const token = randomToken(32);
    await this.db.query(
      `INSERT INTO one_time_tokens (id, user_id, kind, token_hash, expires_at)
       VALUES ($1,$2,$3,$4,$5)`,
      [uuid(), userId, kind, sha256(sessionSecret() + token), new Date(Date.now() + 60 * 60_000).toISOString()],
    );
    return { token, email: String(result.rows[0].email) };
  }

  async verifyCurrentPassword(userId: string, password: string): Promise<boolean> {
    const result = await this.db.query<Row>('SELECT password_hash FROM users WHERE id=$1 AND role=\'admin\' AND status=\'active\'', [userId]);
    const hash = result.rows[0]?.password_hash;
    return !!hash && verifyPassword(String(hash), password);
  }

  async requestMfaRecovery(email: string, password: string): Promise<void> {
    const parsed = emailSchema.safeParse(email);
    if (!parsed.success) return;
    const result = await this.db.query<Row>(
      'SELECT id, email, password_hash, mfa_enabled, email_verified, status FROM users WHERE lower(email)=lower($1)',
      [parsed.data],
    );
    const account = result.rows[0];
    if (!account || account.status !== 'active' || !account.email_verified || !account.mfa_enabled
      || !await verifyPassword(String(account.password_hash), password)) return;
    const token = randomToken(32);
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    await this.db.transaction(async (tx) => {
      await tx.query('UPDATE mfa_recovery_tokens SET used_at=now() WHERE user_id=$1 AND used_at IS NULL', [account.id]);
      await tx.query(
        'INSERT INTO mfa_recovery_tokens (id,user_id,token_hash,expires_at) VALUES ($1,$2,$3,$4)',
        [uuid(), account.id, sha256(sessionSecret() + token), expiresAt],
      );
    });
    await this.mailer.sendContent(
      String(account.email),
      mfaRecoveryEmail(`${env.publicOrigin}/auth?mode=mfa-reset&token=${encodeURIComponent(token)}`),
    );
  }

  async consumeMfaRecovery(token: string): Promise<void> {
    const tokenHash = sha256(sessionSecret() + token);
    await this.db.transaction(async (tx) => {
      const result = await tx.query<Row>(
        'SELECT id,user_id,expires_at,used_at FROM mfa_recovery_tokens WHERE token_hash=$1 FOR UPDATE', [tokenHash],
      );
      const row = result.rows[0];
      if (!row || row.used_at || new Date(String(row.expires_at)).getTime() <= Date.now()) {
        throw badRequest('This authenticator recovery link is invalid or expired');
      }
      await tx.query('UPDATE mfa_recovery_tokens SET used_at=now() WHERE id=$1', [row.id]);
      await tx.query('UPDATE users SET mfa_enabled=FALSE,mfa_secret=NULL,updated_at=now() WHERE id=$1', [row.user_id]);
      await tx.query('UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [row.user_id]);
      await audit(tx, 'auth.mfa_recovery_completed', 'user', String(row.user_id), {}, { type: 'user', id: String(row.user_id) });
    });
  }

  async forgotPassword(email: string): Promise<{ delivered: boolean; devResetToken?: string; reason?: string }> {
    const parsed = emailSchema.safeParse(email);
    if (!parsed.success) throw badRequest('Enter a valid email address');
    const result = await this.db.query<Row>('SELECT id, email FROM users WHERE lower(email) = lower($1)', [parsed.data]);
    // Do not disclose whether the address exists.
    if (!result.rows.length) return { delivered: true };
    const { token, email: address } = await this.createOneTimeToken(String(result.rows[0].id), 'password_reset');
    const delivery = await this.mailer.sendContent(
      address,
      passwordResetEmail(`${env.publicOrigin}/reset-password?token=${encodeURIComponent(token)}`),
    );
    return {
      delivered: delivery.delivered, reason: delivery.reason,
      devResetToken: env.isProduction ? undefined : token,
    };
  }

  async consumeOneTimeToken(token: string, kind: 'email_verify' | 'password_reset', password?: string): Promise<string> {
    const hash = sha256(sessionSecret() + token);
    return this.db.transaction(async (tx) => {
      const result = await tx.query<Row>(
        `SELECT id, user_id, expires_at, used_at FROM one_time_tokens WHERE token_hash = $1 AND kind = $2 FOR UPDATE`,
        [hash, kind],
      );
      const row = result.rows[0];
      if (!row || row.used_at || new Date(String(row.expires_at)).getTime() <= Date.now()) {
        throw badRequest('This link is invalid or has expired');
      }
      await tx.query('UPDATE one_time_tokens SET used_at = now() WHERE id = $1', [row.id]);
      if (kind === 'email_verify') {
        await tx.query('UPDATE users SET email_verified = TRUE, updated_at = now() WHERE id = $1', [row.user_id]);
      } else {
        const newPassword = passwordSchema.parse(password);
        await tx.query(
          'UPDATE users SET password_hash = $1, failed_logins = 0, locked_until = NULL, updated_at = now() WHERE id = $2',
          [await hashPassword(newPassword), row.user_id],
        );
        await tx.query(
          `UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
          [row.user_id],
        );
      }
      await audit(tx, `auth.${kind}`, 'user', String(row.user_id), {}, { type: 'user', id: String(row.user_id) });
      return String(row.user_id);
    });
  }

  async changePassword(userId: string, current: string, next: string): Promise<void> {
    const password = passwordSchema.parse(next);
    const result = await this.db.query<Row>('SELECT password_hash, must_change_password FROM users WHERE id = $1', [userId]);
    if (!result.rows.length) throw notFound('Account not found');
    if (!await verifyPassword(String(result.rows[0].password_hash), current)) throw unauthorized('Current password is incorrect');
    if (current === next) throw badRequest('Choose a new password that differs from your temporary password.');
    await this.db.query(
      `UPDATE users SET password_hash = $1, must_change_password = false, updated_at = now() WHERE id = $2`,
      [await hashPassword(password), userId],
    );
    if (!Boolean(result.rows[0].must_change_password)) await this.revokeAllSessions(userId);
    await this.db.query(
      `INSERT INTO security_events (user_id, kind, detail) VALUES ($1,'password_changed','{}'::jsonb)`,
      [userId],
    );
  }

  /**
   * Age-verification provider integration point. No age is inferred from a
   * self-declared birth date: only a signed provider callback can set the flag.
   */
  async ageVerificationCallback(input: {
    userId: string; providerReference: string; verified: boolean; signature: string; rawPayload: string;
    jurisdiction?: string; identityVerified?: boolean; locationVerified?: boolean;
  }): Promise<void> {
    if (!env.ageVerificationProvider || !env.ageVerificationWebhookSecret) {
      throw unavailable('Age-verification provider integration is not configured');
    }
    const expected = hmacHex(env.ageVerificationWebhookSecret, input.rawPayload);
    if (!safeEqualHex(expected, input.signature)) throw unauthorized('Invalid age-verification signature');
    if (!input.verified) throw badRequest('Provider did not verify the account');
    const jurisdiction = input.jurisdiction ? String(input.jurisdiction).toUpperCase() : null;
    if (jurisdiction && !/^[A-Z]{2}$/.test(jurisdiction)) throw badRequest('Invalid verified jurisdiction');
    const identityVerified = input.identityVerified !== false;
    const locationVerified = input.locationVerified !== false;
    const verifiedJurisdiction = jurisdiction && locationVerified ? jurisdiction : null;
    await this.db.transaction(async (tx) => {
      const updated = await tx.query(
        `UPDATE users SET
           age_verified = TRUE, age_verified_at = now(),
           identity_verified = CASE WHEN $2::boolean THEN TRUE ELSE identity_verified END,
           eligibility_jurisdiction = COALESCE($3::char(2), eligibility_jurisdiction),
           eligibility_verified_at = CASE WHEN $3::char(2) IS NOT NULL THEN now() ELSE eligibility_verified_at END,
           eligibility_provider_ref = CASE WHEN $3::char(2) IS NOT NULL THEN $4 ELSE eligibility_provider_ref END,
           location_verified_at = CASE WHEN $3::char(2) IS NOT NULL THEN now() ELSE location_verified_at END,
           updated_at = now()
         WHERE id = $1 RETURNING id`,
        [input.userId, identityVerified, verifiedJurisdiction, input.providerReference],
      );
      if (!updated.rows.length) throw notFound('Account not found');
      await audit(tx, 'auth.eligibility_verified', 'user', input.userId, {
        provider: env.ageVerificationProvider, reference: input.providerReference,
        jurisdiction, identityVerified, locationVerified,
      }, { type: 'provider', id: env.ageVerificationProvider });
    });
  }

  async updateInternational(userId: string, input: unknown) {
    const data = internationalProfileSchema.parse(input);
    const current = await this.db.query<Row>(`
      SELECT country, country_shared, timezone, timezone_shared, account_currency
      FROM users WHERE id = $1`, [userId]);
    if (!current.rows.length) throw notFound('Account not found');
    const row = current.rows[0];
    const country = String(data.country ?? row.country ?? 'ZZ').toUpperCase();
    const countryShared = Boolean(data.countryShared ?? row.country_shared);
    if (country === 'ZZ' && countryShared) throw badRequest('Choose a country before sharing it');
    const timezone = String(data.timezone ?? row.timezone ?? 'UTC');
    const timezoneShared = Boolean(data.timezoneShared ?? row.timezone_shared);
    const accountCurrency = String(data.accountCurrency ?? row.account_currency ?? 'USD').toUpperCase();
    await this.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE users SET country = $2, country_shared = $3, timezone = $4,
           timezone_shared = $5, account_currency = $6, updated_at = now() WHERE id = $1`,
        [userId, country, countryShared, timezone, timezoneShared, accountCurrency],
      );
      await audit(tx, 'account.international_updated', 'user', userId, {
        country, countryShared, timezone, timezoneShared, accountCurrency,
      }, { type: 'user', id: userId });
    });
    return this.eligibility.stateFor(userId);
  }


  async setupMfa(userId: string): Promise<{ secret: string; otpauthUrl: string; enabled: boolean }> {
    const secret = generateTotpSecret();
    await this.db.query('UPDATE users SET mfa_secret = $2, mfa_enabled = FALSE, updated_at = now() WHERE id = $1',
      [userId, encryptTotpSecret(secret)]);
    const user = await this.publicUser(userId);
    return { secret, otpauthUrl: otpauthUrl(secret, user.username), enabled: false };
  }

  async enableMfa(userId: string, code: string): Promise<boolean> {
    const result = await this.db.query<Row>('SELECT mfa_secret FROM users WHERE id = $1', [userId]);
    const encrypted = result.rows[0]?.mfa_secret;
    if (!encrypted || !verifyTotp(decryptTotpSecret(String(encrypted)), code)) {
      throw unauthorized('Invalid MFA code');
    }
    await this.db.transaction(async (tx) => {
      await tx.query('UPDATE users SET mfa_enabled = TRUE, updated_at = now() WHERE id = $1', [userId]);
      await audit(tx, 'auth.mfa_enabled', 'user', userId, {}, { type: 'user', id: userId });
    });
    return true;
  }

  async disableMfa(userId: string, code: string, currentPassword: string): Promise<boolean> {
    const result = await this.db.query<Row>(
      'SELECT mfa_secret, password_hash FROM users WHERE id = $1', [userId]);
    const row = result.rows[0];
    if (!row?.mfa_secret || !verifyTotp(decryptTotpSecret(String(row.mfa_secret)), code)) {
      throw unauthorized('Invalid MFA code');
    }
    if (!await verifyPassword(String(row.password_hash), currentPassword)) throw unauthorized('Password is incorrect');
    await this.db.transaction(async (tx) => {
      await tx.query('UPDATE users SET mfa_enabled = FALSE, mfa_secret = NULL, updated_at = now() WHERE id = $1', [userId]);
      await audit(tx, 'auth.mfa_disabled', 'user', userId, {}, { type: 'user', id: userId });
    });
    return true;
  }

  async verifyMfaCode(userId: string, code: string): Promise<boolean> {
    const result = await this.db.query<Row>(
      'SELECT mfa_secret FROM users WHERE id = $1 AND mfa_enabled = TRUE', [userId]);
    const encrypted = result.rows[0]?.mfa_secret;
    if (!encrypted) return false;
    try { return verifyTotp(decryptTotpSecret(String(encrypted)), code); } catch { return false; }
  }

  async assertRealMoneyEligible(userId: string): Promise<void> {
    await this.eligibility.assertRealMoneyEligible(userId);
  }

  async assertNotRestricted(userId: string, stakeCents: number): Promise<void> {
    const restrictions = await this.db.query<Row>(`
      SELECT type, value_cents FROM responsible_play_restrictions
      WHERE user_id = $1 AND active = TRUE AND (expires_at IS NULL OR expires_at > now())`, [userId]);
    const active = restrictions.rows.map((r) => ({ type: String(r.type), value: Number(r.value_cents) }));
    if (active.some((r) => r.type === 'self_exclusion')) throw forbidden('Self-exclusion is active on this account');
    const limit = active.find((r) => r.type === 'daily_stake_limit');
    if (limit) {
      const spent = await this.db.query<Row>(`
        SELECT COALESCE(SUM(ABS(le.amount_cents)), 0) AS total
        FROM ledger_entries le
        JOIN ledger_transactions lt ON lt.id = le.transaction_id
        JOIN wallet_accounts wa ON wa.id = le.wallet_account_id
        WHERE wa.owner_type = 'user' AND wa.owner_id = $1 AND lt.type = 'stake_reservation'
          AND lt.created_at >= date_trunc('day', now()) AND le.amount_cents < 0`, [userId]);
      if (Number(spent.rows[0]?.total ?? 0) + stakeCents > limit.value) {
        throw forbidden('Your daily competition-spending limit would be exceeded');
      }
    }
  }

  async requireAuthUser(req: Request): Promise<AuthUser> {
    const user = await findSession(this.db, req.headers);
    if (!user) throw unauthorized();
    return user;
  }
}
