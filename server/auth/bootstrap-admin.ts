import type { Database, Row } from '../db/client.js';
import { hashPassword } from './password.js';
import { uuid } from '../services/ids.js';

const BOOTSTRAP_MARKER = 'default_admin_first_login_prompt_email';

/**
 * Ensure the configured operator address is an admin. Existing account passwords
 * are never replaced: on the first bootstrap for that address, force the account
 * through the password-change screen after a successful normal login. A small
 * config marker makes the prompt one-time across restarts.
 */
export async function bootstrapDefaultAdmin(db: Database, email: string, password: string): Promise<void> {
  const address = email.trim().toLowerCase();
  if (!address) return;
  const existing = await db.query<Row>('SELECT id FROM users WHERE lower(email)=lower($1)', [address]);
  if (existing.rows[0]) {
    await db.transaction(async (tx) => {
      const markerResult = await tx.query<Row>('SELECT value FROM platform_config WHERE key=$1 FOR UPDATE', [BOOTSTRAP_MARKER]);
      const marker = markerResult.rows[0]?.value;
      const markerEmail = typeof marker === 'string' ? marker : (marker as Record<string, unknown> | undefined)?.email;
      if (String(markerEmail ?? '').toLowerCase() !== address) {
        await tx.query("UPDATE users SET role='admin',must_change_password=true WHERE id=$1", [existing.rows[0].id]);
        await tx.query(`INSERT INTO platform_config (key,value) VALUES ($1,$2::jsonb)
          ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=now(),version=platform_config.version+1`,
          [BOOTSTRAP_MARKER, JSON.stringify({email:address})]);
      } else {
        await tx.query("UPDATE users SET role='admin' WHERE id=$1 AND role<>'admin'", [existing.rows[0].id]);
      }
    });
    return;
  }
  // New admin accounts require an operator-supplied secret. Never generate a
  // predictable/default password or allow passwordless admin account creation.
  if (!password) return;
  const id = uuid();
  const hash = await hashPassword(password);
  const username = `operator_${id.replaceAll('-', '').slice(0, 10)}`;
  await db.transaction(async (tx) => {
    await tx.query(`INSERT INTO users (id,email,username,password_hash,role,status,email_verified,country,timezone,account_currency,must_change_password)
      VALUES ($1,$2,$3,$4,'admin','active',true,'ZW','Africa/Harare','USD',true)`, [id,address,username,hash]);
    await tx.query('INSERT INTO profiles (user_id,display_name) VALUES ($1,$2)', [id, 'Rookstone Operator']);
    await tx.query(`INSERT INTO platform_config (key,value) VALUES ($1,$2::jsonb)
      ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=now(),version=platform_config.version+1`,
      [BOOTSTRAP_MARKER, JSON.stringify({email:address})]);
  });
}
