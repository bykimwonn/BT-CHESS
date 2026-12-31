/**
 * National ID verification for money tournaments.
 *
 * Three rules shape this file:
 *
 * 1. The raw number never persists. It is normalised (case, spaces, dashes) and
 *    turned into an HMAC-SHA256. The hash stops one document opening two
 *    accounts; it proves nothing else, and an administrator still reads the
 *    document.
 * 2. The image lives only while it is being decided. Approval and rejection both
 *    delete it, and the deletion is recorded.
 * 3. Nothing here is required to play chess. It is asked for only when a player
 *    enters a tournament with a prize.
 */
import crypto from 'node:crypto';
import type { Database, Row } from '../db/client.js';
import type { AppLogger } from '../services/logger.js';
import { audit, notify } from '../services/audit.js';
import { notifyAdminEmail, playerName } from '../services/admin-alerts.js';
import { badRequest, conflict, forbidden, notFound } from '../services/errors.js';
import { env } from '../config/env.js';
import { uuid } from '../services/ids.js';
import { idStorage, newStorageKey } from './idStorage.js';

export type IdStatus = 'none' | 'pending' | 'approved' | 'rejected';

export interface NationalIdState {
  status: IdStatus;
  submittedAt: string | null;
  reviewedAt: string | null;
  rejectionReason: string | null;
  imageDeleted: boolean;
}

const MAX_BYTES = 4 * 1024 * 1024;

/** Uppercase, strip spaces and dashes. The same document always hashes the same. */
export function normaliseIdNumber(value: string): string {
  return String(value ?? '').replace(/[\s-]/g, '').toUpperCase();
}

export function idHash(normalised: string, secret: string): string {
  if (!secret) throw new Error('ID_HASH_SECRET is not configured');
  return crypto.createHmac('sha256', secret).update(normalised, 'utf8').digest('hex');
}

/**
 * Identify an image by its bytes, not by the name or the header it arrived with.
 * A ZIP, a PDF with a script or a Windows executable is refused here.
 */
export function sniffImage(bytes: Buffer): { mime: string } | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mime: 'image/jpeg' };
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mime: 'image/png' };
  }
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mime: 'image/webp' };
  }
  return null;
}

/** Gmail's dots and plus tags are not part of the address. */
export function normaliseEmail(email: string): string {
  const [localRaw, domainRaw] = String(email ?? '').toLowerCase().trim().split('@');
  if (!localRaw || !domainRaw) return String(email ?? '').toLowerCase().trim();
  if (domainRaw !== 'gmail.com' && domainRaw !== 'googlemail.com') return `${localRaw}@${domainRaw}`;
  return `${localRaw.split('+')[0].replace(/\./g, '')}@gmail.com`;
}

export class NationalIdService {
  constructor(
    private readonly db: Database,
    private readonly log: AppLogger,
  ) {}

  private secret(): string {
    if (!env.idHashSecret) {
      throw conflict('National ID verification is not configured on this deployment.');
    }
    return env.idHashSecret;
  }

  async state(userId: string): Promise<NationalIdState> {
    const result = await this.db.query<Row>(
      'SELECT status, created_at, reviewed_at, reject_reason, image_deleted_at FROM national_id_verifications WHERE user_id = $1',
      [userId],
    );
    if (!result.rows.length) {
      return { status: 'none', submittedAt: null, reviewedAt: null, rejectionReason: null, imageDeleted: false };
    }
    const row = result.rows[0];
    return {
      status: String(row.status) as IdStatus,
      submittedAt: new Date(String(row.created_at)).toISOString(),
      reviewedAt: row.reviewed_at ? new Date(String(row.reviewed_at)).toISOString() : null,
      rejectionReason: row.reject_reason ? String(row.reject_reason) : null,
      imageDeleted: Boolean(row.image_deleted_at),
    };
  }

  async isApproved(userId: string): Promise<boolean> {
    const result = await this.db.query<Row>(
      `SELECT 1 FROM national_id_verifications WHERE user_id = $1 AND status = 'approved' LIMIT 1`, [userId],
    );
    return result.rows.length > 0;
  }

  /**
   * Submit a document for review. The number is hashed before anything is
   * written; if the hash is already attached to another account the request is
   * refused by the database's unique index, not by a read-then-write race.
   */
  async submit(userId: string, input: { image: string; idNumber: string }): Promise<NationalIdState> {
    const secret = this.secret();
    const normalised = normaliseIdNumber(input.idNumber);
    if (normalised.length < 4 || normalised.length > 32) throw badRequest('That does not look like a National ID number.');
    const bytes = Buffer.from(String(input.image).replace(/^data:[^;]+;base64,/, ''), 'base64');
    if (!bytes.length) throw badRequest('The document image was empty.');
    if (bytes.length > MAX_BYTES) throw badRequest('The document image is larger than 4 MB.');
    const sniffed = sniffImage(bytes);
    if (!sniffed) throw badRequest('Upload a photograph or scan of the document (JPEG, PNG or WebP).');

    const existing = await this.db.query<Row>(
      'SELECT status FROM national_id_verifications WHERE user_id = $1', [userId],
    );
    if (String(existing.rows[0]?.status ?? '') === 'approved') {
      throw conflict('This account is already verified.');
    }

    const hash = idHash(normalised, secret);
    const clash = await this.db.query<Row>(
      'SELECT user_id FROM national_id_verifications WHERE id_hash = $1', [hash],
    );
    if (clash.rows.length && String(clash.rows[0].user_id) !== userId) {
      throw conflict('That National ID is already linked to another account.');
    }

    const key = newStorageKey(userId);
    await idStorage().put(key, bytes, sniffed.mime);
    const id = uuid();
    try {
      await this.db.query(
        `INSERT INTO national_id_verifications
           (id, user_id, id_hash, storage_key, mime, size_bytes, status)
         VALUES ($1,$2,$3,$4,$5,$6,'pending')
         ON CONFLICT (user_id) DO UPDATE SET
           id_hash = EXCLUDED.id_hash, storage_key = EXCLUDED.storage_key, mime = EXCLUDED.mime,
           size_bytes = EXCLUDED.size_bytes, status = 'pending', reviewed_by = NULL,
           reviewed_at = NULL, reject_reason = NULL, image_deleted_at = NULL, created_at = now()`,
        [id, userId, hash, key, sniffed.mime, bytes.length],
      );
    } catch {
      await idStorage().remove(key);
      throw conflict('That National ID is already linked to another account.');
    }
    await audit(this.db, 'national_id.submitted', 'user', userId, { mime: sniffed.mime, size: bytes.length },
      { type: 'user', id: userId });
    // Says a check is waiting, and nothing about the document: no image, no
    // number, no address. The reviewer opens the queue for those.
    void notifyAdminEmail({
      subject: 'A National ID check is waiting',
      fields: [
        { label: 'Player', value: await playerName(this.db, userId) },
        { label: 'Action', value: 'National ID submitted for review' },
      ],
      path: '/admin',
    });
    return this.state(userId);
  }

  /** Queue for the review screen. Deliberately excludes the hash. */
  async pending(): Promise<Array<{
    id: string; userId: string; username: string; submittedAt: string; mime: string | null;
  }>> {
    const result = await this.db.query<Row>(`
      SELECT v.id, v.user_id, u.username, v.created_at, v.mime
        FROM national_id_verifications v JOIN users u ON u.id = v.user_id
       WHERE v.status = 'pending'
       ORDER BY v.created_at`, []);
    return result.rows.map((row) => ({
      id: String(row.id),
      userId: String(row.user_id),
      username: String(row.username),
      submittedAt: new Date(String(row.created_at)).toISOString(),
      mime: row.mime ? String(row.mime) : null,
    }));
  }

  /** A short-lived link, only for an administrator who is already authorised. */
  async imageLink(verificationId: string): Promise<{ url: string; mime: string | null }> {
    const result = await this.db.query<Row>(
      'SELECT storage_key, mime, image_deleted_at FROM national_id_verifications WHERE id = $1', [verificationId],
    );
    if (!result.rows.length) throw notFound('Verification not found');
    const row = result.rows[0];
    if (!row.storage_key || row.image_deleted_at) throw conflict('The document image has already been deleted');
    return { url: await idStorage().sign(String(row.storage_key)), mime: row.mime ? String(row.mime) : null };
  }

  /**
   * Approve or reject. Either way the image goes: the decision is what matters,
   * and keeping the document afterwards is a liability, not a record.
   */
  async decide(
    actorId: string,
    verificationId: string,
    decision: 'approve' | 'reject',
    reason: string,
  ): Promise<NationalIdState> {
    const row = await this.db.query<Row>(
      'SELECT * FROM national_id_verifications WHERE id = $1', [verificationId],
    );
    if (!row.rows.length) throw notFound('Verification not found');
    const record = row.rows[0];
    if (String(record.status) !== 'pending') throw conflict('This verification has already been decided');

    if (decision === 'approve') {
      // The hash is unique, so two administrators approving two different
      // accounts that submitted the same document cannot both succeed.
      const clash = await this.db.query<Row>(
        `SELECT user_id FROM national_id_verifications WHERE id_hash = $1 AND user_id <> $2`,
        [String(record.id_hash), String(record.user_id)],
      );
      if (clash.rows.length) throw conflict('That National ID is already linked to another account.');
    }
    await this.db.query(
      `UPDATE national_id_verifications
          SET status = $2, reviewed_by = $3, reviewed_at = now(), reject_reason = $4
        WHERE id = $1`,
      [verificationId, decision === 'approve' ? 'approved' : 'rejected', actorId,
        decision === 'reject' ? reason : null],
    );
    if (decision === 'approve') {
      // `users.identity_verified` is the flag the rest of the platform already
      // reads; there is exactly one identity flag, not a second one here.
      await this.db.query(
        'UPDATE users SET identity_verified = TRUE WHERE id = $1', [String(record.user_id)],
      );
    }
    await this.destroyImage(verificationId, String(record.storage_key ?? ''));
    await audit(this.db, `national_id.${decision}`, 'user', String(record.user_id), { reason },
      { type: 'user', id: actorId });
    await notify(this.db, String(record.user_id), {
      type: 'national_id_decision',
      title: decision === 'approve' ? 'Identity verified' : 'Identity verification needs another look',
      body: decision === 'approve'
        ? 'You can now enter tournaments with prizes.'
        : `The document could not be accepted: ${reason}`,
      link: '/profile',
    });
    return this.state(String(record.user_id));
  }

  private async destroyImage(verificationId: string, storageKey: string): Promise<void> {
    if (storageKey) await idStorage().remove(storageKey).catch((error) => {
      this.log.warn({ verificationId, error: String(error).slice(0, 120) }, 'national id image removal failed');
    });
    await this.db.query(
      `UPDATE national_id_verifications
          SET storage_key = NULL, image_deleted_at = now(), mime = NULL, size_bytes = NULL
        WHERE id = $1`,
      [verificationId],
    );
  }
}

/** Guard used by the tournament service and the routes: only money needs this. */
export async function assertIdentityForMoneyTournament(
  service: NationalIdService,
  userId: string,
  money: 'free' | 'staked' | 'sponsored',
): Promise<void> {
  if (money === 'free') return;
  if (!(await service.isApproved(userId))) {
    throw forbidden('National ID verification is required to enter tournaments with prizes.');
  }
}
