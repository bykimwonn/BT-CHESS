import type { Database, Row } from '../db/client.js';
import { hashPassword } from './password.js';
import { uuid } from '../services/ids.js';

export async function bootstrapDefaultAdmin(db: Database, email: string, password: string): Promise<void> {
  if (!email || !password) return;
  const existing = await db.query<Row>('SELECT id FROM users WHERE lower(email)=lower($1)', [email]);
  if (existing.rows[0]) {
    await db.query("UPDATE users SET role='admin' WHERE id=$1 AND role<>'admin'", [existing.rows[0].id]);
    return;
  }
  const id = uuid();
  const hash = await hashPassword(password);
  const username = `operator_${id.replaceAll('-', '').slice(0, 10)}`;
  await db.transaction(async (tx) => {
    await tx.query(`INSERT INTO users (id,email,username,password_hash,role,status,email_verified,country,timezone,account_currency,must_change_password)
      VALUES ($1,$2,$3,$4,'admin','active',true,'ZW','Africa/Harare','USD',true)`, [id,email,username,hash]);
    await tx.query('INSERT INTO profiles (user_id,display_name) VALUES ($1,$2)', [id, 'Rookstone Operator']);
  });
}
